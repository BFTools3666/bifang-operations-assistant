import { createHash, randomBytes } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  createCloudBaseConfig,
  validateRegistry,
  canonicalizeReleaseStreams,
} from "../generate-cloudbaserc.mjs";
import { validateAppLabelCoverage } from "../app-labels.mjs";
import { createSourceZip } from "../deploy-operations-dashboard-code.mjs";
import { check, noLinks } from "./private-files.mjs";
import {
  DASHBOARD_LABEL_MARKER,
  VERSION_RESOURCE_MARKER,
  extendShared,
} from "./shared.mjs";

const require = createRequire(import.meta.url);
const {
  releaseToken,
} = require("../functions/operations-dashboard/src/release-service.js");
const {
  parseCredentials,
} = require("../functions/application-version-api/src/auth.js");
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const hash = (v) =>
  createHash("sha256")
    .update(typeof v === "string" || Buffer.isBuffer(v) ? v : JSON.stringify(v))
    .digest("hex");
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function keys(v, names) {
  check(
    plain(v) && same(Object.keys(v).sort(), [...names].sort()),
    "INVALID_INPUT_FIELDS",
  );
}
// Gate one validates only the environment and CAM credentials, before app/resource input.
export function validateAccessInput(value, now = Date.now()) {
  try {
    check(
      value?.schema_version === 1 &&
        value.purpose === "personal-cloudbase-resource-creation" &&
        value.acknowledge_zero_cost_only === true,
      "INVALID_INPUT",
    );
    keys(value.cloudbase, ["env_id", "region", "database_type", "http_origin"]);
    const c = value.cloudbase;
    const fields = [];
    if (
      typeof c.env_id !== "string" ||
      !/^[a-z0-9][a-z0-9-]{0,127}$/.test(c.env_id)
    )
      fields.push("cloudbase.env_id");
    if (!["ap-shanghai", "ap-beijing", "ap-guangzhou"].includes(c.region))
      fields.push("cloudbase.region");
    check(["", "postgresql"].includes(c.database_type), "POSTGRESQL_REQUIRED");
    check(typeof c.http_origin === "string", "INVALID_ORIGIN");
    if (c.http_origin) {
      const u = new URL(c.http_origin);
      check(
        u.protocol === "https:" &&
          !u.username &&
          !u.password &&
          !u.port &&
          u.pathname === "/" &&
          !u.search &&
          !u.hash &&
          u.hostname.endsWith(".app.tcloudbase.com"),
        "INVALID_ORIGIN",
      );
    }
    keys(value.credentials, [
      "mode",
      "SecretId",
      "SecretKey",
      "Token",
      "expires_at",
    ]);
    const cr = value.credentials;
    check(cr.mode === "api-key", "API_KEY_MODE_REQUIRED");
    for (const key of ["SecretId", "SecretKey"]) {
      const v = cr[key];
      if (
        typeof v !== "string" ||
        !v.length ||
        v.length > 8192 ||
        /[\s\u0000-\u001f\u007f]/u.test(v)
      )
        fields.push("credentials." + key);
    }
    if (fields.length)
      throw Object.assign(
        new Error(
          fields[0].startsWith("cloudbase.")
            ? "INVALID_ENVIRONMENT"
            : "MISSING_DEPLOYMENT_CREDENTIALS",
        ),
        { fields },
      );
    check(
      typeof cr.Token === "string" &&
        cr.Token.length <= 8192 &&
        !/[\u0000-\u001f\u007f]/u.test(cr.Token),
      "INVALID_SESSION_TOKEN",
    );
    check(typeof cr.expires_at === "string", "INVALID_EXPIRY");
    if (cr.Token)
      check(
        /Z$/.test(cr.expires_at) && Date.parse(cr.expires_at) > now + 60000,
        "TEMPORARY_CREDENTIAL_EXPIRED",
      );
    else check(cr.expires_at === "", "SESSION_TOKEN_REQUIRED");
    return { envId: c.env_id, region: c.region };
  } catch (error) {
    if (/^[A-Z_]+$/.test(error.message)) throw error;
    throw new Error("INVALID_INPUT");
  }
}
// Older intakes did not store an explicit service selection.
export function scopedResources(data) {
  if (!Object.hasOwn(data, "resource_scope") || data.resource_scope === "both")
    return data.resources;
  check(
    ["update", "telemetry"].includes(data.resource_scope),
    "RESOURCE_SCOPE_REQUIRED",
  );
  return Object.fromEntries(
    Object.entries(data.resources).filter(([service]) =>
      data.resource_scope === "update"
        ? service === "update"
        : service !== "update",
    ),
  );
}
export const resourceBinding = (data) =>
  hash([data.cloudbase, data.applications, scopedResources(data)]);

export function validateInput(value, now = Date.now()) {
  try {
    keys(value, [
      "schema_version",
      "purpose",
      "cloudbase",
      "credentials",
      "resources",
      ...(Object.hasOwn(value, "resource_scope") ? ["resource_scope"] : []),
      "applications",
      "existing_resource_overrides",
      "existing_service_credentials_file",
      "acknowledge_zero_cost_only",
    ]);
    check(
      value.schema_version === 1 &&
        value.purpose === "personal-cloudbase-resource-creation" &&
        value.acknowledge_zero_cost_only === true,
      "INVALID_INPUT",
    );
    keys(value.resources, ["telemetry", "update", "dashboard"]);
    check(
      Object.values(value.resources).every((v) =>
        ["created", "missing", "unknown", "extend"].includes(v),
      ),
      "INVALID_RESOURCE_STATE",
    );
    const resources = scopedResources(value);
    if (Object.values(resources).every((v) => v === "created"))
      return { skipped: true };
    check(
      !Object.values(resources).includes("unknown"),
      "RESOURCE_STATE_UNKNOWN",
    );
    validateAccessInput(value, now);
    check(
      resources.telemetry !== "extend" &&
        (resources.update === "extend") === (resources.dashboard === "extend"),
      "SHARED_MODE_REQUIRES_BOTH_SERVICES",
    );
    check(
      Array.isArray(value.existing_resource_overrides) &&
        value.existing_resource_overrides.length === 0 &&
        value.existing_service_credentials_file === "",
      "CUSTOM_RESOURCE_ADAPTER_REQUIRED",
    );
    check(
      Array.isArray(value.applications) &&
        value.applications.length > 0 &&
        value.applications.length <= 10,
      "INVALID_APPLICATIONS",
    );
    const registry = {
      schema_version: 3,
      apps: value.applications.map((app) => {
        keys(app, ["app_id", "display_name", "release_streams"]);
        return {
          app_id: app.app_id,
          release_streams: canonicalizeReleaseStreams(app.release_streams),
        };
      }),
    };
    const apps = validateRegistry(registry);
    validateAppLabelCoverage(
      registry,
      Object.fromEntries(
        value.applications.map((a) => [a.app_id, a.display_name]),
      ),
    );
    if (["missing", "extend"].includes(resources.update))
      check(
        apps.every((a) => a.releaseStreams.length > 0),
        "UPDATE_STREAM_REQUIRED",
      );
    return { skipped: false, input: value, registry, apps, resources };
  } catch (e) {
    if (/^[A-Z_]+$/.test(e.message)) throw e;
    throw new Error("INVALID_INPUT");
  }
}
export function createServiceSecrets(validated) {
  const token = () => randomBytes(32).toString("base64url");
  const { resources, apps } = validated;
  const credentials = [];
  if (["missing", "extend"].includes(resources.update))
    for (const app of apps) {
      for (const stream of app.releaseStreams)
        credentials.push({
          credential_id:
            "runtime-" + hash([app.appId, stream.code]).slice(0, 24),
          app_id: app.appId,
          codes: [stream.code],
          role: "runtime",
          app_key: token(),
          app_secret: token(),
        });
      for (const role of ["managementRead", "managementWrite"])
        credentials.push({
          credential_id:
            (role === "managementRead" ? "read-" : "write-") +
            hash(app.appId).slice(0, 24),
          app_id: app.appId,
          codes: app.releaseStreams.map((s) => s.code),
          role,
          app_key: token(),
          app_secret: token(),
        });
    }
  return {
    schema_version: 1,
    binding: secretBinding(validated),
    dashboard:
      resources.dashboard === "missing"
        ? { CLOUDBASE_METRICS_TOKEN: token(), DASHBOARD_ACCESS_TOKEN: token() }
        : {},
    version_credentials: credentials,
  };
}
function secretBinding(v) {
  return hash([
    v.input.cloudbase.env_id,
    v.input.cloudbase.region,
    v.registry,
    v.resources,
  ]);
}
function credentialConfig(v, secrets) {
  check(
    secrets.schema_version === 1 && secrets.binding === secretBinding(v),
    "SERVICE_SECRETS_TARGET_MISMATCH",
  );
  const expected = ["missing", "extend"].includes(v.resources.update)
    ? v.apps.flatMap((a) => [
        ...a.releaseStreams.map((s) => [a.appId, [s.code], "runtime"]),
        [a.appId, a.releaseStreams.map((s) => s.code), "managementRead"],
        [a.appId, a.releaseStreams.map((s) => s.code), "managementWrite"],
      ])
    : [];
  check(
    Array.isArray(secrets.version_credentials) &&
      secrets.version_credentials.length === expected.length,
    "INVALID_SERVICE_SECRETS",
  );
  const masks = { runtime: 1, managementRead: 2, managementWrite: 4 };
  const appIds = v.apps.map((a) => a.appId),
    codes = v.apps.flatMap((a) => a.releaseStreams.map((s) => s.code));
  const items = secrets.version_credentials.map((c, i) => {
    check(
      same([c.app_id, c.codes, c.role], expected[i]) &&
        [c.app_key, c.app_secret].every(
          (t) => typeof t === "string" && /^[A-Za-z0-9_-]{43}$/.test(t),
        ),
      "INVALID_SERVICE_SECRETS",
    );
    const digest = (s) => createHash("sha256").update(s).digest("base64");
    return [
      c.credential_id,
      appIds.indexOf(c.app_id),
      c.codes.map((s) => codes.indexOf(s)),
      digest(c.app_key),
      [digest(c.app_secret)],
      masks[c.role],
    ];
  });
  const result = Buffer.from(
    JSON.stringify({
      schema_version: 2,
      app_ids: appIds,
      codes,
      credentials: items,
    }),
  ).toString("base64");
  if (items.length)
    check(parseCredentials(result, appIds) !== null, "INVALID_SERVICE_SECRETS");
  return result;
}
// Only maintained runtime files may enter deployable ZIPs. Never recursively
// package a source directory that may contain stale modules or local caches.
const FUNCTION_FILES = {
  telemetry: [
    "src/burst-guard.js",
    "src/handler.js",
    "src/validation.js",
    "src/writer.js",
  ],
  "application-version-api": [
    "src/auth.js",
    "src/dashboard-releases.js",
    "src/errors.js",
    "src/handler.js",
    "src/memory-repository.js",
    "src/rate-limit.js",
    "src/release-form.js",
    "src/repository.js",
    "src/validation.js",
    "src/version.js",
  ],
  "operations-dashboard": [
    "src/aggregate.js",
    "src/app-labels.js",
    "src/app-labels.json",
    "src/diagnostics.js",
    "src/handler.js",
    "src/reader.js",
    "src/release-service.js",
    "src/validation.js",
    "src/version-reader.js",
    "src/web.js",
    "public/app.js",
    "public/index.html",
    "public/releases.html",
    "public/releases.js",
    "public/styles.css",
  ],
};
async function sourceEntries(dir, labels, root) {
  const files =
    FUNCTION_FILES[
      dir.replace(/^\.\//, "").replace("cloudbase/functions/", "")
    ];
  check(Array.isArray(files), "INVALID_SOURCE");
  const entries = [];
  for (const relative of ["index.js", "package.json", ...files]) {
    const full = join(root, dir, relative);
    await noLinks(full);
    const s = await lstat(full);
    check(s.isFile() && s.size < 1000000, "INVALID_SOURCE");
    let body = await readFile(full);
    if (relative === "src/app-labels.json")
      body = Buffer.from(JSON.stringify(labels));
    entries.push({ name: relative, body });
  }
  return entries;
}
export async function sourceBundle(dir, labels, root = ROOT) {
  return createSourceZip(await sourceEntries(dir, labels, root));
}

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
export async function buildSpec(
  v,
  secrets,
  root = ROOT,
  sharedSnapshot = null,
) {
  const c = v.input.cloudbase,
    selected = v.resources;
  const b64 = credentialConfig(v, secrets);
  const shared =
    selected.update === "extend" ? extendShared(v, sharedSnapshot, b64) : [];
  // A telemetry-only dashboard must not query version collections for streams
  // recorded as project facts but outside the approved deployment scope.
  const config = createCloudBaseConfig(
    v.input.resource_scope === "telemetry"
      ? {
          ...v.registry,
          apps: v.registry.apps.map((app) => ({ ...app, release_streams: [] })),
        }
      : v.registry,
    { includeAds: false },
  );
  const labels = Object.fromEntries(
    v.input.applications.map((a) => [a.app_id, a.display_name]),
  );
  const functions = [];
  for (const fn of config.functions) {
    const kind = fn.name.startsWith("telemetry-")
      ? "telemetry"
      : fn.name === "application-version-api"
        ? "update"
        : "dashboard";
    if (selected[kind] !== "missing") continue;
    const variables = { ...fn.envVariables, CLOUDBASE_ENV_ID: c.env_id };
    if (kind === "update") variables.APPLICATION_VERSION_CREDENTIALS_B64 = b64;
    if (kind === "update" && secrets.dashboard?.DASHBOARD_ACCESS_TOKEN) {
      variables.DASHBOARD_RELEASE_TOKEN_SHA256 = hash(
        releaseToken(hash(secrets.dashboard.DASHBOARD_ACCESS_TOKEN), c.env_id),
      );
    }
    if (kind === "dashboard") {
      const d = secrets.dashboard;
      check(
        d &&
          [d.CLOUDBASE_METRICS_TOKEN, d.DASHBOARD_ACCESS_TOKEN].every(
            (t) => typeof t === "string" && /^[A-Za-z0-9_-]{43}$/.test(t),
          ) &&
          d.CLOUDBASE_METRICS_TOKEN !== d.DASHBOARD_ACCESS_TOKEN,
        "INVALID_SERVICE_SECRETS",
      );
      variables.DASHBOARD_TOKEN_SHA256 = hash(d.CLOUDBASE_METRICS_TOKEN);
      variables.DASHBOARD_ACCESS_TOKEN_SHA256 = hash(d.DASHBOARD_ACCESS_TOKEN);
      variables.DASHBOARD_APP_LABELS_JSON = JSON.stringify(labels);
    }
    check(
      Object.entries(variables).reduce(
        (n, [k, val]) => n + Buffer.byteLength(k) + Buffer.byteLength(val),
        0,
      ) <= 3840,
      "FUNCTION_ENVIRONMENT_TOO_LARGE",
    );
    const zip = await sourceBundle(fn.dir, labels, root);
    const payload = {
      EnvId: c.env_id,
      FunctionName: fn.name,
      Type: "Event",
      Runtime: fn.runtime,
      Handler: fn.handler,
      Timeout: 3,
      MemorySize: 256,
      InstallDependency: "TRUE",
      Role: "TCB_QcsRole",
      CodeSource: "ZipFile",
      Environment: {
        Variables: Object.entries(variables)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([Key, Value]) => ({ Key, Value })),
      },
      Code: { ZipFile: zip.toString("base64") },
    };
    const descriptionPrefix = {
      dashboard: DASHBOARD_LABEL_MARKER,
      update: VERSION_RESOURCE_MARKER,
      telemetry: "personal-onboarding:",
    };
    payload.Description =
      descriptionPrefix[kind] +
      hash([zip.toString("base64"), payload.Environment]).slice(0, 40);
    functions.push({ name: fn.name, payload });
  }
  const collections = [];
  const index = (name, key, extra = {}) => ({ name, key, ...extra });
  for (const app of v.apps) {
    const suffix = app.appId.replaceAll("-", "_");
    if (selected.telemetry === "missing")
      collections.push({
        name: "telemetry_" + suffix,
        indexes: [],
      });
    if (["missing", "extend"].includes(selected.update))
      collections.push(
        {
          name: "versions_" + suffix,
          indexes: [
            index("versions_created", {
              doc_type: 1,
              code: 1,
              created_at: -1,
              _id: -1,
            }),
            index("versions_order", {
              doc_type: 1,
              code: 1,
              version_sort_key: -1,
              updated_at: -1,
              _id: -1,
            }),
          ],
        },
        {
          name: "audit_" + suffix,
          indexes: [index("audit_time", { occurred_at: -1 })],
        },
      );
  }
  const routes = config.gateway.routes
    .filter((r) =>
      [...functions, ...shared].some((f) => r.target === "function:" + f.name),
    )
    .map((r) => ({
      Path: r.path,
      UpstreamResourceType: "SCF",
      UpstreamResourceName: r.target.slice(9),
      Enable: true,
      EnableAuth: false,
      EnablePathTransmission: true,
    }));
  return {
    envId: c.env_id,
    region: c.region,
    databaseType: "postgresql",
    origin: c.http_origin,
    dashboardLabels: labels,
    functions,
    shared,
    collections,
    routes,
    unselected: Object.keys(v.input.resources).filter(
      (key) => !Object.hasOwn(selected, key),
    ),
    skipped: Object.entries(selected)
      .filter(([, s]) => s === "created")
      .map(([k]) => k),
  };
}
