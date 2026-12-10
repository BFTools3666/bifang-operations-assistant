import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { prepareConfirmation } from "../cloudbase/personal/client-confirmation.mjs";
import { artifactIdentity } from "../cloudbase/personal/personal-artifact.mjs";
import { runFlow } from "../cloudbase/personal/onboarding.mjs";
import { hash } from "../cloudbase/personal/spec.mjs";
import { loadResources } from "../cloudbase/personal/onboarding-evidence.mjs";

const origin = "https://flow-fixture.app.tcloudbase.com";
const version = "1.0.0";
const windows = {
  platform: "windows",
  arch: "x64",
  channel: "stable",
  app_version: version,
  update_code: "sample-win",
  runtime_credential_id: "windows-runtime",
};
const macos = {
  platform: "macos",
  arch: "arm64",
  channel: "stable",
  app_version: version,
  update_code: "sample-mac",
  runtime_credential_id: "macos-runtime",
};
const pending = [{ platform: "macos", arch: "arm64", channel: "stable" }];
const release = {
  code: windows.update_code,
  name: "桌面笔记",
  codeVersion: "1.1.0",
  downloadUrl: "https://downloads.example.com/windows",
  promptContent: "发现新版本",
  updateContent: "修复笔记搜索",
  promptUpdate: true,
  forcedUpdate: false,
  stopUpdate: false,
};

function fixture({ project, identity } = {}) {
  const file = (name) => join(tmpdir(), "personal-flow-fixture", name);
  const files = new Map();
  const put = (name, value) => {
    files.set(file(name), structuredClone(value));
    return file(name);
  };
  const read = async (path) => {
    if (!files.has(path))
      throw Object.assign(new Error("Missing fixture file"), {
        code: "ENOENT",
      });
    return structuredClone(files.get(path));
  };
  // Mirror the exclusive creates used by the private receipt writer.
  const write = async (path, value) => {
    if (files.has(path))
      throw Object.assign(new Error("Existing fixture file"), {
        code: "EEXIST",
      });
    files.set(path, structuredClone(value));
  };
  const services = { update: true, telemetry: true };
  const app = { app_id: "desktop-notes", display_name: "桌面笔记" };
  const targets = [windows, macos];
  const resourceApp = {
    ...app,
    release_streams: targets.map((t) => ({
      platform: t.platform,
      architecture: t.arch,
      channel: t.channel,
      code: t.update_code,
    })),
  };
  const cloudbase = {
    env_id: "flow-fixture",
    region: "ap-shanghai",
    http_origin: origin,
    database_type: "postgresql",
  };
  const resource = put("resource-input.json", {
    cloudbase,
    applications: [resourceApp],
    resources: {},
  });
  const receipt = put("readback.json", {
    status: "resources-control-plane-verified",
    env_id: cloudbase.env_id,
    region: cloudbase.region,
    origin,
    applications: [resourceApp],
    resource_binding: hash([cloudbase, [resourceApp], {}]),
    service_readback: {
      update: "verified",
      telemetry: "verified",
      dashboard: "verified",
    },
    dashboard_login_sha256: hash("fixture-dashboard-login"),
  });
  project ??= file("customer-project");
  put("onboarding-source.json", {
    resource,
    receipt,
    project,
    app: app.app_id,
    services,
  });
  const keys = targets.flatMap((t) =>
    ["runtime", "managementRead", "managementWrite"].map((role) => ({
      role,
      app_id: app.app_id,
      codes: [t.update_code],
      credential_id:
        role === "runtime" ? t.runtime_credential_id : t.platform + "-" + role,
      app_key: "fixture-" + t.platform + "-" + role,
      app_secret: "fixture-" + t.platform + "-" + role + "-value",
    })),
  );
  const input = put("integration-input.json", {
    schema_version: 1,
    purpose: "personal-client-integration-confirmation",
    services,
    app,
    targets,
    update: {
      protocol: "application-version-api-v1",
      base_url: origin + "/tools/version-control/v1",
      credentials: [],
      credentials_file: put("service-credentials.json", {
        version_credentials: keys,
        dashboard: { DASHBOARD_ACCESS_TOKEN: "fixture-dashboard-login" },
      }),
    },
    telemetry: {
      protocol: "daily-active-v2",
      url: origin + "/apps/" + app.app_id + "/v1/track",
    },
  });
  const preview = prepareConfirmation(files.get(input), keys);
  assert.equal(preview.status, "awaiting-customer-confirmation");
  const requests = put("request-preview.json", preview);
  const ui = put("ui.json", {
    confirmation_id: preview.confirmation_id,
    revision: "preview-1",
    preview: "设置页预览：更新对话框和检查更新按钮",
    normal: "稍后提醒",
    forced: "保留打开的笔记，禁用新建",
    manual: "设置页的检查更新按钮",
  });
  const architecture = put("architecture.json", {
    files: ["AGENTS.md", "src-tauri/src/main.rs"],
    reuse: ["settings dialog"],
    checks: ["cargo test"],
  });
  const acceptance = put("acceptance.json", {
    status: "passed",
    project,
    checks: ["cargo test"],
  });
  const details = put("release.json", {
    target: windows,
    platform_scope: "explicit-single-target",
    release,
    expected_scenario: "normal",
    artifact: {
      build: { command: "cargo", args: ["build"] },
      path: "target/release/notes.exe",
    },
  });
  const calls = [];
  const launches = [];
  const delivered = [];
  const remote = { row: null, runtimeHttp: 200, dropWrite: false };
  async function send(ctx, role, method, path, body) {
    calls.push([role, method, path]);
    assert.ok(targets.some((t) => t.update_code === ctx.code));
    assert.equal(ctx.base, origin + "/tools/version-control/v1/versions");
    if (
      role === "managementRead" &&
      method === "GET" &&
      path === "?page=1&size=100"
    ) {
      const datas = remote.row ? [remote.row] : [];
      return {
        status: 200,
        data: {
          result: { total: datas.length, datas },
          page: { current: 1, size: 100, total_page: datas.length },
        },
      };
    }
    if (role === "managementWrite" && method === "POST" && path === "") {
      assert.deepEqual(body, { ...release, code: ctx.code });
      if (remote.dropWrite) throw new Error("SIMULATED_TIMEOUT");
      remote.row = { id: "1000000000000000000", ...structuredClone(body) };
      return { status: 200 };
    }
    assert.deepEqual(
      [role, method, path],
      ["runtime", "GET", "/" + ctx.code + "/1.0.0"],
    );
    const {
      downloadUrl,
      promptContent,
      updateContent,
      forcedUpdate,
      promptUpdate,
      stopUpdate,
    } = release;
    return {
      status: remote.runtimeHttp,
      data: {
        update: true,
        downloadUrl,
        promptContent,
        updateContent,
        forcedUpdate,
        promptUpdate,
        stopUpdate,
      },
    };
  }
  const launch = async (root, target, artifact) => {
    assert.equal(root, project);
    launches.push({ target, artifact });
    return (
      identity?.[target.platform] ?? identity ?? { sha256: "c".repeat(64) }
    );
  };
  const getVersion = async (root) => {
    assert.equal(root, project);
    return version;
  };
  const run = (command, args) =>
    runFlow(
      command,
      { input, ...args },
      {
        read,
        write,
        list: async () => [...files.keys()].map((path) => basename(path)),
        send,
        launch,
        getVersion,
        deliverDashboardToken: (token) => delivered.push(token),
      },
    );
  const confirmRequests = () =>
    run("requests", { evidence: requests, confirm: preview.confirmation_id });
  const confirmUi = (evidence) =>
    run("ui", {
      evidence,
      details: ui,
      confirm: files.get(ui).revision,
      decision: "implement",
    });
  async function readyPlan() {
    const requestRecord = await confirmRequests();
    const uiRecord = await confirmUi(requestRecord.receipt);
    const audit = await run("architecture", {
      evidence: uiRecord.receipt,
      details: architecture,
    });
    const local = await run("local", {
      evidence: audit.receipt,
      details: acceptance,
    });
    return run("plan", { evidence: local.receipt, details });
  }
  return {
    run,
    baseline: () =>
      put("baseline.json", {
        origin,
        appId: app.app_id,
        observed_at: new Date().toISOString(),
        selected_app: app.app_id,
        api_http: 200,
        today_active: 5,
      }),
    confirmRequests,
    confirmUi,
    readyPlan,
    files,
    calls,
    remote,
    launches,
    put,
    delivered,
    requests,
    ui,
    input,
    architecture,
    acceptance,
    details,
  };
}

test("update-only readback accepts one verified custom route across multiple release streams", async () => {
  const f = fixture();
  const source = f.files.get(join(dirname(f.input), "onboarding-source.json"));
  const receipt = f.files.get(source.receipt);
  const input = f.files.get(f.input);
  const keys = f.files.get(input.update.credentials_file).version_credentials;
  const path = "/client/releases";
  source.services = { update: true, telemetry: false };
  input.services = source.services;
  input.targets.reverse();
  input.update.base_url = origin + path;
  receipt.app_routes = {
    [source.app]: { update: { path, function: "release-reader" } },
  };
  receipt.service_readback = { update: "verified" };
  receipt.routes = [
    {
      Path: path,
      UpstreamResourceType: "SCF",
      UpstreamResourceName: "release-reader",
      Enable: true,
      EnableAuth: false,
      EnablePathTransmission: true,
    },
  ];
  const load = () => loadResources(source, async (file) => f.files.get(file));
  const state = await load();
  const preview = () => prepareConfirmation(input, keys, undefined, state);
  assert.deepEqual(
    preview().requests.map((r) => r.url),
    [macos, windows].map(
      (t) => origin + path + "/versions/" + t.update_code + "/" + version,
    ),
  );
  assert.equal(state.dashboardPath, undefined);
  input.targets.pop();
  assert.ok(preview().fields.includes("targets"));
  for (const mutate of [
    (r) => {
      r.app_routes[source.app].update.path = "//foreign.invalid";
    },
    (r) => {
      r.routes[0].UpstreamResourceName = "unexpected";
    },
    (r) => {
      r.routes.push(r.routes[0]);
    },
    (r) => {
      r.service_readback.update = "unverified";
    },
    (r) => {
      delete r.app_routes[source.app];
    },
  ]) {
    const changed = structuredClone(receipt);
    mutate(changed);
    f.files.set(source.receipt, changed);
    await assert.rejects(load, /RESOURCE_ROUTE_READBACK_REQUIRED/);
  }
  source.evidenceBinding = state.evidenceBinding;
  await assert.rejects(load, /RESOURCE_RECEIPT_TARGET_CHANGED/);
});

test("request confirmation alone cannot authorize implementation; changed evidence invalidates later gates", async () => {
  const f = fixture();
  await assert.rejects(
    f.run("requests", { evidence: f.requests }),
    /CUSTOMER_REQUEST_CONFIRMATION_REQUIRED/,
  );
  const requests = await f.confirmRequests();
  const hold = await f.run("ui", {
    evidence: requests.receipt,
    details: f.ui,
    decision: "implement",
  });
  assert.equal(hold.status, "hold");
  assert.equal(hold.receipt, undefined);
  const deferred = await f.run("ui", {
    evidence: requests.receipt,
    details: f.ui,
    confirm: "preview-1",
    decision: "defer",
  });
  assert.equal(deferred.status, "hold");
  assert.equal(deferred.receipt, undefined);
  await assert.rejects(
    f.run("architecture", {
      evidence: requests.receipt,
      details: f.architecture,
    }),
    /GATE_EVIDENCE_REQUIRED/,
  );

  const ui = await f.confirmUi(requests.receipt);
  await assert.rejects(
    f.run("local", { evidence: ui.receipt, details: f.acceptance }),
    /GATE_EVIDENCE_REQUIRED/,
  );
  const architecture = await f.run("architecture", {
    evidence: ui.receipt,
    details: f.architecture,
  });
  const local = await f.run("local", {
    evidence: architecture.receipt,
    details: f.acceptance,
  });
  Object.assign(f.files.get(f.ui), {
    revision: "preview-2",
    manual: "帮助菜单内的检查更新",
  });
  await assert.rejects(
    f.run("plan", { evidence: local.receipt, details: f.details }),
    /GATE_DETAILS_CHANGED/,
  );
  const stale = await f.run("ui", {
    evidence: requests.receipt,
    details: f.ui,
    confirm: "preview-1",
    decision: "implement",
  });
  assert.equal(stale.status, "hold");
  const revised = await f.confirmUi(requests.receipt);
  assert.equal(revised.status, "recorded");

  f.files.get(f.input).targets[0].app_version = "1.0.1";
  await assert.rejects(
    f.run("architecture", {
      evidence: revised.receipt,
      details: f.architecture,
    }),
    /GATE_EVIDENCE_REQUIRED/,
  );
  await assert.rejects(
    f.confirmRequests(),
    /CUSTOMER_REQUEST_CONFIRMATION_REQUIRED/,
  );
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.launches, []);
});

test("an offline single-platform plan saves once, blocks builds on failed preflight and resumes only Windows", async () => {
  const f = fixture();
  const { plan, confirm, target, pending_targets, cloud_requests } =
    await f.readyPlan();
  assert.deepEqual(target, windows);
  assert.deepEqual(pending_targets, pending);
  assert.equal(cloud_requests, 0);
  await assert.rejects(
    f.run("apply", { plan, confirm: "unconfirmed" }),
    /PLAN_CONFIRMATION_REQUIRED/,
  );
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.launches, []);

  f.remote.runtimeHttp = 429;
  await assert.rejects(f.run("apply", { plan, confirm }), /RUNTIME_HTTP_429/);
  const list = ["managementRead", "GET", "?page=1&size=100"];
  const save = ["managementWrite", "POST", ""];
  const get = ["runtime", "GET", "/sample-win/1.0.0"];
  assert.deepEqual(f.calls, [list, save, list, get]);
  assert.deepEqual(f.launches, []);
  f.remote.runtimeHttp = 200;
  assert.equal(
    (await f.run("resume", { plan, confirm })).status,
    "awaiting-prelaunch-baseline",
  );
  assert.equal(f.launches.length, 0);
  const resumed = await f.run("resume", {
    plan,
    confirm,
    baseline: f.baseline(),
  });
  assert.deepEqual(f.calls, [list, save, list, get, list, get]);
  assert.deepEqual(resumed.target, windows);
  assert.deepEqual(resumed.pending_targets, pending);
  assert.equal(resumed.status, "awaiting-artifact-observations");
  assert.deepEqual(f.launches, [
    { target: windows, artifact: f.files.get(f.details).artifact },
  ]);
  await f.run("apply", { plan, confirm });
  assert.equal(f.calls.length, 6);
  assert.equal(f.launches.length, 1);
});

test("two targets require an explicit release scope and changed release contents require another plan", async () => {
  const f = fixture();
  const details = f.files.get(f.details);
  delete details.platform_scope;
  await assert.rejects(f.readyPlan(), /PLATFORM_SCOPE_REQUIRED/);
  details.platform_scope = "explicit-single-target";
  const first = await f.readyPlan();
  details.release.promptContent = "此次更新修复搜索结果";
  await assert.rejects(
    f.run("apply", { plan: first.plan, confirm: first.confirm }),
    /FIRST_PLAN_CHANGED/,
  );
  const reviewed = await f.readyPlan();
  await assert.rejects(
    f.run("apply", { plan: reviewed.plan, confirm: first.confirm }),
    /PLAN_CONFIRMATION_REQUIRED/,
  );
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.launches, []);
});

test("an inconclusive write and empty readback cannot replay the save or start either platform", async () => {
  const f = fixture();
  const { plan, confirm } = await f.readyPlan();
  f.remote.dropWrite = true;
  await assert.rejects(
    f.run("apply", { plan, confirm }),
    /DESIRED_RELEASE_NOT_VERIFIED/,
  );
  await assert.rejects(
    f.run("resume", { plan, confirm }),
    /DESIRED_RELEASE_NOT_VERIFIED/,
  );
  await assert.rejects(f.run("apply", { plan, confirm }));
  assert.equal(
    f.calls.filter(([role]) => role === "managementWrite").length,
    1,
  );
  assert.equal(f.calls.filter(([role]) => role === "runtime").length, 0);
  assert.deepEqual(f.launches, []);
});

test("artifact handoff verifies the Windows file and observations while macOS remains pending", async (t) => {
  const project = await mkdtemp(
    join(await realpath(tmpdir()), "onboarding-artifact-"),
  );
  t.after(() => rm(project, { recursive: true, force: true }));
  // A PE header alone is enough to exercise identity checks without an executable client.
  const bytes = Buffer.alloc(128);
  bytes.write("MZ");
  bytes.writeUInt32LE(64, 60);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(0x8664, 68);
  const path = join(project, "notes.exe");
  await writeFile(path, bytes);
  const identity = {
    path,
    size: bytes.length,
    sha256: hash(bytes),
    platform: "windows",
    arch: "x64",
  };
  const privateValue = "fixture-private-value-123";
  const embedded = join(project, "embedded.exe");
  for (const encoding of ["utf8", "utf16le"]) {
    const padding = Buffer.alloc(65530 - bytes.length);
    await writeFile(
      embedded,
      Buffer.concat([bytes, padding, Buffer.from(privateValue, encoding)]),
    );
    await assert.rejects(
      artifactIdentity(embedded, [privateValue]),
      /ARTIFACT_CONTAINS_PRIVATE_VALUE/,
    );
  }
  const identities = { windows: identity };
  const f = fixture({ project, identity: identities });
  f.files.get(f.details).artifact.path = "notes.exe";
  const { plan, confirm } = await f.readyPlan();
  await f.run("apply", { plan, confirm });
  await f.run("resume", { plan, confirm, baseline: f.baseline() });
  const observations = {
    sha256: identity.sha256,
    app_id: "desktop-notes",
    platform: "windows",
    arch: "x64",
    version,
    real_ui: true,
    safe_exit: true,
    startup_update: true,
    manual_update: true,
    telemetry: {
      before: 5,
      first: 6,
      restart: 6,
      same_installation: true,
      same_daily_marker: true,
      first_request_accepted: true,
      no_repeat_request: true,
    },
    dashboard: {
      origin,
      appId: "desktop-notes",
      api_http: 200,
      selected_app: "desktop-notes",
      api_name: "桌面笔记",
      page_name: "桌面笔记",
    },
  };
  const wrong = f.put("wrong-observations.json", {
    ...observations,
    telemetry: { ...observations.telemetry, before: 8, first: 9, restart: 9 },
  });
  assert.equal(
    (await f.run("finish", { plan, details: wrong })).checks.telemetry,
    "failed",
  );
  const prior = f.put("existing-marker.json", {
    ...observations,
    telemetry: {
      ...observations.telemetry,
      before: 5,
      first: 5,
      restart: 5,
      already_reported: true,
      first_request_accepted: false,
    },
  });
  assert.equal(
    (await f.run("finish", { plan, details: prior })).checks.telemetry,
    "pending",
  );
  const details = f.put("observations.json", observations);
  const finished = await f.run("finish", { plan, details });
  assert.equal(finished.status, "passed");
  assert.deepEqual(finished.pending_targets, pending);
  const handoff = await f.run("handoff", {
    plan,
    evidence: finished.receipt,
    credentials: f.files.get(f.input).update.credentials_file,
  });
  const missing = await f.run("handoff", {
    plan,
    evidence: finished.receipt,
    credentials: f.put("unavailable-login.json", { dashboard: {} }),
  });
  assert.equal(missing.dashboard_login, "missing");
  assert.deepEqual(handoff.artifact, identity);
  assert.deepEqual(handoff.checks, {
    ui: "passed",
    update: "passed",
    telemetry: "passed",
    dashboard: "passed",
  });
  assert.equal(handoff.dashboard_url, origin + "/dashboard");
  assert.deepEqual(handoff.pending_targets, pending);
  assert.deepEqual(f.delivered, ["fixture-dashboard-login"]);
  assert.ok(!JSON.stringify(handoff).includes("fixture-dashboard-login"));
  assert.equal(f.launches.length, 1);
  assert.equal(f.calls.length, 4);
  // Complete the sibling plan in the same acceptance round, then revisit both handoffs.
  const macBytes = Buffer.alloc(128);
  macBytes.writeUInt32LE(0xfeedfacf);
  macBytes.writeUInt32LE(16777228, 4);
  const macPath = join(project, "mac-notes");
  await writeFile(macPath, macBytes);
  identities.macos = await artifactIdentity(macPath);
  const macDetails = f.put("mac-release.json", {
    ...f.files.get(f.details),
    target: macos,
    release: { ...release, code: macos.update_code },
    artifact: { path: "mac-notes", build: null },
  });
  const macPlan = await f.run("plan", {
    evidence: f.files.get(plan).local,
    details: macDetails,
  });
  f.remote.row = null;
  await f.run("apply", macPlan);
  await f.run("resume", { ...macPlan, baseline: f.baseline() });
  const macObs = f.put("mac-observations.json", {
    ...observations,
    sha256: identities.macos.sha256,
    platform: macos.platform,
    arch: macos.arch,
  });
  const macFinish = await f.run("finish", {
    plan: macPlan.plan,
    details: macObs,
  });
  assert.deepEqual(macFinish.pending_targets, []);
  for (const [p, evidence] of [
    [macPlan.plan, macFinish.receipt],
    [plan, finished.receipt],
  ]) {
    assert.deepEqual(
      (await f.run("handoff", { plan: p, evidence })).pending_targets,
      [],
    );
  }
  f.files.get(macObs).safe_exit = false;
  assert.deepEqual(
    (await f.run("handoff", { plan, evidence: finished.receipt }))
      .pending_targets,
    pending,
  );
  f.files.get(macObs).safe_exit = true;
  const failedObservation = f.put("mac-failed.json", {
    ...f.files.get(macObs),
    safe_exit: false,
  });
  const failure = await f.run("finish", {
    plan: macPlan.plan,
    details: failedObservation,
  });
  assert.equal(failure.status, "failed");
  const latest = await f.run("handoff", {
    plan: macPlan.plan,
    evidence: macFinish.receipt,
  });
  assert.equal(latest.status, "failed");
  assert.equal(latest.receipt, failure.receipt);
  assert.deepEqual(latest.pending_targets, pending);
});

test("editing confirmed request examples invalidates the UI gate", async () => {
  const f = fixture();
  const r = await f.confirmRequests();
  f.files.get(f.requests).requests[0].method = "POST";
  await assert.rejects(f.confirmUi(r.receipt), /REQUESTS_CHANGED/);
  assert.deepEqual(f.calls, []);
});

test("customer confirmation identifies the exact preview shown before acceptance", async () => {
  for (const change of [
    (p) => {
      p.requests[0].method = "POST";
    },
    (p) => {
      p.requests[1].body.event_id = "another-event";
    },
    (p) => {
      p.defaults.update.timeout_ms = 1;
    },
  ]) {
    const f = fixture();
    change(f.files.get(f.requests));
    await assert.rejects(f.confirmRequests(), /REQUESTS_CHANGED/);
    assert.deepEqual(f.calls, []);
  }
});
