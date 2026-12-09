import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  assertPrivate,
  check,
  readPrivate,
  writePrivate,
  writePrivateBytes,
} from "./private-files.mjs";
import { hash, resourceBinding, validateAccessInput } from "./spec.mjs";
import { createPersonalApi, costPreflight } from "./cloud.mjs";
import { codeAddress, downloadBackup } from "./dashboard-upgrade.mjs";
import { sharedMatches, variables } from "./shared.mjs";
import {
  buildLabelPatch,
  packagedLabels,
  verifyLabelPatch,
} from "./deployed-source.mjs";
import dashboard from "../functions/operations-dashboard/src/handler.js";

const functionName = "operations-dashboard-api";

// This function is serialized into the customer's authenticated dashboard tab.
export async function observeDashboardPage({ origin, appId }) {
  if (
    location.origin !== origin ||
    location.pathname.replace(/\/$/, "") !== "/dashboard"
  )
    throw new Error("DASHBOARD_PAGE_TARGET_MISMATCH");
  let response = null,
    snapshot = null;
  try {
    response = await fetch(
      "/dashboard/api/metrics?" +
        new URLSearchParams({ days: "7", app_id: appId }),
      { credentials: "same-origin", cache: "no-store", redirect: "error" },
    );
    if (response.ok) snapshot = await response.json();
  } catch {
    /* The selector can still be observed when the request is unavailable. */
  }
  const select = document.getElementById("app-filter");
  const option = select && [...select.options].find((o) => o.value === appId);
  return {
    origin,
    appId,
    observed_at: new Date().toISOString(),
    api_http: response?.status ?? null,
    selected_app: snapshot?.selectedAppId ?? null,
    api_name: snapshot?.appLabels?.[appId] ?? null,
    page_name: select?.getClientRects().length
      ? (option?.textContent ?? "")
      : null,
    today_active: snapshot?.totals?.todayActive ?? null,
  };
}
export function assessDashboardName(origin, app, observed = {}) {
  check(
    observed.origin === origin && observed.appId === app.app_id,
    "DASHBOARD_OBSERVATION_TARGET_MISMATCH",
  );
  const api =
    observed.api_http == null
      ? "pending"
      : observed.api_http === 200 &&
          observed.selected_app === app.app_id &&
          observed.api_name === app.display_name
        ? "passed"
        : "failed";
  const page =
    observed.page_name == null
      ? "pending"
      : observed.page_name === app.display_name
        ? "passed"
        : "failed";
  return {
    expected: app.display_name,
    api_name: observed.api_name ?? null,
    page_name: observed.page_name ?? null,
    api,
    page,
    status: [api, page].includes("failed")
      ? "failed"
      : [api, page].includes("pending")
        ? "pending"
        : "passed",
  };
}

export async function runLabels(
  command,
  options,
  {
    apiFactory = createPersonalApi,
    addressFor = codeAddress,
    backupFor = downloadBackup,
    preflight = costPreflight,
    wait = (ms) => new Promise((done) => setTimeout(done, ms)),
  } = {},
) {
  const file = resolve(options.file),
    folder = dirname(file),
    input = await readPrivate(file);
  const target = validateAccessInput(input),
    id = options.app;
  const app = input.applications.find((a) => a.app_id === id);
  check(app, "UNKNOWN_APPLICATION");
  const api = apiFactory(input);
  const query = {
    Namespace: target.envId,
    FunctionName: functionName,
    ShowCode: "FALSE",
  };
  const get = () => api("scf", "GetFunction", query);
  check(["inspect", "plan", "apply"].includes(command), "INVALID_COMMAND");
  let plan;
  if (command === "apply") {
    check(dirname(resolve(options.plan)) === folder, "PLAN_TARGET_MISMATCH");
    plan = await readPrivate(options.plan);
    check(
      options.confirm === hash(plan) &&
        plan.kind === "dashboard-label-patch" &&
        plan.env_id === target.envId &&
        plan.region === target.region &&
        plan.id === id &&
        plan.expected === app.display_name,
      "PLAN_TARGET_MISMATCH",
    );
  }
  await preflight(api, target);
  const fn = await get();
  const vars = variables(fn);
  check(
    fn.Status === "Active" &&
      fn.Namespace === target.envId &&
      fn.FunctionName === functionName &&
      fn.Handler === "index.main" &&
      /^personal-onboarding:[a-f0-9]{40}$/.test(fn.Description) &&
      vars.CLOUDBASE_ENV_ID === target.envId &&
      !vars.DASHBOARD_APP_LABELS_JSON,
    "LEGACY_DASHBOARD_REQUIRED",
  );
  const affected = dashboard
    .parseDashboardApps(vars.DASHBOARD_APPS_JSON)
    .map((a) => a.appId);
  check(affected.includes(id), "APP_NOT_REGISTERED");
  const address = await addressFor(input, functionName);
  const original = await backupFor(address);
  check(
    hash(original) === address.CodeSha256.toLowerCase(),
    "BACKUP_HASH_MISMATCH",
  );
  const actual = packagedLabels(original)[id] ?? null;
  const record = async (bytes) => {
    const name = packagedLabels(bytes)[id] ?? null;
    const evidence = {
      kind: "deployed-dashboard-name",
      env_id: target.envId,
      region: target.region,
      app_id: id,
      expected: app.display_name,
      actual: name,
      resource_binding: resourceBinding(input),
      code_sha256: hash(bytes),
      status: name === app.display_name ? "passed" : "failed",
    };
    const receipt = join(folder, "deployed-name-" + randomUUID() + ".json");
    await writePrivate(receipt, evidence);
    return { ...evidence, receipt };
  };
  if (
    command === "inspect" ||
    (command === "plan" && actual === app.display_name)
  )
    return record(original);
  if (command === "plan") {
    const zip = buildLabelPatch(original, id, app.display_name);
    const prefix = join(folder, "name-patch-" + randomUUID());
    await writePrivateBytes(prefix + ".original.zip", original);
    await writePrivateBytes(prefix + ".zip", zip);
    const material = {
      kind: "dashboard-label-patch",
      env_id: target.envId,
      region: target.region,
      id,
      expected: app.display_name,
      actual,
      affected,
      baseline: fn,
      original_sha256: hash(original),
      zip: prefix + ".zip",
      zip_sha256: hash(zip),
    };
    await writePrivate(prefix + ".json", material);
    return {
      plan: prefix + ".json",
      confirm: hash(material),
      target,
      function: functionName,
      affected,
      id,
      actual,
      expected: app.display_name,
      original_sha256: hash(original),
      zip_sha256: hash(zip),
      action: "UpdateFunctionCode",
      install_dependency: false,
      cloud_writes: 0,
    };
  }
  check(
    sharedMatches(fn, plan.baseline, { beforeWrite: true }) &&
      plan.original_sha256 === hash(original) &&
      dirname(resolve(plan.zip)) === folder,
    "CLOUD_BASELINE_CHANGED",
  );
  const patch = await readFile(await assertPrivate(plan.zip));
  check(hash(patch) === plan.zip_sha256, "PACKAGE_HASH_MISMATCH");
  verifyLabelPatch(original, patch, id, app.display_name);
  const payload = {
    Namespace: target.envId,
    FunctionName: functionName,
    Handler: fn.Handler,
    InstallDependency: "FALSE",
    Publish: "FALSE",
    Code: { ZipFile: patch.toString("base64") },
  };
  check(
    sharedMatches(await get(), fn, { beforeWrite: true }) &&
      (await addressFor(input, functionName)).CodeSha256.toLowerCase() ===
        plan.original_sha256,
    "CLOUD_BASELINE_CHANGED",
  );
  await writePrivate(
    join(folder, "label-attempt-" + options.confirm + ".json"),
    { id, started_at: new Date().toISOString() },
  );
  await apiFactory(input, [
    { service: "scf", action: "UpdateFunctionCode", payload },
  ])("scf", "UpdateFunctionCode", payload);
  for (let i = 0; i < 12; i++) {
    const current = await get();
    if (current.Status === "Active") {
      const updated = await addressFor(input, functionName);
      if (updated.CodeSha256.toLowerCase() !== plan.original_sha256) {
        const bytes = await backupFor(updated);
        check(
          hash(bytes) === updated.CodeSha256.toLowerCase(),
          "BACKUP_HASH_MISMATCH",
        );
        verifyLabelPatch(original, bytes, id, app.display_name);
        // Code size and dependency-install policy can change during a code-only update.
        check(
          sharedMatches(current, {
            ...fn,
            CodeSize: current.CodeSize,
            InstallDependency: current.InstallDependency,
          }),
          "CLOUD_CONFIGURATION_CHANGED",
        );
        return record(bytes);
      }
    }
    if (i < 11) await wait(500);
  }
  throw new Error("READBACK_TIMEOUT_REVIEW_REQUIRED");
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [command, ...args] = process.argv.slice(2);
  const { values } = parseArgs({
    args,
    options: Object.fromEntries(
      ["file", "app", "plan", "confirm", "input", "receipt"].map((k) => [
        k,
        { type: "string" },
      ]),
    ),
  });
  (async () => {
    if (command === "page-probe") {
      const input = await readPrivate(values.input);
      const origin = new URL(input.telemetry.url).origin;
      console.log(
        "(" +
          observeDashboardPage.toString() +
          ")(" +
          JSON.stringify({ origin, appId: input.app.app_id }) +
          ")",
      );
    } else console.log(JSON.stringify(await runLabels(command, values)));
  })().catch((e) => {
    console.error(
      /^[A-Z_]+$/.test(e.message) ? e.message : "LABEL_OPERATION_FAILED",
    );
    process.exitCode = 1;
  });
}
