# Store submissions

Policy review dated December 1, 2026. This revision supplies keyless store builds, an AMO reviewer source archive, a separate Linux companion, and captured listing artwork. Release 0.2.0 uses three numeric version components shared across stores. Increase the version for subsequent uploads. Minimums declared in the packages are Chrome/Edge 121 and Firefox desktop 140.

| Portal | Upload from packages/ | Review fields |
| --- | --- | --- |
| Chrome Web Store | lmbridge-chrome.zip | Single purpose, each permission, remote code, data practices, Limited Use certifications, privacy URL and companion test instructions. Record the assigned item ID for native registration. [Privacy dashboard](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy) · [Publishing](https://developer.chrome.com/docs/webstore/publish) |
| Edge Add-ons | lmbridge-edge.zip | Declare the supported OS, external host download and permissions, disclose access to website data, supply privacy and support URLs and certification notes. Register the Edge-assigned ID separately. [Developer policies](https://learn.microsoft.com/en-us/legal/microsoft-edge/extensions/developer-policies) · [Partner Center submission](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension) |
| Firefox AMO | lmbridge-firefox.xpi and lmbridge-review-source.zip as source | Keep the Gecko ID. The JavaScript ships readable and the manifest is generated. Supply the source archive and its root README with exact build instructions. The required data declaration lists browsingActivity, websiteContent and searchTerms, including handoff to a local application. Check the signed install consent screen. [Source submission rules](https://extensionworkshop.com/documentation/publish/source-code-submission/) · [Firefox data consent](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/) |

For Chrome and Edge, disclose the handling of website content and browsing activity, including embedded search terms, and the handoff to the user's authorized local client. Distinguish publisher collection, source-site requests and onward use by the independent client when completing each portal's questions. Chrome's on-device native-program exception concerns the secure-transmission requirement. Continue to disclose the handoff. Review the listing, privacy policy and actual dashboard answers together before certification. [Chrome user-data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq) · [Chrome policies](https://developer.chrome.com/docs/webstore/program-policies/policies)

## Reviewer walkthrough

1. Install the draft extension and register its ID using QUICKSTART.md and the public Linux companion archive. No site login or publisher credentials are needed.
2. Extract the reviewer source. From its root run `node fixtures/server.mjs 8765` and open `http://127.0.0.1:8765/store-demo`.
3. Open the action, connect, grant the tab and paste the popup exports into a local shell. Run `curl -s -H "Authorization: Bearer $LMBRIDGE_TOKEN" "$LMBRIDGE_URL/tabs"`. Read the granted numeric ID and substitute it for 123 below.
4. Request the synthetic blocked route. Inspect the paused popup, then disconnect.

```sh
curl -i -H "Authorization: Bearer $LMBRIDGE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"tabId":123,"url":"http://127.0.0.1:8765/blocked"}' "$LMBRIDGE_URL/fetch"
```

Expected bridge response is HTTP 423 after the fixture returns HTTP 403. Use the [release checklist](../../../docs/RELEASE-CHECKLIST.md) for publication.
