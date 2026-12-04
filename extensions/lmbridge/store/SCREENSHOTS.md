# Listing artwork

The assets directory contains two captures of the real Chrome action popup over the synthetic shipment ledger. Use **granted-1280x800.png** first and **paused-1280x800.png** second. The smaller 640×400 versions meet Chrome's alternate size. Use the large images if supplying shared screenshots to Edge and identify them as Chrome UI. Edge's small screenshot size is 640×480. The 440×280 promotional tile crops the granted popup. The 128×128 listing icon is in the extension directory. [Chrome image specifications](https://developer.chrome.com/docs/webstore/images) · [Edge listing assets](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension)

From the repository root on Linux with stock Google Chrome, Node 24, Xvfb, xdotool, Python Pillow with X11 support and DejaVu Sans installed:

```sh
npm run build
node extensions/lmbridge/build.mjs --strict --output extensions/lmbridge/dist/strict
env -u DISPLAY LMBRIDGE_TEST_CHROME="$(command -v google-chrome)" LMBRIDGE_TEST_CDP_LOAD=1 node tests/chrome-extension.mjs --store-images
python3 extensions/lmbridge/store/artwork.py
```

The harness creates a temporary browser profile, starts a loopback fixture and masks the credential control before connecting. The pause screenshot follows a real 403 response. A regenerated image can show a different temporary port.
