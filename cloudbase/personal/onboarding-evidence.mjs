import { readFile, readdir } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { createRequire } from "node:module";
import {
  check,
  matchesPrepaidEnvironment,
  noLinks,
  readPrivate,
} from "./private-files.mjs";
import { counterClientEvidence } from "./counter-client-evidence.mjs";
import { hash, resourceBinding, scopedResources } from "./spec.mjs";
const { intentRouting } = createRequire(import.meta.url)(
  "../../bifang-onboarding.json",
);

export function routeIntent(choice) {
  if (choice === "maintainClientUpdate")
    return { next: intentRouting.maintainClientUpdate };
  if (choice === "1" || choice === "firstIntegration")
    return { next: "confirm-environment" };
  if (choice === "2" || choice === "manageExistingRelease")
    return { next: "inspect-existing-release" };
  return {
    next: "await-choice",
    options: intentRouting.bareInvocation.options,
  };
}

export function resourceEvidence(
  data,
  receipt,
  id,
  services,
  supplements = [],
) {
  const app = data.applications.find((a) => a.app_id === id);
  check(
    app &&
      [
        "resources-control-plane-verified",
        "resources-created-control-plane-verified",
      ].includes(receipt.status) &&
      receipt.resource_binding === resourceBinding(data) &&
      receipt.env_id === data.cloudbase.env_id &&
      receipt.region === data.cloudbase.region,
    "RESOURCE_RECEIPT_TARGET_CHANGED",
  );
  const origin = new URL(receipt.origin);
  check(
    origin.protocol === "https:" &&
      origin.origin === receipt.origin &&
      origin.hostname.endsWith(".app.tcloudbase.com") &&
      (!data.cloudbase.http_origin ||
        new URL(data.cloudbase.http_origin).origin === origin.origin),
    "RESOURCE_ORIGIN_MISMATCH",
  );
  check(services.update || services.telemetry, "SERVICE_SELECTION_REQUIRED");
  const selected = scopedResources(data);
  if (Object.hasOwn(data, "resource_scope")) {
    check(
      (!services.update || selected.update) &&
        (!services.telemetry || (selected.telemetry && selected.dashboard)),
      "SERVICE_OUTSIDE_RESOURCE_SCOPE",
    );
  }
  const required = new Set([
    ...Object.entries(selected)
      .filter(
        ([, state]) =>
          Object.hasOwn(data, "resource_scope") ||
          state === "missing" ||
          state === "extend",
      )
      .map(([key]) => key),
    ...(services.update ? ["update"] : []),
    ...(services.telemetry ? ["telemetry", "dashboard"] : []),
  ]);
  const evidence = [receipt, ...supplements].filter(
    (r) => r.env_id === receipt.env_id && r.region === receipt.region,
  );
  const matching = evidence.filter(
    (r) =>
      [
        "resources-control-plane-verified",
        "resources-created-control-plane-verified",
      ].includes(r.status) &&
      r.origin === receipt.origin &&
      r.applications?.some((a) => hash(a) === hash(app)),
  );
  const missing = [...required].filter(
    (service) =>
      !matching.some(
        (r) =>
          (r.service_readback?.[service] === "verified" &&
            !(
              service === "dashboard" &&
              receipt.service_readback?.dashboard === "requires-package-label"
            )) ||
          (service === "dashboard" &&
            r.service_readback?.dashboard === "requires-package-label" &&
            evidence.some(
              (e) =>
                e.kind === "deployed-dashboard-name" &&
                e.resource_binding === receipt.resource_binding &&
                e.app_id === id &&
                e.expected === app.display_name &&
                e.actual === app.display_name &&
                e.status === "passed" &&
                /^[a-f0-9]{64}$/.test(e.code_sha256),
            )),
      ),
  );
  return {
    app,
    origin: receipt.origin,
    missing,
    dashboard_login_sha256:
      matching.find((r) => r.dashboard_login_sha256)?.dashboard_login_sha256 ??
      null,
  };
}

async function versionManifest(file) {
  await noLinks(file);
  const document = JSON.parse(
    (await readFile(file, "utf8")).replace(/^\uFEFF/, ""),
  );
  check(
    document && typeof document === "object" && !Array.isArray(document),
    "PROJECT_VERSION_UNREADABLE",
  );
  return document;
}

export async function projectVersion(root, platform) {
  let native = join(root, "src-tauri");
  try {
    await noLinks(native);
    let files = [];
    try {
      files = await readdir(native);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (!files.includes("tauri.conf.json")) {
      if (
        ["Cargo.toml", "tauri.conf.json5", "Tauri.toml"].some((name) =>
          files.includes(name),
        )
      )
        return "";
      files = await readdir(root);
      if (!files.includes("tauri.conf.json")) {
        if (files.includes("tauri.conf.json5") || files.includes("Tauri.toml"))
          return "";
        const { version } = await versionManifest(join(root, "package.json"));
        return typeof version === "string" ? version : "";
      }
      native = root;
    }
    let { version } = await versionManifest(join(native, "tauri.conf.json"));
    if (["windows", "macos", "linux"].includes(platform)) {
      if (files.includes(`tauri.${platform}.conf.json`)) {
        const override = await versionManifest(
          join(native, `tauri.${platform}.conf.json`),
        );
        if (Object.hasOwn(override, "version")) version = override.version;
      } else if (
        files.includes(`tauri.${platform}.conf.json5`) ||
        files.includes(`Tauri.${platform}.toml`)
      )
        return "";
    } else if (
      files.some((name) =>
        /^(?:tauri\.(?:windows|macos|linux)\.conf\.json5?|Tauri\.(?:windows|macos|linux)\.toml)$/.test(
          name,
        ),
      )
    )
      return "";
    if (typeof version !== "string") return "";
    if (basename(version) !== "package.json") return version;
    const file = resolve(native, version);
    const rel = relative(resolve(root), file);
    if (
      isAbsolute(version) ||
      isAbsolute(rel) ||
      rel === ".." ||
      rel.startsWith(".." + sep)
    )
      return "";
    const manifest = await versionManifest(file);
    return typeof manifest.version === "string" ? manifest.version : "";
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw new Error("PROJECT_VERSION_UNREADABLE");
  }
}
export async function previewResources(file, read = readPrivate) {
  let source;
  try {
    source = await read(join(dirname(resolve(file)), "onboarding-source.json"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  return loadResources(source, read);
}

export async function loadResources(source, read = readPrivate) {
  const input = await read(source.resource),
    receipt = await read(source.receipt);
  check(
    dirname(resolve(source.resource)) === dirname(resolve(source.receipt)),
    "RESOURCE_RECEIPT_TARGET_CHANGED",
  );
  if (receipt.status === "four-routes-control-plane-verified") {
    const dir = dirname(resolve(source.resource));
    check(
      source.app === "tauri-counter" &&
        (source.services?.update || source.services?.telemetry) &&
        source.supplement?.length === 3 &&
        source.supplement.every((f) => dirname(resolve(f)) === dir) &&
        (await matchesPrepaidEnvironment(
          input.cloudbase.env_id,
          input.cloudbase.region,
        )),
      "COUNTER_CLIENT_SOURCE_MISMATCH",
    );
    const proofs = await Promise.all(source.supplement.map((f) => read(f)));
    const resources = counterClientEvidence(input.cloudbase, receipt, proofs);
    const evidenceBinding = hash([receipt, ...proofs]);
    check(
      !source.counterEvidence || source.counterEvidence === evidenceBinding,
      "COUNTER_CLIENT_EVIDENCE_CHANGED",
    );
    return {
      ...resources,
      evidenceBinding,
      credentialsFile: join(dir, "service-credentials.json"),
      services: source.services,
    };
  }
  check(!source.counterEvidence, "COUNTER_CLIENT_EVIDENCE_CHANGED");
  const extra = await Promise.all(
    (source.supplement ?? []).map((f) => read(f)),
  );
  const state = resourceEvidence(
    input,
    receipt,
    source.app,
    source.services,
    extra,
  );
  check(
    !state.missing.length,
    "RESOURCE_READBACK_REQUIRED_" + state.missing.join("_").toUpperCase(),
  );
  return state;
}
