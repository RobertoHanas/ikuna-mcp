import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
  APPCAST_URL,
  BUNDLE_ID,
  DOWNLOAD_URL,
  EXIT_FAILED,
  EXIT_INSTALLED,
  EXIT_NOTHING_DONE,
  InstallError,
  assertAllowedDownloadUrl,
  evaluateSignatureEvidence,
  parseAppcast,
  parseInstallArguments,
  readAppcastExpectation,
  runInstall,
} from "../bin/install.mjs";

const TEAM_ID = "ABCDE12345";
const DMG_BYTES = Buffer.from("pretend this is a disk image");

function appcastXml({ url = DOWNLOAD_URL, length = DMG_BYTES.length, version = "1.3.0", build = "98" } = {}) {
  return `<?xml version="1.0" standalone="yes"?>
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0">
  <channel>
    <title>Ikuna</title>
    <item>
      <title>${version}</title>
      <sparkle:version>${build}</sparkle:version>
      <sparkle:shortVersionString>${version}</sparkle:shortVersionString>
      <enclosure url="${url}" length="${length}" type="application/octet-stream" sparkle:edSignature="c2ln"/>
    </item>
    <item>
      <title>older</title>
      <sparkle:version>95</sparkle:version>
      <enclosure url="https://downloads.brnsft.com/Ikuna-old.dmg" length="1" type="application/octet-stream"/>
    </item>
  </channel>
</rss>`;
}

function streamOf(buffer) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(buffer));
      controller.close();
    },
  });
}

function fakeResponse({ status = 200, body = "", headers = {} } = {}) {
  const headerMap = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headerMap.get(String(name).toLowerCase()) ?? null },
    text: async () => body,
    body: streamOf(Buffer.from(body)),
  };
}

function fakeFetch({ xml = appcastXml(), dmg = DMG_BYTES, dmgStatus = 200, dmgBytes } = {}) {
  const calls = [];
  const impl = async (url) => {
    calls.push(String(url));
    if (String(url) === APPCAST_URL) return fakeResponse({ body: xml });
    if (String(url) === DOWNLOAD_URL) {
      const body = dmgBytes ?? dmg;
      return fakeResponse({
        status: dmgStatus,
        body,
        headers: { "content-length": body.length },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  impl.calls = calls;
  return impl;
}

function displayText({ teamIdentifier = TEAM_ID, identifier = BUNDLE_ID, authority = `Developer ID Application: BRNSFT (${TEAM_ID})`, flags = "0x10000(runtime)" } = {}) {
  return [
    "Executable=/mnt/Ikuna.app/Contents/MacOS/Ikuna",
    `Identifier=${identifier}`,
    "Format=app bundle with Mach-O universal (arm64 x86_64)",
    `CodeDirectory v=20500 size=163854 flags=${flags} hashes=5121+5 location=embedded`,
    `Authority=${authority}`,
    "Authority=Developer ID Certification Authority",
    "Authority=Apple Root CA",
    `TeamIdentifier=${teamIdentifier}`,
    "Sealed Resources version=2 rules=13 files=412",
  ].join("\n");
}

function gatekeeperText({ ok = true, teamIdentifier = TEAM_ID } = {}) {
  return ok
    ? `/mnt/Ikuna.app: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: BRNSFT (${teamIdentifier})`
    : "/mnt/Ikuna.app: rejected\nsource=Unnotarized Developer ID";
}

function fakeExec(state = {}) {
  const calls = [];
  const exec = async (file, args) => {
    calls.push([file, ...args].join(" "));
    const ok = (stdout = "", stderr = "") => ({ file, code: 0, stdout, stderr });
    if (file === "/usr/bin/pgrep") return { file, code: state.running ? 0 : 1, stdout: "", stderr: "" };
    if (file === "/usr/bin/hdiutil") {
      if (args[0] === "attach") {
        const mountPoint = args[args.indexOf("-mountpoint") + 1];
        await mkdir(join(mountPoint, "Ikuna.app", "Contents"), { recursive: true });
        await writeFile(join(mountPoint, "Ikuna.app", "Contents", "Info.plist"), "plist");
        return ok();
      }
      return ok();
    }
    if (file === "/usr/bin/ditto") {
      await cp(args[0], args[1], { recursive: true });
      return ok();
    }
    if (file === "/usr/bin/codesign") {
      if (args[0] === "--verify") {
        return {
          file,
          code: state.signatureBroken ? 1 : 0,
          stdout: "",
          stderr: state.signatureBroken ? "code object is not signed at all" : "",
        };
      }
      return ok("", displayText(state.display));
    }
    if (file === "/usr/sbin/spctl") {
      return {
        file,
        code: state.gatekeeperOk === false ? 3 : 0,
        stdout: "",
        stderr: gatekeeperText({ ok: state.gatekeeperOk !== false, teamIdentifier: state.gatekeeperTeam ?? TEAM_ID }),
      };
    }
    if (file === "/usr/libexec/PlistBuddy") {
      const key = args[1].replace("Print :", "");
      const values = {
        CFBundleIdentifier: state.plistBundleId ?? BUNDLE_ID,
        CFBundleShortVersionString: state.version ?? "1.3.0",
        CFBundleVersion: "98",
      };
      return ok(values[key] ?? "");
    }
    return { file, code: 1, stdout: "", stderr: `unexpected command ${file}` };
  };
  exec.calls = calls;
  return exec;
}

function capture() {
  let text = "";
  return { output: { write(chunk) { text += chunk; } }, value: () => text };
}

function fakeStdin({ isTTY = false, answer = "" } = {}) {
  return {
    isTTY,
    setEncoding() {},
    on(event, handler) {
      if (event === "data" && answer) setTimeout(() => handler(`${answer}\n`), 0);
    },
    once() {},
    off() {},
    pause() {},
  };
}

async function installSandbox() {
  const root = await mkdtemp(join(tmpdir(), "ikuna-install-test-"));
  const appDir = join(root, "Applications");
  const homeDirectory = join(root, "home");
  const tempRoot = join(root, "tmp");
  await mkdir(appDir, { recursive: true });
  await mkdir(homeDirectory, { recursive: true });
  await mkdir(tempRoot, { recursive: true });
  return { root, appDir, homeDirectory, tempRoot };
}

test("parses the install flags and rejects anything unknown", () => {
  assert.deepEqual(parseInstallArguments([]), {
    action: "install",
    yes: false,
    dryRun: false,
    update: false,
    verifyOnly: false,
    appDir: "/Applications",
    appPath: undefined,
    teamId: "",
  });
  const parsed = parseInstallArguments(["--yes", "--update", "--app-dir", "/tmp/apps", "--team-id", TEAM_ID]);
  assert.equal(parsed.yes, true);
  assert.equal(parsed.update, true);
  assert.equal(parsed.appDir, "/tmp/apps");
  assert.equal(parsed.teamId, TEAM_ID);
  assert.equal(parseInstallArguments(["--help"]).action, "help");
  assert.throws(() => parseInstallArguments(["--frobnicate"]), InstallError);
  assert.throws(() => parseInstallArguments(["--team-id", "short"]), InstallError);
});

test("only allows https downloads from the pinned host", () => {
  assert.equal(assertAllowedDownloadUrl(DOWNLOAD_URL).hostname, "downloads.brnsft.com");
  assert.throws(() => assertAllowedDownloadUrl("http://downloads.brnsft.com/Ikuna.dmg"), /only https/u);
  assert.throws(() => assertAllowedDownloadUrl("https://downloads.brnsft.com.evil.test/Ikuna.dmg"), /only downloads\.brnsft\.com/u);
  assert.throws(() => assertAllowedDownloadUrl("https://example.com/Ikuna.dmg"), /only downloads\.brnsft\.com/u);
  assert.throws(() => assertAllowedDownloadUrl("https://downloads.brnsft.com:8443/Ikuna.dmg"), /default https port/u);
  // A redirect target is resolved against the current URL and re-validated.
  assert.equal(
    assertAllowedDownloadUrl("/Ikuna.dmg", { base: "https://downloads.brnsft.com/appcast.xml" }).href,
    DOWNLOAD_URL,
  );
  assert.throws(
    () => assertAllowedDownloadUrl("https://evil.test/Ikuna.dmg", { base: DOWNLOAD_URL }),
    /only downloads\.brnsft\.com/u,
  );
});

test("reads the newest release out of the appcast", () => {
  const expectation = parseAppcast(appcastXml());
  assert.equal(expectation.url, DOWNLOAD_URL);
  assert.equal(expectation.length, DMG_BYTES.length);
  assert.equal(expectation.version, "1.3.0");
  assert.equal(expectation.build, "98");
  assert.throws(() => parseAppcast("<rss></rss>"), /no releases/u);
  assert.throws(() => parseAppcast("<rss><item><title>x</title></item></rss>"), /no download/u);
  assert.throws(() => parseAppcast(`<rss><item><enclosure url="${DOWNLOAD_URL}"/></item></rss>`), /does not declare its size/u);
});

test("refuses to install when the appcast points somewhere else", async () => {
  await assert.rejects(
    readAppcastExpectation({ fetchImpl: fakeFetch({ xml: appcastXml({ url: "https://evil.test/Ikuna.dmg" }) }) }),
    /only downloads/u,
  );
  await assert.rejects(
    readAppcastExpectation({ fetchImpl: async () => fakeResponse({ status: 500 }) }),
    /Nothing was downloaded/u,
  );
  await assert.rejects(
    readAppcastExpectation({ fetchImpl: async () => { throw new Error("offline"); } }),
    /Could not read the Ikuna appcast/u,
  );
});

test("accepts a signed, notarized, hardened bundle", () => {
  const evidence = evaluateSignatureEvidence({
    verify: { code: 0, stdout: "", stderr: "" },
    display: { code: 0, stdout: "", stderr: displayText() },
    gatekeeper: { code: 0, stdout: "", stderr: gatekeeperText() },
    bundleId: BUNDLE_ID,
  });
  assert.equal(evidence.ok, true, evidence.problems.join("; "));
  assert.equal(evidence.teamIdentifier, TEAM_ID);
  assert.equal(evidence.authority, `Developer ID Application: BRNSFT (${TEAM_ID})`);
});

test("fails closed on every signature and notarization problem", () => {
  const base = {
    verify: { code: 0, stdout: "", stderr: "" },
    display: { code: 0, stdout: "", stderr: displayText() },
    gatekeeper: { code: 0, stdout: "", stderr: gatekeeperText() },
    bundleId: BUNDLE_ID,
  };
  const cases = [
    [{ verify: { code: 1, stdout: "", stderr: "code object is not signed at all" } }, /does not verify/u],
    [{ display: { code: 0, stdout: "", stderr: displayText({ identifier: "com.example.other" }) } }, /not com\.brnsft/u],
    [{ display: { code: 0, stdout: "", stderr: displayText({ authority: "Apple Development: Someone (ABCDE12345)" }) } }, /not a Developer ID Application/u],
    [{ display: { code: 0, stdout: "", stderr: displayText({ flags: "0x0(none)" }) } }, /hardened runtime/u],
    [{ display: { code: 0, stdout: "", stderr: displayText({ teamIdentifier: "not set" }) } }, /no Apple Developer Team ID/u],
    [{ gatekeeper: { code: 3, stdout: "", stderr: gatekeeperText({ ok: false }) } }, /Gatekeeper does not accept/u],
    [{ gatekeeper: { code: 0, stdout: "", stderr: "accepted\nsource=Unnotarized Developer ID" } }, /not a notarized Developer ID/u],
    [{ gatekeeper: { code: 0, stdout: "", stderr: "accepted\nsource=Developer ID" } }, /not a notarized Developer ID/u],
  ];
  for (const [override, pattern] of cases) {
    const evidence = evaluateSignatureEvidence({ ...base, ...override });
    assert.equal(evidence.ok, false, `expected a failure for ${pattern}`);
    assert.match(evidence.problems.join("; "), pattern);
  }
});

test("the team pin rejects a different team", () => {
  const evidence = evaluateSignatureEvidence({
    verify: { code: 0, stdout: "", stderr: "" },
    display: { code: 0, stdout: "", stderr: displayText({ teamIdentifier: "ZZZZZZZZZZ" }) },
    gatekeeper: { code: 0, stdout: "", stderr: gatekeeperText({ teamIdentifier: "ZZZZZZZZZZ" }) },
    bundleId: BUNDLE_ID,
    expectedTeamId: TEAM_ID,
  });
  assert.equal(evidence.ok, false);
  assert.match(evidence.problems.join("; "), /not ABCDE12345/u);
});

test("does not download without confirmation", async () => {
  const sandbox = await installSandbox();
  const fetchImpl = fakeFetch();
  const out = capture();
  const err = capture();
  const code = await runInstall({
    argv: [],
    platform: "darwin",
    stdout: out.output,
    stderr: err.output,
    stdin: fakeStdin({ isTTY: false }),
    fetchImpl,
    exec: fakeExec(),
    homeDirectory: sandbox.homeDirectory,
    tempRoot: sandbox.tempRoot,
    stdinIsTTY: false,
  });
  assert.equal(code, EXIT_NOTHING_DONE);
  assert.match(err.value(), /not an interactive terminal/u);
  // The appcast is read first so the prompt can name the version and size. The
  // disk image itself must never be fetched without an answer.
  assert.deepEqual(fetchImpl.calls, [APPCAST_URL], "the disk image must not be fetched without consent");
});

test("a declined prompt installs nothing", async () => {
  const sandbox = await installSandbox();
  const fetchImpl = fakeFetch();
  const code = await runInstall({
    argv: [],
    platform: "darwin",
    stdout: capture().output,
    stderr: capture().output,
    stdin: fakeStdin({ isTTY: true, answer: "n" }),
    fetchImpl,
    exec: fakeExec(),
    homeDirectory: sandbox.homeDirectory,
    tempRoot: sandbox.tempRoot,
    stdinIsTTY: true,
  });
  assert.equal(code, EXIT_NOTHING_DONE);
  assert.deepEqual(fetchImpl.calls, [APPCAST_URL], "a declined prompt must not download the disk image");
});

test("a dry run prints the plan and downloads nothing", async () => {
  const sandbox = await installSandbox();
  const fetchImpl = fakeFetch();
  const out = capture();
  const code = await runInstall({
    argv: ["--dry-run"],
    platform: "darwin",
    stdout: out.output,
    stderr: capture().output,
    fetchImpl,
    exec: fakeExec(),
    homeDirectory: sandbox.homeDirectory,
    tempRoot: sandbox.tempRoot,
  });
  assert.equal(code, EXIT_INSTALLED);
  assert.match(out.value(), /Dry run/u);
  assert.match(out.value(), /Ikuna 1\.3\.0 \(build 98\)/u);
  assert.deepEqual(fetchImpl.calls, [APPCAST_URL]);
});

test("installs a verified app and leaves no staging files behind", async () => {
  const sandbox = await installSandbox();
  const exec = fakeExec();
  const out = capture();
  const code = await runInstall({
    argv: ["--yes", "--app-dir", sandbox.appDir],
    platform: "darwin",
    stdout: out.output,
    stderr: capture().output,
    fetchImpl: fakeFetch(),
    exec,
    homeDirectory: sandbox.homeDirectory,
    tempRoot: sandbox.tempRoot,
  });

  assert.equal(code, EXIT_INSTALLED, out.value());
  assert.deepEqual(await readdir(sandbox.appDir), ["Ikuna.app"]);
  assert.equal((await stat(join(sandbox.appDir, "Ikuna.app", "Contents", "Info.plist"))).isFile(), true);
  assert.deepEqual(await readdir(sandbox.tempRoot), [], "the download and mount point must be removed");
  assert.match(out.value(), /Installed Ikuna 1\.3\.0/u);
  assert.match(out.value(), /npx -y ikuna-mcp/u);
  assert.ok(exec.calls.some((call) => call.startsWith("/usr/sbin/spctl --assess --type execute")));
});

test("stops when the download does not match the appcast size", async () => {
  const sandbox = await installSandbox();
  const err = capture();
  const code = await runInstall({
    argv: ["--yes", "--app-dir", sandbox.appDir],
    platform: "darwin",
    stdout: capture().output,
    stderr: err.output,
    fetchImpl: fakeFetch({ dmg: Buffer.from("short") }),
    exec: fakeExec(),
    homeDirectory: sandbox.homeDirectory,
    tempRoot: sandbox.tempRoot,
  });

  assert.equal(code, EXIT_FAILED);
  assert.match(err.value(), /appcast advertises/u);
  assert.deepEqual(await readdir(sandbox.appDir), []);
  assert.deepEqual(await readdir(sandbox.tempRoot), []);
});

test("stops before copying when the signature does not verify", async () => {
  const sandbox = await installSandbox();
  const err = capture();
  const exec = fakeExec({ signatureBroken: true });
  const code = await runInstall({
    argv: ["--yes", "--app-dir", sandbox.appDir],
    platform: "darwin",
    stdout: capture().output,
    stderr: err.output,
    fetchImpl: fakeFetch(),
    exec,
    homeDirectory: sandbox.homeDirectory,
    tempRoot: sandbox.tempRoot,
  });

  assert.equal(code, EXIT_FAILED);
  assert.match(err.value(), /Refusing to install/u);
  assert.deepEqual(await readdir(sandbox.appDir), []);
  assert.equal(exec.calls.some((call) => call.startsWith("/usr/bin/ditto")), false, "nothing may be copied");
  assert.deepEqual(await readdir(sandbox.tempRoot), []);
});

test("stops when Gatekeeper does not accept the app", async () => {
  const sandbox = await installSandbox();
  const err = capture();
  const code = await runInstall({
    argv: ["--yes", "--app-dir", sandbox.appDir],
    platform: "darwin",
    stdout: capture().output,
    stderr: err.output,
    fetchImpl: fakeFetch(),
    exec: fakeExec({ gatekeeperOk: false }),
    homeDirectory: sandbox.homeDirectory,
    tempRoot: sandbox.tempRoot,
  });

  assert.equal(code, EXIT_FAILED);
  assert.match(err.value(), /Gatekeeper does not accept the bundle/u);
  assert.match(err.value(), /Unnotarized Developer ID/u);
  assert.deepEqual(await readdir(sandbox.appDir), []);
});

test("will not install over an existing Ikuna without --update", async () => {
  const sandbox = await installSandbox();
  await mkdir(join(sandbox.appDir, "Ikuna.app"), { recursive: true });
  const err = capture();
  const code = await runInstall({
    argv: ["--yes", "--app-dir", sandbox.appDir],
    platform: "darwin",
    stdout: capture().output,
    stderr: err.output,
    fetchImpl: fakeFetch(),
    exec: fakeExec(),
    homeDirectory: sandbox.homeDirectory,
    tempRoot: sandbox.tempRoot,
  });
  assert.equal(code, EXIT_NOTHING_DONE);
  assert.match(err.value(), /already installed/u);
});

test("refuses while Ikuna is running", async () => {
  const sandbox = await installSandbox();
  const err = capture();
  const code = await runInstall({
    argv: ["--yes"],
    platform: "darwin",
    stdout: capture().output,
    stderr: err.output,
    fetchImpl: fakeFetch(),
    exec: fakeExec({ running: true }),
    homeDirectory: sandbox.homeDirectory,
    tempRoot: sandbox.tempRoot,
  });
  assert.equal(code, EXIT_NOTHING_DONE);
  assert.match(err.value(), /Ikuna is running/u);
});

test("verify-only reports a good installation and a bad one", async () => {
  const sandbox = await installSandbox();
  await mkdir(join(sandbox.appDir, "Ikuna.app", "Contents"), { recursive: true });
  await writeFile(join(sandbox.appDir, "Ikuna.app", "Contents", "Info.plist"), "plist");
  const appPath = join(sandbox.appDir, "Ikuna.app");

  const good = capture();
  assert.equal(
    await runInstall({
      argv: ["--verify-only", "--app-path", appPath],
      platform: "darwin",
      stdout: good.output,
      stderr: capture().output,
      exec: fakeExec(),
      homeDirectory: sandbox.homeDirectory,
      tempRoot: sandbox.tempRoot,
    }),
    EXIT_INSTALLED,
  );
  assert.match(good.value(), /signed, notarized and intact/u);

  const bad = capture();
  assert.equal(
    await runInstall({
      argv: ["--verify-only", "--app-path", appPath],
      platform: "darwin",
      stdout: capture().output,
      stderr: bad.output,
      exec: fakeExec({ gatekeeperOk: false }),
      homeDirectory: sandbox.homeDirectory,
      tempRoot: sandbox.tempRoot,
    }),
    EXIT_FAILED,
  );
  assert.match(bad.value(), /did not pass verification/u);
});

test("the download is capped", async () => {
  const sandbox = await installSandbox();
  const err = capture();
  const code = await runInstall({
    argv: ["--yes"],
    platform: "darwin",
    stdout: capture().output,
    stderr: err.output,
    fetchImpl: fakeFetch({ xml: appcastXml({ length: 512 * 1024 * 1024 + 1 }) }),
    exec: fakeExec(),
    homeDirectory: sandbox.homeDirectory,
    tempRoot: sandbox.tempRoot,
  });
  assert.equal(code, EXIT_FAILED);
  assert.match(err.value(), /over this installer's/u);
});

test("refuses to run on another platform", async () => {
  await assert.rejects(
    runInstall({ argv: ["--yes"], platform: "linux", fetchImpl: fakeFetch(), exec: fakeExec() }),
    /requires macOS/u,
  );
});

test("the stream helper keeps working with the web stream the installer reads", async () => {
  const chunks = [];
  for await (const chunk of Readable.fromWeb(streamOf(Buffer.from("abc")))) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), "abc");
});
