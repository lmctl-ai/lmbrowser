# AGENTS.md

lmbrowser is LM Bridge, a browser extension that lets a trusted client read and drive the HTTP(S) tabs of the user's own signed-in browser. The repo holds the extension source, build, tests, native messaging host and store material (MIT).

## Relationships

```repo-map
repo: lmctl-ai/lmbrowser
depends_on: url:lmctl.ai/browser # Hosts the signed-in control page used by the extension.
```

Read [the durable memory index](durable-memory/index.md) first, then open the chapters relevant to the task.

## Layout

- `extensions/lmbridge`: extension source and build (Chrome ZIP, Firefox XPI, Edge ZIP).
- `packages/host`: Native Messaging host and per-user installer (simple and strict modes).
- `tests`: `run.mjs` (entry), `security.mjs`, `test-package.mjs`, `worker.mjs`.
- `docs`: `ARCHITECTURE.md`, `SECURITY.md`, `RELEASE-CHECKLIST.md`.

## Build and test

Node 24 or newer, no install step.

- `npm run build` builds the extension packages.
- `npm test` runs `node tests/run.mjs`.

## Rules for agents

- Read `docs/SECURITY.md` and `docs/ARCHITECTURE.md` before touching permissions, the host, or the consent flow.
- Never widen extension permissions or the loopback bind without updating the docs and tests.
- Follow `docs/RELEASE-CHECKLIST.md` for releases; do not publish from an agent.
- Do not commit secrets, tokens or signing keys. Do not edit `.github/workflows` for docs work.
