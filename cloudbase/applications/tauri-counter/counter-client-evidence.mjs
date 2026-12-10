import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { functionReceiptEvidence } from "./gateway-receipts.mjs";
import {
  check,
  matchesPrepaidEnvironment,
  readPrivate,
  writePrivate,
} from "../../personal/private-files.mjs";
import { verifiedHandoffPath } from "../../personal/onboarding-evidence.mjs";
import { hash, resourceBinding } from "../../personal/spec.mjs";
import { COUNTER_VERSION_PATH } from "./counter-version.mjs";

export function counterClientEvidence(cloud, receipt, proofs) {
  const appId = "tauri-counter";
  const expected = {
    app_id: appId,
    display_name: "小计数器",
    release_streams: [
      {
        platform: "windows",
        architecture: "x64",
        channel: "stable",
        code: "tauri-counter-windows-x64-stable",
      },
    ],
  };
  try {
    const resources = functionReceiptEvidence(
      cloud,
      receipt,
      proofs,
      appId,
      expected,
    );
    check(
      cloud.region === "ap-shanghai" &&
        resources.updatePath === COUNTER_VERSION_PATH &&
        resources.dashboardPath === "/apps/tauri-counter/dashboard" &&
        proofs.some(
          (p) => p.config?.FunctionName === "telemetry-tauri-counter",
        ) &&
        proofs.some((p) => p.name === "tauri-counter-version-api") &&
        proofs.some(
          (p) =>
            p.name === "tauri-counter-dashboard" &&
            p.metrics === "/apps/tauri-counter/admin/v1/metrics",
        ),
      "COUNTER_CLIENT_EVIDENCE_MISMATCH",
    );
    return resources;
  } catch {
    throw new Error("COUNTER_CLIENT_EVIDENCE_MISMATCH");
  }
}

export function verifiedCounterHandoff(input, receipt, proofs) {
  const { app, origin, updatePath, dashboardPath } = counterClientEvidence(
    input.cloudbase,
    receipt,
    proofs,
  );
  const original = input.applications?.find((a) => a.app_id === app.app_id);
  check(
    !original || isDeepStrictEqual(original, app),
    "COUNTER_CLIENT_EVIDENCE_MISMATCH",
  );
  const data = {
    cloudbase: input.cloudbase,
    applications: [original ?? app],
    resources: {
      telemetry: "created",
      update: "created",
      dashboard: "created",
    },
    resource_scope: "both",
  };
  return {
    source_digest: hash([receipt, ...proofs]),
    resources: data.resources,
    resource_scope: data.resource_scope,
    receipt: {
      status: "resources-control-plane-verified",
      env_id: data.cloudbase.env_id,
      region: data.cloudbase.region,
      resource_binding: resourceBinding(data),
      origin,
      applications: data.applications,
      service_readback: {
        telemetry: "verified",
        update: "verified",
        dashboard: "verified",
      },
      app_routes: {
        [app.app_id]: {
          update: { path: updatePath, function: "tauri-counter-version-api" },
          dashboard: {
            path: dashboardPath,
            function: "tauri-counter-dashboard",
          },
        },
      },
      routes: receipt.routes.map((r) => r.actual),
    },
  };
}

// Convert existing private readbacks offline, preserving every original file and confirmation.
async function convert(args) {
  const { values } = parseArgs({
    args,
    options: {
      resource: { type: "string" },
      receipt: { type: "string" },
      supplement: { type: "string", multiple: true },
    },
  });
  check(
    values.resource && values.receipt && values.supplement?.length === 3,
    "Usage: --resource <resource-input> --receipt <gateway> --supplement <first> --supplement <second> --supplement <third> (use the original order)",
  );
  const dir = dirname(resolve(values.resource));
  check(
    [values.receipt, ...values.supplement].every(
      (file) => dirname(resolve(file)) === dir,
    ),
    "COUNTER_CLIENT_EVIDENCE_MISMATCH",
  );
  const input = await readPrivate(values.resource);
  check(
    await matchesPrepaidEnvironment(
      input.cloudbase.env_id,
      input.cloudbase.region,
    ),
    "COUNTER_CLIENT_EVIDENCE_MISMATCH",
  );
  const bundle = verifiedCounterHandoff(
    input,
    await readPrivate(values.receipt),
    await Promise.all(values.supplement.map((file) => readPrivate(file))),
  );
  const file = verifiedHandoffPath(values.resource, bundle.source_digest);
  try {
    await writePrivate(file, bundle);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    check(
      isDeepStrictEqual(await readPrivate(file), bundle),
      "VERIFIED_HANDOFF_CONFLICT",
    );
  }
  console.log(JSON.stringify({ status: "verified-handoff-ready", file }));
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  convert(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
