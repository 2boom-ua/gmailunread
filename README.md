<div align="center">  
    <img src="https://github.com/2boom-ua/gmailunread/blob/main/icons/logo.png?raw=true" alt="" width="138" height="106">
</div>

# Gmail Unread Badge

A minimal Manifest V3 browser extension for Chrome and Edge that shows your Gmail unread count as a badge on the toolbar icon. Click the icon to open Gmail.

![Version](https://img.shields.io/badge/version-1.3.5-blue.svg)

The badge appears when you **leave** Gmail and disappears when you **come back**, so it never covers an open inbox.

## Features

- Unread count badge (`999+` for large numbers) on the extension icon
- One click opens Gmail (reuses the tab if you are on a new tab page)
- Smart refresh: periodic check plus event-driven checks, with cooldowns to avoid needless requests
- Badge appears a short time after you leave Gmail (close the tab, switch tabs, or leave the browser)
- Badge is cleared as soon as you return to Gmail
- Red `X` badge when you are signed out of Gmail, shown only after the signed-out state is confirmed by a second check
- Automatic retries: a failed or unconfirmed check is retried every minute (up to 3 times for network errors), so short network or session glitches do not change the badge
- Network errors keep the current badge; only "0 unread" clears it
- No `storage` permission, no external servers, no analytics

## How it works

The extension reads Gmail's Atom feed (`https://mail.google.com/mail/feed/atom`) using your existing browser session and parses the `<fullcount>` value. Nothing is sent anywhere else.

| Event | Reaction |
|---|---|
| Click on the icon | Clear badge, open Gmail, cancel pending delayed check, restart the 30 min alarm, start a 30 min lock for extra triggers |
| Last Gmail tab closed | Schedule a delayed check (countdown restarts) |
| Switch from a Gmail tab to another tab | Schedule a delayed check |
| Browser window loses focus while Gmail is open | Schedule a delayed check |
| Return to Gmail (tab, window focus, navigation) | Clear badge, cancel the delayed check |
| Gmail inbox tab title changes (new or read mail) | Check, 1 min cooldown, skipped if you are looking at Gmail |
| Idle to active, browser window focus, network back online | Check, 5 min cooldown, skipped if you are looking at Gmail |
| Periodic alarm | Check every 30 min as a safety net |
| Install / update | Clear badge, check immediately |

Check results:

| Result | Badge |
|---|---|
| Unread > 0 | Show count |
| Unread = 0 | Clear |
| Not logged in (HTTP 401 or no `<fullcount>`), confirmed by a retry after 1 min | Show red `X` |
| Network error, timeout, server error | Keep current badge, retry up to 3 times (1 min apart) |

Other guarantees: one request at a time (a skipped request is re-run right after the current one), and a result that arrives after you clicked the icon is discarded.

## Installation

The extension is not published in a store, so load it unpacked.

1. Download or clone this repository.
2. Open `chrome://extensions` (Chrome) or `edge://extensions` (Edge).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the project folder.
5. Pin the extension to the toolbar. Unpinned extensions do not show a badge.
6. Make sure you are signed in to Gmail in the same browser profile.

After changing any file, click **Reload** on the extensions page.

## Project structure

```
.
├── manifest.json     # Manifest V3, permissions, action
├── background.js     # Service worker with all the logic
└── icons/            # icon16.png, icon32.png, icon48.png, icon128.png
```

The `icons/` folder is required by `manifest.json`.

## Permissions

| Permission | Why |
|---|---|
| `alarms` | Periodic check and delayed checks |
| `idle` | Detect return from idle |
| `activeTab` | Open Gmail from the icon click |
| `https://mail.google.com/*`, `https://accounts.google.com/*` (host) | Read the unread feed and detect Gmail tabs |

## Configuration

Constants at the top of `background.js`:

| Constant | Meaning |
|---|---|
| `PERIOD` | Periodic check interval, minutes (30) |
| `DELAYED_CHECK_MIN` | Delay before checking after you leave Gmail, minutes |
| `EXTRA_COOLDOWN_MIN` | Minimum gap between checks triggered by browser events, minutes (5) |
| `GMAIL_TITLE_COOLDOWN_MIN` | Minimum gap between checks triggered by Gmail title changes, minutes (1) |
| `POST_CLICK_COOLDOWN_MIN` | Lock for extra triggers after an icon click, minutes (30) |
| `FETCH_TIMEOUT_MS` | Request timeout (15000) |
| `DEBUG` | Set to `true` for timestamped console logs |

Chrome enforces a minimum alarm delay of about 30 seconds for packed extensions.

## Debugging

1. Set `DEBUG = true` in `background.js` and reload the extension.
2. Open `chrome://extensions` or `edge://extensions` and click **service worker** under *Inspect views*.
3. Watch the console. Typical lines: `fetch result`, `badge set`, `delayed check scheduled`, `delayed check fired`, `PERIOD alarm fired`.

The console disconnects when the service worker goes to sleep. This does not mean the alarms stopped; the browser wakes the worker when an alarm fires.

To inspect the current badge text from the worker console:

```js
chrome.action.getBadgeText({}).then(console.log)
```

## Known limitations

- Gmail state is kept in memory only (no `storage`). If the service worker sleeps while Gmail is open, its state is unknown after waking. In that case closing any tab may schedule one extra check.
- The unread count comes from the default Gmail account of the browser session. The title-change trigger only watches `https://mail.google.com/mail/u/0/`, so a second account is not tracked by that trigger.
- The 30 min periodic alarm always checks, so the badge may briefly appear while Gmail is open.
- Delayed checks bypass the 30 min post-click lock by design.
- Edge may not repaint the badge in some situations. Make sure the extension is pinned.

## Privacy

The extension only talks to `mail.google.com` using your own session cookies. It does not store, log (outside the local debug console) or transmit your mail or the unread count anywhere.

## License

Copyright © 2026 2boom
