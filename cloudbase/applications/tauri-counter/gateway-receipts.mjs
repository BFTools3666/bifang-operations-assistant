import { isDeepStrictEqual as equal } from "node:util";
import {
  deriveAppResources,
  deriveApplicationVersionResources,
  validateReleaseStream,
} from "../../generate-cloudbaserc.mjs";
import { check } from "../../personal/private-files.mjs";

const uuid = (s) =>
  typeof s === "string" &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
const routePath = (s) =>
  typeof s === "string" && /^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/.test(s);
function requireEvidence(ok) {
  check(ok, "FUNCTION_RECEIPT_MISMATCH");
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
export function functionReceiptEvidence(
  cloudbase,
  receipt,
  supplements,
  appId,
  expectedApp,
) {
  const { env_id: envId, region, http_origin: configuredOrigin } = cloudbase;
  const origin = new URL(receipt.origin);
  const domainPrefix = envId + "-";
  const domainSuffix = "." + region + ".app.tcloudbase.com";
  requireEvidence(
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
      receipt.finalCount === receipt.baselineCount + 4 &&
      validReadIds(receipt.finalReadRequestIds) &&
      receipt.routes?.length === 4,
  );

  const { collectionName: telemetryCollection, trackPath: track } =
    deriveAppResources(appId);
  const { versionCollection, auditCollection } =
    deriveApplicationVersionResources(appId, { includeAds: false });
  const telemetry = supplements.find((r) => r.config?.FunctionName);
  const version = supplements.find((r) => r.verified?.functionId && r.path);
  const dashboard = supplements.find((r) => r.verified?.functionId && r.web);
  const telemetryName = telemetry?.config.FunctionName,
    versionName = version?.name,
    dashboardName = dashboard?.name;
  requireEvidence(
    [telemetryName, versionName, dashboardName].every(
      (n) => typeof n === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,59}$/.test(n),
    ) && new Set([telemetryName, versionName, dashboardName]).size === 3,
  );
  const routes = [
    [track, telemetryName],
    [version.path, versionName],
    [dashboard.web, dashboardName],
    [dashboard.metrics, dashboardName],
  ];
  requireEvidence(
    routes.every(([p]) => routePath(p)) &&
      new Set(routes.map(([p]) => p)).size === routes.length,
  );
  const [registered] = dashboard.apps ?? [];
  requireEvidence(
    registered?.appId === appId && registered.releaseStreams?.length === 1,
  );
  const [stream] = registered.releaseStreams;
  validateReleaseStream(stream);
  const label = dashboard.labels?.[appId];
  requireEvidence(typeof label === "string" && label.trim().length > 0);
  if (expectedApp)
    requireEvidence(
      expectedApp.app_id === appId &&
        expectedApp.display_name === label &&
        equal(expectedApp.release_streams, [stream]),
    );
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
  requireEvidence(
    telemetry.variables?.length === 4 &&
      equal(
        Object.fromEntries(
          telemetry.variables.map(({ Key, Value }) => [Key, Value]),
        ),
        {
          ALLOWED_APP_IDS: appId,
          CLOUDBASE_ENV_ID: envId,
          TELEMETRY_COLLECTION: telemetryCollection,
          TRACK_PATH: track,
        },
      ),
  );
  requireEvidence(
    version.code === stream.code &&
      dashboard.releaseTarget === versionName &&
      dashboard.releaseBindingMatches === true &&
      equal(dashboard.labels, { [appId]: label }) &&
      equal(dashboard.apps, [
        {
          appId,
          collectionName: telemetryCollection,
          versionCollection: versionCollection,
          platforms: [stream.platform],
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
  const names = [telemetryCollection, versionCollection, auditCollection];
  requireEvidence(
    versionTables.size === 2 &&
      dashboardTables.size === 2 &&
      names.every((name) =>
        /^pgdoc_data\.documents_[1-9]\d*$/.test(tableOf(name)),
      ) &&
      new Set(names.map(tableOf)).size === 3 &&
      [versionCollection, auditCollection].every(
        (name) => versionTables.get(name)?.acl === "ADMINONLY",
      ) &&
      [telemetryCollection, versionCollection].every(
        (name) => dashboardTables.get(name)?.acl === "ADMINONLY",
      ) &&
      tableOf(versionCollection) ===
        dashboardTables.get(versionCollection)?.table,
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
