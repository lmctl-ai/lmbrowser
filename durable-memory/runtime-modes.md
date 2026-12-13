# Runtime modes

Simple mode is the default build, including the release zip used with https://lmctl.ai/browser; strict mode (`--strict` or the store flags) is for store builds. The [architecture](../docs/ARCHITECTURE.md) calls simple mode local proof-of-concept use. Both use the Native Messaging transport adapter, with separate host registrations and different access rules.

- Simple mode starts its optional local host automatically when enabled (loopback is that API's only boundary). It also accepts control from the lmctl.ai/browser page and loopback development origins through a content script.
- Strict mode requires an explicit grant for the selected tab and exact origin. Disconnect, tab closure, and leaving the granted origin revoke access. Recognized challenges and HTTP 403 pause processing.
- In strict mode, Chrome and Edge keep the native port in an extension session tab while the worker owns authorization. Firefox opens the port from its background event page. These lifetimes matter when changing connection recovery or grant handling.
