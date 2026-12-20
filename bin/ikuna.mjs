#!/usr/bin/env node

// `ikuna` installs the Ikuna app. It is the same command as
// `ikuna-mcp install`, exposed as its own binary so someone who only wants the
// app does not have to know about the MCP bridge first.
//
// `npx ikuna` on its own resolves whatever package owns that name on npm, which
// is not this one. The supported forms are `npx -y ikuna-mcp install` and
// `npx -y --package ikuna-mcp ikuna`.

import { EXIT_FAILED, InstallError, main } from "./install.mjs";
import process from "node:process";

main().then(
  (code) => { process.exitCode = code; },
  (error) => {
    process.stderr.write(`[ikuna] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof InstallError ? error.exitCode : EXIT_FAILED;
  },
);
