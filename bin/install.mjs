#!/usr/bin/env node

// Download and install the Ikuna app.
//
// This is the only code in the package that touches the network or writes
// outside a client's MCP configuration, so it is deliberately narrow: one
// pinned URL on one host, an explicit yes before anything is downloaded, and
// Apple's own signature and notarization checks before a bundle is allowed
// near /Applications. Every check fails closed: nothing is installed, the
// temporary files are removed, and the reason is printed.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants as fsConstants, createWriteStream, readFileSync, realpathSync } from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { once } from "node:events";
import { homedir as osHomeDirectory, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import process from "node:process";

export const DOWNLOAD_URL = "https://downloads.brnsft.com/Ikuna.dmg";
export const APPCAST_URL = "https://downloads.brnsft.com/appcast.xml";
export const ALLOWED_DOWNLOAD_HOSTS = ["downloads.brnsft.com"];
export const BUNDLE_ID = "com.brnsft.ikuna.macos";
export const APP_BUNDLE_NAME = "Ikuna.app";
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
export const PRODUCT_PAGE_URL = "https://www.brnsft.com/ikuna";
export const DEFAULT_APP_DIR = "/Applications";
export const BRIDGE_COMMAND = "npx -y ikuna-mcp";

// Pin the Apple Developer Team ID that signs Ikuna. Left empty in this branch
// because the value cannot be read without a signed Ikuna build. An empty pin
// still requires a valid Developer ID signature, a hardened runtime and a
// Notarized Developer ID assessment; filling it in (or passing --team-id)
// additionally requires that one specific team.
export const EXPECTED_TEAM_ID = "";

export const EXIT_INSTALLED = 0;
export const EXIT_FAILED = 1;
export const EXIT_NOTHING_DONE = 2;

const MAX_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
const APPCAST_TIMEOUT_MS = 30_000;
const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

export const HELP = `Usage: ikuna-mcp install [options]

Download Ikuna from the official host and install it in ${DEFAULT_APP_DIR}.

Nothing is downloaded until you answer yes. The download must come from
${ALLOWED_DOWNLOAD_HOSTS.join(", ")}, must match the size the official appcast advertises,
and must carry a valid Developer ID signature, a hardened runtime and a
notarized Developer ID assessment before it is copied into ${DEFAULT_APP_DIR}.
If any check fails, nothing is installed.

Options:
  -y, --yes         Install without the confirmation prompt (for scripts)
      --dry-run     Show the plan without downloading anything
      --update      Replace an existing Ikuna installation
      --app-dir DIR Install into DIR instead of ${DEFAULT_APP_DIR}
      --verify-only Check an existing Ikuna installation and change nothing
      --app-path P  Bundle to check with --verify-only (default ${join(DEFAULT_APP_DIR, APP_BUNDLE_NAME)})
      --team-id ID  Also require this Apple Developer Team ID
  -h, --help        Show this help
  -v, --version     Show the package version

Exit status: 0 installed (or verified), 1 a check failed, 2 nothing was done.
`;

// The same flags, under whichever command the user actually ran.
export function helpText(entryPath = process.argv[1]) {
  const command = entryPath && entryPath.includes("ikuna-mcp") ? "ikuna-mcp install" : "ikuna";
  return HELP.replace("Usage: ikuna-mcp install [options]", `Usage: ${command} [options]`);
}

export class InstallError extends Error {
  constructor(message, exitCode = EXIT_FAILED) {
    super(message);
    this.name = "InstallError";
    this.exitCode = exitCode;
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown size";
  const mib = bytes / (1024 * 1024);
  return `${mib.toFixed(1)} MiB (${bytes.toLocaleString("en-US")} bytes)`;
}

function execFileAsync(file, args, { timeoutMs = 180_000 } = {}) {
  return new Promise((resolveExec) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolveExec({ file, code, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

export function parseInstallArguments(argv = []) {
  const options = {
    action: "install",
    yes: false,
    dryRun: false,
    update: false,
    verifyOnly: false,
    appDir: DEFAULT_APP_DIR,
    appPath: undefined,
    teamId: EXPECTED_TEAM_ID,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const takeValue = (flag) => {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) throw new InstallError(`${flag} requires a value.`, EXIT_NOTHING_DONE);
      index += 1;
      return value;
    };

    if (argument === "--help" || argument === "-h") {
      return { ...options, action: "help" };
    } else if (argument === "--version" || argument === "-v") {
      return { ...options, action: "version" };
    } else if (argument === "--yes" || argument === "-y") {
      options.yes = true;
    } else if (argument === "--dry-run") {
      options.dryRun = true;
    } else if (argument === "--update") {
      options.update = true;
    } else if (argument === "--verify-only") {
      options.verifyOnly = true;
    } else if (argument === "--app-dir") {
      options.appDir = resolve(takeValue("--app-dir"));
    } else if (argument.startsWith("--app-dir=")) {
      const value = argument.slice("--app-dir=".length);
      if (!value) throw new InstallError("--app-dir requires a value.", EXIT_NOTHING_DONE);
      options.appDir = resolve(value);
    } else if (argument === "--app-path") {
      options.appPath = resolve(takeValue("--app-path"));
    } else if (argument.startsWith("--app-path=")) {
      const value = argument.slice("--app-path=".length);
      if (!value) throw new InstallError("--app-path requires a value.", EXIT_NOTHING_DONE);
      options.appPath = resolve(value);
    } else if (argument === "--team-id") {
      options.teamId = takeValue("--team-id");
    } else if (argument.startsWith("--team-id=")) {
      options.teamId = argument.slice("--team-id=".length);
    } else {
      throw new InstallError(`Unknown argument: ${argument}. Run ikuna-mcp install --help for usage.`, EXIT_NOTHING_DONE);
    }
  }

  if (options.teamId && !/^[A-Z0-9]{10}$/u.test(options.teamId)) {
    throw new InstallError(`--team-id must be a 10-character Apple Developer Team ID, not '${options.teamId}'.`, EXIT_NOTHING_DONE);
  }
  return options;
}

// Only an https URL on an allowlisted host is ever fetched. This is applied to
// the pinned URL and to every redirect hop, so a redirect cannot walk the
// download to another host.
export function assertAllowedDownloadUrl(rawUrl, { base } = {}) {
  let url;
  try {
    url = base ? new URL(rawUrl, base) : new URL(rawUrl);
  } catch {
    throw new InstallError(`Refusing to download from '${rawUrl}': not a valid URL.`);
  }
  if (url.protocol !== "https:") {
    throw new InstallError(`Refusing to download from ${url.href}: only https is allowed.`);
  }
  if (!ALLOWED_DOWNLOAD_HOSTS.includes(url.hostname)) {
    throw new InstallError(
      `Refusing to download from ${url.href}: only ${ALLOWED_DOWNLOAD_HOSTS.join(", ")} is allowed.`,
    );
  }
  if (url.port && url.port !== "443") {
    throw new InstallError(`Refusing to download from ${url.href}: only the default https port is allowed.`);
  }
  return url;
}

async function openDownload({ fetchImpl, url, fetchOptions }) {
  let current = assertAllowedDownloadUrl(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetchImpl(current.href, {
      redirect: "manual",
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      ...fetchOptions,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (typeof response.body?.cancel === "function") await response.body.cancel().catch(() => {});
      if (!location) {
        throw new InstallError(`The download redirected without a location (HTTP ${response.status}).`);
      }
      current = assertAllowedDownloadUrl(location, { base: current });
      continue;
    }
    return { response, finalUrl: current };
  }
  throw new InstallError(`Refusing to download ${url}: more than ${MAX_REDIRECTS} redirects.`);
}

function parseAttributes(tag) {
  const attributes = {};
  const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*"([^"]*)"/gu;
  let match;
  while ((match = pattern.exec(tag)) !== null) attributes[match[1]] = match[2];
  return attributes;
}

// The appcast is the file Ikuna's own updater reads, so it is the honest
// description of what the DMG at that URL is supposed to be: which version, and
// how many bytes. Parsing the first item only is enough, and no XML dependency
// is needed for that.
export function parseAppcast(xml) {
  if (typeof xml !== "string" || xml.length === 0) {
    throw new InstallError("The Ikuna appcast was empty.");
  }
  const items = xml.split(/<item\b[^>]*>/u).slice(1);
  if (items.length === 0) throw new InstallError("The Ikuna appcast contains no releases.");
  const first = items[0].split(/<\/item>/u)[0];
  const enclosureTag = first.match(/<enclosure\b[^>]*>/u);
  if (!enclosureTag) throw new InstallError("The newest Ikuna release in the appcast has no download.");
  const enclosure = parseAttributes(enclosureTag[0]);
  const version = first.match(/<sparkle:version>\s*([^<\s]+)\s*<\/sparkle:version>/u)?.[1];
  const shortVersion = first.match(/<sparkle:shortVersionString>\s*([^<\s]+)\s*<\/sparkle:shortVersionString>/u)?.[1];
  const length = Number(enclosure.length);
  if (!Number.isInteger(length) || length <= 0) {
    throw new InstallError("The newest Ikuna release in the appcast does not declare its size.");
  }
  return {
    url: enclosure.url,
    length,
    build: version,
    version: shortVersion,
    signature: enclosure["sparkle:edSignature"],
  };
}

export async function readAppcastExpectation({ fetchImpl, fetchOptions } = {}) {
  let response;
  try {
    response = await fetchImpl(APPCAST_URL, {
      redirect: "error",
      signal: AbortSignal.timeout(APPCAST_TIMEOUT_MS),
      ...fetchOptions,
    });
  } catch (error) {
    throw new InstallError(
      `Could not read the Ikuna appcast at ${APPCAST_URL} (${error?.message ?? error}). `
      + "Nothing was downloaded. Install Ikuna from " + PRODUCT_PAGE_URL + " instead.",
    );
  }
  if (!response.ok) {
    throw new InstallError(
      `The Ikuna appcast answered HTTP ${response.status}. Nothing was downloaded. `
      + "Install Ikuna from " + PRODUCT_PAGE_URL + " instead.",
    );
  }
  const expectation = parseAppcast(await response.text());
  if (expectation.url !== DOWNLOAD_URL) {
    throw new InstallError(
      `The appcast advertises ${expectation.url}, but this installer only downloads ${DOWNLOAD_URL}. `
      + "Update ikuna-mcp before installing.",
    );
  }
  if (expectation.length > MAX_DOWNLOAD_BYTES) {
    throw new InstallError(
      `The appcast advertises ${formatBytes(expectation.length)}, over this installer's ${formatBytes(MAX_DOWNLOAD_BYTES)} limit.`,
    );
  }
  return expectation;
}

export async function downloadToFile({ fetchImpl, url, destination, fetchOptions, onProgress } = {}) {
  const { response, finalUrl } = await openDownload({ fetchImpl, url, fetchOptions });
  if (response.status !== 200) {
    if (typeof response.body?.cancel === "function") await response.body.cancel().catch(() => {});
    throw new InstallError(`The download answered HTTP ${response.status} instead of 200.`);
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
    throw new InstallError(`The download is ${formatBytes(declared)}, over this installer's limit.`);
  }
  if (!response.body) throw new InstallError("The download returned no content.");

  const hash = createHash("sha256");
  let written = 0;
  const file = createWriteStream(destination, { mode: 0o600 });
  try {
    for await (const chunk of Readable.fromWeb(response.body)) {
      written += chunk.length;
      if (written > MAX_DOWNLOAD_BYTES) {
        throw new InstallError(`The download passed ${formatBytes(MAX_DOWNLOAD_BYTES)}; stopping.`);
      }
      hash.update(chunk);
      if (!file.write(chunk)) await once(file, "drain");
      if (typeof onProgress === "function") onProgress(written, Number.isFinite(declared) ? declared : 0);
    }
  } finally {
    await new Promise((resolveEnd) => file.end(resolveEnd));
  }
  return { bytes: written, sha256: hash.digest("hex"), finalUrl: finalUrl.href, declared };
}

function lines(text) {
  return String(text ?? "").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
}

// Turn the output of codesign and spctl into a pass or a list of reasons. Kept
// as a pure function so the decisions are testable without a Mac.
export function evaluateSignatureEvidence({
  verify,
  display,
  gatekeeper,
  bundleId,
  expectedTeamId = "",
} = {}) {
  const problems = [];
  const displayLines = lines(`${display?.stdout ?? ""}\n${display?.stderr ?? ""}`);
  const gatekeeperText = `${gatekeeper?.stdout ?? ""}\n${gatekeeper?.stderr ?? ""}`;

  if (!verify || verify.code !== 0) {
    const detail = lines(`${verify?.stderr ?? ""}${verify?.stdout ?? ""}`).slice(-2).join(" ");
    problems.push(`the code signature does not verify${detail ? ` (${detail})` : ""}`);
  }

  const identifier = displayLines.find((line) => line.startsWith("Identifier="))?.slice("Identifier=".length);
  if (identifier !== bundleId) {
    problems.push(`the signed bundle identifies itself as ${identifier ?? "nothing"}, not ${bundleId}`);
  }

  const authorities = displayLines.filter((line) => line.startsWith("Authority=")).map((line) => line.slice("Authority=".length));
  if (!authorities.some((authority) => authority.startsWith("Developer ID Application: "))) {
    problems.push("the signature is not a Developer ID Application signature");
  }

  const flags = displayLines.find((line) => line.startsWith("CodeDirectory "))?.match(/flags=0x[0-9a-f]+\(([^)]*)\)/u)?.[1] ?? "";
  if (!flags.split(",").map((flag) => flag.trim()).includes("runtime")) {
    problems.push("the bundle is not built with the hardened runtime");
  }

  const teamIdentifier = displayLines.find((line) => line.startsWith("TeamIdentifier="))?.slice("TeamIdentifier=".length);
  if (!teamIdentifier || teamIdentifier === "not set") {
    problems.push("the signature carries no Apple Developer Team ID");
  }
  if (expectedTeamId && teamIdentifier !== expectedTeamId) {
    problems.push(`the signature is from team ${teamIdentifier ?? "unknown"}, not ${expectedTeamId}`);
  }

  if (!gatekeeper || gatekeeper.code !== 0) {
    const detail = lines(gatekeeperText).slice(-2).join(" ");
    problems.push(`Gatekeeper does not accept the bundle${detail ? ` (${detail})` : ""}`);
  } else {
    if (!/^source=Notarized Developer ID$/mu.test(gatekeeperText)) {
      const source = gatekeeperText.match(/^source=(.+)$/mu)?.[1];
      problems.push(`the bundle is not a notarized Developer ID build (Gatekeeper reports source=${source ?? "unknown"})`);
    }
    if (expectedTeamId && !gatekeeperText.includes(`(${expectedTeamId})`)) {
      problems.push(`Gatekeeper's origin is not signed by team ${expectedTeamId}`);
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    identifier,
    teamIdentifier,
    origin: gatekeeperText.match(/^origin=(.+)$/mu)?.[1],
    authority: authorities.find((authority) => authority.startsWith("Developer ID Application: ")),
  };
}

async function readBundleValue(exec, plistPath, key) {
  const result = await exec("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, plistPath]);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

// Verify an Ikuna.app bundle on disk. Nothing is copied until this passes.
export async function verifyAppBundle({ appPath, exec, expectedTeamId = "" } = {}) {
  let info;
  try {
    info = await stat(appPath);
  } catch {
    throw new InstallError(`There is no Ikuna app at ${appPath}.`);
  }
  if (!info.isDirectory() || !appPath.endsWith(".app")) {
    throw new InstallError(`${appPath} is not an app bundle.`);
  }

  const [verify, display, gatekeeper] = await Promise.all([
    exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]),
    exec("/usr/bin/codesign", ["--display", "--verbose=4", appPath]),
    exec("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=4", appPath]),
  ]);

  const evidence = evaluateSignatureEvidence({
    verify,
    display,
    gatekeeper,
    bundleId: BUNDLE_ID,
    expectedTeamId,
  });

  const infoPlist = join(appPath, "Contents", "Info.plist");
  const [bundleIdFromPlist, version, build] = await Promise.all([
    readBundleValue(exec, infoPlist, "CFBundleIdentifier"),
    readBundleValue(exec, infoPlist, "CFBundleShortVersionString"),
    readBundleValue(exec, infoPlist, "CFBundleVersion"),
  ]);
  const problems = [...evidence.problems];
  if (bundleIdFromPlist !== BUNDLE_ID) {
    problems.push(`the bundle's Info.plist identifies it as ${bundleIdFromPlist ?? "nothing"}, not ${BUNDLE_ID}`);
  }
  if (!version) problems.push("the bundle declares no version");

  return {
    ...evidence,
    ok: problems.length === 0,
    problems,
    version,
    build,
    appPath,
  };
}

function describeProblems(problems) {
  if (problems.length === 1) return problems[0];
  return `${problems.length} checks failed: ${problems.join("; ")}`;
}

async function isRunning(exec) {
  const result = await exec("/usr/bin/pgrep", ["-x", "Ikuna"]);
  return result.code === 0;
}

async function isWritableDirectory(path) {
  try {
    await access(path, fsConstants.W_OK);
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function findExistingInstall({ appDir, homeDirectory }) {
  const candidates = [join(appDir, APP_BUNDLE_NAME), join(homeDirectory, "Applications", APP_BUNDLE_NAME)];
  for (const candidate of candidates) {
    try {
      if ((await stat(candidate)).isDirectory()) return candidate;
    } catch {}
  }
  return undefined;
}

async function askForConsent({ stdin, stdout }) {
  stdout.write("Install Ikuna now? [y/N] ");
  const answer = await new Promise((resolveAnswer) => {
    let buffer = "";
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      if (!buffer.includes("\n")) return;
      stdin.off("data", onData);
      stdin.pause();
      resolveAnswer(buffer.trim());
    };
    stdin.setEncoding?.("utf8");
    stdin.on("data", onData);
    stdin.once("error", () => resolveAnswer(""));
  });
  stdout.write("\n");
  return /^y(es)?$/iu.test(answer);
}

async function attachImage({ exec, dmgPath, mountPoint }) {
  const result = await exec("/usr/bin/hdiutil", [
    "attach",
    "-readonly",
    "-nobrowse",
    "-noautoopen",
    "-mountpoint",
    mountPoint,
    dmgPath,
  ]);
  if (result.code !== 0) {
    throw new InstallError(
      `The downloaded disk image could not be opened${lines(result.stderr).slice(-1)[0] ? `: ${lines(result.stderr).slice(-1)[0]}` : "."}`,
    );
  }
}

async function detachImage({ exec, mountPoint }) {
  const detached = await exec("/usr/bin/hdiutil", ["detach", mountPoint]);
  if (detached.code === 0) return;
  await exec("/usr/bin/hdiutil", ["detach", "-force", mountPoint]);
}

async function bundleInImage({ mountPoint }) {
  const entries = await readdir(mountPoint);
  const bundles = entries.filter((entry) => entry.endsWith(".app"));
  if (bundles.length === 0) {
    throw new InstallError("The downloaded disk image does not contain an app bundle.");
  }
  if (bundles.length > 1) {
    throw new InstallError(`The downloaded disk image contains ${bundles.length} app bundles; refusing to guess.`);
  }
  return join(mountPoint, bundles[0]);
}

export async function runInstall({
  argv = [],
  platform = process.platform,
  stdout = process.stdout,
  stderr = process.stderr,
  stdin = process.stdin,
  fetchImpl = globalThis.fetch,
  fetchOptions = { headers: { accept: "application/octet-stream" } },
  exec = execFileAsync,
  homeDirectory = osHomeDirectory(),
  tempRoot = tmpdir(),
  stdinIsTTY = Boolean(stdin?.isTTY),
} = {}) {
  const options = parseInstallArguments(argv);
  const write = (text) => stdout.write(`${text}\n`);
  const writeError = (text) => stderr.write(`${text}\n`);

  if (options.action === "help") {
    stdout.write(helpText(process.argv[1]));
    return EXIT_INSTALLED;
  }
  if (options.action === "version") {
    write(VERSION);
    return EXIT_INSTALLED;
  }
  if (platform !== "darwin") {
    throw new InstallError("Installing Ikuna requires macOS; this installer does not run on other systems.", EXIT_NOTHING_DONE);
  }

  if (options.verifyOnly) {
    const appPath = options.appPath ?? join(DEFAULT_APP_DIR, APP_BUNDLE_NAME);
    const result = await verifyAppBundle({ appPath, exec, expectedTeamId: options.teamId });
    if (!result.ok) {
      writeError(`Ikuna at ${appPath} did not pass verification: ${describeProblems(result.problems)}.`);
      return EXIT_FAILED;
    }
    write(`Ikuna ${result.version ?? "unknown version"} at ${appPath} is signed, notarized and intact.`);
    if (result.origin) write(`Signed by ${result.origin}.`);
    return EXIT_INSTALLED;
  }

  const targetApp = join(options.appDir, APP_BUNDLE_NAME);
  const existing = await findExistingInstall({ appDir: options.appDir, homeDirectory });
  if (existing && !options.update) {
    writeError(
      `Ikuna is already installed at ${existing}. Nothing was changed. `
      + "Use --update to replace it, or --verify-only to check it.",
    );
    return EXIT_NOTHING_DONE;
  }
  if (await isRunning(exec)) {
    writeError("Ikuna is running. Quit Ikuna, then run this again. Nothing was changed.");
    return EXIT_NOTHING_DONE;
  }

  let expectation;
  try {
    expectation = await readAppcastExpectation({ fetchImpl, fetchOptions });
  } catch (error) {
    if (error instanceof InstallError) {
      writeError(error.message);
      return error.exitCode;
    }
    throw error;
  }

  const releaseLabel = expectation.version
    ? `Ikuna ${expectation.version}${expectation.build ? ` (build ${expectation.build})` : ""}`
    : "the current Ikuna release";
  write("This will:");
  write(`  1. Download ${releaseLabel}, ${formatBytes(expectation.length)}, from ${DOWNLOAD_URL}`);
  write(`  2. Check the download against the size in ${APPCAST_URL}`);
  write("  3. Verify the code signature, the hardened runtime and the notarization of the app inside");
  write(`  4. Copy the app to ${targetApp}${existing ? `, replacing ${existing}` : ""}`);
  write("If any check fails, nothing is installed and the download is deleted.");

  if (options.dryRun) {
    write("Dry run: nothing was downloaded and nothing was installed.");
    return EXIT_INSTALLED;
  }

  if (!options.yes) {
    if (!stdinIsTTY) {
      writeError(
        "No confirmation was possible: this is not an interactive terminal. "
        + "Run the same command with --yes to install without a prompt. Nothing was changed.",
      );
      return EXIT_NOTHING_DONE;
    }
    if (!(await askForConsent({ stdin, stdout }))) {
      write("Cancelled. Nothing was downloaded and nothing was installed.");
      return EXIT_NOTHING_DONE;
    }
  }

  if (!(await isWritableDirectory(options.appDir))) {
    writeError(
      `Cannot write to ${options.appDir}. Run this from an account that can, or move Ikuna there yourself. `
      + "Nothing was changed.",
    );
    return EXIT_FAILED;
  }

  const workDirectory = await mkdtemp(join(tempRoot, "ikuna-install-"));
  const dmgPath = join(workDirectory, "Ikuna.dmg");
  const mountPoint = join(workDirectory, "mnt");
  let mounted = false;
  let stagingDirectory;

  try {
    await mkdir(mountPoint, { recursive: true });
    write(`Downloading ${DOWNLOAD_URL} ...`);
    const download = await downloadToFile({
      fetchImpl,
      url: DOWNLOAD_URL,
      destination: dmgPath,
      fetchOptions,
    });
    write(`Downloaded ${formatBytes(download.bytes)} (sha256 ${download.sha256}).`);

    if (download.bytes !== expectation.length) {
      writeError(
        `The download is ${formatBytes(download.bytes)} but the appcast advertises ${formatBytes(expectation.length)}. `
        + "Nothing was installed; the download has been deleted.",
      );
      return EXIT_FAILED;
    }

    write("Opening the disk image ...");
    await attachImage({ exec, dmgPath, mountPoint });
    mounted = true;

    const sourceApp = await bundleInImage({ mountPoint });
    write(`Verifying ${sourceApp} ...`);
    const verified = await verifyAppBundle({ appPath: sourceApp, exec, expectedTeamId: options.teamId });
    if (!verified.ok) {
      writeError(`Refusing to install: ${describeProblems(verified.problems)}. Nothing was installed.`);
      return EXIT_FAILED;
    }
    if (verified.version && expectation.version && verified.version !== expectation.version) {
      writeError(
        `The app inside the download reports version ${verified.version}, but the appcast advertises ${expectation.version}. `
        + "Nothing was installed.",
      );
      return EXIT_FAILED;
    }
    write(`Signature OK: ${verified.authority ?? "Developer ID Application"}${verified.teamIdentifier ? `, team ${verified.teamIdentifier}` : ""}.`);

    stagingDirectory = await mkdtemp(join(options.appDir, ".ikuna-install-"));
    const stagedApp = join(stagingDirectory, APP_BUNDLE_NAME);
    write(`Copying to ${targetApp} ...`);
    const copied = await exec("/usr/bin/ditto", [sourceApp, stagedApp]);
    if (copied.code !== 0) {
      writeError(`The copy failed${lines(copied.stderr).slice(-1)[0] ? `: ${lines(copied.stderr).slice(-1)[0]}` : "."}. Nothing was installed.`);
      return EXIT_FAILED;
    }

    // Verify the copy that will actually be installed, not only the original.
    const staged = await verifyAppBundle({ appPath: stagedApp, exec, expectedTeamId: options.teamId });
    if (!staged.ok) {
      writeError(`The copied app did not pass verification: ${describeProblems(staged.problems)}. Nothing was installed.`);
      return EXIT_FAILED;
    }

    let replaced;
    if (existing) {
      replaced = join(stagingDirectory, `${basename(existing)}.previous`);
      await rename(existing, replaced);
    }
    try {
      await rename(stagedApp, targetApp);
    } catch (error) {
      if (replaced) await rename(replaced, existing).catch(() => {});
      writeError(`Could not put Ikuna in place: ${error.message}. Nothing was changed.`);
      return EXIT_FAILED;
    }
    if (replaced) await rm(replaced, { recursive: true, force: true }).catch(() => {});

    write(`Installed Ikuna ${staged.version ? `${staged.version} ` : ""}at ${targetApp}.`);
    write(`Next: open Ikuna, enable what you want to share in Settings > AI Connections, then run ${BRIDGE_COMMAND}.`);
    return EXIT_INSTALLED;
  } finally {
    if (mounted) await detachImage({ exec, mountPoint });
    if (stagingDirectory) await rm(stagingDirectory, { recursive: true, force: true }).catch(() => {});
    await rm(workDirectory, { recursive: true, force: true }).catch(() => {});
  }
}

export async function main(argv = process.argv.slice(2)) {
  return runInstall({ argv });
}

function resolvedEntryPath(path) {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
}

const isEntryPoint = process.argv[1]
  && resolvedEntryPath(fileURLToPath(import.meta.url)) === resolvedEntryPath(process.argv[1]);
if (isEntryPoint) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`[ikuna] ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = error instanceof InstallError ? error.exitCode : EXIT_FAILED;
    },
  );
}
