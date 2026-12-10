import { join } from "node:path";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  check,
  readPrivate,
  writePrivate,
} from "../../personal/private-files.mjs";
import { createPersonalApi, matchesFunction } from "../../personal/cloud.mjs";
const missing = (e) =>
  /^Tencent Cloud API error: ResourceNotFound(?:\.Function)?$/.test(e.message);
export const uuid = (s) =>
  typeof s === "string" &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);

export async function getCounterFunction(api, envId, name) {
  try {
    return await api("scf", "GetFunction", {
      Namespace: envId,
      FunctionName: name,
      ShowCode: "FALSE",
    });
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
}

function details(f, payload) {
  check(
    matchesFunction(f, { payload }) &&
      f.Role === payload.Role &&
      (f.InstallDependency === undefined ||
        f.InstallDependency === payload.InstallDependency) &&
      uuid(f.RequestId),
    "COUNTER_READBACK_MISMATCH",
  );
  return {
    functionId: f.FunctionId,
    name: f.FunctionName,
    namespace: f.Namespace,
    status: f.Status,
    type: f.Type,
    runtime: f.Runtime,
    handler: f.Handler,
    memoryMB: f.MemorySize,
    timeoutSeconds: f.Timeout,
    role: f.Role,
    installDependency: f.InstallDependency ?? null,
    description: f.Description,
    variableNames: f.Environment.Variables.map((v) => v.Key).sort(),
    allVariableValuesMatch: true,
    requestId: f.RequestId,
  };
}

export async function reconcileCounterFunction({
  mode,
  confirmedPlan,
  input,
  folder,
  api,
  functionLimit,
  payload,
  summary,
}) {
  const { plan: expected, name } = summary;
  const target = { envId: input.cloudbase.env_id };
  const prefix =
    name === "tauri-counter-dashboard"
      ? "counter-dashboard"
      : "counter-version";
  check(
    ["plan", "apply", "verify"].includes(mode) &&
      ["tauri-counter-dashboard", "tauri-counter-version-api"].includes(name) &&
      payload.FunctionName === name &&
      payload.EnvId === target.envId &&
      summary.envId === target.envId,
    "COUNTER_FUNCTION_BINDING_MISMATCH",
  );
  if (mode !== "plan")
    check(confirmedPlan === expected, "COUNTER_PLAN_CHANGED");
  let f = await getCounterFunction(api, target.envId, name);
  const requestFile = join(
    folder,
    prefix + "-submission-" + expected + ".json",
  );
  let submission;
  try {
    submission = await readPrivate(requestFile);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (mode === "plan") {
    if (f) details(f, payload);
    return {
      ...summary,
      action: f ? "verify-existing" : "create",
      state: f?.Status ?? "absent",
    };
  }
  const lock = join(folder, prefix + "-attempt-" + expected + ".json");
  if (mode === "apply" && !f && !submission) {
    const list = await api("scf", "ListFunctions", {
      Namespace: target.envId,
      Limit: 1,
      Offset: 0,
    });
    check(
      Number.isInteger(list.TotalCount) &&
        list.TotalCount >= 0 &&
        Number.isInteger(functionLimit) &&
        list.TotalCount < functionLimit,
      "COUNTER_FUNCTION_LIMIT",
    );
    const op = { service: "tcb", action: "CreateFunction", payload };
    let acquired = false;
    try {
      await writePrivate(lock, {
        plan: expected,
        at: new Date().toISOString(),
      });
      acquired = true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    if (acquired) {
      const created = await createPersonalApi(input, [op])(
        op.service,
        op.action,
        payload,
      );
      check(uuid(created.RequestId), "COUNTER_CREATE_RECEIPT_MISSING");
      submission = { plan: expected, requestId: created.RequestId };
      console.log(
        JSON.stringify({ submitted: name, requestId: created.RequestId }),
      );
      await writePrivate(requestFile, submission);
    }
  }
  for (let i = 0; i < 45; i++) {
    if (f?.Status === "Active") {
      const result = {
        ...summary,
        verified: details(f, payload),
        createRequestId: submission?.requestId ?? null,
        at: new Date().toISOString(),
      };
      const file = join(folder, prefix + "-verified-" + randomUUID() + ".json");
      await writePrivate(file, result);
      check(
        isDeepStrictEqual(await readPrivate(file), result),
        "COUNTER_LOCAL_RECEIPT_MISMATCH",
      );
      return { ...result, receipt: file };
    }
    check(
      !/fail|error|delet/i.test(f?.Status ?? ""),
      "COUNTER_FUNCTION_FAILED",
    );
    if (i) await delay(2500);
    f = await getCounterFunction(api, target.envId, name);
  }
  throw Error("COUNTER_FUNCTION_PENDING");
}
export async function counterCli(run, extraOptions = {}) {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(3),
      options: {
        ...extraOptions,
        file: { type: "string" },
        zip: { type: "string" },
        evidence: { type: "string" },
        expected: { type: "string" },
      },
    });
    console.log(JSON.stringify(await run(process.argv[2], values)));
  } catch (e) {
    const error = /^[A-Z_]+$/.test(e.message)
      ? e.message
      : (e.message.match(/^Tencent Cloud API error: ([A-Za-z0-9_.-]+)$/)?.[1] ??
        "COUNTER_REQUEST_OR_INPUT_FAILED");
    console.error(
      JSON.stringify({
        error,
        action: e.apiAction ?? null,
        requestId: uuid(e.apiRequestId) ? e.apiRequestId : null,
      }),
    );
    process.exitCode = 1;
  }
}
