import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { check, noLinks } from "./private-files.mjs";
import { assessDashboardName } from "./dashboard-labels.mjs";

export function validateArtifact(project, artifact) {
  check(
    artifact &&
      typeof artifact.path === "string" &&
      artifact.path &&
      !isAbsolute(artifact.path),
    "PROJECT_ARTIFACT_REQUIRED",
  );
  const file = resolve(project, artifact.path),
    rel = relative(resolve(project), file);
  check(
    rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel),
    "PROJECT_ARTIFACT_REQUIRED",
  );
  if (artifact.build != null)
    check(
      typeof artifact.build.command === "string" &&
        artifact.build.command &&
        Array.isArray(artifact.build.args) &&
        artifact.build.args.every((s) => typeof s === "string"),
      "BUILD_ARGUMENTS_REQUIRED",
    );
  return file;
}

function childEnvironment() {
  const allowed =
    /^(?:systemroot|windir|comspec|path|pathext|temp|tmp|tmpdir|home|userprofile|localappdata|appdata|programfiles(?:\(x86\))?|programdata|homedrive|homepath|lang|lc_.*|display|wayland_display|xdg_.*|cargo_home|rustup_home)$/i;
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => allowed.test(k)),
  );
}

export async function artifactIdentity(path, privateValues = []) {
  await noLinks(path);
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    check(info.isFile() && info.size >= 64, "INVALID_ARTIFACT");
    const header = Buffer.alloc(64);
    await handle.read(header, 0, header.length, 0);
    let platform, arch;
    if (header.toString("ascii", 0, 2) === "MZ") {
      const pe = Buffer.alloc(6);
      check(
        (await handle.read(pe, 0, 6, header.readUInt32LE(60))).bytesRead ===
          6 && pe.readUInt32LE(0) === 0x4550,
        "INVALID_ARTIFACT",
      );
      platform = "windows";
      arch = { 34404: "x64", 43620: "arm64", 332: "ia32" }[pe.readUInt16LE(4)];
    } else if (header.readUInt32BE(0) === 0x7f454c46 && header[5] === 1) {
      platform = "linux";
      arch = { 62: "x64", 183: "arm64", 3: "ia32" }[header.readUInt16LE(18)];
    } else if (header.readUInt32LE(0) === 0xfeedfacf) {
      platform = "macos";
      arch = { 16777223: "x64", 16777228: "arm64" }[header.readUInt32LE(4)];
    }
    check(arch, "ARTIFACT_FORMAT_REQUIRES_VERIFICATION");
    const patterns = [
      ...new Set(
        privateValues.filter((v) => typeof v === "string" && v.length),
      ),
    ].flatMap((value) => [Buffer.from(value), Buffer.from(value, "utf16le")]);
    const overlap = Math.max(0, ...patterns.map((p) => p.length - 1));
    let tail = Buffer.alloc(0);
    const digest = createHash("sha256");
    for await (const bytes of handle.createReadStream({
      start: 0,
      autoClose: false,
    })) {
      digest.update(bytes);
      if (overlap || patterns.length) {
        const window = Buffer.concat([tail, bytes]);
        check(
          !patterns.some((p) => window.includes(p)),
          "ARTIFACT_CONTAINS_PRIVATE_VALUE",
        );
        tail = window.subarray(Math.max(0, window.length - overlap));
      }
    }
    return {
      path,
      size: info.size,
      sha256: digest.digest("hex"),
      platform,
      arch,
    };
  } finally {
    await handle.close();
  }
}
export async function startArtifact(project, target, artifact, privateValues) {
  try {
    const path = validateArtifact(project, artifact);
    check(
      { win32: "windows", darwin: "macos", linux: "linux" }[
        process.platform
      ] === target.platform && process.arch === target.arch,
      "NATIVE_HOST_REQUIRED",
    );
    const options = {
      cwd: project,
      env: childEnvironment(),
      stdio: "ignore",
      windowsHide: true,
      shell: false,
    };
    if (artifact.build) {
      await new Promise((ok, fail) => {
        const child = spawn(
          artifact.build.command,
          artifact.build.args,
          options,
        );
        child.once("error", fail);
        child.once("close", (code) =>
          code === 0 ? ok() : fail(new Error("BUILD_FAILED")),
        );
      });
    }
    const identity = await artifactIdentity(path, privateValues);
    check(
      identity.platform === target.platform && identity.arch === target.arch,
      "ARTIFACT_TARGET_MISMATCH",
    );
    await new Promise((ok, fail) => {
      const child = spawn(path, [], {
        ...options,
        detached: true,
        windowsHide: false,
      });
      child.once("error", fail);
      child.once("spawn", () => {
        child.unref();
        ok();
      });
    });
    return identity;
  } catch (error) {
    error.artifactNotStarted = true;
    throw error;
  }
}
export async function artifactResult({
  built,
  target,
  input,
  origin,
  observed,
}) {
  const actual = await artifactIdentity(built.path);
  check(
    actual.sha256 === built.sha256 &&
      actual.size === built.size &&
      actual.platform === target.platform &&
      actual.arch === target.arch &&
      observed?.sha256 === built.sha256 &&
      observed.app_id === input.app.app_id &&
      observed.platform === target.platform &&
      observed.arch === target.arch &&
      observed.version === target.app_version,
    "ARTIFACT_OBSERVATION_TARGET_MISMATCH",
  );
  const observations = (items) =>
    items.some((x) => x === false)
      ? "failed"
      : items.every((x) => x === true)
        ? "passed"
        : "pending";
  const checks = { ui: observations([observed.real_ui, observed.safe_exit]) };
  if (input.services.update)
    checks.update = observations([
      observed.startup_update,
      observed.manual_update,
    ]);
  let dashboard = null,
    counts = null;
  if (input.services.telemetry) {
    const t = observed.telemetry;
    // A pre-existing daily marker may legitimately suppress this run's first report.
    // Without a real first report we keep initial acceptance open.
    checks.telemetry = "pending";
    if (
      t &&
      Number.isSafeInteger(built.baseline?.today_active) &&
      [t.before, t.first, t.restart].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      )
    ) {
      counts = { before: t.before, first: t.first, restart: t.restart };
      // Other active installations or an existing same-day marker can prevent attribution.
      const unobservable = t.already_reported === true || t.isolated === false;
      checks.telemetry = observations([
        t.before === built.baseline.today_active,
        unobservable ? null : t.first === t.before + 1,
        unobservable ? null : t.restart === t.first,
        t.same_installation,
        t.same_daily_marker,
        unobservable ? null : t.first_request_accepted,
        t.no_repeat_request,
      ]);
    }
    dashboard = assessDashboardName(
      origin,
      input.app,
      observed.dashboard ?? { origin, appId: input.app.app_id },
    );
    checks.dashboard = dashboard.status;
  }
  return {
    status: Object.values(checks).includes("failed")
      ? "failed"
      : Object.values(checks).includes("pending")
        ? "pending"
        : "passed",
    artifact: actual,
    target,
    checks,
    dashboard,
    counts,
  };
}
