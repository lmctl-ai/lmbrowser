# Runtime modes

The [architecture](../docs/ARCHITECTURE.md) documents simple mode for local development and strict mode for store builds. Both use the Native Messaging transport adapter, with separate host registrations and different access rules.

- Simple mode starts its local host automatically when enabled, with loopback as its access boundary.
- Strict mode requires an explicit grant for the selected tab and exact origin. Disconnect, tab closure, and leaving the granted origin revoke access. Recognized challenges and HTTP 403 pause processing.
- In strict mode, Chrome and Edge keep the native port in an extension session tab while the worker owns authorization. Firefox opens the port from its background event page. These lifetimes matter when changing connection recovery or grant handling.
