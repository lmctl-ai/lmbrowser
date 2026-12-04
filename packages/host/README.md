# LM Bridge Native Messaging host

`host.mjs` exposes REST on IPv4 loopback and relays tab
operations to the browser extension over its Native Messaging stdio pipe.
With Node 24, run `packages/host/lmbridge-install --browser chrome` from the
repository root. Other targets and removal instructions are in the
[extension installation guide](../../extensions/lmbridge/README.md).

The launcher uses absolute paths to Node and this package. Keep the checkout
and executable in place after registration. The documented Linux targets
include Chrome, Chromium, Firefox, Edge and Brave. Use `--id` to register the
actual browser store ID and `--manifest-dir` for isolated or custom profiles.

Simple mode binds to IPv4 loopback on port 8767 by default, with no API
security checks. It is for local PoC use only.

## Strict loopback API

Use the popup's endpoint and bearer token. Send JSON POST requests with
`Content-Type: application/json`.

| Endpoint | Operation |
| --- | --- |
| `GET /status` | Connection and pause state |
| `GET /tabs` | Explicitly granted tabs |
| `GET /tabs/{id}/html` | Top-frame URL, title, text and HTML |
| `GET /tabs/{id}/links` | Links and same-origin eligibility |
| `POST /tabs/{id}/goto` | Navigate to a same-origin URL |
| `POST /fetch` | Fetch text using the selected tab's session |
| `POST /save` | Create a named text file in the configured local save directory |

Fetch accepts `tabId` and `url`, and navigation accepts `url`. Both accept
optional `paceMs` and `linkedOnly`. Fetch can also return links from the
response with `captureLinks: true`. Save accepts `name` and `text`, and
preserves existing files. Site challenges or HTTP 403 put the bridge in
its paused state, exposed as HTTP 423 for subsequent page operations.

Set `LMBRIDGE_MAX_PAGE_BYTES` in the native host's launch environment to
apply a smaller extraction budget to a session. Supply a nonnegative integer
in bytes and reconnect. Zero or unset disables this limit. The reader counts
JSON-escaped UTF-8 data and reserves space for transport metadata. HTML,
links and fetched bodies that exceed the budget return HTTP 413. The native
message ceiling still applies when the optional limit is disabled.

## Simple-mode operations

`GET /tabs/{id}/html?waitFor=SELECTOR&settleMs=N` returns rendered
`documentElement.outerHTML`. GET and POST otherwise use the same JSON API,
with no request header requirements. `waitFor` waits up to 15 seconds, then
`settleMs` can delay serialization. Links include every `a[href]` in DOM
order. `POST /tabs/new` takes `url`, `POST /tabs/{id}/close` closes a tab,
`POST /tabs/{id}/click` takes `selector` or exact `text`, and
`POST /tabs/{id}/eval` takes `expr`. Page CSP may prohibit evaluation.
The browser supplies cookies for fetch subject to its cookie policy.
A response's `status`, `url` and `challenge` describe the page or fetch.
A site HTTP 403 does not close or pause the simple listener.
