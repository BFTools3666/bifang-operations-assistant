import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { counterClientEvidence } from "../cloudbase/personal/counter-client-evidence.mjs";
import { prepareConfirmation } from "../cloudbase/personal/client-confirmation.mjs";
import { projectVersion } from "../cloudbase/personal/onboarding-evidence.mjs";
import { COUNTER_VERSION_PATH } from "../cloudbase/personal/spec.mjs";

function fixture() {
  const envId = "counter-test";
  const cloud = { env_id: envId, region: "ap-shanghai", http_origin: "" };
  const origin = "https://counter-test-123.ap-shanghai.app.tcloudbase.com";
  const appId = "tauri-counter",
    label = "小计数器",
    stream = {
      platform: "windows",
      architecture: "x64",
      channel: "stable",
      code: "tauri-counter-windows-x64-stable",
    };
  const track = "/apps/tauri-counter/v1/track",
    web = "/apps/tauri-counter/dashboard",
    metrics = "/apps/tauri-counter/admin/v1/metrics";
  const names = [
    "telemetry-tauri-counter",
    "tauri-counter-version-api",
    "tauri-counter-dashboard",
  ];
  const functionsChecked = names.map((name, i) => ({
    name,
    id: "lam-test" + i,
    state: "Active",
    requestId: randomUUID(),
  }));
  const routes = [track, COUNTER_VERSION_PATH, web, metrics].map((path, i) => ({
    path,
    originalSixMatch: true,
    readRequestIds: [randomUUID()],
    functionsChecked,
    actual: {
      Path: path,
      UpstreamResourceType: "SCF",
      UpstreamResourceName: names[Math.min(i, 2)],
      Enable: true,
      EnableAuth: false,
      EnablePathTransmission: true,
    },
  }));
  const receipt = {
    status: "four-routes-control-plane-verified",
    envId,
    region: cloud.region,
    origin,
    baselineMatches: true,
    baselineCount: 6,
    finalCount: 10,
    finalReadRequestIds: [randomUUID()],
    routes,
  };
  const verified = (i) => ({
    functionId: functionsChecked[i].id,
    name: names[i],
    namespace: envId,
    status: "Active",
    allVariableValuesMatch: true,
    requestId: randomUUID(),
  });
  const table = (n) => "pgdoc_data.documents_" + n;
  const version = {
    envId,
    region: cloud.region,
    name: names[1],
    verified: verified(1),
    code: stream.code,
    path: COUNTER_VERSION_PATH,
    catalogRequestId: randomUUID(),
    storage: ["versions_tauri_counter", "audit_tauri_counter"].map(
      (collection, i) => ({
        collection,
        physical_table: table(i + 2),
        acl: "ADMINONLY",
      }),
    ),
  };
  const dashboard = {
    envId,
    region: cloud.region,
    name: names[2],
    verified: verified(2),
    catalogRequestId: randomUUID(),
    web,
    metrics,
    releaseTarget: names[1],
    releaseBindingMatches: true,
    apps: [
      {
        appId,
        collectionName: "telemetry_tauri_counter",
        versionCollection: "versions_tauri_counter",
        platforms: ["windows"],
        releaseStreams: [stream],
      },
    ],
    labels: { [appId]: label },
    storage: ["telemetry_tauri_counter", "versions_tauri_counter"].map(
      (name, i) => ({ name, table: table(i + 1), acl: "ADMINONLY" }),
    ),
  };
  const telemetry = {
    region: cloud.region,
    config: {
      FunctionId: functionsChecked[0].id,
      FunctionName: names[0],
      Namespace: envId,
      Status: "Active",
    },
    verified: true,
    getRequestId: randomUUID(),
    variables: Object.entries({
      ALLOWED_APP_IDS: appId,
      CLOUDBASE_ENV_ID: envId,
      TELEMETRY_COLLECTION: "telemetry_tauri_counter",
      TRACK_PATH: track,
    }).map(([Key, Value]) => ({ Key, Value })),
  };
  return { cloud, receipt, proofs: [telemetry, version, dashboard] };
}
test("counter preview binds both requests to the verified gateway and Windows stream", () => {
  const { cloud, receipt, proofs } = fixture();
  const state = counterClientEvidence(cloud, receipt, proofs);
  const services = { update: true, telemetry: true },
    credentialsFile = "fixture-private-file";
  const context = { ...state, services, credentialsFile };
  const app = state.app.app_id,
    code = state.app.release_streams[0].code;
  const input = {
    schema_version: 1,
    purpose: "personal-client-integration-confirmation",
    services,
    app: { app_id: app, display_name: state.app.display_name },
    targets: [
      {
        platform: "windows",
        arch: "x64",
        channel: "stable",
        app_version: "0.1.0",
        update_code: code,
        runtime_credential_id: "test-runtime",
      },
    ],
    update: {
      protocol: "application-version-api-v1",
      base_url: state.origin + state.updatePath,
      credentials_file: credentialsFile,
      credentials: [],
    },
    telemetry: {
      protocol: "daily-active-v2",
      url: state.origin + receipt.routes[0].path,
    },
  };
  const keys = [
    {
      app_id: app,
      credential_id: "test-runtime",
      role: "runtime",
      codes: [code],
      app_key: "fixture-key",
      app_secret: "fixture-secret",
    },
  ];
  const preview = () => prepareConfirmation(input, keys, undefined, context);
  const result = preview();
  assert.equal(result.cloud_requests, 0);
  assert.deepEqual(
    result.requests.map((r) => [r.method, r.url]),
    [
      [
        "GET",
        state.origin + COUNTER_VERSION_PATH + "/versions/" + code + "/0.1.0",
      ],
      ["POST", input.telemetry.url],
    ],
  );
  assert.equal(prepareConfirmation(input, keys).status, "needs-input");
  for (const [object, key, replacement] of [
    [input.update, "base_url", state.origin + "/tools/version-control/v1"],
    [
      input.update,
      "base_url",
      "https://elsewhere.invalid" + COUNTER_VERSION_PATH,
    ],
    [
      input.telemetry,
      "url",
      "https://elsewhere.invalid" + receipt.routes[0].path,
    ],
    [input.targets[0], "update_code", "wrong-code"],
    [input.update, "credentials_file", "different-file"],
  ]) {
    const original = object[key];
    object[key] = replacement;
    assert.equal(preview().status, "needs-input");
    object[key] = original;
  }
});
test("counter receipts reject missing or mismatched functions, paths, storage and gateway evidence", () => {
  for (const change of [
    (f) => f.proofs.pop(),
    (f) => f.receipt.routes.pop(),
    (f) =>
      (f.receipt.routes[1].actual.UpstreamResourceName =
        "application-version-api"),
    (f) => (f.receipt.routes[1].actual.EnablePathTransmission = false),
    (f) => (f.receipt.routes[0].functionsChecked[1].id = "lam-other"),
    (f) => (f.proofs[1].verified.namespace = "another"),
    (f) => (f.proofs[1].verified.allVariableValuesMatch = false),
    (f) => (f.proofs[2].releaseTarget = "application-version-api"),
    (f) => (f.proofs[2].apps[0].releaseStreams[0].code = "wrong-code"),
    (f) => (f.proofs[2].storage[1].table = "pgdoc_data.documents_9"),
    (f) => (f.receipt.baselineMatches = false),
    (f) =>
      (f.receipt.origin = "https://wrong-123.ap-shanghai.app.tcloudbase.com"),
  ]) {
    const f = fixture();
    change(f);
    assert.throws(
      () => counterClientEvidence(f.cloud, f.receipt, f.proofs),
      /COUNTER_CLIENT_EVIDENCE_MISMATCH/,
    );
  }
});
test("root Tauri config applies platform overrides, leaving nested projects authoritative", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "counter-manifest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const save = (dir, name, version) =>
    writeFile(join(dir, name), JSON.stringify({ version }));
  await save(root, "package.json", "9.9.9");
  await save(root, "tauri.conf.json", "0.1.0");
  assert.equal(await projectVersion(root, "windows"), "0.1.0");
  await save(root, "tauri.windows.conf.json", "0.1.1");
  assert.equal(await projectVersion(root, "windows"), "0.1.1");
  await mkdir(join(root, "src-tauri"));
  await save(join(root, "src-tauri"), "tauri.conf.json", "0.2.0");
  assert.equal(await projectVersion(root, "windows"), "0.2.0");
});
