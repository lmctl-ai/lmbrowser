# lmbrowser LMCode host

`lmbrowser` can run compiled LMCode programs. The native runner uses the same
bytecode VM and result framing as lmhtml. A Node process handles browser calls
and holds one capture state for the entire invocation. Headless mode starts one
Chrome Headless Shell instance. Bridge mode uses the selected tab in the normal
Chrome extension session.

## Build and inspect

From the repository root, use a C++17 compiler and the pinned
lmcode-cpp headers vendored in the lmhtml checkout.

```sh
LMBROWSER_SDK_DIR="$HOME/repos/lmctl-ai/lmhtml/cpp" packages/lmbrowser/lmcode/build.sh
export PATH="$PWD/packages/lmbrowser:$HOME/repos/lmctl-ai/lmhtml/build:$PATH"
lmbrowser --lmcode-schema --json
lmbrowser --lmcode-signatures
```

LMScript discovers the schema from `_lmcode_ cli="lmbrowser"` and invokes
`lmbrowser --lmcode FILE [FILE ...]` for `run_lmcode`. Numbered programs share
capture state. The runner validates the complete bytecode submission before
executing operations. `--lmcode-schema` emits the same host JSON with or without
`--json`. Schema and signature inspection does not launch Chrome.

| Operation | Result |
| --- | --- |
| `browser.tabs()` | The selected tab URL as a one-element list. |
| `browser.html()` | Initial tab HTML or the body of the most recent successful fetch. |
| `browser.links()` | Absolute HTTP(S) links from that tab or fetched HTML. |
| `browser.links("next")` | Links filtered by an HTML `rel` token. |
| `browser.fetch(url)` | GET with the selected browser’s same-origin session, return the text body, and make it the current capture. |
| `browser.render(url [, waitText])` | Bridge/relay only. Open the URL in a private worker tab (the selected tab is not navigated), wait until the page is rendered (load complete, DOM and network idle, and `waitText` present), make the rendered DOM the current capture and return it. |
| `browser.download(url, name)` | Bridge/relay only. Fetch with the selected tab's session and save the bytes (PDF, zip, ...) under `LMBROWSER_CAPTURE_DIR`. Never overwrites. |
| `browser.postback(target, name)` | Bridge/relay only. Replay an ASP.NET `__doPostBack` on the selected tab and save the download. |
| `browser.save(name)` | Create a new UTF-8 file under the operator-selected LMBROWSER_CAPTURE_DIR. Supply a simple basename. |
| `browser.pause_for_human(reason)` | End the invocation with a fixed APP_FAIL diagnostic and request a persistent pause in strict bridge mode. |

The program scopes capture to the selected tab’s origin. Headless mode uses
`LMBROWSER_START_URL`. Simple bridge mode selects the only HTTP(S) tab or
uses `LMBRIDGE_TAB` when set. A 403 or recognized challenge stops the current
program with `APP_FAIL`. Strict bridge mode also pauses the extension session.
It requires a popup grant and pauses on opaque fetch redirects. Challenge detection
uses HTTP status and known markers.

`LMBROWSER_PACE_MS` defaults to zero. Set `LMBROWSER_LINKED_ONLY=1` to accept
only URLs previously returned by `links()` in the same LMCode invocation. These
are opt-in policies. Chrome/CDP and Native Messaging still have transport
limits. Set `LMBROWSER_CAPTURE_DIR` to an absolute, trusted capture directory to enable saving. The packaged recipes set it from the operator's output argument. The host denies SDK file and REST calls. Optional `LMBROWSER_VM_CPU_SECONDS` and `LMBROWSER_VM_MEMORY_BYTES` apply Linux CPU and address-space limits to the VM child. Zero or unset leaves each limit off.

Rebuild the native host when upgrading. Each returned program value now appears at `result.data`, alongside `result.data_trust`. Treat it as untrusted program and page data. Browser methods still deliver ordinary strings and lists inside the VM. Only run trusted outer LMScript programs or parsers; that interpreter can spawn processes and read files.

## Capture and parse the local fixture

Start the fixture in a separate terminal.

```sh
node fixtures/server.mjs 8765
```

For Chrome Headless Shell, set the executable and the synthetic results URL.

```sh
export LMBROWSER_BACKEND=cdp
export LMBROWSER_BIN="/path/to/chrome-headless-shell"
export LMBROWSER_START_URL='http://127.0.0.1:8765/court/results-1.html?company=SYNTHETIC'
# On this Ubuntu host, use the installed Chrome sandbox helper.
export CHROME_DEVEL_SANDBOX=/opt/google/chrome/chrome-sandbox
```

For the bridge, set `LMBROWSER_BACKEND=bridge`. Load the same fixture URL in
Chrome. Set `LMBRIDGE_TAB` if more than one HTTP(S) tab is open. For strict mode,
connect, grant the tab, and export the popup settings as described in the
[extension README](../../extensions/lmbridge/README.md).

Then run the same program with either backend.

```sh
work="$(mktemp -d)"
lmscript packages/lmbrowser/lmcode/capture-court.lms \
  "$work/captured" packages/recipes/parse-court.lms "$work/parsed"
ls "$work/parsed"
```

The program saves the three results pages, fetches and saves each result’s
detail link, and writes a capture manifest with the exact source URLs. Only
after a successful capture does it invoke the existing
[lmhtml parser](../recipes/PARSE.md). The local fixture yields three cases,
three parties, and three docket entries in JSON and CSV.

## Verification

Use `npm test -- --recipes` from the repository root. This covers direct CDP
with Chrome Headless Shell and the stock headed Chrome extension. See the
[root test setup](../../README.md#build-and-test) for binary and compiler paths.
The BiDi backend can use stock Firefox with `LMBROWSER_BACKEND=bidi`. Chrome
Headless Shell exercises the direct backend without an extension runtime.

## Two interchangeable hosts

The program, `lmcode/schema.json` and the host protocol are language-neutral, and the host adapter is a fixed piece we ship (like the extension);
AI only writes the `.lms` / lmcode programs. Both adapters pass the same tests (`tests/relay.mjs` runs the download automation on each):
- **JS** (`lmcode-js-worker.mjs`): pure ESM on the lmcode-js SDK, no build. Used when `~/repos/lmctl-ai/lmcode-js` (or `LMCODE_JS_DIR`) exists. The VM runs in a worker thread and blocks per browser call.
- **C++** (`lmcode/host.cpp`): the compiled reference adapter, `lmcode/build.sh`. Used otherwise, or always with `LMCODE_HOST=cpp`.
Other runtimes (Go, Rust, Java, C#) can implement the same schema and protocol.

## One trigger, every file

`packages/recipes/download-all.lms` collects the links on the selected results tab and saves each one:

    lmscript packages/recipes/download-all.lms OUTDIR [NEEDLE] [render|file] [WAIT_TEXT] [ID_MARK] [EXT]
    lmscript packages/recipes/download-all.lms out                                  # Maryland Case Search: 12 cases -> 12 rendered .html + pages.json
    lmscript packages/recipes/download-all.lms out /statement file '' id= .pdf      # statements via the browser's own session

Runs over the loopback bridge or the relay (`LMBROWSER_RELAY`, `LMBROWSER_RELAY_NAME`). 