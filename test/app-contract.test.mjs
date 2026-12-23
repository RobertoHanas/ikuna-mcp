// Setup verification against the app's protocol revisions and version floor.
// Kept in its own file so these checks run in a clean process: the macOS-only
// subprocess tests in ikuna-mcp.test.mjs tear down their own children.
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compareVersions, verifySetup } from "../bin/ikuna-mcp.mjs";

const cliPath = fileURLToPath(new URL("../bin/ikuna-mcp.mjs", import.meta.url));
const HANDSHAKE_HELPER = `#!/usr/bin/env node
const { createInterface } = require("node:readline");
const revision = process.env.FAKE_PROTOCOL;
const lines = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === 1) {
    send({ jsonrpc: "2.0", id: 1, result: { protocolVersion: revision || request.params.protocolVersion } });
  } else if (request.id === 2) {
    send({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "health" }] } });
  } else if (request.id === 3) {
    send({ jsonrpc: "2.0", id: 3, result: { prompts: [] } });
  } else if (request.id === 4) {
    send({ jsonrpc: "2.0", id: 4, result: { structuredContent: { appReachable: true, status: "ready" } } });
  }
});
`;

// A running app whose helper completes the setup handshake and whose bundle
// reports \`version\`. \`defaults\` is stubbed the same way osascript is, because
// the real one reads Info.plist out of a macOS bundle.
async function handshakeFixture({ version = "1.3.1", versionReadable = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "ikuna-mcp-handshake-"));
  const appPath = join(root, "Ikuna.app");
  const helperPath = join(appPath, "Contents", "bin", "ikuna-mcp");
  await mkdir(join(appPath, "Contents", "bin"), { recursive: true });
  await writeFile(helperPath, HANDSHAKE_HELPER, { mode: 0o755 });
  await chmod(helperPath, 0o755);

  const osascriptPath = join(root, "osascript");
  await writeFile(
    osascriptPath,
    `#!/bin/sh\nprintf '%s' '${JSON.stringify({ runningPaths: [appPath], installedPath: appPath })}'\n`,
    { mode: 0o755 },
  );

  const defaultsPath = join(root, "defaults");
  await writeFile(
    defaultsPath,
    versionReadable ? `#!/bin/sh\nprintf '%s\\n' '${version}'\n` : "#!/bin/sh\nexit 1\n",
    { mode: 0o755 },
  );

  return { root, appPath, osascriptPath, defaultsPath };
}

const TEST_ENVIRONMENT_KEYS = ["NODE_ENV", "IKUNA_MCP_TEST_OSASCRIPT", "IKUNA_MCP_TEST_DEFAULTS", "FAKE_PROTOCOL"];

function runCli({ env = {} } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [cliPath], {
      env: { ...process.env, NODE_ENV: "test", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 7_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      resolveRun({ code, signal, stdout, stderr });
    });
    child.stdin.end("");
  });
}

async function withTestEnvironment(environment, run) {
  const previous = Object.fromEntries(TEST_ENVIRONMENT_KEYS.map((key) => [key, process.env[key]]));
  process.env.NODE_ENV = "test";
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const key of TEST_ENVIRONMENT_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

function verifyWith(fixture, protocol) {
  return withTestEnvironment(
    {
      IKUNA_MCP_TEST_OSASCRIPT: fixture.osascriptPath,
      IKUNA_MCP_TEST_DEFAULTS: fixture.defaultsPath,
      FAKE_PROTOCOL: protocol,
    },
    () => verifySetup(fixture.appPath),
  );
}

test("setup accepts the newest protocol revision the app supports", async () => {
  const fixture = await handshakeFixture({ version: "1.3.1" });
  const result = await verifyWith(fixture, "2026-07-28");
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /MCP 2026-07-28/u);
});

test("setup still accepts a build that only knows the legacy protocol revision", async () => {
  const fixture = await handshakeFixture({ version: "1.2.6" });
  const result = await verifyWith(fixture, "2025-11-25");
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /MCP 2025-11-25/u);
});

test("setup reports a protocol revision it does not know instead of calling the app ready", async () => {
  const fixture = await handshakeFixture({ version: "1.4.0" });
  const result = await verifyWith(fixture, "2026-09-30");
  assert.equal(result.ok, false);
  assert.match(result.message, /2026-09-30/u);
  assert.match(result.message, /2026-07-28, 2025-11-25/u);
});

test("setup refuses an app older than the minimum version", async () => {
  const fixture = await handshakeFixture({ version: "1.2.4" });
  const result = await verifyWith(fixture, undefined);
  assert.equal(result.ok, false);
  assert.match(result.message, /Ikuna 1\.2\.4 is older than 1\.2\.5/u);
  assert.match(result.message, /Update Ikuna/u);
});

test("setup accepts the minimum version itself", async () => {
  const fixture = await handshakeFixture({ version: "1.2.5" });
  const result = await verifyWith(fixture, undefined);
  assert.equal(result.ok, true, result.message);
});

test("an unreadable app version warns and does not block a working install", async () => {
  const fixture = await handshakeFixture({ versionReadable: false });
  const warnings = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { warnings.push(String(chunk)); return true; };
  let result;
  try {
    result = await verifyWith(fixture, undefined);
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.equal(result.ok, true, result.message);
  assert.match(warnings.join(""), /skipping the minimum version check/u);
});

test("compares app versions numerically", () => {
  assert.equal(compareVersions("1.2.4", "1.2.5"), -1);
  assert.equal(compareVersions("1.2.5", "1.2.5"), 0);
  assert.equal(compareVersions("1.3.1", "1.2.5"), 1);
  assert.equal(compareVersions("1.10", "1.9.9"), 1);
  assert.equal(compareVersions("2.0", "1.99.99"), 1);
  assert.equal(compareVersions("not-a-version", "1.2.5"), null);
});

test("the bridge refuses an old app before spawning its helper", { skip: process.platform === "darwin" ? false : "macOS-only path" }, async () => {
  const fixture = await handshakeFixture({ version: "1.2.0" });
  const result = await runCli({
    env: {
      IKUNA_MCP_TEST_OSASCRIPT: fixture.osascriptPath,
      IKUNA_MCP_TEST_DEFAULTS: fixture.defaultsPath,
      IKUNA_APP_PATH: fixture.appPath,
    },
  });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /older than 1\.2\.5/u);
});
