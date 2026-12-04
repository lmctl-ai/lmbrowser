# Relay mode: control tab on lmctl.ai, no port on the browser box

Status: proven by `node tests/relay.mjs` (headed Chrome under Xvfb) against a dev relay that matches the real mediator contract. The page and client are built to the
lmctl.ai team's answers (below); the lmctl-ai PR and deployment are not done.

## Agreed with the lmctl.ai team (owner decisions, checked against the mediator code)
- **Where:** the page is `https://lmctl.ai/browser` (served by path; `/browser/control.js`, `/browser/control.css`). No second origin. The owner accepted that the page shares lmctl.ai's origin; it carries no third-party scripts.
- **Auth:** no sign-in code of its own. It loads lmctl.ai's `/auth-keepalive.js` and calls `lmctlAuthKeepalive.authFetch`, so it uses the visitor's existing sign-in (the Cognito **ID token**, the mediator verifies `tokenUse: 'id'`; silent refresh).
  The AI host uses the lmctl app key (`LMCTL_APPKEY_FILE`, `~/.config/lmctl/appkey.json`). The relay checks the **account**, not the individual login, so a Google sign-in and an app key of the same account are the same owner.
- **Mailbox:** a relay name is a mailbox: `POST /v1/mailboxes {name}` first (201/200; `409 name_taken`: names are global, the name is only a label). The page defaults to `browser-<account id>-1`.
- **Polling:** the mediator holds `/next` for at most 2 s; the page polls with `wait_s=2`, never faster than once a second. A job lives 120 s.
- **Blobs:** `PUT /v1/blobs/{id}` and `GET /v1/blobs/{id}` (owner-only, read once then deleted, 10 minutes, 20 MB each, 200 MB per owner, local disk, refused when the disk is nearly full). Details: lmctl-ai `SPEC-browser.md`.
- **Size limits:** the relay body is 256 KB, so inline results stay under 200 KB; larger results and files go through blobs.
- **Extension:** the content script is injected only on `https://lmctl.ai/browser*` (not the whole site), and the worker checks the sender's origin again.
- **Errors:** shown, not swallowed. A dead session shows why and redirects to sign-in by itself (at most once per two minutes); a server 401 on a renewed token shows the error and keeps the user signed in; Cognito being unreachable is retried with backoff.

## Why a control tab instead of the extension calling lmctl.ai itself
- Sign-in stays in the page (Cognito). The extension holds no secret.
- No native host, no installer step, nothing that survives the browser being closed; the visible tab is the on/off switch.
- An MV3 service worker is suspended when idle; here every job wakes it with a message, so no keep-alive trick is needed.
- Cost: the tab must stay open.

## Why the extension is still needed
A web page cannot read or drive another origin's tab (same-origin policy). A bookmarklet would be blocked by the page's CSP on many sites.
An extension's content scripts and `scripting` API are not.

## How the control page talks to the extension
Content script `relay-content.js`, injected only on the control origins (manifest `content_scripts.matches`: `https://lmctl.ai/browser*` plus the dev relay; never `https://lmctl.ai/*`),
bridges `window.postMessage` to the worker. The worker checks `sender.origin` against the same list again. Works in Chrome, Edge and Firefox.
(`externally_connectable` is an alternative, but Firefox does not support it.) Messages the page sends are the worker's own `dispatch()` operations, so
nothing new runs in the worker. A page that is not a control origin gets no answer (tested).

## Proven by `tests/relay.mjs`
control tab sees extension and relay; `GET /tabs`; rendered DOM of a target tab; open/read/eval/close a tab; a 3 MiB binary arrives
byte-identical (sha256) through the blob path while the job answer stays small; a 403 is reported as data; a non-control page cannot reach the
extension; closing the control tab turns the AI host's next call into 504 `agent_offline`.

## Playwright-style actions (all run inside the user's real tab)
`POST /tabs/{id}/<action>` with a JSON body. Selectors are CSS, or `text=Exact label` (deepest element; substring fallback).
- `wait {selector, state: visible|hidden|attached|detached, timeoutMs}` or `{text}` / `{textGone}` (page text appears/clears)
- `state` (`GET /tabs/{id}/state`): readyState, HTTP status, load time, resource count, text length
- `wait {idle: true, quietMs, text?, textGone?, timeoutMs}`: done rendering = load complete AND no DOM mutation AND no new network request for
  `quietMs` (default 400). Needed because SPAs report `readyState: complete` while still showing "Please wait" (Maryland: content after 1.2-9.7 s).
- `query {selector, limit}` (count + tag, text, value, href, visible), `text {selector, raw}`, `attr {selector, name}`
- `fill {selector, value}` (native setter + input/change, works on React inputs), `select {selector, value|label}`, `check {selector, checked}`,
  `press {selector?, key}` (Enter submits the form), `click {selector|text}` (full pointer/mouse sequence)
- `postback {target, argument?, form?, fields?}`: replays an ASP.NET `__doPostBack` (all hidden state + the tab's cookies) and returns the
  download as `{filename, contentType, size, blob}`; HTML responses come back as `text`.
What Playwright cannot do: drive the person's already-signed-in everyday browser (no new profile, no debugging port, no login automation),
from a host that can only make outbound calls, and capture a postback download without a browser download dialog.
Not Playwright: no auto-waiting before actions, no network interception, no frames/shadow DOM piercing, no trusted (isTrusted) input events.

## Run it by hand
    npm run build
    node packages/relay-dev/server.mjs                      # stands in for lmctl.ai, 127.0.0.1:8790
    # reload the extension, open  http://127.0.0.1:8790/control/?name=browser1  in the browser, then from any shell:
    curl -s -X POST 'http://127.0.0.1:8790/v1/rpc/browser1?timeout_s=30' -d '{"method":"GET","path":"/tabs"}'
Same request shapes as the local bridge (`/tabs`, `/tabs/{id}/html`, `/links`, `goto`, `click`, `eval`, `close`, `/tabs/new`, `/fetch`).

## Security, honestly
Loopback made "no gate" reasonable. This design puts browser control on the internet, so it needs the gate that lmctl.ai already has: the
control page signs in, and only the owner's token can call `/v1/rpc/{name}`. The dev relay here has NO auth; do not expose it.
The owner decided on one origin and no extra isolation (it is the user's own browser and the user's own AI host). What stays: the narrow content-script match, no third-party scripts on the page, a strict CSP.

## Raw `eval`
`eval` runs a caller-supplied JavaScript string in the page (MAIN world). Fine on loopback; in relay mode it would be remote code execution in signed-in tabs,
and the Chrome Web Store rejects an extension that passes message strings to `eval` even when disabled. So `LMBRIDGE_EVAL=0 npm run build` removes the code
from the package (the block between `EVAL-BEGIN` / `EVAL-END` in `simple-worker.js`; verified: 0 occurrences of `eval` in the output). Default dev build keeps it.
The structured actions (`postback`, `fill`, `wait`, ...) cover what `eval` was used for. They are fixed code, not caller-supplied strings, and run in the extension's isolated world (verified incl. a React-style value-tracked input and the postback); only `eval` uses the page (MAIN) world.

## Not done
- Nothing here: the lmctl.ai relay and the control page at https://lmctl.ai/browser are deployed.
- Files over about 40 MB: the extension-to-page message carries base64 (Chrome caps a message at 64 MiB). Needs chunking.
- Firefox and Edge runtime for relay mode; hours-long background-tab behavior (Chrome may freeze an idle tab; a Web Lock or a visible-activity keep-alive may be needed).
- `lmbrowser` client option `--relay URL --name N` (today a plain HTTP client works).
- Devices: Chrome on Android has no extensions; Firefox for Android and Safari on iOS (as an app extension) do. A managed library PC usually cannot install one.
