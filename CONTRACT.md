# Bridge ↔ app contract

`ikuna-mcp` is a launcher. It finds a running `Ikuna.app`, spawns the signed helper at `Contents/bin/ikuna-mcp` inside that bundle, and forwards newline-delimited JSON-RPC over stdio, repairing one schema detail on the way back. The tools, their schemas, the permissions and the protocol revisions all belong to the app. This repository cannot define them, and nothing in it can prove they still match.

This file records what `test/contract.test.mjs` does pin, what it cannot, and where the real check lives.

## Pinned here, by `npm test`

- **The protocol revisions.** The guided setup handshake negotiates `2026-07-28` and accepts a reply of `2026-07-28` or `2025-11-25`. A reply outside that list fails and names the list, instead of calling the app ready. The list mirrors the app's `supportedProtocolVersions`; `test/contract.test.mjs` keeps the code, the exported list and this file in step.
- **The app version floor.** `1.2.5` is the oldest build the bridge accepts, read from the running bundle's `CFBundleShortVersionString`. Below it the bridge refuses before spawning the helper, and setup says to update Ikuna. A version that cannot be read is reported on stderr and skipped, because the handshake that follows is the real contract check and a readable-version bug must not become a new way for a working install to fail.
- **The readiness contract.** Setup accepts a handshake only when the app's `health` tool returns `appReachable: true` and `status: "ready"`.
- **The helper path.** `Contents/bin/ikuna-mcp` in the code, in the README and in this file.
- **The one schema repair.** The bridge only relaxes schemas for tools the app annotates `readOnlyHint`, leaving mutation tools' required `confirmed` argument alone.
- **The client surface.** Every client the setup flow writes configuration for is named in the README.
- **The knobs.** Every `IKUNA_*` environment variable the README documents is read by the bridge.

## Not pinned here, because it lives in the app

Source of truth is `RobertoHanas/IkunaMacOS` (private):

| what | where |
| --- | --- |
| protocol revisions, schema and server version | `LocalPackages/IkunaAutomationCore/Sources/IkunaAutomationCore/AutomationContract.swift` (`supportedProtocolVersions`, `schemaVersion`, `serverVersion`) |
| tool surface: names, scopes, `readOnlyHint`, required arguments | `LocalPackages/IkunaAutomationCore/Sources/IkunaAutomationCore/AutomationToolCatalog.swift` |
| per-session revision negotiation | `LocalPackages/IkunaAutomationCore/Sources/IkunaAutomationCore/MCPRequestRouter.swift` |
| vendored copy of this package | `LocalPackages/ikuna-mcp/` |

## What only a Mac with Ikuna installed can prove

A live handshake against the real helper. That is the only check that shows the app's tool catalog, schemas and revisions are what a client actually receives through this bridge. Two commands do it, both in the app repository, both run by hand on a Mac:

```sh
node scripts/mcp-smoke-test.mjs /path/to/Ikuna.app   # in IkunaMacOS
npx -y ikuna-mcp setup                              # from a packed or published install
```

The smoke test negotiates both protocol revisions in independent sessions, asserts the two catalogs match for the same permissions, and calls `health`. This repository cannot run either: it has no macOS runner, no app bundle, and no access to the app's signed helper.

## State on 23 December 2026

Drift found while writing this file. None of it is fixed by the guard; it is recorded so it can be.

- The app supports `2026-07-28` and `2025-11-25`, and the bridge now negotiates both. The floor of `1.2.5` is a judgement, not a fact this repository can check: 1.2.5 is the first public build with AI Connections out of beta, so earlier builds are treated as too old. If a 1.2.4 build turns out to serve the same helper, the floor is too high and only a Mac can say so.
- The vendored copy in `LocalPackages/ikuna-mcp/` is at version 0.2.1 but has drifted in text from this repository: a different `description` in `package.json`, a different `_meta` setup string in `server.json`, and `homepage`/`websiteUrl` still pointing at the npm listing page.
- Nothing compares this repository against the app repository. The closest guard that exists is `LocalPackages/ikuna-raycast/scripts/check-ikuna-mcp-version.mjs` in IkunaMacOS, which pins the version across the copies *inside* IkunaMacOS (bundle script `PIN`, `LocalPackages/ikuna-mcp`, the Raycast assets). It never looks at npm or at this repository.

## Release order

`npm test` before every publish, then the steps in `RELEASE.md`.
