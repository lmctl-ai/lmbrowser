# Dashboard permission fields

- **activeTab** grants temporary access to the tab selected by the user when
  opening the action. The user also has to grant that tab in the popup.
- **scripting** runs packaged extraction code in the granted tab's top frame
  to retrieve HTML, text and links and make user-directed same-origin requests.
- **webNavigation** identifies the committed document in a granted tab and invalidates stale reads.
- **declarativeNetRequest** restricts top-frame network requests to the granted origin during bridge navigation.
- **storage** on Chrome and Edge holds the session-owner tab and document IDs in session memory so the worker can authenticate the owner after restart.
- **nativeMessaging** connects to a separately installed local host that
  passes granted tab data to an authenticated client on the same machine.

There are no host permission prompts, remote scripts or analytics. Explain
the local transfer of URLs and page content, including search terms, in both
review submissions. See [the permissions audit](../PERMISSIONS.md) for the
Firefox manifest declarations and rationale.

## Store policy review, December 1, 2026

Use the single-purpose statement from LISTING.md in Chrome's Privacy practices tab. Enter a justification for each requested permission. The built manifest has no host_permissions, optional_host_permissions or persistent content-script matches. Website access starts with a toolbar action and explicit popup grant. A future request for broad host access would need a fresh least-privilege justification and could lengthen review. The browser executes only packaged extension code. The separately installed host exchanges operation messages and data with it. Disclose this dependency and give reviewers the exact companion version and installation steps. [Chrome program policies](https://developer.chrome.com/docs/webstore/program-policies/policies) · [Privacy practices fields and review](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy)

For Edge, explain each permission and the Linux-only external dependency in Partner Center. The popup also shows the system requirement on unsupported platforms. [Edge developer policies](https://learn.microsoft.com/en-us/legal/microsoft-edge/extensions/developer-policies)
