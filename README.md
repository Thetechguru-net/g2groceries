# OurGroceries for Even G2

Shopping lists from [OurGroceries](https://www.ourgroceries.com) on Even Realities G2 glasses.

Vibe coded with Claude Code.  
Supports reading OurGroceries lists and checking off items.  At this time, does not support adding or editing items.

Requires a proxy server.  Code for self hosting and for an Android companion app to run the proxy on device is included.

Utilizes the unofficial node.js ourgroceries API wrapper https://classic.yarnpkg.com/en/package/ourgroceries

MIT License

Everything below was written by Claude.

## Run

```bash
npm install
npm run dev          # app + OurGroceries proxy on :5173
npm run simulate     # or: npx evenhub qr --url http://<your-ip>:5173
```

Sign in on the phone screen. The **Server** field defaults to the Android companion (`http://127.0.0.1:42225/`); when using the dev server, change it to the dev server's URL (e.g. `http://<your-ip>:5173`). The credentials are saved on the phone, and "Sign out" erases them along with all cached lists.

## Using it on the glasses

| Screen | Swipe | Press | Long press | Double press |
|---|---|---|---|---|
| Lists | move | open list | — | exit |
| Items | move | — | check / uncheck | jump to next category |
| Add item | — | — | hold to talk; release to add | back to the list and sync |

Contextual menu: **Add item**, **Sync all** and **All lists**. Double-press moves through the categories in order, then the crossed-off items, then back to the first category. Opening a list, choosing **Sync all**, and choosing **All lists** permanently delete all checked-off items from that OurGroceries list.

Only unchecked items are retrieved from OurGroceries and grouped under category headings. Items checked off locally remain visible until the next successful refresh; checked items are not downloaded.
List names show the number of unchecked items in each list.

## Adding items by voice

Choose **Add item** from the menu while a list is open. Listening is push-to-talk: press and hold the ring (or touchpad), say an item, and release. While held, the app streams the glasses microphone to [Soniox](https://soniox.com) real-time speech-to-text (`stt-rt-v6`); on release it ends the audio, waits for Soniox's final text, and adds it to the list as one item. OurGroceries picks the item's category. The microphone is off between holds. Hold again for the next item, and double-press to return to the list, which then syncs.

Enter a Soniox API key on the phone under **Voice input (Soniox)**. The key is stored on the phone only (in the Even app's storage, not cleared by sign-out) and is sent straight from the phone to Soniox. `app.json` declares the `g2-microphone` permission and whitelists `wss://stt-rt.soniox.com/`.

## Why there is a server

`ourgroceries` is Node-only: it uses `got` and `tough-cookie` and signs in through an HTML form. ourgroceries.com also sends no CORS headers. The WebView therefore can't call it directly. `server/og-api.ts` wraps the library as a small JSON API:

- **Development:** Vite serves it.
- **Production:** run it with `npm run build && npm start` (port `PORT`, default 8787). This also serves `dist/`.

A packaged `.ehpk` must be told where that server is: enter its URL under **Server** on the sign-in form. Also add it to `app.json` as a `network` permission:

```json
"permissions": [{ "name": "network", "desc": "Syncs with OurGroceries via the proxy.", "whitelist": ["https://your-server.example"] }]
```

Use HTTPS for anything beyond your LAN, because the app sends your OurGroceries credentials to the proxy on every request.

## Android companion proxy

The optional Android companion in `android-companion/` runs the OurGroceries proxy directly on the phone, so no external Node server is needed. It listens only on `127.0.0.1:42225`; start it from the companion app before using the Even app, the Even app's **Server** field defaults to `http://127.0.0.1:42225/`.

Open `android-companion/` in Android Studio and build/install the `app` debug variant. The proxy starts automatically when the companion app opens, when the phone boots, and after the companion is updated; open the app once after installing so Android allows it to start at boot. It runs as a `specialUse` foreground service (a `dataSync` service can't start at boot on Android 15 and is limited to 6 hours a day) and keeps OurGroceries session cookies only in memory. Some phones' battery optimisation can still stop background apps; exempt the companion if the proxy stops on its own. The Even package's `app.json` network permission must include the loopback URL/port.

## Sync model

Starting the app deletes checked-off items from every list. Opening a list or choosing **Sync all** deletes that list's checked-off items before retrieving it (**Sync all** on the lists screen covers every list), and choosing **All lists** deletes them again before leaving. This deletion is permanent, and a failed deletion shows "Checked items not deleted". The cached copy is used only when retrieval fails.

Checking an item updates the screen and local storage right away and adds the change to a queue. The queue is then pushed with `toggleItemCrossedOff`.

If a push fails, the changes stay queued and the header shows `Offline · N unsynced`. The whole queue is retried on every later change, on returning to the foreground, and on **Sync all**. Sync all pushes the queue and then reloads the list (`getListItems`) to pick up changes made elsewhere.

## Files

| File | Purpose |
|---|---|
| `src/glasses.ts` | Glasses UI: long lists as text containers (see g2-long-lists-v1.md), input, menu |
| `src/store.ts` | State, offline queue, sync |
| `src/phone.ts` | Sign in / status / sync / sign out on the phone |
| `src/api.ts` | Client for the proxy |
| `src/storage.ts` | Even app local storage, with a browser fallback |
| `server/og-api.ts` | Proxy around the `ourgroceries` package |
| `server/standalone.ts` | Production server |
