# Ikuna MCP

Connect your AI client to the workspace context in the Ikuna app running on your Mac.

`ikuna-mcp` 0.1.1 is listed in the [official MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=ikuna) as `io.github.RobertoHanas/ikuna-mcp`.

## Install Ikuna

If Ikuna is not on this Mac yet, this package can fetch and install it:

```sh
npx -y ikuna-mcp install
```

The command prints what it is about to do and waits for a yes. It downloads `https://downloads.brnsft.com/Ikuna.dmg` and nothing else, checks the download against the size the official appcast advertises, then verifies the app inside it before copying anything into `/Applications`:

- `codesign --verify --deep --strict` must pass
- the signature must be a `Developer ID Application` signature with a hardened runtime
- `spctl --assess --type execute` must accept the bundle as `source=Notarized Developer ID`
- the bundle must identify itself as `com.brnsft.ikuna.macos`

If any check fails, nothing is installed, the download is deleted, and the reason is printed. The installer never uses `sudo`: if `/Applications` is not writable it stops and says so.

```sh
npx -y ikuna-mcp install --dry-run       # show the version, size and plan; download nothing
npx -y ikuna-mcp install --verify-only   # check an existing /Applications/Ikuna.app
npx -y ikuna-mcp install --update        # replace an existing installation
npx -y ikuna-mcp install --yes           # no prompt, for scripts
```

An existing installation is never replaced without `--update`, and Ikuna must not be running while it is replaced. `--app-dir DIR` installs somewhere other than `/Applications`, and `--team-id ID` additionally pins the Apple Developer Team ID that signs the app.

`npx ikuna` is the same installer from a package named after the app, for someone who wants Ikuna without the bridge:

```sh
npx -y ikuna
```

That package is `packages/ikuna` in this repository and only delegates to this installer, so the checks above are the checks you get either way. Publish it after `ikuna-mcp`, since it depends on the version that contains the installer.

## Connect

1. Install Node.js 18 or later, including `npx`.
2. Open Ikuna and enable the capabilities you want to share in **Settings → AI Connections**.
3. Run the guided setup:

```sh
npx -y ikuna-mcp setup
```

Setup detects Claude Desktop, Codex, Claude Code, and Cursor, merges only Ikuna's entry into their existing configuration, retains the latest three backups, and verifies the local MCP handshake. Re-run the same command to repair stale or missing values, or make that intent explicit:

```sh
npx -y ikuna-mcp setup --repair
npx -y ikuna-mcp setup --client codex
```

Exit status `0` means every detected client was configured and the handshake passed, `1` means configuration was saved but verification needs a manual step, and `2` means no detected client could be configured.

For a client that is not detected automatically, add this entry to its `mcpServers` configuration, keeping your other servers:

```json
"ikuna": { "command": "npx", "args": ["-y", "ikuna-mcp"] }
```

For clients such as Claude Desktop, Claude Code, and Cursor, a complete JSON configuration is:

```json
{
  "mcpServers": {
    "ikuna": {
      "command": "npx",
      "args": ["-y", "ikuna-mcp"]
    }
  }
}
```

For Codex, add this to `~/.codex/config.toml`:

```toml
[mcp_servers.ikuna]
command = "npx"
args = ["-y", "ikuna-mcp"]
startup_timeout_sec = 30
```

Restart or reconnect your MCP client after saving. Ask it to check Ikuna's health, then ask about your workspace. Your available tools depend on the capabilities enabled in Ikuna.

The first run downloads this small package from npm. Later runs use npm's cache. If your client cannot find `npx`, use the full executable path reported by `command -v npx` as `command` and ensure Node.js is on that client's `PATH`.

## Requirements and troubleshooting

This package runs locally on macOS. It requires an Ikuna build that includes the MCP helper at `Contents/bin/ikuna-mcp`.

- **Ikuna is installed but closed:** open Ikuna, leave it running, and reconnect the MCP client. The npm bridge exits with an error when Ikuna is closed; it does not open the app for you.
- **Ikuna is not installed:** run `npx -y ikuna-mcp install` to download and install it, or install it from [the official Ikuna product page](https://www.brnsft.com/ikuna). Open Ikuna, then reconnect the MCP client.
- **MCP helper unavailable:** update Ikuna to a build with AI Connections support.
- **Discovery timeout:** quit and reopen Ikuna, then retry. Running-app discovery has a short deadline and errors are written to stderr, never mixed with MCP responses.
- **More than one Ikuna copy running:** quit the extra copies. All copies share the local bridge service, so use one running installation at a time.
- **Tools unavailable or approval required:** review the capabilities in Ikuna's AI Connections settings. Installing this package does not change permissions.

Custom installation locations are discovered automatically from the running app. To select a particular running bundle explicitly:

```json
"ikuna": {
  "command": "npx",
  "args": ["-y", "ikuna-mcp", "--app-path", "/Applications/Ikuna.app"]
}
```

`IKUNA_APP_PATH` is the equivalent environment variable. A selected bundle must already be running. The optional `IKUNA_MCP_CLIENT_ID` environment variable is passed through to Ikuna for connection bookkeeping; it does not grant access.

## How it works

```text
MCP client → npx ikuna-mcp → Ikuna.app/Contents/bin/ikuna-mcp → local XPC bridge → Ikuna
```

The npm package discovers the running Ikuna bundle and launches its embedded native helper with the client's stdio streams. The native helper provides the signed XPC connection, request deadlines, and per-client protocol sessions. Ikuna remains responsible for tools, workspace data, approvals, and mutations. On the way back to the client, the package repairs the `tools/list` schema so an optional confirmation field stays optional and strict clients do not reject valid read calls; it changes no request, workspace data, or result. The package has no runtime dependencies, reads no workspace database, and opens no network listener. The only network access in the package is the explicit `install` command, which runs in the foreground, prints what it will do, and asks before downloading.

The MCP Registry manifest is included as `server.json`. Maintainers can follow [RELEASE.md](RELEASE.md) to publish the npm package and listing together.
