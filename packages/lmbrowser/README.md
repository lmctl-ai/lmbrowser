# lmbrowser

A dependency-free Node CLI for a persistent Chrome Headless Shell session. Each invocation runs one command. A detached daemon keeps the tab, temporary browser profile, and CDP pipe alive between calls. Tested on Linux with Node 24 and Chrome Headless Shell 157.

From the repository root, add the CLI to your PATH and point it to the browser executable.

```sh
export PATH="$PWD/packages/lmbrowser:$PATH"
export LMBROWSER_BIN="/path/to/chrome-headless-shell"
# For this Ubuntu host's packaged Chrome sandbox helper:
export CHROME_DEVEL_SANDBOX=/opt/google/chrome/chrome-sandbox

lmbrowser open
lmbrowser goto 'data:text/html,<h1>Hello</h1>'
lmbrowser snapshot
lmbrowser eval 'document.querySelector("h1").textContent'
lmbrowser html page.html
lmbrowser screenshot page.png
lmbrowser close
```

## Commands

Each command writes one JSON object to stdout. Success has `ok: true` and exit code 0. Errors have `ok: false`, a string `error`, and exit code 1. Pass text and expressions as single argv elements.

| Command | Success fields and behavior |
| --- | --- |
| `open [URL]` | `socket`, `url`. Starts a fresh session on a blank page or navigates to the supplied URL, returning the same navigation fields as `goto`. Fails if the socket already exists. Reads `LMBROWSER_BIN` at startup. |
| `goto URL` | `url`, `loaded`, and HTTP `status` when CDP reports it. Accepts `http:`, `https:`, `file:`, `data:`, and `about:`. A rendered HTTP error page can produce `ok: true`. Check status and page content before proceeding. |
| `snapshot` | `url`, `text`. Indented main target accessibility tree with element refs such as `[e7]`. Cross-origin frames may appear as iframe nodes. |
| `click REF` | Scrolls the element into view and sends a mouse click. Use a ref such as `e7` from the latest snapshot. Returns after dispatch. Inspect a fresh snapshot to see the resulting state. |
| `type TEXT` | Inserts text into the currently focused element. Click a field first to focus it. |
| `html [PATH]` | With a path, returns `path`, `bytes`. With no path, returns `html`. Serializes the current top-level DOM, including the doctype when present. |
| `screenshot PATH` | `path`, `bytes`. Saves a PNG of the viewport. |
| `eval EXPR` | `value`. Evaluates JavaScript in the page's main world and awaits returned promises. Values must be serializable by CDP. Undefined yields JSON null. Exceptions return a command error. Use expressions from trusted callers. |
| `close` | Shuts down the daemon and browser and removes the socket and temporary profile. |

Saved paths resolve from the one-shot client's working directory. Refs expire when taking a new snapshot or using `goto`, `click`, `type`, or `eval`. Get a fresh snapshot after changes initiated by the page, too. Submit forms and follow pagination by inspecting each page and clicking the corresponding controls.

## Direct backends

Use `LMBROWSER_BACKEND=cdp` (the CLI default) with the prebuilt Chrome Headless
Shell. Set `LMBROWSER_BACKEND=bidi` for Firefox. BiDi uses `firefox` on PATH if
`LMBROWSER_BIN` is unset, and provides a DOM-derived snapshot. These direct
drivers are development tools. The production extension runs in the user's
stock browser and is accessed with the bridge backend.

## Sessions

The CDP socket is `$TMPDIR/lmbrowser-<uid>/<session>.sock`. BiDi uses `lmbrowser-bidi-<uid>` (`/tmp` is the Linux fallback). `LMBROWSER_SESSION` defaults to `default` and accepts 1–32 ASCII letters, digits, underscores, or hyphens. Keep the same temporary directory and session name across calls. Use distinct names for independent browser sessions. Sockets are inside a private user-owned directory, so other processes running as the same user can control the session. Commands are processed serially per session. If a forced daemon kill leaves a stale socket, remove it after confirming the daemon is gone, then open again.

## Local test

```sh
npm test
```

The smoke test inherits the browser and sandbox environment above. It starts an ephemeral loopback server, submits a company search by clicking the form button, follows two page links, then checks all three saved HTML files, a PNG, async eval, and daemon lifecycle. It uses a temporary directory and never visits the Maryland site.

For compiled multi-step programs, see the [LMCode host](LMCODE-HOST.md).

## Relay backend (browser anywhere, no port on it)

    export LMBROWSER_RELAY=https://lmctl.ai LMBROWSER_RELAY_NAME=browser1   # + LMBROWSER_RELAY_TOKEN=... when the relay requires it
    lmbrowser tabs
    lmbrowser --tab 123 goto https://example.com/        # waits until the page is idle, not merely loaded
    lmbrowser --tab 123 postback 'ctl00$dl' statement.pdf   # download through the tab's own session
    lmbrowser fetch https://example.com/report.pdf report.pdf

The user keeps the control tab open; the call goes outbound to the relay and the control tab runs it in the real browser (see `docs/RELAY.md`).
Everything below works over both transports (loopback bridge and relay). Files are saved with `wx`: an existing file is never overwritten.
`LMBROWSER_BACKEND` is picked automatically (`relay` when `LMBROWSER_RELAY` is set).

| Verb | Behavior |
| --- | --- |
| `new URL` | Open a new tab, return `tabId`. |
| `state` | `readyState`, HTTP status, load time, resource count, text length. |
| `wait [--idle] [--selector S --state visible\|hidden\|attached\|detached] [--text T] [--text-gone T] [--quiet MS] [--timeout MS]` | `--idle` = load complete and no DOM/network change for `--quiet` ms (default 400). |
| `query SEL`, `text SEL`, `attr SEL NAME` | Read. Selectors: CSS or `text=Exact label`. |
| `fill SEL VALUE`, `select SEL VALUE`, `check SEL [off]`, `press KEY [SEL]`, `click SELECTOR [--idle]` | Act in the tab (works on React-style inputs). |
| `postback TARGET [PATH]` | Replay an ASP.NET `__doPostBack` and save the download (or return metadata without PATH). |
| `fetch URL [PATH]` | Fetch with the browser's session; binary results are saved to PATH. |
| `--tab ID` | Select the tab (otherwise `LMBRIDGE_TAB`, or the only open tab). |

`goto` waits for idle by default (`idle`, `settledMs` in the result). `LMBROWSER_NO_IDLE=1` turns that off; `LMBROWSER_QUIET_MS` and `LMBROWSER_IDLE_MS` tune it.

## Bridge backend

Set `LMBROWSER_BACKEND=bridge` to use the [local LM Bridge extension](../../extensions/lmbridge/README.md).
Simple mode uses `http://127.0.0.1:8767` unless `LMBRIDGE_URL` or
`LMBRIDGE_PORT` is set. Run `lmbrowser tabs` to find the tab ID.
When only one HTTP(S) tab is available, selection is automatic.
With multiple tabs set `LMBRIDGE_TAB`. Strict mode additionally uses the
popup's grant, URL and token.

| Verb | Bridge behavior |
| --- | --- |
| `open [URL]` | Attach to the selected tab or create one with `open URL` in simple mode. Strict mode attaches to the granted tab. |
| `goto URL` | Navigate the selected tab to an HTTP(S) URL. Strict mode requires the granted origin. In strict mode, set `LMBROWSER_LINKED_ONLY=1` or `LMBROWSER_PACE_MS` to opt into link checking or pacing. |
| `html [PATH]` | Return the top-level DOM HTML or save it to a client-relative path. |
| `snapshot`, `snapshot-lite` | Return `url`, `title`, visible `text`, and `links`. There are no accessibility element refs in this backend. |
| `eval EXPR`, `eval-lite EXPR` | Evaluate an expression subject to page CSP. Strict mode accepts `location.href`, `document.title`, or `document.body.innerText`. |
| `click SELECTOR` | Click a matching element in simple mode. |
| `close` | End the local attachment. Use the extension popup to turn the bridge off. |

`goto` returns the final URL, any available HTTP status, and the challenge flag. Screenshot and text input are direct-backend operations.
