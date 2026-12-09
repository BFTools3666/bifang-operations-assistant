// Optional customer-project adapter. Run with an explicit path to a Mint Notes
// checkout that already has its frontend built and Playwright installed.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";

test("Mint Notes frontend stays idle and requests one update check per launch or manual click", async (t) => {
  assert.ok(
    process.argv[2],
    "Usage: node tests/adapters/mint-notes-idle.mjs <customer-project-path>",
  );
  const project = resolve(process.argv[2]);
  const { chromium } = createRequire(join(project, "package.json"))(
    "playwright",
  );
  const browser = await chromium.launch(
    process.env.MINT_TEST_BROWSER_PATH
      ? { executablePath: process.env.MINT_TEST_BROWSER_PATH }
      : process.platform === "win32"
        ? { channel: "msedge" }
        : {},
  );
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  const origin = "https://client.test";
  const unexpectedRequests = [];
  let requestCount = 0;
  await context.route("**/*", async (route) => {
    requestCount++;
    const url = new URL(route.request().url());
    const asset = /^\/assets\/[a-zA-Z0-9_.-]+\.(?:css|js)$/.test(url.pathname);
    if (
      url.origin !== origin ||
      route.request().method() !== "GET" ||
      (url.pathname !== "/" && !asset)
    ) {
      unexpectedRequests.push(route.request().resourceType());
      return route.abort();
    }
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    await route.fulfill({
      body: await readFile(join(project, "dist", file)),
      contentType: file.endsWith(".html")
        ? "text/html"
        : file.endsWith(".css")
          ? "text/css"
          : "text/javascript",
    });
  });
  const commands = [];
  await context.exposeBinding("testInvoke", (_source, cmd) => {
    // Count calls at the real UI/native boundary. The native transport and
    // daily reservation are outside this frontend run.
    if (cmd === "service_version") return "1.0.0";
    if (cmd === "plugin:event|listen") return 1;
    commands.push(cmd);
    if (cmd === "report_daily_active") return;
    if (cmd === "check_update")
      return { currentVersion: "1.0.0", update: false, stopUpdate: false };
    throw Error("Unexpected native command");
  });
  await context.addInitScript(() => {
    window.isTauri = true;
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" } },
      transformCallback: () => 1,
      invoke: (cmd) => window.testInvoke(cmd),
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.clock.install({ time: new Date("2026-09-04T00:00:00Z") });
  await page.goto(origin);
  const button = page.locator("#check-update");
  const ready = () =>
    page.waitForFunction(
      () => document.querySelector("#check-update")?.disabled === false,
    );
  const check = (updates, telemetry) => {
    assert.deepEqual(
      [...commands].sort(),
      [
        ...Array(updates).fill("check_update"),
        ...Array(telemetry).fill("report_daily_active"),
      ].sort(),
    );
    assert.deepEqual(unexpectedRequests, []);
    assert.deepEqual(errors, []);
  };
  async function idle(hours, updates, telemetry) {
    const before = requestCount;
    for (let hour = 0; hour < hours; hour++) {
      await page.clock.fastForward(60 * 60 * 1000);
      check(updates, telemetry);
      assert.equal(requestCount, before);
    }
  }
  await ready();
  check(1, 1);
  await idle(8, 1, 1);
  await button.click();
  await ready();
  check(2, 1);
  await page.reload();
  await ready();
  check(3, 2);
  await idle(48, 3, 2);
});
