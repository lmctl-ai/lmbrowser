# Extension permissions

All three strict store manifests request the following permissions.

| Permission | Reason |
| --- | --- |
| `activeTab` | Chrome or Firefox supplies temporary access when the user opens the action. The popup then requires an explicit grant for the selected tab and exact origin. The extension checks the grant before reading or fetching and again before returning data. |
| `scripting` | Run the packaged reader in the selected tab's top frame for HTML and links. A same-origin fetch uses that page's ordinary browser session. The extension never reads or returns the cookie jar. |
| `webNavigation` | Verify the committed top frame and invalidate in-flight reads on navigation. Events from ungranted tabs are ignored. |
| `declarativeNetRequest` | Install temporary tab-specific rules during a bridge goto so a redirect cannot contact an ungranted origin. |
| `nativeMessaging` | Exchange grant-scoped data with the installed local `dev.lmbridge.host`. The native manifest identifies the exact extension allowed to connect. |

Chrome and Edge additionally request `storage`. The worker uses
`storage.session` for the session-owner tab ID and document ID. Bearer
credentials, page contents and grant checkpoints stay out of storage.

The packages request no host or optional host permissions, broad tabs access,
cookie access, downloads, debugger, or remote code. Native Messaging
keeps extension traffic off a browser-facing localhost endpoint. The native
host exposes a separate, bearer-authenticated REST listener bound exclusively
to IPv4 loopback for local callers.

The Firefox manifest declares browsing activity, website content, and search
terms because tab URLs, HTML and embedded search terms can pass to a companion
process outside the browser. The recipient is on the same machine. No
telemetry or publisher endpoint is included. Confirm the declaration against
the release code and reviewer interpretation before publishing.
[Firefox built-in data consent](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)

The Chrome and Firefox headless functionality tests use a disposable extension copy with
a loopback-only host permission to substitute for a toolbar gesture that
headless has no UI to perform. No release archive has that permission or
the test entry point. The stock Chrome and Firefox headed smokes use the unmodified builds
and open the toolbar action.

The personal build instead declares HTTP(S) host permissions, tabs, scripting, nativeMessaging, webRequest and storage for automatic local tab access and the on/off preference. Use the strict build for store submissions.
