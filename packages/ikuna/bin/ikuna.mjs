#!/usr/bin/env node

// `ikuna` installs the Ikuna app. It is the installer that ships with
// ikuna-mcp, reached through a package named after the app itself, so the
// command someone types matches the thing they want.

import process from "node:process";
import { EXIT_FAILED, InstallError, main } from "ikuna-mcp/bin/install.mjs";

main().then(
  (code) => { process.exitCode = code; },
  (error) => {
    process.stderr.write(`[ikuna] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof InstallError ? error.exitCode : EXIT_FAILED;
  },
);
