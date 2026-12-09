import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { createSourceZip } from "../cloudbase/deploy-operations-dashboard-code.mjs";
import dashboard from "../cloudbase/functions/operations-dashboard/src/handler.js";
import {
  assessDashboardName,
  observeDashboardPage,
  runLabels,
} from "../cloudbase/personal/dashboard-labels.mjs";
import {
  buildLabelPatch,
  verifyLabelPatch,
} from "../cloudbase/personal/deployed-source.mjs";
import {
  createIntake,
  readPrivate,
} from "../cloudbase/personal/private-files.mjs";

const app = { app_id: "mint-notes", display_name: "薄荷便签" };
const originalLabels = { "old-desk": "旧工作台", "mint-notes": "mint-notes" };
const updatedLabels = { ...originalLabels, [app.app_id]: app.display_name };
const catalog = "src/app-labels.json";
const tool = "node_modules/old-reader/bin/read";
const symlink = "node_modules/.bin/read";
const lock = "package-lock.json";
const origin = "https://labels-demo.example";
const envId = "labels-demo";
const functionName = "operations-dashboard-api";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const apps = Object.keys(originalLabels).map((appId) => ({
  appId,
  collectionName: "telemetry_" + appId.replaceAll("-", "_"),
  versionCollection: "versions_" + appId.replaceAll("-", "_"),
  platforms: [],
  releaseStreams: [],
}));

// Walk the directory of the tiny stored ZIP fixture independently of the repair tool.
function entries(zip) {
  const footer = zip.length - 22;
  let p = zip.readUInt32LE(footer + 16);
  const result = [];
  while (p < footer) {
    assert.equal(zip.readUInt32LE(p), 0x02014b50);
    const length = zip.readUInt16LE(p + 28);
    const name = zip.toString("utf8", p + 46, p + 46 + length);
    const local = zip.readUInt32LE(p + 42);
    const size = zip.readUInt32LE(p + 24);
    const nameEnd = local + 30 + zip.readUInt16LE(local + 26);
    assert.equal(zip.toString("utf8", local + 30, nameEnd), name);
    const data = nameEnd + zip.readUInt16LE(local + 28);
    result.push({
      name,
      start: p,
      mode: zip.readUInt16LE(p + 40),
      body: zip.subarray(data, data + size),
    });
    p += 46 + length + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  return result;
}

function archive(labels, { bodies = {}, modes = {}, prefix = "" } = {}) {
  const files = {
    "index.js": "exports.main = require('./src/app-labels.json')",
    [catalog]: JSON.stringify(labels),
    [lock]:
      '{"lockfileVersion":3,"packages":{"node_modules/old-reader":{"version":"1.1.0"}}}',
    "node_modules/old-reader/package.json":
      '{"name":"old-reader","version":"1.1.0"}',
    [tool]: "#!/usr/bin/env node\nprocess.stdout.write('ok')\n",
    [symlink]: "../old-reader/bin/read",
    ...bodies,
  };
  const zip = createSourceZip(
    Object.entries(files).map(([name, body]) => ({
      name: prefix + name,
      body: Buffer.from(body),
    })),
  );
  const attributes = { [tool]: 0o100755, [symlink]: 0o120777, ...modes };
  for (const { start, name } of entries(zip)) {
    zip[start + 5] = 3; // ZIP creator OS is Unix.
    zip.writeUInt16LE(
      attributes[name.slice(prefix.length)] ?? 0o100644,
      start + 40,
    );
  }
  return zip;
}

for (const prefix of ["", "./"]) {
  test(
    "only the target label changes in an old Unix function ZIP" +
      (prefix ? " with ./ paths" : ""),
    () => {
      const original = archive(originalLabels, { prefix });
      const patched = buildLabelPatch(original, app.app_id, app.display_name);
      const inspect = (zip) =>
        Object.fromEntries(
          entries(zip).map(({ name, mode, body }) => [
            name,
            { mode, body: name === prefix + catalog ? JSON.parse(body) : body },
          ]),
        );
      const expected = inspect(original);
      expected[prefix + catalog].body = updatedLabels;
      assert.deepEqual(inspect(patched), expected);
    },
  );
}

test("label-only readback rejects changes to another app, a dependency, lockfile, executable bit or link", () => {
  const original = archive(originalLabels);
  const verify = (zip) =>
    verifyLabelPatch(original, zip, app.app_id, app.display_name);
  verify(archive(updatedLabels));
  for (const [description, changed] of [
    ["altered entry paths", archive(updatedLabels, { prefix: "./" })],
    ["another label", archive({ ...updatedLabels, "old-desk": "别的名称" })],
    [
      "dependency version",
      archive(updatedLabels, {
        bodies: {
          "node_modules/old-reader/package.json":
            '{"name":"old-reader","version":"1.2.0"}',
        },
      }),
    ],
    [
      "lockfile",
      archive(updatedLabels, { bodies: { [lock]: '{"lockfileVersion":2}' } }),
    ],
    [
      "executable mode",
      archive(updatedLabels, { modes: { [tool]: 0o100644 } }),
    ],
    [
      "link contents",
      archive(updatedLabels, { bodies: { [symlink]: "../other/bin/read" } }),
    ],
    ["link type", archive(updatedLabels, { modes: { [symlink]: 0o100777 } })],
  ])
    assert.throws(() => verify(changed), undefined, description);
});

function mockControlPlane() {
  const state = {
    zip: archive(originalLabels),
    fn: {
      FunctionName: functionName,
      Namespace: envId,
      Handler: "index.main",
      Status: "Active",
      Runtime: "Nodejs20.19",
      Description: "personal-onboarding:" + "a".repeat(40),
      ModTime: "initial",
      Environment: {
        Variables: [
          { Key: "CLOUDBASE_ENV_ID", Value: envId },
          { Key: "DASHBOARD_APPS_JSON", Value: JSON.stringify(apps) },
          {
            Key: "DASHBOARD_ACCESS_TOKEN_SHA256",
            Value: hash("synthetic-access"),
          },
        ],
      },
    },
    writes: [],
    onUpdate() {},
  };
  const services = {
    preflight: async () => {},
    wait: async () => {},
    apiFactory:
      (_input, allowedWrites = []) =>
      async (service, action, payload) => {
        assert.equal(service, "scf");
        assert.equal(payload.FunctionName, functionName);
        assert.equal(payload.Namespace, envId);
        if (action === "GetFunction") return structuredClone(state.fn);
        assert.deepEqual(allowedWrites, [{ service, action, payload }]);
        assert.equal(action, "UpdateFunctionCode");
        assert.deepEqual(Object.keys(payload).sort(), [
          "Code",
          "FunctionName",
          "Handler",
          "InstallDependency",
          "Namespace",
          "Publish",
        ]);
        assert.equal(payload.InstallDependency, "FALSE");
        assert.equal(payload.Publish, "FALSE");
        state.writes.push(action);
        state.zip = Buffer.from(payload.Code.ZipFile, "base64");
        state.fn.ModTime = "updated";
        state.onUpdate();
        return {};
      },
    addressFor: async (_input, name) => {
      assert.equal(name, functionName);
      return { CodeSha256: hash(state.zip) };
    },
    backupFor: async () => Buffer.from(state.zip),
  };
  return { state, services };
}

test("a confirmed plan is bound to the backed-up old function and checked against the returned cloud package and configuration", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "bifang-labels-test-"));
  const homeKey = process.platform === "win32" ? "LOCALAPPDATA" : "HOME";
  const previous = process.env[homeKey];
  process.env[homeKey] = temporary;
  t.after(async () => {
    if (previous === undefined) delete process.env[homeKey];
    else process.env[homeKey] = previous;
    await rm(temporary, { force: true, recursive: true });
  });
  const file = await createIntake({
    schema_version: 1,
    purpose: "personal-cloudbase-resource-creation",
    acknowledge_zero_cost_only: true,
    cloudbase: {
      env_id: envId,
      region: "ap-shanghai",
      database_type: "postgresql",
      http_origin: "",
    },
    credentials: {
      mode: "api-key",
      SecretId: "fake-id",
      SecretKey: "fake-key",
      Token: "",
      expires_at: "",
    },
    applications: [app],
  });
  const { state, services } = mockControlPlane();
  const run = (command, options = {}) =>
    runLabels(command, { file, app: app.app_id, ...options }, services);
  const old = await run("inspect");
  assert.equal(old.status, "failed");
  assert.equal(old.actual, app.app_id);
  assert.equal((await readPrivate(old.receipt)).code_sha256, hash(state.zip));
  const planned = await run("plan");
  assert.deepEqual(planned.affected.sort(), Object.keys(originalLabels).sort());
  assert.equal(planned.original_sha256, old.code_sha256);
  assert.equal(planned.expected, app.display_name);
  const folder = dirname(file);
  const savedZips = (await readdir(folder)).filter((name) =>
    name.endsWith(".zip"),
  );
  const savedHashes = await Promise.all(
    savedZips.map(async (name) => hash(await readFile(join(folder, name)))),
  );
  assert.deepEqual(
    savedHashes.sort(),
    [planned.original_sha256, planned.zip_sha256].sort(),
  );
  assert.deepEqual(state.writes, []);
  const applyOptions = { plan: planned.plan, confirm: planned.confirm };
  await assert.rejects(
    run("apply", { ...applyOptions, confirm: "unconfirmed" }),
  );
  state.fn.ModTime = "concurrent-update";
  await assert.rejects(run("apply", applyOptions), /CLOUD_BASELINE_CHANGED/);
  assert.deepEqual(state.writes, []);
  state.fn.ModTime = "initial";
  const priorZip = state.zip,
    priorFunction = structuredClone(state.fn);
  state.zip = archive(originalLabels, {
    bodies: { [lock]: "concurrent lockfile" },
  });
  await assert.rejects(run("apply", applyOptions), /CLOUD_BASELINE_CHANGED/);
  assert.deepEqual(state.writes, []);
  state.zip = priorZip;
  const updated = await run("apply", applyOptions);
  assert.deepEqual(state.writes, ["UpdateFunctionCode"]);
  assert.equal(updated.status, "passed");
  assert.equal(updated.actual, app.display_name);
  assert.equal(
    (await readPrivate(updated.receipt)).code_sha256,
    hash(state.zip),
  );
  assert.deepEqual(state.fn.Environment, priorFunction.Environment);
  assert.equal((await run("plan")).status, "passed");
  // A new plan must fail readback if the platform returns a different dependency or config.
  for (const drift of ["content", "configuration"]) {
    state.fn = structuredClone(priorFunction);
    state.zip = priorZip;
    const retry = await run("plan");
    state.onUpdate = () => {
      if (drift === "content")
        state.zip = archive(updatedLabels, { bodies: { [lock]: "{}" } });
      else state.fn.Environment.Variables[2].Value = hash("changed");
    };
    await assert.rejects(
      run("apply", { plan: retry.plan, confirm: retry.confirm }),
      drift === "content"
        ? /LABEL_PATCH_CONTENT_CHANGED/
        : /CLOUD_CONFIGURATION_CHANGED/,
    );
  }
});

// Supply only the DOM methods used by the served dashboard script.
class Element {
  children = [];
  style = { setProperty() {} };
  classList = { toggle() {} };
  dataset = {};
  hidden = false;
  get options() {
    return this.children;
  }
  getClientRects() {
    return this.hidden ? [] : [{}];
  }
  addEventListener() {}
  setAttribute() {}
  focus() {}
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  querySelectorAll() {
    return [];
  }
}

test("the served dashboard and its authenticated metrics endpoint must both show the customer's name even at zero active users", async () => {
  const token = "synthetic-".repeat(5);
  const handler = dashboard.createHandler({
    apps,
    appLabelsJson: JSON.stringify(updatedLabels),
    environmentId: envId,
    path: "/admin",
    webPath: "/dashboard",
    tokenHash: hash("fake-admin"),
    accessTokenHash: hash(token),
    reader: async () => [],
    versionReader: async () => [],
  });
  const login = await handler({
    path: "/dashboard/api/session",
    httpMethod: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessToken: token }),
    requestContext: { identity: { sourceIp: "192.0.2.10" } },
  });
  assert.equal(login.statusCode, 200);
  const cookie = login.headers["Set-Cookie"].split(";")[0];
  const get = (path) =>
    handler({
      httpMethod: "GET",
      path: path.split("?")[0],
      url: path,
      headers: { Cookie: cookie },
    });
  const html = await get("/dashboard/");
  const elements = new Map(
    Array.from(html.body.matchAll(/\bid="([^"]+)"/g), ([, id]) => [
      id,
      new Element(),
    ]),
  );
  const pageUrl = new URL("/dashboard/?app=mint-notes", origin);
  const context = vm.createContext({
    URLSearchParams,
    location: pageUrl,
    history: { replaceState() {} },
    requestAnimationFrame: (fn) => fn(),
    document: {
      getElementById: (id) => elements.get(id),
      createElement: () => new Element(),
      querySelectorAll: () => [],
    },
    fetch: async (path, opts) => {
      assert.equal(opts.credentials, "same-origin");
      assert.equal(opts.cache, "no-store");
      const response = await get(path);
      return {
        ok: response.statusCode === 200,
        status: response.statusCode,
        json: async () => JSON.parse(response.body),
      };
    },
  });
  context.window = context;
  const asset = await get("/dashboard/assets/app.js");
  assert.equal(asset.statusCode, 200);
  vm.runInContext(asset.body, context);
  await new Promise(setImmediate);
  const filter = elements.get("app-filter");
  const option = filter.options.find((o) => o.value === app.app_id);
  assert.equal(option?.textContent, app.display_name);
  assert.equal(elements.get("today-active").textContent, "0");

  // Run the probe in its browser realm, with the rendered selector and an independent GET.
  const probe = vm.runInContext(
    "(" + observeDashboardPage.toString() + ")",
    context,
  );
  const measure = () => probe({ origin, appId: app.app_id });
  const assess = (observation) => assessDashboardName(origin, app, observation);
  const complete = await measure();
  assert.equal(complete.today_active, 0);
  assert.equal(assess(complete).status, "passed");
  option.textContent = "旧页面名称";
  const stalePage = assess(await measure());
  assert.equal(stalePage.api, "passed");
  assert.equal(stalePage.page, "failed");
  assert.equal(stalePage.status, "failed");
  option.textContent = app.display_name;
  const fallback = assess({ ...complete, api_name: app.app_id });
  assert.equal(fallback.api, "failed");
  assert.equal(fallback.page, "passed");
  assert.equal(fallback.status, "failed");
  filter.hidden = true;
  const missingPage = assess(await measure());
  assert.equal(missingPage.page, "pending");
  assert.equal(missingPage.api, "passed");
  assert.equal(missingPage.status, "pending");
  assert.equal(
    assess({ ...complete, api_http: null, api_name: null }).status,
    "pending",
  );
  await assert.rejects(
    probe({ origin: "https://different.example", appId: app.app_id }),
  );
  assert.throws(() => assess({ ...complete, appId: "old-desk" }));
  filter.hidden = false;
  context.fetch = async () => {
    throw new TypeError("network unavailable");
  };
  const missingApi = assess(await measure());
  assert.equal(missingApi.api, "pending");
  assert.equal(missingApi.page, "passed");
  assert.equal(missingApi.status, "pending");
});
