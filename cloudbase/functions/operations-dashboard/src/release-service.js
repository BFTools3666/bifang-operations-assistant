"use strict";
const { createHmac } = require("node:crypto");
const { extractRuntimeSdkContext } = require("./reader");
function releaseToken(accessHash, envId) {
  if (!/^[a-f0-9]{64}$/i.test(accessHash || "") || !envId)
    throw new Error("invalid_release_binding");
  return createHmac("sha256", Buffer.from(accessHash, "hex"))
    .update("dashboard-version-service/v1/" + envId)
    .digest("hex");
}
async function invokeRelease(data, runtimeContext, envId, request = fetch) {
  if (typeof envId !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(envId))
    throw new Error("invalid_release_binding");
  const context =
    extractRuntimeSdkContext(runtimeContext) ||
    extractRuntimeSdkContext({ environment: process.env });
  if (!context) throw new Error("release_runtime_credentials_unavailable");
  const { secretId, secretKey, token } = context.extendedContext.tmpSecret;
  const host = envId + ".api.tcloudbasegateway.com";
  const url = "https://" + host + "/v1/functions/application-version-api";
  const headers = { host, "content-type": "application/json" };
  const { sign } = require("@cloudbase/signature-nodejs");
  const { authorization, timestamp } = sign({
    secretId,
    secretKey,
    method: "POST",
    url,
    headers,
    params: data,
    isCloudApi: true,
  });
  const response = await request(url, {
    method: "POST",
    headers: {
      ...headers,
      authorization: `${authorization}, Timestamp=${timestamp}, Token=${token}`,
    },
    body: JSON.stringify(data),
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("release_gateway_http_" + response.status);
  }
  return response.json();
}
module.exports = { releaseToken, invokeRelease };
