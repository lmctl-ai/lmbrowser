# Listing artwork

The assets directory contains two captures of the real Chrome action popup over the synthetic shipment ledger. Use **granted-1280x800.png** first and **paused-1280x800.png** second. The smaller 640×400 versions meet Chrome's alternate size. Use the large images if supplying shared screenshots to Edge and identify them as Chrome UI. Edge's small screenshot size is 640×480. The 440×280 promotional tile crops the granted popup. The 128×128 listing icon is in the extension directory. [Chrome image specifications](https://developer.chrome.com/docs/webstore/images) · [Edge listing assets](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension)

The committed captures were made with a browser harness that is no longer in this tree (see the git history). To rebuild the artwork from them:

```sh
python3 extensions/lmbridge/store/artwork.py
```

The captures used a temporary browser profile with the credential control masked, and the pause screenshot follows a real 403 response.
