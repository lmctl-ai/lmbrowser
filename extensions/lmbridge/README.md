# LM Bridge packages

One MV3 extension source and one Node.js Native Messaging host for desktop
Chrome, Firefox, and Edge. The host exposes a local REST API for clients such as the lmbrowser bridge backend.

## Default unpacked build

Run `npm run build` and `packages/host/lmbridge-install --browser chrome`
from the repository root. Load or reload `extensions/lmbridge/dist/chrome`
in `chrome://extensions`. The extension starts automatically. Its popup shows
the listener status and lets you switch it off. No token or tab grant is needed.
Simple mode is for local PoC use only, with no API security checks. It uses
IPv4 loopback port 8767 unless Chrome inherits `LMBRIDGE_PORT`.

## Strict flavor

Build with `node extensions/lmbridge/build.mjs --strict` and install the
companion using `--strict`. The steps below describe that flavor.

## Build and try locally

Use Node 24 and stock desktop browsers. No npm install or browser source
build is needed.

```sh
node extensions/lmbridge/build.mjs --strict
```

The build writes `lmbridge-chrome.zip`, `lmbridge-firefox.xpi`, and
`lmbridge-edge.zip` under `extensions/lmbridge/dist/`, along with unpacked
`chrome/`, `firefox/`, and `edge/` directories.
The packages share the popup, worker policy and page reader. Chrome and Edge use a module service
worker and an inactive extension tab that holds the native port. Firefox uses a module event page and declares its data categories.
[Chrome background manifest reference](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/basics) ·
[Firefox background manifest reference](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background)

1. For Chrome, open the Extensions page, enable Developer mode, and use
   **Load unpacked** with `extensions/lmbridge/dist/chrome/`. In Edge use
   the equivalent Extensions page and `extensions/lmbridge/dist/edge/`. For Firefox, use
   `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on**, then
   select the unsigned XPI. Regular Firefox distribution requires a signed
   XPI. [Firefox signing overview](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/)
2. Run the installer for that browser. Omit `--browser` to register all five
   Linux targets.

   ```sh
   packages/host/lmbridge-install --strict --browser chrome
   packages/host/lmbridge-install --strict --browser firefox
   ```

3. Open a page, click the extension action, click **Connect**, then **Grant
   this tab**. Copy the local URL and bearer token to a trusted client.
   Use **Revoke this tab** or **Disconnect** to end access. On Chrome and Edge, keep the inactive **LM Bridge session** tab open while connected. Closing it disconnects the client.
4. To remove the registration, disconnect and run
   `packages/host/lmbridge-uninstall --strict --browser chrome` or the corresponding browser
   name. Remove the extension through the browser. Saved files stay in place.

The installer writes per-user files and leaves existing registrations in
place. If a prototype is already registered, review that installation and
remove it through its own procedure before installing this one. Keep this
package and its Node binary in place. The launcher references both by their
absolute paths. The uninstaller recognizes its own files and preserves
foreign registrations.

### Extension IDs

- Chromium development ID `lkbhghhnimghhcdpmcaojkchbachkmcj` comes from the
  included **public** development key. No signing key is included.
- Firefox Gecko ID `lmbridge-ff@dev.lmbridge` carries forward the prototype's
  ID and stays the same after AMO signing.
- `CHROME_STORE_ID` is a placeholder until the publisher creates the Chrome
  Web Store item. Build the first upload with `node extensions/lmbridge/build.mjs --chrome-store`.
  Register the actual installed ID with `packages/host/lmbridge-install --strict --browser chrome
  --id CHROME_STORE_ID`. Use `node extensions/lmbridge/build.mjs --strict --chrome-key PUBLIC_KEY_FILE`
  to reproduce a store item's ID in an unpacked build. Edge or Brave can use
  `--id` if their installed ID differs too.
  [Chrome manifest key and development IDs](https://developer.chrome.com/docs/extensions/reference/manifest/key)

### Verify Edge on Linux

1. Run `npm run build`. In `edge://extensions`, enable Developer mode, load
   `extensions/lmbridge/dist/edge/` unpacked, and copy the displayed ID.
2. Run `packages/host/lmbridge-install --strict --browser edge --id ACTUAL_EDGE_ID`,
   replacing the placeholder. Verify that
   `~/.config/microsoft-edge/NativeMessagingHosts/dev.lmbridge.host.json`
   has an absolute launcher path, type `stdio`, and
   `allowed_origins` containing `chrome-extension://ACTUAL_EDGE_ID/`.
   Use the Edge Add-ons ID for a store installation.
3. Run `node fixtures/server.mjs` and open the printed loopback URL in Edge.
   Open the action, connect and grant the fixture tab. Export the settings
   from the popup in a local shell and run
   `curl -fsS -H "Authorization: Bearer $LMBRIDGE_TOKEN" "$LMBRIDGE_URL/tabs"`.
   Verify the fixture URL, disconnect, and confirm the listener closes.
4. For the automated headed fixture suite with Xvfb and xdotool, run
   `LMBRIDGE_TEST_EDGE=/absolute/path/to/microsoft-edge npm test -- --edge`.
   The default executable is `microsoft-edge` on PATH.

Microsoft documents the per-user directory and store-specific extension IDs. [Edge native messaging](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging)

### Native Messaging locations

Linux installer paths for conventional desktop installations. Chromium-based
paths respect `XDG_CONFIG_HOME` in place of `~/.config`. Use
`--manifest-dir /absolute/directory` with one target for a custom profile
or distribution. Containerized Snap and Flatpak variants may need their own
runtime integration.

| Browser | Linux per-user directory |
| --- | --- |
| Chrome | `~/.config/google-chrome/NativeMessagingHosts/` |
| Chromium | `~/.config/chromium/NativeMessagingHosts/` |
| Edge | `~/.config/microsoft-edge/NativeMessagingHosts/` |
| Brave | `~/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/` |
| Firefox | `~/.mozilla/native-messaging-hosts/` |
| Chrome for Testing, opt-in | `~/.config/google-chrome-for-testing/NativeMessagingHosts/` |

[Chrome and Chromium registration](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging#native-messaging-host-location) ·
[Edge registration](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging) ·
[Firefox registration](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_manifests) ·
[Brave directory used by KeePassXC's installer](https://github.com/keepassxreboot/keepassxc/blob/develop/src/browser/NativeMessageInstaller.cpp)

The macOS and Windows registration locations are documented for porting.
The installer and host behavior were verified on Linux.

| Browser | macOS per-user directory under `~/Library/Application Support/` | Windows key under `HKCU\Software\` |
| --- | --- | --- |
| Chrome | `Google/Chrome/NativeMessagingHosts/` | `Google\Chrome\NativeMessagingHosts\dev.lmbridge.host` |
| Chromium | `Chromium/NativeMessagingHosts/` | `Chromium\NativeMessagingHosts\dev.lmbridge.host` |
| Edge | `Microsoft Edge/NativeMessagingHosts/` | `Microsoft\Edge\NativeMessagingHosts\dev.lmbridge.host` |
| Brave | `BraveSoftware/Brave-Browser/NativeMessagingHosts/` | `BraveSoftware\Brave-Browser\NativeMessagingHosts\dev.lmbridge.host` |
| Firefox | `Mozilla/NativeMessagingHosts/` | `Mozilla\NativeMessagingHosts\dev.lmbridge.host` |

On macOS, place `dev.lmbridge.host.json` in the directory and use an absolute
path to an executable launcher. On Windows, the registry key's default value
is the absolute path to the manifest. The manifest needs a Windows launcher
that preserves the binary stdio protocol. The Linux installer does not
create that launcher or set Windows save-directory ACLs. Use
`allowed_origins` for Chromium-family browsers and `allowed_extensions` for
Firefox. [Chrome native host manifest](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) ·
[Edge native host registry](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging) ·
[Firefox native manifests](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_manifests) ·
[Brave registry and paths used by Bitwarden](https://github.com/bitwarden/clients/blob/main/apps/desktop/src/main/native-messaging.main.ts)

## Behavior and permissions

Only a user-granted tab and its exact origin can be used. Requests on HTTP 403
or a recognized challenge latch the pause and report the reason, with no
retry. Fetch also pauses on an opaque redirect when the destination cannot
be checked against the grant. Pacing and link-only filtering are optional
and default off. A disconnected session clears its grants and closes the
listener. See [PERMISSIONS.md](PERMISSIONS.md) for the three manifest
permissions and Firefox disclosures.

## Verification

Run the [top-level test entry point](../../README.md#build-and-test). Chrome
is the active smoke target. The Firefox and Edge archives are built and
audited by the package tests. Browser-specific runtime smokes are opt-in.

For an Edge Add-ons submission, use the keyless `--edge-store` profile and
register the actual `EDGE_STORE_ID` with `packages/host/lmbridge-install
--browser edge --id EDGE_STORE_ID`. For unpacked parity, supply its public
key with `--strict --edge-key PUBLIC_KEY_FILE`. See the
[publishing checklist](store/PUBLISH.md).
