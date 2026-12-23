// Bridge <-> app contract guard. CONTRACT.md records what these checks can and
// cannot prove, and where the real end-to-end check lives. Everything here runs
// from this repository alone: no app, no macOS, no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { knownClientIDs } from "../bin/setup.mjs";

const readText = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const bridge = readText("bin/ikuna-mcp.mjs");
const setup = readText("bin/setup.mjs");
const readme = readText("README.md");
const contract = readText("CONTRACT.md");

const HELPER_RELATIVE_PATH = "Contents/bin/ikuna-mcp";

test("setup negotiates one MCP protocol revision and verifies that same revision", () => {
  const revisions = [...new Set([...bridge.matchAll(/"(\d{4}-\d{2}-\d{2})"/g)].map((match) => match[1]))];
  assert.equal(
    revisions.length,
    1,
    `bin/ikuna-mcp.mjs must name exactly one protocol revision, found ${revisions.join(", ") || "none"}`,
  );
  assert.match(
    bridge,
    new RegExp(`protocolVersion: "${revisions[0]}"`),
    "the setup handshake must request the revision it then requires in the reply",
  );
  assert.ok(
    contract.includes(`\`${revisions[0]}\``),
    `CONTRACT.md must record the revision the bridge verifies (${revisions[0]})`,
  );
});

test("setup treats the app's health tool as the readiness contract", () => {
  assert.match(
    bridge,
    /method: "tools\/call", params: \{ name: "health"/,
    "setup verification must call the app's health tool",
  );
  assert.match(bridge, /appReachable !== true/, "setup verification must require appReachable");
  assert.match(bridge, /status !== "ready"/, "setup verification must require status ready");
  assert.ok(contract.includes("health"), "CONTRACT.md must record the health readiness contract");
});

test("the bridge resolves the helper path the README documents", () => {
  const declared = bridge.match(/const HELPER_RELATIVE_PATH = "([^"]+)"/);
  assert.ok(declared, "bin/ikuna-mcp.mjs must declare HELPER_RELATIVE_PATH");
  assert.equal(declared[1], HELPER_RELATIVE_PATH);
  assert.ok(
    readme.includes(HELPER_RELATIVE_PATH),
    `README.md must document the helper path ${HELPER_RELATIVE_PATH}`,
  );
  assert.ok(
    contract.includes(HELPER_RELATIVE_PATH),
    "CONTRACT.md must document the helper path the bridge requires",
  );
});

test("the schema repair keys off the app's read-tool annotation", () => {
  assert.match(
    bridge,
    /annotations\?\.readOnlyHint !== true/,
    "the bridge must only relax schemas for tools the app marks readOnlyHint",
  );
  assert.ok(contract.includes("readOnlyHint"), "CONTRACT.md must record the readOnlyHint dependency");
});

test("every client the setup flow supports is named in the README", () => {
  const displayNames = [...setup.matchAll(/displayName: "([^"]+)"/g)].map((match) => match[1]);
  assert.ok(displayNames.length >= 4, "setup must support the documented client set");
  for (const name of displayNames) {
    assert.ok(readme.includes(name), `README.md must name ${name}`);
  }
  assert.deepEqual(knownClientIDs().sort(), ["claude-code", "claude-desktop", "codex", "cursor"]);
});

test("the environment variables the README documents are the ones the bridge reads", () => {
  const documented = [...new Set([...readme.matchAll(/IKUNA_[A-Z_]+/g)].map((match) => match[0]))];
  assert.ok(documented.includes("IKUNA_APP_PATH"), "README.md must document IKUNA_APP_PATH");
  assert.ok(documented.includes("IKUNA_MCP_CLIENT_ID"), "README.md must document IKUNA_MCP_CLIENT_ID");
  const source = `${bridge}\n${setup}`;
  for (const name of documented) {
    assert.ok(source.includes(name), `${name} is documented but never read by the bridge`);
  }
});

test("CONTRACT.md names the app-side files the bridge depends on", () => {
  const appSidePaths = [
    "LocalPackages/IkunaAutomationCore/Sources/IkunaAutomationCore/AutomationContract.swift",
    "LocalPackages/IkunaAutomationCore/Sources/IkunaAutomationCore/AutomationToolCatalog.swift",
    "scripts/mcp-smoke-test.mjs",
  ];
  for (const path of appSidePaths) {
    assert.ok(contract.includes(path), `CONTRACT.md must name ${path}`);
  }
});
