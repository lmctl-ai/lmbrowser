# lmbrowser

[![CI](https://github.com/lmctl-ai/lmbrowser/actions/workflows/ci.yml/badge.svg)](https://github.com/lmctl-ai/lmbrowser/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**LM Bridge** is a browser extension that lets a client you trust read and drive the HTTP(S) tabs of your own, signed-in browser.
This repository is the extension: source, build, tests, native host and store material.

| Directory | Contents |
| --- | --- |
| [extensions/lmbridge](extensions/lmbridge/README.md) | Extension source, build (Chrome ZIP, Firefox XPI, Edge ZIP), permissions, store material |
| [packages/host](packages/host) | Native Messaging host and per-user installer, for local and strict (store) use |
| [tests](tests) | Package, native-host and worker checks |
| [docs](docs/ARCHITECTURE.md) | Architecture, security, release checklist |

## Use it with lmctl.ai

1. Download `lmbridge-chrome-<version>.zip` from the [latest release](../../releases/latest) and unzip it into a folder you will keep.
2. In `chrome://extensions`, switch on **Developer mode**, choose **Load unpacked** and pick that folder. To update, replace the files and press **Reload**.
3. Open <https://lmctl.ai/browser> in that browser, signed in, and keep the tab open. Closing it switches the browser off for your agents.
4. On a machine where `lmctl login` has been run with the same account: `lmctl browser tabs` (see `lmctl browser --help`).

The control page and the `lmctl browser` command are part of lmctl, not of this repository. The extension answers the control page
through a content script that runs only on `https://lmctl.ai/browser*` (and the loopback development origins in `build.mjs`).
Release builds include the `eval` operation; `LMBRIDGE_EVAL=0` builds without it.

## If a page ignores input

Chrome may not draw, or run in full, a page that is out of sight, so a click or a submit can return `ok` and do nothing
(seen with a Gemini tab that was loaded in the background). Put the tab on screen with `show`, or `maximize`, and try
again. The extension never does this by itself. It also types into web terminals (xterm.js): `fill` on the terminal's
input types the text and a newline presses Enter; `press Control+C` interrupts.

## Build and test

Node 24, no `npm install`.

```sh
npm run build     # output in extensions/lmbridge/dist/
npm test          # package audit, native host checks, worker checks
```

## Release

```sh
npm run build
(cd extensions/lmbridge/dist/chrome && zip -qr -X ../../../../lmbridge-chrome-X.Y.Z.zip .)
gh release create vX.Y.Z lmbridge-chrome-X.Y.Z.zip
```
