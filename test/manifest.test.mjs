// Manifest guard: the npm package and the MCP Registry manifest must describe
// the same release. Pure file checks, no app and no macOS needed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const readText = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const readJSON = (path) => JSON.parse(readText(path));

const packageJSON = readJSON("package.json");
const serverJSON = readJSON("server.json");
const readme = readText("README.md");

// Every version-bearing field in server.json, including the legacy `versions`
// array shape, so a schema change cannot quietly drop one out of the guard.
function declaredVersions(manifest) {
  const versions = [];
  if (typeof manifest.version === "string") {
    versions.push({ field: "version", value: manifest.version });
  }
  const lists = [
    ["versions", Array.isArray(manifest.versions) ? manifest.versions : []],
    ["packages", Array.isArray(manifest.packages) ? manifest.packages : []],
  ];
  for (const [listName, entries] of lists) {
    entries.forEach((entry, index) => {
      if (entry && typeof entry.version === "string") {
        versions.push({ field: `${listName}[${index}].version`, value: entry.version });
      }
    });
  }
  return versions;
}

test("every server.json version matches package.json", () => {
  const versions = declaredVersions(serverJSON);
  assert.ok(
    versions.some(({ field }) => field === "version"),
    "server.json must declare a top-level version",
  );
  assert.ok(
    versions.some(({ field }) => field === "packages[0].version"),
    "server.json must declare packages[0].version",
  );
  for (const { field, value } of versions) {
    assert.equal(
      value,
      packageJSON.version,
      `server.json ${field} is ${value} but package.json is ${packageJSON.version}`,
    );
  }
});

test("the registry identity and the npm identity stay bound to each other", () => {
  // package.json name is the npm package name; server.json name is the Registry
  // name, which the Registry requires to equal mcpName. The package entry binds
  // the two: it must point at the npm package named in package.json.
  assert.equal(
    serverJSON.name,
    packageJSON.mcpName,
    "server.json name must equal package.json mcpName",
  );
  assert.ok(
    Array.isArray(serverJSON.packages) && serverJSON.packages.length > 0,
    "server.json must list at least one package",
  );
  const npmPackage = serverJSON.packages[0];
  assert.equal(npmPackage.registryType, "npm");
  assert.equal(
    npmPackage.identifier,
    packageJSON.name,
    "server.json packages[0].identifier must be the npm package name",
  );
});

test("the registry website is the package homepage", () => {
  assert.equal(
    serverJSON.websiteUrl,
    packageJSON.homepage,
    "server.json websiteUrl must equal package.json homepage",
  );
});

test("the homepage is the product page, not the npm listing", () => {
  const host = new URL(packageJSON.homepage).hostname.toLowerCase();
  const npmHosts = ["npmjs.com", "npmjs.org", "npmjs.net"];
  assert.ok(
    !npmHosts.some((blocked) => host === blocked || host.endsWith(`.${blocked}`)),
    `package.json homepage must be the product page, found ${packageJSON.homepage}`,
  );
});

test("the README does not name a release version", () => {
  const versions = [...readme.matchAll(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?\b/g)].map((match) => match[0]);
  assert.deepEqual(
    versions,
    [],
    `README.md must not name a version (${versions.join(", ")}); versions live in package.json and server.json`,
  );
});
