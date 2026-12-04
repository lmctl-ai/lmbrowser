# Connect your first tab on Linux

You need desktop Linux, Node.js 24 or newer (`node --version`), unzip, and the LM Bridge extension installed from your browser's store. Download **lmbridge-linux.zip** from the publisher's release page. Compare `sha256sum lmbridge-linux.zip` with the Linux checksum on that page.

From your download directory, run these commands as your normal user. Keep the extracted folder in place because the browser launcher refers to it by absolute path.

```sh
umask 077
mkdir -p "$HOME/.local/share/lmbridge/0.2.0"
unzip lmbridge-linux.zip -d "$HOME/.local/share/lmbridge/0.2.0"
cd "$HOME/.local/share/lmbridge/0.2.0"
```

Run the command for your browser. On Chrome or Edge, open the extension's Details in chrome://extensions or edge://extensions and copy its 32-letter ID. Replace the quoted placeholder with that ID.

```sh
node packages/host/lmbridge-install --strict --browser chrome --id 'CHROME_STORE_ID'
node packages/host/lmbridge-install --strict --browser edge --id 'EDGE_STORE_ID'
node packages/host/lmbridge-install --strict --browser firefox --id lmbridge-ff@dev.lmbridge
```

Open a web page, open LM Bridge from the toolbar, select **Connect**, then **Grant this tab**. Copy the local connection settings only into the client you trust. Review a pause in the browser. Select **Disconnect** to end access.

To remove the registration, disconnect and run the following from the same extracted folder, replacing chrome with edge or firefox as appropriate. Then remove the extension through your browser. For upgrades, uninstall the old registration before registering the new extracted folder.

```sh
node packages/host/lmbridge-uninstall --strict --browser chrome
```

The companion is a portable source ZIP with a per-user installer. It requires an existing Node runtime and uses no npm registry packages, global installation or administrator privileges.
