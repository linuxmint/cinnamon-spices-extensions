# Wi-Fi Actions

Switch networks, disconnect and open a public Wi-Fi sign-in page from Cinnamon’s Network menu. Keep the standard **Network** applet on your panel. This extension adds controls to its existing Wi-Fi list.

## Using the menu

- **Connect** joins the selected network. You can switch directly from an existing connection. Cinnamon handles saved connections and password prompts. If a network has multiple saved profiles, open its submenu to pick one.
- **Disconnect** leaves the active network and keeps the Wi-Fi radio on. NetworkManager pauses automatic connections on that adapter until you select a network again. Your saved auto-connect preferences stay intact.
- **Sign in with browser…** appears below the active network when NetworkManager detects a captive portal. The menu stays open when you select an open network. If Cinnamon prompts for a password, you may need to reopen the menu.
- **Try Wi-Fi sign-in…** offers the same action when a connection is active but internet access is limited or still uncertain. A connection problem can have other causes. The action disappears when NetworkManager reports full connectivity.

## What happens when you sign in

Only clicking the sign-in action opens the default browser. It requests [NeverSSL](http://neverssl.com/) over plain HTTP so the hotspot can redirect it to its sign-in page. The extension uses NetworkManager’s existing connectivity results and makes no additional background network requests. It neither collects credentials nor accepts terms.

Verify the hotspot with its operator before signing in. Do not bypass certificate warnings. A VPN or another active network may route the browser away from the hotspot. If a hotspot lets the connectivity check through before sign-in, the manual fallback is to visit http://neverssl.com/ in your browser.

## Compatibility

Designed for the stock Network applet in Cinnamon 6.4, 6.6 and 6.8. The extension uses internal applet methods, which can change with Cinnamon updates. Disable Wi-Fi Actions under **System Settings → Extensions → Manage** to restore the standard menu. Avoid enabling two extensions that modify the same network list at once.

When reporting a problem, include your Cinnamon version, the action you selected and what happened. Omit identifying Wi-Fi names, account details and sign-in links.

Released under GPL-3.0-or-later. The license text is in the extension’s COPYING file.
