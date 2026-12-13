# Build and test

Run these commands from the repository root with Node.js 24 or newer. `npm test` requires Linux. The repository has no dependency install step. Both commands passed with Node.js 24.18.0 when this chapter was written.

```sh
npm run build
npm test
```

The build writes extension outputs under `extensions/lmbridge/dist/`. The [test runner](../tests/run.mjs) checks deterministic packages and Linux registrations, native host guards, and worker behavior with a stand-in browser API. The CI workflow runs that same test runner on Node.js 24.
