# Notes for AMO reviewers

Send to OpenClaw is a client for [OpenClaw](https://github.com/openclaw/openclaw), a
self-hosted personal AI assistant that the user runs on their own machine. The
extension itself ships no backend and contacts no third-party service.

## What it does

The user clicks the toolbar icon on any page (or uses the context menu /
`Alt+Shift+S`), optionally types a prompt, and the extension creates a new chat on the
user's own OpenClaw gateway containing the page URL, its title, and either the
selected text or the page's readable text.

## Test account

Not possible by design: there is no hosted service, and the extension talks only to a
gateway the user runs themselves. Nothing is sent anywhere until a gateway URL, a
gateway token and a successful pairing are configured.

## How to exercise it

1. Open the options page. Everything is local until step 2.
2. Step 1: paste an OpenClaw gateway URL (e.g. `https://gateway.example.com`) and press
   **Test**. The extension opens a WebSocket and waits for the gateway's
   `connect.challenge` frame. Without a reachable gateway the test reports the failure
   and nothing else happens.
3. Step 2 requires a gateway token. Without a real gateway this step cannot succeed; the
   failure is reported in the Status panel (bottom of the page) with the reason returned
   by the gateway.
4. Once paired, the toolbar popup shows **Ready**.

The Status panel exposes the paired state, the client id, the truncated device id, the
scopes, the extension origin and the last error, which is the intended way to diagnose
a setup problem.

## Permissions

- `activeTab` + `scripting` — read the URL, title and selection of the tab the user
  explicitly acts on, at the moment they act. There are no content scripts and no
  background page-scraping.
- `storage` — the gateway URL, agent id, scopes and the device token.
- `contextMenus` — the "Send to OpenClaw" right-click item.
- No `host_permissions`: the extension does not fetch arbitrary sites. Its only network
  traffic is the WebSocket to the gateway the user configured.

## Data handling

Page content and the prompt go only to the configured gateway. Nothing is sent to the
author, no analytics, no remote code. The device keypair is generated locally (Ed25519,
non-extractable) and stored in IndexedDB; the gateway token is deleted from storage
after the device token is issued.

## Source and build

The package is a plain esbuild bundle of `src/background.js` (no minification, no
obfuscation). `npm ci && npm run package` reproduces `dist/firefox` and the uploaded
`.xpi` exactly. Repository: https://github.com/mlazzarotto/send-to-openclaw

## Release notes (paste into the AMO form)

Initial submission.

- Creates a new OpenClaw chat from the current page or the selected text.
- Setup wizard with a gateway reachability check before any credential is used.
- Device pairing: an Ed25519 keypair is generated locally, the gateway token is used
  once and then deleted, only a scoped device token is kept.
- Status panel with paired state, client id, scopes, origin and last error.
- Supports Firefox and Chrome from one codebase.
