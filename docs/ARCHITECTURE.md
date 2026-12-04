# LM Bridge architecture

## Simple mode

The default unpacked flavor starts a separate Native Messaging host,
`dev.lmbridge.simple`, automatically. The popup stores the on/off preference
and shows the connection port. The host binds to `127.0.0.1:8767` by default.
Simple mode is for local PoC use only. The loopback bind is its only
security boundary. A local process that can reach the port
can list HTTP(S) tabs, read rendered DOM, issue requests with browser-managed
cookies, navigate, click or execute an expression in a page. Normal browser
restrictions still apply to privileged pages, cookie policy and page CSP.
HTTP 403, the final URL and detected challenge markers are response data.
The API neither retries nor latches those outcomes. LMCode and recipes can
still stop their own capture runs when they encounter a challenge.

The simple worker uses the same transport adapter as strict mode, with a
different native registration. It keeps its native port directly. The
`tabs`, HTTP(S) host and `scripting` permissions enable the tab operations.
`webRequest` observes main-frame status codes and `storage` persists
the switch. Simple mode does not use grant checkpoints.

## Strict runtime boundary

The strict listener validates Host, rejects Origin headers, and requires a
bearer token. The extension action supplies browser `activeTab` access. The popup separately
records explicit consent for the selected tab ID and exact HTTP(S) origin.
The worker owns consent, request serialization, optional pacing, and the pause
latch. The browser-side reader runs in that tab's top frame and performs
credentialed same-origin reads. Cookies stay in the browser's cookie jar.
Closing the tab, leaving its origin, or disconnecting revokes access.
Recognized challenges and HTTP 403 stop processing with no retry. An opaque
redirect pauses if the destination cannot be checked against the grant.

```mermaid
flowchart LR
  C["Local lmbrowser or recipe"] -->|"Authenticated loopback REST"| H["Node host"]
  H <-->|"Native Messaging"| T["Extension transport adapter"]
  T <-->|"Request and reply"| W["Extension worker"]
  W -->|"Browser-issued access and popup grant"| P["Granted tab"]
```

[transport.js](../extensions/lmbridge/extension/transport.js) opens a session
with `send(message)`, `onMessage(callback)`, `onDisconnect(callback)`, and
`close()`. The worker handles plain objects and owns the grant and pause logic.
It does not construct Native Messaging frames or open a network connection.
The [Node host](../packages/host/host.mjs) owns stdio framing, correlates request
IDs, creates the random per-connection token, and exposes REST only on
`127.0.0.1`. Browser registrations pin the allowed extension ID. The browser
side never sees arbitrary REST requests without this adapter.

The wire starts with a host `ready` event carrying the local endpoint and token.
The host sends `{id, op, ...args}` and receives `{id, ok, ...result}` or
`{id, ok: false, status, error}`. HTTP 423 denotes the latched pause. Grant and
disconnect actions are accepted only from the extension popup.

## Strict session lifetime

On Chrome and Edge, Connect opens an inactive **LM Bridge session** tab. Its extension document holds the native port, host credentials and acknowledged grant checkpoints in memory. Closing the tab or using Disconnect closes the listener. The worker still makes every authorization decision. Only the session tab ID and its browser-issued document ID go into trusted extension session storage. A reloaded or copied session page cannot claim the old port.

When the worker restarts, the session tab reconnects it to the same native host, URL and token. The worker compares each checkpoint against the active top frame's committed URL, document ID and isolated-world marker. A document replacement, including a reload at the same URL, requires fresh consent after recovery. In a continuously running worker, the usual same-origin tab navigation rule still applies. Recovery retains an existing pause. If a page operation was outstanding when the worker disappeared, the session tab returns an error and latches a pause because its outcome is unknown. It never replays the operation.

Firefox uses a Manifest V3 module background script in an event page, which opens the native port directly. Its packaged manifest uses the same reader and grant policy. A loading tab with a provisional blank URL cannot supply page data. A committed top-frame navigation to about:blank revokes the grant, including on a subsequent return to the original origin.

## Clients

The lmbrowser bridge backend consumes this loopback API. CLI and LMCode
operations share that client. CDP and BiDi are direct-browser transports for
local testing and explicitly selected headless work. The low-level CLI verbs
in those modes are development tools. The LMCode capture host and recipe
runner enforce capture authorization and stop semantics. Recipes build an
LMCode capture, then give only saved files and provenance to lmhtml.

## Future transport

A remote orchestrator can be considered behind the extension transport
interface and the client backend. It must preserve browser-issued tab access,
local user consent, origin scope, pause semantics and disconnect, even if its
connection closes or its state changes. It needs its own endpoint identity,
authentication, consent for data leaving the machine, and review of the
privacy disclosures. The current bearer token stays local. This branch
ships only Native Messaging and loopback REST.
