# ikuna

Install the [Ikuna](https://ikuna.app) macOS app from the command line.

```sh
npx -y ikuna
```

The command prints what it is about to do and waits for a yes. It downloads `https://downloads.brnsft.com/Ikuna.dmg` and nothing else, checks the download against the size the official appcast advertises, then verifies the app inside it before copying anything into `/Applications`:

- `codesign --verify --deep --strict` must pass
- the signature must be a `Developer ID Application` signature with a hardened runtime
- `spctl --assess --type execute` must accept the bundle as `source=Notarized Developer ID`
- the bundle must identify itself as `com.brnsft.ikuna.macos`

If any check fails, nothing is installed, the download is deleted, and the reason is printed. The installer never uses `sudo`: if `/Applications` is not writable it stops and says so.

```sh
npx -y ikuna --dry-run       # show the version, size and plan; download nothing
npx -y ikuna --verify-only   # check an existing /Applications/Ikuna.app
npx -y ikuna --update        # replace an existing installation
npx -y ikuna --yes           # no prompt, for scripts
```

An existing installation is never replaced without `--update`, and Ikuna must not be running while it is replaced. `--app-dir DIR` installs somewhere other than `/Applications`, and `--team-id ID` additionally pins the Apple Developer Team ID that signs the app.

This package is a thin entry point: the installer itself lives in [`ikuna-mcp`](https://www.npmjs.com/package/ikuna-mcp), which is also the MCP bridge that connects Claude Desktop, Codex, Claude Code and Cursor to the work context in Ikuna.

Requires macOS 12 or later and Node.js 18 or later.
