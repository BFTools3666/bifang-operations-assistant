import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  reconcileCounterFunction,
  counterCli,
  uuid,
} from "./counter-deploy.mjs";
import {
  assertPrivate,
  check,
  matchesPrepaidEnvironment,
  readPrivate,
  writePrivate,
} from "../../personal/private-files.mjs";
import {
  buildSpec,
  ROOT,
  sourceEntries,
  createServiceSecrets,
  hash,
  validateAccessInput,
  validateInput,
} from "../../personal/spec.mjs";
import {
  createPersonalApi,
  inspectCollection,
  matchesIndex,
  readEnvironmentCost,
} from "../../personal/cloud.mjs";
import { probePostgreSQL } from "../../personal/postgresql.mjs";
import { VERSION_RESOURCE_MARKER } from "../../personal/shared.mjs";
import repository from "../../functions/application-version-api/src/repository.js";

import { createSourceZip } from "../../deploy-operations-dashboard-code.mjs";

export const COUNTER_VERSION_PATH = "/apps/tauri-counter/version/v1";
export async function counterVersionBundle() {
  const files = await sourceEntries(
    "./cloudbase/functions/application-version-api",
    {},
    ROOT,
  );
  const handler = files.find((f) => f.name === "src/handler.js");
  const text = handler.body.toString("utf8");
  const old = 'const DEFAULT_BASE_PATH = "/tools/version-control/v1";';
  check(text.split(old).length === 2, "COUNTER_HANDLER_CHANGED");
  handler.body = Buffer.from(
    text.replace(
      old,
      "const DEFAULT_BASE_PATH = " + JSON.stringify(COUNTER_VERSION_PATH) + ";",
    ),
  );
  return createSourceZip(files);
}

const name = "tauri-counter-version-api";
const appId = "tauri-counter";
const version = "versions_tauri_counter",
  audit = "audit_tauri_counter";
const stream = {
  platform: "windows",
  architecture: "x64",
  channel: "stable",
  code: "tauri-counter-windows-x64-stable",
};
const mapping = [{ appId, versionCollection: version, auditCollection: audit }];
const columns = [
  "logical_database",
  "collection_name",
  "collection_id",
  "physical_schema",
  "physical_table",
];
export const catalogSql = `SELECT c.database_name AS logical_database, c.collection_name, c.collection_id::text AS collection_id,
  n.nspname AS physical_schema, r.relname AS physical_table
FROM pgdoc_catalog.collections AS c
LEFT JOIN pg_catalog.pg_class AS r ON r.relnamespace = 'pgdoc_data'::regnamespace
  AND r.relname = 'documents_' || c.collection_id::text AND r.relkind IN ('r','p')
LEFT JOIN pg_catalog.pg_namespace AS n ON n.oid = r.relnamespace
WHERE c.collection_name IN ('versions_tauri_counter','audit_tauri_counter')
ORDER BY c.collection_name, c.database_name`;
export function verifyCatalog(target, environment, database, proof, catalog) {
  check(
    target.region === "ap-shanghai" &&
      environment.EnvId === target.envId &&
      environment.Region === target.region &&
      environment.PackageId === "baas_personal" &&
      database.plugin === "ready",
    "COUNTER_DATABASE_TARGET_MISMATCH",
  );
  const instances = environment.PostgreSQL;
  check(
    instances?.length === 1 &&
      instances[0].Region === target.region &&
      proof.env_id === target.envId &&
      proof.region === target.region &&
      proof.collections?.length === 2,
    "COUNTER_RECEIPT_MISMATCH",
  );
  check(
    isDeepStrictEqual(catalog.Columns, columns) && catalog.Rows?.length === 2,
    "COUNTER_CATALOG_MISMATCH",
  );
  const rows = catalog.Rows.map((x) => JSON.parse(x));
  return [audit, version].map((collection, i) => {
    const receipts = proof.collections.filter(
      (c) => c.collection === collection,
    );
    check(receipts.length === 1, "COUNTER_RECEIPT_MISMATCH");
    const c = receipts[0];
    check(
      c.pg_instance === instances[0].InstanceName &&
        c.logical_database === target.envId &&
        c.acl === "ADMINONLY" &&
        /^[1-9]\d*$/.test(c.collection_id) &&
        c.physical_schema === "pgdoc_data" &&
        c.physical_table === "documents_" + c.collection_id &&
        uuid(c.catalog_request_id) &&
        uuid(c.acl_request_id),
      "COUNTER_RECEIPT_MISMATCH",
    );
    check(
      isDeepStrictEqual(rows[i], [
        target.envId,
        collection,
        c.collection_id,
        "pgdoc_data",
        c.physical_table,
      ]),
      "COUNTER_CATALOG_MISMATCH",
    );
    return {
      collection,
      physical_table: "pgdoc_data." + c.physical_table,
      acl: c.acl,
    };
  });
}

export function validatedConfig(input) {
  validateAccessInput(input);
  return validateInput({
    ...input,
    resource_scope: "both",
    resources: {
      telemetry: "created",
      update: "missing",
      dashboard: "missing",
    },
    applications: [
      { app_id: appId, display_name: "小计数器", release_streams: [stream] },
    ],
  });
}

export async function counterMaterials(validated, secrets, reviewedZip) {
  const zip = await counterVersionBundle();
  check(zip.equals(reviewedZip), "COUNTER_REVIEWED_ZIP_CHANGED");
  const spec = await buildSpec(validated, secrets);
  const p = spec.functions.find(
    (f) => f.name === "application-version-api",
  ).payload;
  const vars = Object.fromEntries(
    p.Environment.Variables.map((v) => [v.Key, v.Value]),
  );
  check(
    isDeepStrictEqual(Object.keys(vars).sort(), [
      "APPLICATION_VERSION_API_PATH",
      "APPLICATION_VERSION_APPS_JSON",
      "APPLICATION_VERSION_CREDENTIALS_B64",
      "CLOUDBASE_ENV_ID",
      "DASHBOARD_RELEASE_TOKEN_SHA256",
    ]) &&
      vars.CLOUDBASE_ENV_ID === spec.envId &&
      isDeepStrictEqual(
        repository.parseApplicationResources(
          vars.APPLICATION_VERSION_APPS_JSON,
        ),
        mapping,
      ),
    "COUNTER_FUNCTION_BINDING_MISMATCH",
  );
  vars.APPLICATION_VERSION_API_PATH = COUNTER_VERSION_PATH;
  const Environment = {
    Variables: Object.entries(vars).map(([Key, Value]) => ({ Key, Value })),
  };
  const encoded = zip.toString("base64");
  const payload = {
    ...p,
    FunctionName: name,
    Environment,
    Code: { ZipFile: encoded },
    Description:
      VERSION_RESOURCE_MARKER + hash([encoded, Environment]).slice(0, 40),
  };
  return { payload, zipSha256: hash(zip), collections: spec.collections };
}

async function loadSecrets(file, valid, canPrepare) {
  try {
    return await readPrivate(file);
  } catch (e) {
    if (e.code !== "ENOENT" || !canPrepare) throw e;
  }
  try {
    await writePrivate(file, createServiceSecrets(valid));
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  return readPrivate(file);
}

export async function runCounter(mode, options) {
  check(["plan", "apply", "verify"].includes(mode), "INVALID_COUNTER_MODE");
  const folder = dirname(resolve(options.file));
  check(
    [options.zip, options.evidence].every(
      (f) => dirname(resolve(f)) === folder,
    ),
    "COUNTER_RECEIPT_MISMATCH",
  );
  const input = await readPrivate(options.file),
    target = validateAccessInput(input);
  check(
    await matchesPrepaidEnvironment(target.envId, target.region),
    "COUNTER_PRIVATE_BINDING_REQUIRED",
  );
  const proof = await readPrivate(options.evidence);
  const zip = await readFile(await assertPrivate(options.zip));
  const valid = validatedConfig(input),
    secrets = await loadSecrets(
      join(folder, "service-credentials.json"),
      valid,
      mode === "plan",
    );
  const { payload, zipSha256, collections } = await counterMaterials(
    valid,
    secrets,
    zip,
  );
  const pg = {
    service: "tcb",
    action: "ExecutePGSql",
    payload: { EnvId: target.envId, Sql: catalogSql },
  };
  const api = createPersonalApi(input, [pg]);
  const cost = await readEnvironmentCost(api, target, Date.now(), true);
  const db = await probePostgreSQL(api, cost.environment, target);
  const catalog = await api(pg.service, pg.action, pg.payload);
  const storage = verifyCatalog(target, cost.environment, db, proof, catalog);
  for (const item of storage) {
    const info = await inspectCollection(api, target, item.collection);
    const indexes = collections.find(
      (c) => c.name === item.collection,
    )?.indexes;
    check(
      info?.acl === "ADMINONLY" &&
        indexes?.length &&
        indexes.every((i) =>
          info.indexes.some((j) => j.name === i.name && matchesIndex(j, i)),
        ),
      "COUNTER_COLLECTION_MISMATCH",
    );
  }
  const expected = hash([target, payload, storage]);
  const summary = {
    plan: expected,
    region: target.region,
    envId: target.envId,
    name,
    zipSha256,
    storage,
    path: COUNTER_VERSION_PATH,
    code: stream.code,
    catalogRequestId: catalog.RequestId,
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
) {
  await counterCli(runCounter);
}
