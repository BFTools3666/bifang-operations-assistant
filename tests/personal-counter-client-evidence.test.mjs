import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  counterClientEvidence,
  verifiedCounterHandoff,
} from "../cloudbase/applications/tauri-counter/counter-client-evidence.mjs";
import { prepareConfirmation } from "../cloudbase/personal/client-confirmation.mjs";
import { functionReceiptEvidence } from "../cloudbase/applications/tauri-counter/gateway-receipts.mjs";
import {
  projectVersion,
  loadResources,
  verifiedHandoffPath,
} from "../cloudbase/personal/onboarding-evidence.mjs";
import { bindPrepaidEnvironment } from "../cloudbase/personal/private-files.mjs";
import { COUNTER_VERSION_PATH } from "../cloudbase/applications/tauri-counter/counter-version.mjs";

function fixture({
  appId = "tauri-counter",
  label = "小计数器",
  platform = "windows",
  architecture = "x64",
  updatePath = COUNTER_VERSION_PATH,
  names = [
    "telemetry-tauri-counter",
    "tauri-counter-version-api",
    "tauri-counter-dashboard",
  ],
} = {}) {
  const envId = "fixture-env";
  const cloud = { env_id: envId, region: "ap-shanghai", http_origin: "" };
  const origin = "https://fixture-env-123.ap-shanghai.app.tcloudbase.com";
  const stream = {
    platform,
    architecture,
    channel: "stable",
    code: [appId, platform, architecture, "stable"].join("-"),
  };
  const prefix = "/apps/" + appId;
  const track = prefix + "/v1/track",
    web = prefix + "/dashboard",
    metrics = prefix + "/admin/v1/metrics";
  const suffix = appId.replaceAll("-", "_"),
    telemetryCollection = "telemetry_" + suffix,
    versionCollection = "versions_" + suffix,
    auditCollection = "audit_" + suffix;
  const functionsChecked = names.map((name, i) => ({
    name,
    id: "lam-test" + i,
    state: "Active",
    requestId: randomUUID(),
  }));
  const routes = [track, updatePath, web, metrics].map((path, i) => ({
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
    path: updatePath,
    catalogRequestId: randomUUID(),
    storage: [versionCollection, auditCollection].map((collection, i) => ({
      collection,
      physical_table: table(i + 2),
      acl: "ADMINONLY",
    })),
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
        collectionName: telemetryCollection,
        versionCollection: versionCollection,
        platforms: [platform],
        releaseStreams: [stream],
      },
    ],
    labels: { [appId]: label },
    storage: [telemetryCollection, versionCollection].map((name, i) => ({
      name,
      table: table(i + 1),
      acl: "ADMINONLY",
    })),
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
      TELEMETRY_COLLECTION: telemetryCollection,
      TRACK_PATH: track,
    }).map(([Key, Value]) => ({ Key, Value })),
  };
  return { cloud, receipt, proofs: [telemetry, version, dashboard] };
}
test("receipt-driven integration uses the selected app, platform and verified function routes", () => {
  const appId = "example-app",
    label = "测试应用",
    path = "/releases/client/v2";
  const { cloud, receipt, proofs } = fixture({
    appId,
    label,
    platform: "linux",
    architecture: "arm64",
    updatePath: path,
    names: ["custom-track", "custom-version", "custom-dashboard"],
  });
  const stream = proofs[2].apps[0].releaseStreams[0];
  const app = { app_id: appId, display_name: label, release_streams: [stream] };
  const inspect = () =>
    functionReceiptEvidence(cloud, receipt, proofs, appId, app);
  assert.deepEqual(inspect().app, app);
  assert.equal(inspect().updatePath, path);
  assertPreview(inspect(), receipt.routes[0].path);
  assert.throws(
    () => functionReceiptEvidence(cloud, receipt, proofs, "different-app"),
    /FUNCTION_RECEIPT_MISMATCH/,
  );
  assert.throws(
    () =>
      functionReceiptEvidence(cloud, receipt, proofs, appId, {
        ...app,
        display_name: "不同名称",
      }),
    /FUNCTION_RECEIPT_MISMATCH/,
  );
  proofs[1].path = "//other.invalid";
  assert.throws(inspect, /FUNCTION_RECEIPT_MISMATCH/);
});
test("counter preview binds both requests to the verified gateway and Windows stream", () => {
  const { cloud, receipt, proofs } = fixture();
  assertPreview(
    counterClientEvidence(cloud, receipt, proofs),
    receipt.routes[0].path,
  );
});
test("a converted private handoff keeps the original pinned source usable and rejects changed proofs", async (t) => {
  const { cloud, receipt, proofs } = fixture();
  const root = await mkdtemp(join(tmpdir(), "handoff-profile-"));
  const key = process.platform === "win32" ? "LOCALAPPDATA" : "HOME";
  const previous = process.env[key];
  process.env[key] = root;
  t.after(async () => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    await rm(root, { recursive: true, force: true });
  });
  const input = { cloudbase: cloud, applications: [] };
  const bundle = verifiedCounterHandoff(input, receipt, proofs);
  const source = {
    app: "tauri-counter",
    services: { update: true, telemetry: true },
    resource: join(root, "input.json"),
    receipt: join(root, "gateway.json"),
    supplement: proofs.map((_, i) => join(root, i + ".json")),
    counterEvidence: bundle.source_digest,
  };
  const records = new Map([
    [source.resource, input],
    [source.receipt, receipt],
    ...source.supplement.map((f, i) => [f, proofs[i]]),
  ]);
  const load = () =>
    loadResources(source, async (f) => {
      if (!records.has(f))
        throw Object.assign(new Error("fixture file missing"), {
          code: "ENOENT",
        });
      return records.get(f);
    });
  await assert.rejects(load, /STANDARD_RESOURCE_RECEIPT_REQUIRED/);
  records.set(
    verifiedHandoffPath(source.resource, bundle.source_digest),
    bundle,
  );
  await assert.rejects(load, /RESOURCE_RECEIPT_TARGET_CHANGED/);
  await bindPrepaidEnvironment(cloud.env_id);
  const state = await load();
  assert.equal(state.evidenceBinding, source.counterEvidence);
  assertPreview(state, receipt.routes[0].path);
  source.readbackBinding = state.readbackBinding;
  bundle.receipt.routes.reverse();
  await assert.rejects(load, /RESOURCE_RECEIPT_TARGET_CHANGED/);
  receipt.routes[0].originalSixMatch = false;
  assert.throws(
    () => verifiedCounterHandoff(input, receipt, proofs),
    /COUNTER_CLIENT_EVIDENCE_MISMATCH/,
  );
  await assert.rejects(load, /RESOURCE_RECEIPT_TARGET_CHANGED/);
});
function assertPreview(state, trackPath) {
  const services = { update: true, telemetry: true },
    credentialsFile = "fixture-private-file";
  const context = { ...state, services, credentialsFile };
  const app = state.app.app_id;
  const { platform, architecture, channel, code } =
    state.app.release_streams[0];
  const input = {
    schema_version: 1,
    purpose: "personal-client-integration-confirmation",
    services,
    app: { app_id: app, display_name: state.app.display_name },
    targets: [
      {
        platform,
        arch: architecture,
        channel,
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
      url: state.origin + trackPath,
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
      ["GET", state.origin + state.updatePath + "/versions/" + code + "/0.1.0"],
      ["POST", input.telemetry.url],
    ],
  );
  assert.equal(prepareConfirmation(input, keys).status, "needs-input");
  for (const [object, key, replacement] of [
    [input.update, "base_url", state.origin + "/tools/version-control/v1"],
    [input.update, "base_url", "https://elsewhere.invalid" + state.updatePath],
    [input.telemetry, "url", "https://elsewhere.invalid" + trackPath],
    [input.targets[0], "update_code", "wrong-code"],
    [input.update, "credentials_file", "different-file"],
  ]) {
    const original = object[key];
    object[key] = replacement;
    assert.equal(preview().status, "needs-input");
    object[key] = original;
  }
}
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
