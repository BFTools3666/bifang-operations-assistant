import { readdir, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, isDeepStrictEqual as equal } from "node:util";
import { readPrivate, writePrivate, check } from "./private-files.mjs";
import { hash } from "./spec.mjs";
import { prepareConfirmation } from "./client-confirmation.mjs";
import {
  loadResources,
  projectVersion,
  routeIntent,
} from "./onboarding-evidence.mjs";
import {
  releaseContext,
  request,
  roleBinding,
  readHighestRelease,
  checkRuntime,
  mutation,
} from "./release-management.mjs";
import version from "../functions/application-version-api/src/version.js";
import {
  startArtifact,
  artifactResult,
  validateArtifact,
} from "./personal-artifact.mjs";

const steps = ["requests", "ui", "architecture", "local"];
const textList = (v) =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((x) => typeof x === "string" && x.trim());
function scenario(decision) {
  if (decision.stopUpdate) return "stopped";
  if (!decision.update) return "none";
  return decision.forcedUpdate ? "forced" : "normal";
}
async function persist(write, parent, prefix, value) {
  const file = join(dirname(parent), prefix + "-" + randomUUID() + ".json");
  await write(file, value);
  return file;
}
function checkTarget(input, chosen) {
  const targets = input.targets.filter(
    (t) =>
      chosen &&
      ["platform", "arch", "channel"].every((key) => t[key] === chosen[key]),
  );
  check(targets.length === 1, "SELECT_ONE_STREAM");
  return targets[0];
}

// The caller records the customer's actual decision. A preview or a filled form grants no consent.
export async function runFlow(
  command,
  v,
  {
    read = readPrivate,
    write = writePrivate,
    list = readdir,
    remove = unlink,
    send = request,
    launch = startArtifact,
    getVersion = projectVersion,
    deliverDashboardToken,
  } = {},
) {
  if (command === "route") return routeIntent(v.choice);
  const file = resolve(v.input),
    folder = dirname(file);
  const input = await read(file),
    source = await read(join(folder, "onboarding-source.json"));
  const resources = await loadResources(source, read);
  check(
    equal(input.services, source.services) &&
      equal(input.app, {
        app_id: resources.app.app_id,
        display_name: resources.app.display_name,
      }) &&
      (!input.services.update ||
        new URL(input.update.base_url).origin === resources.origin) &&
      (!input.services.telemetry ||
        new URL(input.telemetry.url).origin === resources.origin),
    "INTEGRATION_SCOPE_CHANGED",
  );
  if (input.services.update) {
    check(
      input.targets.every((t) =>
        resources.app.release_streams.some(
          (s) =>
            s.platform === t.platform &&
            s.architecture === t.arch &&
            s.channel === t.channel &&
            s.code === t.update_code,
        ),
      ),
      "STREAM_CHANGED",
    );
  }
  const credentials = input.services.update
    ? input.update.credentials_file
      ? (await read(input.update.credentials_file)).version_credentials
      : input.update.credentials
    : [];
  const preview = prepareConfirmation(input, credentials, undefined, resources);
  check(preview.input_binding, "INTEGRATION_FIELDS_INCOMPLETE");
  const binding = hash([source, preview.input_binding]);
  const localPath = (name) => {
    check(
      typeof name === "string" && dirname(resolve(name)) === folder,
      "EVIDENCE_TARGET_MISMATCH",
    );
    return resolve(name);
  };
  const readLocal = (name) => read(localPath(name));
  async function verifiedReceipt(name, step) {
    const receipt = await readLocal(name);
    check(
      receipt.step === step && receipt.binding === binding,
      "GATE_EVIDENCE_REQUIRED",
    );
    if (receipt.details)
      check(
        hash(await readLocal(receipt.details)) === receipt.details_hash,
        "GATE_DETAILS_CHANGED",
      );
    if (step === "requests") {
      const p = await readLocal(receipt.preview);
      check(
        hash(p) === receipt.preview_hash &&
          p.confirmation_id === receipt.confirmation_id &&
          p.input_binding === preview.input_binding,
        "REQUESTS_CHANGED",
      );
    } else
      await verifiedReceipt(receipt.previous, steps[steps.indexOf(step) - 1]);
    return receipt;
  }
  if (steps.includes(command)) {
    const i = steps.indexOf(command),
      record = {
        step: command,
        binding,
        recorded_at: new Date().toISOString(),
      };
    if (i === 0) {
      const p = await readLocal(v.evidence);
      const { confirmation_id, ...shown } = p;
      check(
        p.input_binding === preview.input_binding &&
          v.confirm === confirmation_id,
        "CUSTOMER_REQUEST_CONFIRMATION_REQUIRED",
      );
      check(confirmation_id === hash(shown), "REQUESTS_CHANGED");
      Object.assign(record, {
        preview: localPath(v.evidence),
        preview_hash: hash(p),
        confirmation_id: p.confirmation_id,
      });
    } else {
      const previous = await verifiedReceipt(v.evidence, steps[i - 1]);
      const d = await readLocal(v.details);
      Object.assign(record, {
        previous: localPath(v.evidence),
        details: localPath(v.details),
        details_hash: hash(d),
      });
      if (command === "ui") {
        check(
          d.confirmation_id === previous.confirmation_id &&
            typeof d.revision === "string" &&
            d.revision.trim(),
          "UI_PREVIEW_REQUIRED",
        );
        const invisible = !input.services.update && d.visible_change === false;
        if (!invisible) {
          check(
            typeof d.preview === "string" &&
              d.preview.trim() &&
              (!input.services.update ||
                ["normal", "forced", "manual"].every(
                  (k) => typeof d[k] === "string" && d[k].trim(),
                )),
            "UI_PREVIEW_REQUIRED",
          );
          if (v.confirm !== d.revision || v.decision !== "implement")
            return {
              status: "hold",
              next:
                v.decision === "defer"
                  ? "await-implementation-authorization"
                  : "await-ui-confirmation",
            };
        } else
          check(
            v.decision === "implement" && d.implementation_authorized === true,
            "IMPLEMENTATION_AUTHORIZATION_REQUIRED",
          );
      } else if (command === "architecture") {
        check(
          textList(d.files) && textList(d.reuse) && textList(d.checks),
          "ARCHITECTURE_EVIDENCE_REQUIRED",
        );
      } else
        check(
          d.status === "passed" &&
            textList(d.checks) &&
            d.project === source.project,
          "LOCAL_ACCEPTANCE_REQUIRED",
        );
    }
    for (const target of input.targets) {
      const current = await getVersion(source.project, target.platform);
      check(
        !current || current === target.app_version,
        "PROJECT_VERSION_CHANGED",
      );
    }
    const receipt = await persist(write, file, command, record);
    return {
      status: "recorded",
      receipt,
      next: [
        "preview-ui",
        "review-architecture",
        "implement-and-test",
        "prepare-first-release",
      ][i],
    };
  }
  if (command === "plan") {
    await verifiedReceipt(v.evidence, "local");
    const d = await readLocal(v.details),
      target = checkTarget(input, d.target);
    const current = await getVersion(source.project, target.platform);
    check(
      !current || target.app_version === current,
      "PROJECT_VERSION_CHANGED",
    );
    if (input.targets.length > 1)
      check(
        d.platform_scope === "explicit-single-target",
        "PLATFORM_SCOPE_REQUIRED",
      );
    const plan = {
      kind: "first-release",
      binding,
      scope: target,
      local: localPath(v.evidence),
      details: localPath(v.details),
      details_hash: hash(d),
      project_version: current,
      pending_targets: input.targets
        .filter((t) => t !== target)
        .map(({ platform, arch, channel }) => ({ platform, arch, channel })),
      artifact: d.artifact ?? null,
    };
    if (plan.artifact) validateArtifact(source.project, plan.artifact);
    if (input.services.update) {
      const ctx = await releaseContext(
        {
          input: file,
          evidence: (await requestReceipt(v.evidence)).preview,
          code: target.update_code,
          managementFile: join(
            dirname(source.resource),
            "service-credentials.json",
          ),
        },
        read,
      );
      const body = mutation(ctx, null, "new", d.release).body;
      check(
        scenario(version.createVersionCheckResponse(body, ctx.current)) ===
          d.expected_scenario,
        "EXPECTED_SCENARIO_MISMATCH",
      );
      // A modification needs an independently read, exact baseline/id in the reviewed plan.
      const op = d.before
        ? mutation(ctx, d.before, "reset", body)
        : { method: "POST", path: "", body };
      if (d.before)
        check(
          d.before.id && d.before.code === ctx.code,
          "INVALID_RELEASE_BASELINE",
        );
      Object.assign(plan, {
        body: op.body,
        op,
        before: d.before ?? null,
        credentials_binding: roleBinding(ctx),
        expected: d.expected_scenario,
        endpoint: ctx.base,
      });
    }
    const planFile = await persist(write, file, "first-release-plan", plan);
    return {
      status: "awaiting-confirmation",
      plan: planFile,
      confirm: hash(plan),
      target,
      pending_targets: plan.pending_targets,
      cloud_requests: 0,
      method: plan.op?.method ?? null,
      url: plan.endpoint ? plan.endpoint + (plan.op?.path ?? "") : null,
      expected: plan.expected ?? null,
      release: plan.body
        ? {
            ...plan.body,
            downloadUrl: new URL(plan.body.downloadUrl).origin + "/…",
          }
        : null,
      artifact: plan.artifact,
    };
  }
  async function requestReceipt(local) {
    let r = await readLocal(local);
    for (const step of ["local", "architecture", "ui"]) {
      check(r.step === step, "GATE_EVIDENCE_REQUIRED");
      r = await readLocal(r.previous);
    }
    check(r.step === "requests", "GATE_EVIDENCE_REQUIRED");
    return r;
  }
  check(
    ["apply", "resume", "finish", "handoff"].includes(command),
    "INVALID_COMMAND",
  );
  const plan = await readLocal(v.plan),
    digest = hash(plan);
  check(
    plan.kind === "first-release" &&
      plan.binding === binding &&
      hash(await readLocal(plan.details)) === plan.details_hash,
    "FIRST_PLAN_CHANGED",
  );
  await verifiedReceipt(plan.local, "local");
  const target = checkTarget(input, plan.scope);
  check(
    (await getVersion(source.project, target.platform)) ===
      plan.project_version,
    "PROJECT_VERSION_CHANGED",
  );
  const preflight = join(folder, "first-preflight-" + digest + ".json"),
    started = join(folder, "artifact-start-" + digest + ".json");
  const verified = async () => {
    const r = await readLocal(preflight);
    check(r.plan === digest && r.status === "passed", "PREFLIGHT_REQUIRED");
  };
  if (command === "apply" || command === "resume") {
    check(v.confirm === digest, "PLAN_CONFIRMATION_REQUIRED");
    let done = false;
    try {
      await verified();
      done = true;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (!done) {
      let updateReadback = null;
      if (input.services.update) {
        const ctx = await releaseContext(
          {
            input: file,
            evidence: (await requestReceipt(plan.local)).preview,
            code: target.update_code,
            managementFile: join(
              dirname(source.resource),
              "service-credentials.json",
            ),
          },
          read,
        );
        check(
          plan.credentials_binding === roleBinding(ctx),
          "CREDENTIALS_CHANGED_REPLAN",
        );
        let top = await readHighestRelease(ctx, send);
        const matches = (r) => {
          if (!r) return false;
          const { id, ...body } = r;
          return (
            equal(body, plan.body) &&
            (plan.op.method !== "PUT" || plan.op.path === "/" + id)
          );
        };
        if (!matches(top)) {
          check(command !== "resume", "DESIRED_RELEASE_NOT_VERIFIED");
          if (plan.before)
            check(equal(top, plan.before), "REMOTE_CHANGED_REPLAN");
          else
            check(
              !top ||
                version.compareDottedVersions(
                  top.codeVersion,
                  plan.body.codeVersion,
                ) < 0,
              "REMOTE_CHANGED_REPLAN",
            );
          check(
            ["POST", "PUT"].includes(plan.op.method),
            "REMOTE_CHANGED_REPLAN",
          );
          await write(join(folder, "first-write-" + digest + ".json"), {
            plan: digest,
          });
          try {
            await send(
              ctx,
              "managementWrite",
              plan.op.method,
              plan.op.path,
              plan.body,
            );
          } catch {
            /* Reconcile once using managementRead. */
          }
          top = await readHighestRelease(ctx, send);
          check(matches(top), "DESIRED_RELEASE_NOT_VERIFIED");
        }
        const live = await checkRuntime(ctx, top, send);
        updateReadback = {
          release_id: top.id,
          code: ctx.code,
          code_version: top.codeVersion,
          http_status: live.runtimeStatus,
          scenario: scenario(live.decision),
          decision: live.decision,
        };
        check(
          scenario(live.decision) === plan.expected,
          "EXPECTED_SCENARIO_MISMATCH",
        );
      }
      try {
        await write(preflight, {
          plan: digest,
          status: "passed",
          checked_at: new Date().toISOString(),
          runtime: input.services.update ? "verified" : "not-applicable",
          app_id: input.app.app_id,
          target,
          update_readback: updateReadback,
        });
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        await verified();
      }
    }
    if (!plan.artifact)
      return {
        status: "preflight-passed",
        preflight,
        target,
        pending_targets: plan.pending_targets,
      };
    const receipt = join(folder, "artifact-built-" + digest + ".json");
    try {
      const previous = await readLocal(receipt);
      check(
        previous.plan === digest && equal(previous.target, target),
        "ARTIFACT_RECEIPT_REQUIRED",
      );
      return {
        status: "awaiting-artifact-observations",
        receipt,
        preflight,
        target,
        pending_targets: plan.pending_targets,
      };
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    let baseline = null;
    if (input.services.telemetry) {
      if (!v.baseline)
        return {
          status: "awaiting-prelaunch-baseline",
          preflight,
          target,
          pending_targets: plan.pending_targets,
        };
      const b = await readLocal(v.baseline);
      const time = Date.parse(b.observed_at);
      check(
        b.origin === resources.origin &&
          b.appId === input.app.app_id &&
          time >= Date.parse((await readLocal(preflight)).checked_at) &&
          time <= Date.now() &&
          Math.floor((Date.now() + 28800000) / 86400000) ===
            Math.floor((time + 28800000) / 86400000),
        "PRELAUNCH_BASELINE_TARGET_OR_TIME_MISMATCH",
      );
      const valid =
        b.api_http === 200 &&
        b.selected_app === input.app.app_id &&
        Number.isSafeInteger(b.today_active) &&
        b.today_active >= 0;
      baseline = {
        observed_at: b.observed_at,
        today_active: valid ? b.today_active : null,
      };
    }
    const resourceInput = await read(source.resource);
    const serviceSecrets = await read(
      join(dirname(source.resource), "service-credentials.json"),
    );
    const privateValues = [
      resourceInput.credentials?.SecretId,
      resourceInput.credentials?.SecretKey,
      resourceInput.credentials?.Token,
      ...Object.values(serviceSecrets.dashboard ?? {}),
      ...[
        ...credentials,
        ...(serviceSecrets.version_credentials ?? []),
      ].flatMap((k) => [k.app_key, k.app_secret]),
    ];
    // An exclusive marker prevents concurrent retries from starting an extra real client.
    try {
      await write(started, { plan: digest, target });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      return {
        status: "artifact-already-started-check-receipt",
        preflight,
        pending_targets: plan.pending_targets,
      };
    }
    let built;
    try {
      built = await launch(
        source.project,
        target,
        plan.artifact,
        privateValues,
      );
    } catch (error) {
      if (error.artifactNotStarted) await remove(started);
      throw error;
    }
    await write(receipt, { ...built, baseline, plan: digest, target });
    return {
      status: "awaiting-artifact-observations",
      receipt,
      preflight,
      target,
      pending_targets: plan.pending_targets,
    };
  }
  await verified();
  const built = await readLocal(
    join(folder, "artifact-built-" + digest + ".json"),
  );
  check(
    plan.artifact && built.plan === digest && equal(built.target, target),
    "ARTIFACT_RECEIPT_REQUIRED",
  );
  const origin = resources.origin;
  async function assessReceipt(receipt, identity, scope) {
    check(
      receipt.artifact?.sha256 === identity.sha256 &&
        equal(receipt.target, scope),
      "ARTIFACT_RECEIPT_REQUIRED",
    );
    const observed = await readLocal(receipt.observation);
    check(
      hash(observed) === receipt.observation_hash,
      "ARTIFACT_OBSERVATION_CHANGED",
    );
    return artifactResult({
      built: identity,
      target: scope,
      input,
      origin,
      observed,
    });
  }

  let receiptFile, result, newReceipt;
  if (command === "finish") {
    const observed = await readLocal(v.details);
    result = await artifactResult({ built, target, input, origin, observed });
    receiptFile = join(folder, "artifact-result-" + randomUUID() + ".json");
    newReceipt = {
      ...result,
      plan: digest,
      recorded_at: new Date().toISOString(),
      observation: localPath(v.details),
      observation_hash: hash(observed),
    };
  } else {
    receiptFile = localPath(v.evidence);
    const receipt = await readLocal(receiptFile);
    check(receipt.plan === digest, "ARTIFACT_RECEIPT_REQUIRED");
    result = await assessReceipt(receipt, built, target);
  }

  // Include older immutable receipts from the same local acceptance. They have no recorded_at.
  const names = new Set(await list(folder));
  if (newReceipt) names.add(basename(receiptFile));
  const observations = new Map();
  const executed = [];
  for (const name of names) {
    const path = join(folder, name);
    if (/^artifact-result-[\da-f-]+\.json$/i.test(name)) {
      const receipt =
        path === receiptFile && newReceipt ? newReceipt : await readLocal(path);
      const items = observations.get(receipt.plan) ?? [];
      items.push({ path, receipt, time: Date.parse(receipt.recorded_at) || 0 });
      observations.set(receipt.plan, items);
    } else if (/^first-release-plan-[\da-f-]+\.json$/i.test(name)) {
      const candidate = await readLocal(path);
      if (
        candidate.kind !== plan.kind ||
        candidate.binding !== binding ||
        candidate.local !== plan.local
      )
        continue;
      const id = hash(candidate);
      const proofName = "first-preflight-" + id + ".json";
      if (!names.has(proofName)) continue;
      const proof = await readLocal(join(folder, proofName));
      const time = Date.parse(proof.checked_at);
      if (
        proof.plan === id &&
        proof.status === "passed" &&
        equal(proof.target, candidate.scope) &&
        Number.isFinite(time)
      )
        executed.push({ id, plan: candidate, time });
    }
  }
  const newest = (items) => {
    const time = Math.max(...items.map((item) => item.time));
    return items.filter((item) => item.time === time);
  };

  async function streamPassed(scope) {
    const latestPlans = newest(
      executed.filter((entry) => equal(entry.plan.scope, scope)),
    );
    if (!latestPlans.length) return false;
    if (equal(scope, target) && !latestPlans.some(({ id }) => id === digest))
      throw new Error("ARTIFACT_PLAN_SUPERSEDED");
    let passed = true;
    for (const entry of latestPlans) {
      const recent = newest(observations.get(entry.id) ?? []);
      if (!entry.plan.artifact || !recent.length) return false;
      const identity =
        entry.id === digest
          ? built
          : await readLocal(
              join(folder, "artifact-built-" + entry.id + ".json"),
            );
      if (
        identity.plan !== entry.id ||
        !equal(identity.target, scope) ||
        hash(await readLocal(entry.plan.details)) !== entry.plan.details_hash ||
        (await getVersion(source.project, scope.platform)) !==
          entry.plan.project_version
      )
        return false;
      // On equal timestamps prefer the least successful observation for the displayed target.
      let selected;
      for (const item of recent) {
        const current =
          item.path === receiptFile
            ? result
            : await assessReceipt(item.receipt, identity, scope);
        if (current.status !== "passed") passed = false;
        const rank = { passed: 0, pending: 1, failed: 2 };
        if (!selected || rank[current.status] > rank[selected.result.status])
          selected = { result: current, path: item.path };
      }
      if (entry.id === digest && command === "handoff") {
        result = selected.result;
        receiptFile = selected.path;
      }
    }
    return passed;
  }

  const pending = [];
  for (const scope of input.targets) {
    let passed;
    try {
      passed = await streamPassed(scope);
    } catch (error) {
      // Inaccessible or changed sibling evidence leaves that platform pending.
      if (
        equal(scope, target) ||
        (error.code !== "ENOENT" &&
          ![
            "ARTIFACT_OBSERVATION_CHANGED",
            "ARTIFACT_RECEIPT_REQUIRED",
            "ARTIFACT_OBSERVATION_TARGET_MISMATCH",
            "ARTIFACT_FORMAT_REQUIRES_VERIFICATION",
            "INVALID_ARTIFACT",
          ].includes(error.message))
      )
        throw error;
    }
    if (!passed) {
      const { platform, arch, channel } = scope;
      pending.push({ platform, arch, channel });
    }
  }
  result = { ...result, receipt: receiptFile, pending_targets: pending };
  if (command === "finish") {
    await write(receiptFile, { ...newReceipt, pending_targets: pending });
    return result;
  }
  result.dashboard_url = input.services.telemetry
    ? origin + (resources.dashboardPath ?? "/dashboard")
    : null;
  if (input.services.telemetry) {
    result.dashboard_login = "missing";
    if (v.credentials && resources.dashboard_login_sha256) {
      let secretRecord;
      try {
        secretRecord = await read(v.credentials);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const token = secretRecord?.dashboard?.DASHBOARD_ACCESS_TOKEN;
      if (!token) return result;
      check(
        typeof token === "string" &&
          hash(token) === resources.dashboard_login_sha256,
        "DASHBOARD_CREDENTIAL_TARGET_MISMATCH",
      );
      // The CLI receipt is safe to log. An embedding with a customer-only output channel can deliver the one field.
      if (deliverDashboardToken) await deliverDashboardToken(token);
      result.dashboard_login = deliverDashboardToken
        ? "delivered"
        : "available-for-private-delivery";
    }
  }
  return result;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [cmd, ...args] = process.argv.slice(2);
  const { values } = parseArgs({
    args,
    options: Object.fromEntries(
      [
        "choice",
        "input",
        "evidence",
        "details",
        "confirm",
        "decision",
        "plan",
        "credentials",
        "baseline",
      ].map((k) => [k, { type: "string" }]),
    ),
  });
  runFlow(cmd, values)
    .then((v) => console.log(JSON.stringify(v)))
    .catch((e) => {
      const code = /^[A-Z_0-9]+$/.test(e.message)
        ? e.message
        : "ONBOARDING_STEP_FAILED";
      const fields = (e.fields ?? []).filter((k) =>
        /^release\.[a-zA-Z]+$/.test(k),
      );
      console.error(
        JSON.stringify({ code, ...(fields.length ? { fields } : {}) }),
      );
      process.exitCode = 1;
    });
}
