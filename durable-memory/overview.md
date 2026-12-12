# Overview

LM Bridge lets a trusted client work with HTTP(S) tabs in the user's own signed-in browser. This repository contains the extension, its Native Messaging companion, packaging, and tests. The signed-in control page and the `lmctl browser` command live in lmctl.

- [Extension](../extensions/lmbridge/README.md) contains the browser code and build instructions for Chrome, Edge, and Firefox.
- [Native Messaging host](../packages/host/README.md) documents the companion and per-user registration.
- [Test runner](../tests/run.mjs) runs the package, host, and worker checks.
- [Architecture](../docs/ARCHITECTURE.md) and [security](../docs/SECURITY.md) describe runtime behavior and boundaries.
