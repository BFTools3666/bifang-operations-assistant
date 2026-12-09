import { isDeepStrictEqual as equal } from "node:util";
import { check } from "./private-files.mjs";
import { uuid } from "./counter-deploy.mjs";
import { COUNTER_VERSION_PATH } from "./spec.mjs";

const appId = "tauri-counter";
const telemetryName = "telemetry-tauri-counter";
const versionName = "tauri-counter-version-api";
const dashboardName = "tauri-counter-dashboard";
const prefix = "/apps/" + appId;
const routes = [
  [prefix + "/v1/track", telemetryName],
  [COUNTER_VERSION_PATH, versionName],
  [prefix + "/dashboard", dashboardName],
  [prefix + "/admin/v1/metrics", dashboardName],
];
const stream = {
  platform: "windows",
  architecture: "x64",
  channel: "stable",
  code: "tauri-counter-windows-x64-stable",
};

function requireEvidence(ok) {
  check(ok, "COUNTER_CLIENT_EVIDENCE_MISMATCH");
}
function activeFunction(fn, name, envId) {
  return (
    fn?.name === name &&
    fn.namespace === envId &&
    fn.status === "Active" &&
    fn.allVariableValuesMatch === true &&
    uuid(fn.requestId)
  );
}
function validReadIds(ids) {
  return Array.isArray(ids) && ids.length > 0 && ids.every(uuid);
}

// The deployment tools already verify pgdoc ACLs, indexes and complete function configuration.
// Join their successful readbacks to the gateway by environment, function ID, path and stream.
export function counterClientEvidence(cloudbase, receipt, supplements) {
  const { env_id: envId, region, http_origin: configuredOrigin } = cloudbase;
  const origin = new URL(receipt.origin);
  const domainPrefix = envId + "-";
  const domainSuffix = ".ap-shanghai.app.tcloudbase.com";
  requireEvidence(
    region === "ap-shanghai" &&
      receipt.envId === envId &&
      receipt.region === region &&
      receipt.status === "four-routes-control-plane-verified" &&
      origin.protocol === "https:" &&
      !origin.port &&
      origin.origin === receipt.origin &&
      origin.hostname.startsWith(domainPrefix) &&
      origin.hostname.endsWith(domainSuffix) &&
      /^\d+$/.test(
        origin.hostname.slice(domainPrefix.length, -domainSuffix.length),
      ) &&
      (!configuredOrigin || configuredOrigin === receipt.origin) &&
      receipt.baselineMatches === true &&
      receipt.finalCount === receipt.baselineCount + routes.length &&
      validReadIds(receipt.finalReadRequestIds) &&
      receipt.routes?.length === routes.length,
  );

  const telemetry = supplements.find(
    (r) => r.config?.FunctionName === telemetryName,
  );
  const version = supplements.find((r) => r.name === versionName);
  const dashboard = supplements.find((r) => r.name === dashboardName);
  requireEvidence(
    supplements.length === 3 &&
      telemetry &&
      version &&
      dashboard &&
      telemetry.region === region &&
      telemetry.config.Namespace === envId &&
      telemetry.verified === true &&
      telemetry.config.Status === "Active" &&
      uuid(telemetry.getRequestId) &&
      [version, dashboard].every(
        (r) =>
          r.envId === envId && r.region === region && uuid(r.catalogRequestId),
      ) &&
      activeFunction(version.verified, versionName, envId) &&
      activeFunction(dashboard.verified, dashboardName, envId),
  );
  const track = routes[0][0];
  requireEvidence(
    telemetry.variables?.length === 4 &&
      equal(
        Object.fromEntries(
          telemetry.variables.map(({ Key, Value }) => [Key, Value]),
        ),
        {
          ALLOWED_APP_IDS: appId,
          CLOUDBASE_ENV_ID: envId,
          TELEMETRY_COLLECTION: "telemetry_tauri_counter",
          TRACK_PATH: track,
        },
      ),
  );
  requireEvidence(
    version.path === COUNTER_VERSION_PATH &&
      version.code === stream.code &&
      dashboard.web === routes[2][0] &&
      dashboard.metrics === routes[3][0] &&
      dashboard.releaseTarget === versionName &&
      dashboard.releaseBindingMatches === true &&
      equal(dashboard.labels, { [appId]: "小计数器" }) &&
      equal(dashboard.apps, [
        {
          appId,
          collectionName: "telemetry_tauri_counter",
          versionCollection: "versions_tauri_counter",
          platforms: ["windows"],
          releaseStreams: [stream],
        },
      ]),
  );

  const versionTables = new Map(
    version.storage?.map((row) => [row.collection, row]),
  );
  const dashboardTables = new Map(
    dashboard.storage?.map((row) => [row.name, row]),
  );
  const tableOf = (name) =>
    versionTables.get(name)?.physical_table ?? dashboardTables.get(name)?.table;
  const names = [
    "telemetry_tauri_counter",
    "versions_tauri_counter",
    "audit_tauri_counter",
  ];
  requireEvidence(
    versionTables.size === 2 &&
      dashboardTables.size === 2 &&
      names.every((name) =>
        /^pgdoc_data\.documents_[1-9]\d*$/.test(tableOf(name)),
      ) &&
      new Set(names.map(tableOf)).size === 3 &&
      ["versions_tauri_counter", "audit_tauri_counter"].every(
        (name) => versionTables.get(name)?.acl === "ADMINONLY",
      ) &&
      ["telemetry_tauri_counter", "versions_tauri_counter"].every(
        (name) => dashboardTables.get(name)?.acl === "ADMINONLY",
      ) &&
      tableOf("versions_tauri_counter") ===
        dashboardTables.get("versions_tauri_counter")?.table,
  );
  const functions = new Map([
    [telemetryName, telemetry.config.FunctionId],
    [versionName, version.verified.functionId],
    [dashboardName, dashboard.verified.functionId],
  ]);
  requireEvidence(
    new Set(functions.values()).size === functions.size &&
      [...functions.values()].every(
        (id) => typeof id === "string" && /^lam-[a-z0-9]+$/.test(id),
      ),
  );
  for (const [path, name] of routes) {
    const row = receipt.routes.find((r) => r.path === path);
    requireEvidence(
      row?.originalSixMatch === true &&
        validReadIds(row.readRequestIds) &&
        equal(row.actual, {
          Path: path,
          UpstreamResourceType: "SCF",
          UpstreamResourceName: name,
          Enable: true,
          EnableAuth: false,
          EnablePathTransmission: true,
        }) &&
        row.functionsChecked?.length === functions.size &&
        [...functions].every(([fn, id]) =>
          row.functionsChecked.some(
            (f) =>
              f.name === fn &&
              f.id === id &&
              f.state === "Active" &&
              uuid(f.requestId),
          ),
        ),
    );
  }
  const app = {
    app_id: appId,
    display_name: dashboard.labels[appId],
    release_streams: [stream],
  };
  return {
    app,
    origin: origin.origin,
    missing: [],
    updatePath: version.path,
    dashboardPath: dashboard.web,
  };
}
