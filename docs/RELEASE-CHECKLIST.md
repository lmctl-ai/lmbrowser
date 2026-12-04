# LM Bridge 0.2.0 release checklist

## Verified in this repository

- [x] Rebuild the development archives with `npm run build`. Run `npm test -- --chrome` with the local headless shell and stock Chrome. The suite checks packaging, the popup grant, worker restart, stale documents, pause and disconnect.
- [x] Run `python3 extensions/lmbridge/store/release.py` to build the keyless Chrome and Edge ZIPs and unsigned AMO XPI from the reviewer source. In the resulting packages directory run `sha256sum -c SHA256SUMS`. A second build produces identical archive hashes.
- [x] Install the extracted Linux companion under a temporary user home for Chrome, Edge and Firefox. Verify the registered launcher starts the host and uninstall removes the registration.
- [x] Capture the grant and pause using synthetic records and masked credentials. See the [artwork guide](../extensions/lmbridge/store/SCREENSHOTS.md) and [portal-specific policy review](../extensions/lmbridge/store/PUBLISH.md).

## Human publisher

- [ ] Confirm distribution rights, license, name, ownership and monitored support/privacy contact. Replace the privacy draft placeholder and host the final policy at a public HTTPS URL.
- [ ] Publish the versioned companion ZIP, checksum, prerequisites and [quickstart](../extensions/lmbridge/store/QUICKSTART.md) on a public HTTPS release page accessible without repository access. Make reviewer source and instructions available to reviewers.
- [ ] Establish publisher accounts, complete required identity, trader, payment and security checks, and accept each portal's current terms.
- [ ] Create drafts, upload the matching files and AMO source, record assigned Chrome and Edge IDs and insert them in public installation instructions. Confirm the stable Firefox ID.
- [ ] Enter listing copy, Linux dependency, artwork, permissions, data declarations, certifications, privacy/support URLs, reviewer steps and distribution settings. Inspect portal validation results and resolve any issues.
- [ ] Test actual draft or signed packages and store identities in clean stock browser profiles, including stock Edge. Check Firefox install consent and the public companion download. Verify a real grant, pause and disconnect before rollout.
- [ ] Submit, select publication timing, monitor reviewer correspondence and test the published versions after approval.
