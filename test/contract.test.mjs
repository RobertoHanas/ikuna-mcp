// Bridge <-> app contract guard. CONTRACT.md records what these checks can and
// cannot prove, and where the real end-to-end check lives. Everything here runs
// from this repository alone: no app, no macOS, no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { knownClientIDs } from "../bin/setup.mjs";
import { MINIMUM_APP_VERSION, SUPPORTED_PROTOCOL_VERSIONS, compareVersions } from "../bin/ikuna-mcp.mjs";

const readText = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const bridge = readText("bin/ikuna-mcp.mjs");
const setup = readText("bin/setup.mjs");
const readme = readText("README.md");
const contract = readText("CONTRACT.md");

const HELPER_RELATIVE_PATH = "Contents/bin/ikuna-mcp";
// Mirrors AutomationContract.supportedProtocolVersions in IkunaMacOS. Pinned
// here on purpose: the source scan alone cannot notice a revision being dropped,
// because the literal would disappear from both sides at once.
const APP_PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25"];

test("the bridge knows every protocol revision the app supports", () => {
  assert.deepEqual(
    [...SUPPORTED_PROTOCOL_VERSIONS].sort(),
    [...APP_PROTOCOL_VERSIONS].sort(),
    "the bridge's list must mirror the app's supportedProtocolVersions",
  );
  const revisions = [...new Set([...bridge.matchAll(/"(\d{4}-\d{2}-\d{2})"/g)].map((match) => match[1]))];
  assert.deepEqual(
    [...revisions].sort(),
    [...SUPPORTED_PROTOCOL_VERSIONS].sort(),
    `bin/ikuna-mcp.mjs names ${revisions.join(", ") || "no revision"} but exports ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}`,
  );
  assert.match(
    bridge,
    /protocolVersion: PREFERRED_PROTOCOL_VERSION/,
    "setup must negotiate the newest revision rather than a literal",
  );
  for (const revision of SUPPORTED_PROTOCOL_VERSIONS) {
    assert.ok(
      contract.includes(`\`${revision}\``),
      `CONTRACT.md must record protocol revision ${revision}`,
    );
  }
});

test("the app version floor is declared and recorded", () => {
  assert.equal(
    compareVersions(MINIMUM_APP_VERSION, "1.2.5"),
    0,
    "the floor is 1.2.5, the first build with AI Connections out of beta; changing it must be deliberate",
  );
  assert.match(bridge, /CFBundleShortVersionString/, "the gate must read the bundle's own version");
  assert.ok(contract.includes(MINIMUM_APP_VERSION), "CONTRACT.md must record the minimum app version");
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
