import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import {
  assertPrivate,
  check,
  matchesPrepaidEnvironment,
  readPrivate,
} from "../../personal/private-files.mjs";
import {
  buildSpec,
  ROOT,
  sourceEntries,
  hash,
  validateAccessInput,
} from "../../personal/spec.mjs";
import { createSourceZip } from "../../deploy-operations-dashboard-code.mjs";
import {
  validatedConfig,
  counterMaterials,
  counterVersionBundle,
} from "./counter-version.mjs";
import {
  createPersonalApi,
  inspectCollection,
  matchesFunction,
  matchesIndex,
  readEnvironmentCost,
} from "../../personal/cloud.mjs";
import {
  counterCli,
  getCounterFunction,
  reconcileCounterFunction,
} from "./counter-deploy.mjs";
import { probePostgreSQL } from "../../personal/postgresql.mjs";
import { DASHBOARD_LABEL_MARKER } from "../../personal/shared.mjs";
import handler from "../../functions/operations-dashboard/src/handler.js";
import relay from "../../functions/operations-dashboard/src/release-service.js";

export async function counterDashboardBundle() {
  const files = await sourceEntries(
    "./cloudbase/functions/operations-dashboard",
    { "tauri-counter": "小计数器" },
    ROOT,
  );
  const relay = files.find((f) => f.name === "src/release-service.js");
  const text = relay.body.toString("utf8");
  const old = '"/v1/functions/application-version-api"';
  check(text.split(old).length === 2, "COUNTER_DASHBOARD_RELAY_CHANGED");
  relay.body = Buffer.from(
    text.replace(old, '"/v1/functions/tauri-counter-version-api"'),
  );
  const zip = createSourceZip(files);
  check(
    !zip.includes(Buffer.from("/v1/functions/application-version-api")),
    "COUNTER_DASHBOARD_RELAY_CHANGED",
  );
  return zip;
}
const name = "tauri-counter-dashboard",
  versionName = "tauri-counter-version-api",
  telemetryName = "telemetry-tauri-counter";
const telemetry = "telemetry_tauri_counter",
  versions = "versions_tauri_counter";
const web = "/apps/tauri-counter/dashboard",
  metrics = "/apps/tauri-counter/admin/v1/metrics";
export const dashboardCatalogSql = `SELECT c.database_name AS logical_database, c.collection_name, n.nspname AS physical_schema, r.relname AS physical_table
FROM pgdoc_catalog.collections AS c
LEFT JOIN pg_catalog.pg_class AS r ON r.relnamespace='pgdoc_data'::regnamespace
 AND r.relname='documents_' || c.collection_id::text AND r.relkind IN ('r','p')
LEFT JOIN pg_catalog.pg_namespace AS n ON n.oid=r.relnamespace
WHERE c.collection_name IN ('telemetry_tauri_counter','versions_tauri_counter')
ORDER BY c.collection_name,c.database_name`;

export async function dashboardMaterials(valid, secrets, reviewedZip) {
  const zip = await counterDashboardBundle();
  check(zip.equals(reviewedZip), "COUNTER_REVIEWED_ZIP_CHANGED");
  const spec = await buildSpec(valid, secrets);
  const base = spec.functions.find(
    (f) => f.name === "operations-dashboard-api",
  ).payload;
  const vars = Object.fromEntries(
    base.Environment.Variables.map((v) => [v.Key, v.Value]),
  );
  vars.DASHBOARD_PATH = metrics;
  vars.DASHBOARD_WEB_PATH = web;
  const apps = handler.parseDashboardApps(vars.DASHBOARD_APPS_JSON);
  const labels = JSON.parse(vars.DASHBOARD_APP_LABELS_JSON);
  check(
    equal(labels, { "tauri-counter": "小计数器" }) &&
      equal(apps, [
        {
          appId: "tauri-counter",
          collectionName: telemetry,
          versionCollection: versions,
          platforms: ["windows"],
          releaseStreams: valid.input.applications[0].release_streams,
        },
      ]) &&
      vars.CLOUDBASE_ENV_ID === spec.envId,
    "COUNTER_DASHBOARD_CONFIG_CHANGED",
  );
  const Environment = {
    Variables: Object.entries(vars)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([Key, Value]) => ({ Key, Value })),
  };
  const encoded = zip.toString("base64");
  const payload = {
    ...base,
    FunctionName: name,
    Environment,
    Code: { ZipFile: encoded },
    Description:
      DASHBOARD_LABEL_MARKER + hash([encoded, Environment]).slice(0, 40),
  };
  return {
    payload,
    apps,
    labels,
    vars,
    zipSha256: hash(zip),
    versionIndexes: spec.collections.find((c) => c.name === versions).indexes,
  };
}

export function checkDashboardStorage(
  target,
  instance,
  review,
  proof,
  catalog,
) {
  check(
    proof.env_id === target.envId &&
      proof.region === target.region &&
      proof.pg_instance === instance &&
      proof.logical_database === target.envId &&
      proof.collection === telemetry &&
      proof.observed_acl === "ADMINONLY" &&
      proof.physical_schema === "pgdoc_data",
    "COUNTER_STORAGE_RECEIPT_MISMATCH",
  );
  check(
    equal(catalog.Columns, [
      "logical_database",
      "collection_name",
      "physical_schema",
      "physical_table",
    ]) && catalog.Rows?.length === 2,
    "COUNTER_CATALOG_MISMATCH",
  );
  const storage = catalog.Rows.map((row, i) => {
    const [db, collection, schema, table] = JSON.parse(row);
    check(
      db === target.envId &&
        collection === [telemetry, versions][i] &&
        schema === "pgdoc_data" &&
        /^documents_[1-9]\d*$/.test(table),
      "COUNTER_CATALOG_MISMATCH",
    );
    return { name: collection, table: schema + "." + table, acl: "ADMINONLY" };
  });
  check(
    storage[0].table === "pgdoc_data." + proof.physical_table &&
      equal(storage, review.reviewedStorage),
    "COUNTER_CATALOG_MISMATCH",
  );
  return storage;
}

export function checkDashboardDependencies(
  target,
  telemetryFn,
  versionFn,
  versionPayload,
  vars,
) {
  const tv = [
    { Key: "ALLOWED_APP_IDS", Value: "tauri-counter" },
    { Key: "CLOUDBASE_ENV_ID", Value: target.envId },
    { Key: "TELEMETRY_COLLECTION", Value: telemetry },
    { Key: "TRACK_PATH", Value: "/apps/tauri-counter/v1/track" },
  ];
  check(
    telemetryFn?.FunctionName === telemetryName &&
      telemetryFn.Namespace === target.envId &&
      telemetryFn.Status === "Active" &&
      equal(
        telemetryFn.Environment?.Variables?.map(({ Key, Value }) => ({
          Key,
          Value,
        })).sort((a, b) => a.Key.localeCompare(b.Key)),
        tv,
      ),
    "COUNTER_TELEMETRY_DEPENDENCY_MISMATCH",
  );
  check(
    versionFn?.Role === versionPayload.Role &&
      matchesFunction(versionFn, { payload: versionPayload }) &&
      versionPayload.FunctionName === versionName &&
      versionPayload.EnvId === target.envId,
    "COUNTER_VERSION_DEPENDENCY_MISMATCH",
  );
  const remote = versionFn.Environment.Variables.find(
    (v) => v.Key === "DASHBOARD_RELEASE_TOKEN_SHA256",
  );
  check(
    remote?.Value ===
      hash(
        relay.releaseToken(vars.DASHBOARD_ACCESS_TOKEN_SHA256, target.envId),
      ),
    "COUNTER_DASHBOARD_RELEASE_BINDING_MISMATCH",
  );
}

export async function runDashboard(mode, options) {
  check(["plan", "apply", "verify"].includes(mode), "INVALID_COUNTER_MODE");
  const folder = dirname(resolve(options.file));
  check(
    [options.evidence, options.zip, options.storage].every(
      (f) => typeof f === "string" && dirname(resolve(f)) === folder,
    ),
    "COUNTER_RECEIPT_MISMATCH",
  );
  const input = await readPrivate(options.file),
    target = validateAccessInput(input);
  check(
    await matchesPrepaidEnvironment(target.envId, target.region),
    "COUNTER_PRIVATE_BINDING_REQUIRED",
  );
  const [review, proof, secrets, zip] = await Promise.all([
    readPrivate(options.evidence),
    readPrivate(options.storage),
    readPrivate(join(folder, "service-credentials.json")),
    readFile(await assertPrivate(options.zip)),
  ]);
  const valid = validatedConfig(input);
  const { payload, apps, labels, vars, zipSha256, versionIndexes } =
    await dashboardMaterials(valid, secrets, zip);
  const expected = hash(payload);
  check(
    review.operation === "tcb:CreateFunction" &&
      review.status === "review-only" &&
      review.envId === target.envId &&
      review.region === target.region &&
      review.config?.FunctionName === name &&
      review.releaseTarget === versionName &&
      review.plan === expected &&
      review.packageSha256 === zipSha256 &&
      equal(review.apps, apps) &&
      equal(review.labels, labels) &&
      review.web === web &&
      review.metrics === metrics,
    "COUNTER_DASHBOARD_REVIEW_MISMATCH",
  );
  if (mode !== "plan")
    check(options.expected === expected, "COUNTER_PLAN_CHANGED");
  const pg = {
    service: "tcb",
    action: "ExecutePGSql",
    payload: { EnvId: target.envId, Sql: dashboardCatalogSql },
  };
  const api = createPersonalApi(input, [pg]);
  const cost = await readEnvironmentCost(api, target, Date.now(), true);
  check(cost.package === "baas_personal", "COUNTER_DATABASE_TARGET_MISMATCH");
  const db = await probePostgreSQL(api, cost.environment, target);
  check(db.plugin === "ready", "COUNTER_DATABASE_TARGET_MISMATCH");
  const [catalog, t, v, tInfo, vInfo, version] = await Promise.all([
    api(pg.service, pg.action, pg.payload),
    getCounterFunction(api, target.envId, telemetryName),
    getCounterFunction(api, target.envId, versionName),
    inspectCollection(api, target, telemetry),
    inspectCollection(api, target, versions),
    counterMaterials(valid, secrets, await counterVersionBundle()),
  ]);
  const storage = checkDashboardStorage(
    target,
    cost.environment.PostgreSQL[0].InstanceName,
    review,
    proof,
    catalog,
  );
  check(
    tInfo?.acl === "ADMINONLY" &&
      vInfo?.acl === "ADMINONLY" &&
      versionIndexes.every((i) =>
        vInfo.indexes.some((j) => i.name === j.name && matchesIndex(j, i)),
      ),
    "COUNTER_COLLECTION_MISMATCH",
  );
  checkDashboardDependencies(target, t, v, version.payload, vars);
  const summary = {
    plan: expected,
    region: target.region,
    envId: target.envId,
    name,
    zipSha256,
    storage,
    apps,
    labels,
    web,
    metrics,
    releaseTarget: versionName,
    releaseBindingMatches: true,
    catalogRequestId: catalog.RequestId,
    versionRequestId: v.RequestId,
    telemetryRequestId: t.RequestId,
  };
  return reconcileCounterFunction({
    mode,
    confirmedPlan: options.expected,
    input,
    folder,
    api,
    functionLimit: cost.function_limit,
    payload,
    summary,
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  await counterCli(runDashboard, { storage: { type: "string" } });
