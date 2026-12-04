# Draft lmscript integration

## Source module first

Add a future `modules/browser.lms` in the lmscript tree. Follow the pattern of the existing lmscript modules. Import declares functions. Calls use `system(argv, options)` with each argument in its own list element. The runner inherits `PATH`, `LMBROWSER_BIN`, and `LMBROWSER_SESSION` from its execution environment. All calls for a workflow use the same session name.

Proposed source excerpt:

```lmscript
package browser;

fn _call(args) {
  result = system(concat(["lmbrowser"], args), {timeoutMs: 75000});
  require(result.signal == null && !result.timed_out,
    "lmbrowser " + args[0] + " interrupted");
  payload = json_parse(result.stdout);
  require(is_map(payload) && has_key(payload, "ok"), "lmbrowser returned an invalid response");
  if (result.code != 0 || !payload.ok) {
    require(false, "lmbrowser " + args[0] + ": " + payload.get("error", result.stderr));
  }
  return payload;
}

fn open(url) {
  return _call(["open", url]);
}

fn snapshot() {
  return _call(["snapshot"]);
}

fn click(ref) {
  return _call(["click", ref]);
}

fn close() {
  return _call(["close"]);
}
```

Add wrappers for `goto`, `type`, `html`, `screenshot`, and `eval` with the same argv contract. Return the browser maps so callers can inspect navigation status and accessibility text. Keep missing executables and JSON parse failures as located system or parser failures. A rendered challenge may still have a successful CLI envelope. The workflow should inspect navigation status and snapshots before taking actions. With this source wrapper the caller owns `close()`, including cleanup after an aborted script.

## Later native provider

Draft a `browser-binding.ts` that exports `createBrowserHostModule()`. Have the CLI and binding call a shared Node browser service which accepts explicit environment, working directory, and cancellation context. The binding can eventually use the daemon protocol directly so each operation avoids a new CLI process.

- Keep `HostModule` declarations passive. Declare public names such as `browser_open`, `browser_snapshot`, `browser_click`, and `browser_close`, with typed arity, arguments, result maps, and docs. Checking and dry runs should perform no process, socket, or browser work.
- Use the resource metadata and authenticated resource IDs from the existing agent binding for `browser_open` and its consumers. Allocate a unique daemon session per owned browser handle, register an idempotent close with a finite deadline, and release sessions on scope unwind or provider disposal. Resolve the handle against the current invocation.
- Register the provider at the runner composition root with `registerBuiltinProvider`, following `runner.ts` and `tools-binding.ts`. Keep startup lazy and register passive docs for the generated reference.
- Use the loopback pagination fixture for end-to-end tests. Add focused tests for argv preservation, check/dry-run behavior, session isolation, and cleanup after errors or cancellation.

This is a design sketch. The lmscript source tree was read for its current contracts and was left untouched.
