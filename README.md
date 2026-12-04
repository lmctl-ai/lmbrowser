# lmbrowser

[![CI](https://github.com/lmctl-ai/lmbrowser/actions/workflows/ci.yml/badge.svg)](https://github.com/lmctl-ai/lmbrowser/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Documentation: [quick reference](https://lmctl.com/tools/lmbrowser/) and [agent skill](https://lmctl.com/tools/lmbrowser/skill.html).

LM Bridge connects a local client to the HTTP(S) tabs in your stock browser.
The unpacked build starts automatically and listens at
`http://127.0.0.1:8767`. The popup shows status and has one on/off switch.
HTTP 403 and detected challenges are returned as data. Later requests can
proceed. The strict store flavor retains bearer authentication and tab grants.

| Directory | Contents |
| --- | --- |
| [extensions/lmbridge](extensions/lmbridge/README.md) | Shared extension, browser manifests, deterministic Chrome ZIP, Firefox XPI and Edge ZIP, permissions, and store materials |
| [packages/host](packages/host) | Shared Node Native Messaging host and per-user installer/uninstaller |
| [packages/lmb](packages/lmb/lmb) | `lmb`: one-file Python client (no dependencies) for agents that drive your Chrome through the relay; see [docs/AGENT-HOWTO.md](docs/AGENT-HOWTO.md) |
| [packages/lmbrowser](packages/lmbrowser/README.md) | CLI, bridge and direct CDP/BiDi backends, and LMCode host |
| [packages/recipes](packages/recipes/RECIPE.md) | YAML recipe spec, runner, Maryland draft, and offline lmhtml parsers |
| [fixtures](fixtures) | One synthetic court site and its loopback test server |
| [tests](tests) | Package checks and selectable local browser smokes |
| [docs](docs/ARCHITECTURE.md) | Architecture, relay, security and agent guide |

## Quick start: let your AI session drive your own Chrome (via lmctl.ai)

No local server, no install script, no open port. Works on any Chrome or Edge, on any computer, including one that is not the machine your AI session runs on.

1. **Get the extension.** Download `lmbridge-chrome-<version>.zip` from the [latest release](../../releases/latest) and unzip it into a folder you will keep (Chrome reads the folder every time it starts).
2. **Load it.** Open `chrome://extensions`, switch on **Developer mode** (top right), click **Load unpacked**, pick the unzipped folder. "LM Bridge" appears in the list. To update later, replace the folder's files and click **Reload** on the extension.
3. **Open the control page.** Go to <https://lmctl.ai/browser> in that Chrome, signed in to lmctl.ai (the page sends you to sign in if needed). It connects by itself and shows:
   - *Signed in*: your email and account
   - *Extension*: `connected`
   - *This browser*: a label such as `Windows · Chrome`. The agent shows it when you have several browsers.
   - *Relay*: `connected (<browser name>)`. The name is random per browser (for example `browser-5448f448-k3x9`); you never need to type it. If you do rename it, `browser-` is added in front.
   - *Driven by*: which AI session is using this browser (empty until one connects)
4. **Keep that tab open.** Closing it switches the browser off for your AI session. Your other tabs are what the agent reads and drives (with your signed-in sessions), so open the sites you want it to work on first.
5. **Tell your agent what to do.** From an AI session, tmux or a script, with your lmctl credentials (`lmctl login`, or an app key in `LMCTL_APPKEY_FILE`):

   ```sh
   export LMBROWSER_BACKEND=relay                        # use your lmctl.ai browser (default is a local browser)
   export LMBROWSER_CLIENT=litebook                      # optional: how this session appears in "Driven by"
   lmbrowser browsers                                    # your browsers: name, online?, label ("Windows · Chrome")
   lmbrowser tabs                                        # the one online browser is used automatically
   lmbrowser --tab 123 text 'h1'                         # read, click, fill, wait ...
   lmbrowser fetch https://example.com/report.pdf out.pdf --tab 123   # download with your own session
   lmscript packages/recipes/download-all.lms OUTDIR     # one trigger: save every matching file or page
   ```

   With several browsers online, `lmbrowser` lists them and asks; set `LMBROWSER_RELAY_NAME=<name from lmbrowser browsers>` to pick one. See [packages/lmbrowser](packages/lmbrowser/README.md) for every verb and [docs/RELAY.md](docs/RELAY.md) for how it works.

Notes: the extension only runs on `https://lmctl.ai/browser*` for this, never on other sites' pages. Release builds include the `eval` verb; to build one without it run `LMBRIDGE_EVAL=0 node extensions/lmbridge/build.mjs`. Files up to 20 MB each travel through the relay (read once, kept 10 minutes). Chrome may show a "disable developer mode extensions" notice at start-up; dismiss it. The extension popup says "Ready for https://lmctl.ai/browser" when no local bridge is installed, which is fine (before 0.3.1 it said "native messaging host not found": ignore that).

### Making a release (maintainers)

```sh
node extensions/lmbridge/build.mjs                 # bumps nothing; version is in build.mjs
(cd extensions/lmbridge/dist/chrome && zip -qr -X ../../../../lmbridge-chrome-X.Y.Z.zip .)
gh release create vX.Y.Z lmbridge-chrome-X.Y.Z.zip --title "LM Bridge X.Y.Z" --notes "..."
```

## Install LM Bridge on Linux (local bridge, no lmctl.ai)

From the repository root, with Node 24 installed:

```sh
npm run build
packages/host/lmbridge-install --browser chrome
```

In Chrome, open `chrome://extensions`, enable Developer mode, and **Load
unpacked** from `extensions/lmbridge/dist/chrome`. If it is already loaded
from that directory, click **Reload**. The extension connects on load. Check
the popup for the port, or run `curl http://127.0.0.1:8767/tabs`.

Simple mode is for local PoC use only. It has no API security checks. Any
client that can reach the loopback port can control your tabs.
Set `LMBRIDGE_PORT` in Chrome's launch environment to override the port, and
set the same value for the client.

For strict mode, build with `node extensions/lmbridge/build.mjs --strict`
and install with `packages/host/lmbridge-install --strict --browser chrome`.
The [store quickstart](extensions/lmbridge/store/QUICKSTART.md) covers grants.

## Build and test

Node 24 is sufficient to build packages. No custom browser builds are
required. Output goes to `extensions/lmbridge/dist/`.

```sh
npm run build
npm test -- --packages-only                  # Build and audit all three archives
LMBROWSER_BIN=/path/to/chrome-headless-shell npm test
```

The default smoke uses Chrome Headless Shell for direct CDP, followed by
simple and strict extension tests in stock Chrome headless and headed.
The strict headless harness uses a disposable copy with loopback-only
permission. Install Xvfb and xdotool for headed coverage.
Set `LMBRIDGE_TEST_CHROME` if Chrome is outside PATH. On Ubuntu systems that
require it, point `CHROME_DEVEL_SANDBOX` to the installed Chrome sandbox helper.

```sh
npm test -- --firefox                        # Stock Firefox; also needs xclip
npm test -- --edge                           # Stock Edge via the Chromium harness
npm test -- --recipes                        # Chrome plus LMCode and recipe integration
```

Use `LMBRIDGE_TEST_FIREFOX` and `LMBRIDGE_TEST_EDGE` to select non-PATH
binaries. The recipe suite also needs Python with PyYAML, `lmhtml` and a
compatible `lmscript` on PATH, and the
[compiled LMCode host](packages/lmbrowser/LMCODE-HOST.md#build-and-inspect).
Tests use synthetic loopback data. The Maryland draft is disabled for live
use pending a review of terms and selectors.

See [installation](extensions/lmbridge/README.md),
[transport design](docs/ARCHITECTURE.md), and
[publishing](extensions/lmbridge/store/PUBLISH.md).
