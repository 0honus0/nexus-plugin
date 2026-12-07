# Nexus Remote Desktop

Open Remote Desktop to connect to a saved RDP or VNC profile. Connection Management owns the saved profiles.

## Design

The browser reads the saved profiles from Connection Management. The Node.js service resolves the profile and its credentials, verifies RDP certificate trust and issues a short-lived ticket for the desktop WebSocket. [Connection Management](../connections/README.md) · [Credentials](../credentials/README.md) · [Session service](src/node/desktop-service.ts)

- **Native** uses IronRDP WebAssembly for RDP and noVNC for VNC. Nexus forwards the protocol to the browser and delivers session credentials over the signed-in connection. Use HTTPS when deploying the host.
- **Guacamole** uses guacd to connect to the target. Nexus passes credentials to guacd on the server and gives the browser a short-lived session ticket.

Select **Guacd** or **Native** and click the green lightning bolt on a saved connection card. If the card shows a yellow exclamation mark, click it to see which credential is needed. Connections are grouped by tag and searchable by name, address, or tag. The first connection uses the current viewport. The browser remembers each connection's last windowed viewport size for its next session. RDP continues to adapt as the window is resized.

When there are no saved RDP or VNC connections, **Add connection** opens a form inside Remote Desktop with RDP selected. The form saves through the Connection Management browser API and can use or create a password credential through the Credentials browser API.

## Configuration

Set `NEXUS_GUACD_HOST` to enable Guacamole. `NEXUS_GUACD_PORT` defaults to `4822`. Keep guacd on a private network reachable from Nexus. Both must be able to reach RDP targets because Nexus checks the endpoint certificate before starting the session.

RDP uses the linked username and password. VNC can connect without a credential when the server allows it. The RDP certificate prompt groups the server address and SHA-256 fingerprint below its title. Expand **Certificate details** to see the subject and issuer. You can trust the certificate once or save the fingerprint for that host and port. A changed fingerprint requires confirmation.

## Session controls

The floating toolbar starts hidden. Hover over its top handle or tap it to reveal the controls. Pinning keeps the same toolbar visible without resizing the remote picture. The browser remembers the pin preference in windowed mode. Fullscreen keeps the toolbar on auto-hide.

The toolbar offers fullscreen, keyboard control and a switch between direct touch and touchpad input. Swipe with two fingers to scroll. On touchscreens, open **Keyboard** to use the system keyboard and remote keys such as Tab, the arrow keys and function keys. Toggle Ctrl, Alt, Shift or Super to send a combination. Leaving the keyboard releases held modifiers.

**Text clipboard** works with RDP and VNC in both connection modes. Read or paste local text into the dialog, send it to the remote clipboard, then paste it in the remote application. On touchscreens the **Keyboard** toolbar has a remote **Ctrl+V** command. For terminals that use Shift+Insert, toggle Shift and tap Ins. Text copied remotely appears in the dialog and can be copied locally. The active session also synchronizes with the system clipboard where browser permissions allow it. If access is denied, paste into the local field or select and copy the received text manually.

Native VNC supports Unicode clipboard text when it negotiates Extended Clipboard. Classic VNC and the default Guacamole VNC gateway use Latin-1. If the clipboard cannot carry a character or the server disables clipboard transfer, use **Paste as typing** with the intended remote field focused. Some RDP servers, including the xrdp fixture, omit characters sent as Unicode keys. On those servers use **Text clipboard** and the remote application's paste command for text such as Chinese. Native RDP has a separate **File clipboard** for servers that support it.

## Tests

Run `pnpm test:plugin remote-desktop` with Docker and Playwright Chromium. For live xrdp, TigerVNC and guacd sessions, build the fixtures and enable the live suite. Run these commands from the plugin repository root.

```sh
docker build -t nexus-desktop-test:fixtures plugins/remote-desktop/tests/fixtures
NEXUS_TEST_REAL_DESKTOP=1 pnpm test:plugin remote-desktop
```

The live suite verifies clipboard text against the remote X11 selection in both directions and compares the bytes received for mobile keyboard combinations and IME commits.
