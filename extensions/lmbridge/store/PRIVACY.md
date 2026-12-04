# LM Bridge privacy policy draft

LM Bridge helps you share a browser tab with a local client that you choose.
The extension reads the URL, title, HTML, text and links of a tab after you
grant it. That information can include personal or sensitive content and
search terms visible in a page or URL. The extension forwards requested data
to the local Native Messaging host, which can deliver it to an authorized
client over IPv4 loopback. LM Bridge has no telemetry, analytics, remote
code, or publisher-operated data endpoint. It does not send captured data
off your machine.

When you authorize a client to request a page within the granted origin, that
request goes to the source website through your browser. The browser may send
cookies it already has for that website. The website's own privacy policy
covers those requests. LM Bridge does not read or export the cookie jar.
An independent client you connect can handle data under its own policies.

Grants, the bearer token and connection state are held for the session.
Disconnecting clears the grants and stops the local listener. Data you
explicitly save stays in your local output directory until you remove it.
LM Bridge does not delete files already handed to a local client.

Access to received data is limited to the disclosed purpose. LM Bridge's
handling of Chrome user data follows the Chrome Web Store User Data Policy,
including its Limited Use requirements.

**Publisher contact** [Replace with a monitored privacy email or support URL before publishing.]

[Chrome Web Store User Data Policy and Limited Use requirements](https://developer.chrome.com/docs/webstore/program-policies/policies#user-data)
