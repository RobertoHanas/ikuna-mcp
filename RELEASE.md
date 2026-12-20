# Publishing Ikuna MCP

The npm bridge and the app are released independently. The npm package contains only the launcher, public README, and registry metadata; the installed app supplies its signed native helper.

## Validate the release

From this directory:

```sh
npm test
npm pack --dry-run
```

Confirm the tarball includes the executable, its runtime source, `package.json`, `README.md`, and `server.json`. It must not include app binaries, tests, machine paths, credentials, or the rest of the macOS repository.

Keep these fields aligned for every release:

- `package.json`: `version`, `mcpName`
- `server.json`: `version`, `name`, `packages[0].version`, `packages[0].identifier`

The registry name is `io.github.RobertoHanas/ikuna-mcp`, matching the repository owner's GitHub namespace. The npm package name is `ikuna-mcp`. If the name cannot be claimed, update both manifests and every installation snippet before publishing.

With Ikuna open, exercise a local packed install with a read-only MCP client: initialize, tools/list, health, EOF. Verify both modern and legacy sessions remain independent. Also test the fixture-backed failure paths: an installed but closed app must say to open Ikuna, while a missing installation must link to `https://www.brnsft.com/ikuna`. Both must fail promptly with empty stdout. Do not quit a user's active app just to run these tests.

## Test the installer on a Mac

`npm test` covers the installer with fixtures: the URL allowlist, the appcast size check, the consent gate, and every signature and notarization decision. It cannot exercise `codesign`, `spctl` or `hdiutil`, so run these on a Mac before publishing:

```sh
npx -y ikuna-mcp install --dry-run                   # version and size must match the appcast
npx -y ikuna-mcp install --verify-only               # against an already installed Ikuna.app
npx -y ikuna-mcp install --app-dir ~/Applications    # a real download, outside /Applications
```

The last one downloads the public DMG and must end with a verified install. Then check the refusal paths: point a local copy of `DOWNLOAD_URL` at another host and confirm it stops before downloading, and corrupt a byte of a local copy of the DMG and confirm the size check stops it before the disk image is opened.

## Publish npm first

```sh
npm login --registry=https://registry.npmjs.org
npm publish --access public --registry=https://registry.npmjs.org
npm view ikuna-mcp version mcpName --registry=https://registry.npmjs.org
```

Complete npm's account and two-factor authentication prompts interactively. Never commit tokens. Verify `npx -y ikuna-mcp --help` from outside this repository, then run the read-only live check through the published package.

## Publish the `ikuna` alias

`packages/ikuna` is a separate npm package named `ikuna` whose only job is to run this package's installer. It depends on the `ikuna-mcp` version that contains `bin/install.mjs`, so publish it after `ikuna-mcp`:

```sh
cd packages/ikuna
npm publish --access public --registry=https://registry.npmjs.org
npx -y ikuna --dry-run
```

The dependency range in `packages/ikuna/package.json` has to match the version published here. If the version number changes, change that range in the same release.

## Publish the MCP Registry listing

Install the official `mcp-publisher` CLI using the [Registry quickstart](https://modelcontextprotocol.io/registry/quickstart). In this package directory:

```sh
mcp-publisher login github
mcp-publisher publish
```

Authenticate as the GitHub owner of the `io.github.RobertoHanas` namespace. The Registry checks the published npm package's `mcpName`; npm publication must succeed first. See the official [package ownership rules](https://modelcontextprotocol.io/registry/package-types) and [authentication guide](https://modelcontextprotocol.io/registry/authentication).

Verify the entry:

```sh
curl --fail --get 'https://registry.modelcontextprotocol.io/v0.1/servers' \
  --data-urlencode 'search=io.github.RobertoHanas/ikuna-mcp'
```

Confirm the response has the exact name and release version, the npm stdio package, `npx` runtime, and the copyable client configuration under publisher-provided metadata. Registry clients may render their own installation instructions; the npm README is the linked source for the complete JSON and Codex snippets.

Record the published versions and verification result in project knowledge. Do not mark the install issue complete until both npm and the Registry listing are live.
