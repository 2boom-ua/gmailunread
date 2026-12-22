// Gmail Unread Badge — Service Worker
// Copyright 2boom, 2026
// v1.3.0: base spec v1.0 + Appendix A items 1, 2 (option 2A) + "leave Gmail" logic.
// Approved decisions: 5 min cooldown (item 1), 1 min cooldown (item 2),
// 30 min trigger lock after click (AD-0.4), item 3 not included.
// v1.3.0 additions (not in the original spec):
//   - delayed check after the last Gmail tab is closed / the browser loses focus
//     with Gmail open (own alarm, bypasses the shared cooldown);
//   - extra triggers are skipped while the user is looking at Gmail;
//   - network errors keep the current badge and are retried; "logged out" (confirmed
//     by a retry) shows an "X" badge; 0 unread clears the badge.
// v1.3.2: base spec v1.0 + Appendix A items 1, 2 (option 2A) + "leave Gmail" logic.

const ALARM = "check-unread";
const COOLDOWN = "cooldown";          // AD-0.3
const DELAYED_CHECK = "delayed-check";
const RETRY_CHECK = "retry-check";   // alarm name: retry-check|<nullHits>|<errHits>
const RETRY_MIN = 1;
const MAX_RETRIES = 3;
const NULL_RETRIES = 1; // "logged out" answers in a row before showing X
const PERIOD = 30;                    // minutes
const FEED = "https://mail.google.com/mail/feed/atom";
const GMAIL = "https://mail.google.com/";
const GMAIL_PATTERN = "*://mail.google.com/*";
const FETCH_TIMEOUT_MS = 15000;

const EXTRA_COOLDOWN_MIN = 5;         // item 1: browser events
const GMAIL_TITLE_COOLDOWN_MIN = 1;   // item 2: Gmail tab title
const POST_CLICK_COOLDOWN_MIN = 30;   // AD-0.4
const DELAYED_CHECK_MIN = 1;          // delay after leaving Gmail

const DEBUG = false;
function log(...args) {
  if (DEBUG) console.log("[Gmail Unread Badge]", new Date().toLocaleTimeString(), ...args);
}
function logError(where, e) {
  console.error("[Gmail Unread Badge]", new Date().toISOString(), where + ":", e && e.message);
}

// In-memory SW state (NFR-3: no storage)
let generation = 0;          // NFR-4: race protection
let inFlight = false;        // NFR-5: single request at a time
let rerunRequested = false;  // request received while inFlight
let rerunCtx = null;         // retry context of that request
let gmailOpen = null;        // null = unknown (SW just woke up)
let lastActiveGmail = null;  // was the last active tab Gmail? null = unknown

// ---------- Alarms ----------

async function ensureAlarm() {
  try {
    const existing = await chrome.alarms.get(ALARM);
    if (!existing) {
      await chrome.alarms.create(ALARM, {
        delayInMinutes: PERIOD,
        periodInMinutes: PERIOD,
      });
      log("PERIOD alarm created, next at", new Date(Date.now() + PERIOD * 60000).toLocaleTimeString());
    } else {
      log("PERIOD alarm exists, next at", new Date(existing.scheduledTime).toLocaleTimeString());
    }
  } catch (e) {
    logError("ensureAlarm", e);
  }
}

async function resetAlarm() {
  try {
    await chrome.alarms.clear(ALARM);
    await chrome.alarms.create(ALARM, {
      delayInMinutes: PERIOD,
      periodInMinutes: PERIOD,
    });
    log("PERIOD alarm reset, next at", new Date(Date.now() + PERIOD * 60000).toLocaleTimeString());
    // AD-0.4: after a click, block item 1-2 triggers for 30 min
    await chrome.alarms.create(COOLDOWN, {
      delayInMinutes: POST_CLICK_COOLDOWN_MIN,
    });
  } catch (e) {
    logError("resetAlarm", e);
  }
}

async function scheduleDelayed(restart) {
  try {
    if (!restart) {
      const existing = await chrome.alarms.get(DELAYED_CHECK);
      if (existing) return;
    }
    // create() with the same name replaces the previous alarm
    await chrome.alarms.create(DELAYED_CHECK, { delayInMinutes: DELAYED_CHECK_MIN });
    log("delayed check scheduled, restart =", restart);
  } catch (e) {
    logError("scheduleDelayed", e);
  }
}

async function cancelDelayed() {
  try {
    const was = await chrome.alarms.clear(DELAYED_CHECK);
    if (was) log("delayed check cancelled");
  } catch (e) {
    logError("cancelDelayed", e);
  }
}

// ---------- Gmail presence ----------

// Is the active tab of the focused window a Gmail tab right now?
async function isUserInGmail() {
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tabs.some((t) => (t.url || "").startsWith(GMAIL));
  } catch (e) {
    logError("isUserInGmail", e);
    return false;
  }
}

// Tracks open -> closed / closed -> open transitions of Gmail tabs.
async function syncGmailState(source) {
  try {
    const tabs = await chrome.tabs.query({ url: GMAIL_PATTERN });
    const open = tabs.length > 0;
    const prev = gmailOpen;
    gmailOpen = open;

    if (open && prev === false) {
      // Gmail (re)opened: the badge is not needed now
      await cancelDelayed();
    }
    if (!open && prev !== false) {
      // Gmail just closed. If state was unknown (SW restarted) and a tab was
      // removed, assume it could have been Gmail.
      if (prev === true || source === "removed") {
        log("last Gmail tab closed (" + source + ")");
        await scheduleDelayed(true); // restart the countdown
      }
    }
  } catch (e) {
    logError("syncGmailState", e);
  }
}

// ---------- Extra triggers (AD-0.3) ----------

async function triggerCheck(reason, cooldownMin = EXTRA_COOLDOWN_MIN) {
  try {
    const existing = await chrome.alarms.get(COOLDOWN);
    if (existing) return; // cooldown active — ignore
    if (await isUserInGmail()) {
      log("skipped, user is in Gmail:", reason);
      return;
    }
    await chrome.alarms.create(COOLDOWN, { delayInMinutes: cooldownMin });
    log("extra check:", reason);
    runCheck();
  } catch (e) {
    logError("triggerCheck", e);
  }
}

// ---------- Network and parsing ----------

// Touch the Gmail page once so the session cookies are refreshed
async function refreshSession(signal) {
  try {
    const r = await fetch(GMAIL + "mail/u/0/", {
      credentials: "include",
      cache: "no-store",
      redirect: "follow",
      signal,
    });
    log("session refresh:", r.status, r.url);
    if (r.body) await r.body.cancel(); // headers are enough, skip the body
  } catch (e) {
    log("session refresh failed:", e.message);
  }
}

// Returns a number, or null if the user is not logged in.
// Network errors, timeouts and server errors are thrown.
async function fetchUnreadCount() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const opts = {
      credentials: "include",
      cache: "no-store",
      redirect: "follow",
      signal: controller.signal,
    };
    let response = await fetch(FEED, opts);
    log("feed response:", response.status, response.url);
    if (response.status === 401) {
      // Session may be stale: refresh it once and retry the feed
      await refreshSession(controller.signal);
      response = await fetch(FEED, opts);
      log("feed response after refresh:", response.status, response.url);
      if (response.status === 401) return null; // really logged out
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const text = await response.text();
    return parseFullCount(text);
  } finally {
    clearTimeout(timer);
  }
}

// Returns a number, or null if there is no <fullcount> (login page).
function parseFullCount(text) {
  if (typeof text !== "string") {
    throw new Error("empty response body");
  }
  const match = text.match(/<fullcount>\s*(\d+)\s*<\/fullcount>/i);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("invalid fullcount value");
  }
  return value;
}

// ---------- Badge ----------

async function renderBadge(count) {
  const text = count > 999 ? "999+" : String(count);
  try {
    await chrome.action.setBadgeBackgroundColor({ color: "#1A73E8" });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: "#FFFFFF" });
    }
    await chrome.action.setBadgeText({ text });
    log("badge set:", text);
  } catch (e) {
    logError("renderBadge", e);
  }
}

async function clearBadge() {
  try {
    await chrome.action.setBadgeText({ text: "" });
  } catch (e) {
    logError("clearBadge", e);
  }
}

async function renderLoggedOut() {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: "#D93025" });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: "#FFFFFF" });
    }
    await chrome.action.setBadgeText({ text: "X" });
    log("badge set: X (logged out)");
  } catch (e) {
    logError("renderLoggedOut", e);
  }
}

// Retry counters live in the alarm name, not in memory: the service worker
// can be stopped between retries, which would reset in-memory counters.
async function clearRetries() {
  try {
    const all = await chrome.alarms.getAll();
    await Promise.all(
      all.filter((a) => a.name.startsWith(RETRY_CHECK)).map((a) => chrome.alarms.clear(a.name))
    );
  } catch (e) {
    logError("clearRetries", e);
  }
}

async function scheduleRetry(nullHits, errHits) {
  try {
    await clearRetries();
    await chrome.alarms.create(`${RETRY_CHECK}|${nullHits}|${errHits}`, { delayInMinutes: RETRY_MIN });
    log("retry scheduled, nullHits =", nullHits, "errHits =", errHits);
  } catch (e) {
    logError("scheduleRetry", e);
  }
}

// ---------- Orchestration ----------

async function runCheck(ctx) {
  const nullHits = (ctx && ctx.nullHits) || 0; // "logged out" answers in a row
  const errHits = (ctx && ctx.errHits) || 0;   // failed requests in a row
  if (inFlight) {
    rerunRequested = true; // do not lose the request
    rerunCtx = ctx || rerunCtx;
    return;
  }
  inFlight = true;
  const myGen = generation;
  try {
    const count = await fetchUnreadCount();
    log("fetch result:", count);
    if (myGen !== generation) return; // user clicked meanwhile
    if (count === null) {
      // Looks logged out: confirm with several retries before showing "X"
      if (nullHits >= NULL_RETRIES) {
        await clearRetries();
        await renderLoggedOut();
      } else {
        await scheduleRetry(nullHits + 1, 0);
      }
    } else {
      await clearRetries();
      if (count === 0) await clearBadge();
      else await renderBadge(count);
    }
  } catch (e) {
    // Network error / timeout / server error: keep the badge, retry soon
    console.warn("[Gmail Unread Badge]", new Date().toISOString(), e.message);
    if (errHits < MAX_RETRIES) {
      await scheduleRetry(0, errHits + 1);
    } else {
      log("giving up until the next trigger");
    }
  } finally {
    inFlight = false;
    if (rerunRequested) {
      const c = rerunCtx;
      rerunRequested = false;
      rerunCtx = null;
      runCheck(c || undefined);
    }
  }
}

// ---------- Listeners (registered synchronously at top level) ----------

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install" || details.reason === "update") {
    await clearBadge();
    await resetAlarm();
    await syncGmailState("installed");
    await runCheck();
  }
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarm();
  await syncGmailState("startup");
  // [ADDED] Force check on browser startup
  await runCheck();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM) {
    log("PERIOD alarm fired");
    runCheck();
  } else if (alarm.name.startsWith(RETRY_CHECK)) {
    const parts = alarm.name.split("|");
    const ctx = { nullHits: Number(parts[1]) || 0, errHits: Number(parts[2]) || 0 };
    if (await isUserInGmail()) {
      log("retry skipped, user is in Gmail");
      return;
    }
    log("retry check fired", ctx);
    runCheck(ctx);
  } else if (alarm.name === DELAYED_CHECK) {
    if (await isUserInGmail()) {
      log("delayed check skipped, user is in Gmail");
      return;
    }
    log("delayed check fired");
    runCheck();
  }
  // COOLDOWN is just a marker — ignore (AD-0.6)
});

chrome.action.onClicked.addListener(async (tab) => {
  generation++;
  await clearBadge();
  await cancelDelayed();
  await clearRetries();

  const url = (tab && (tab.url || tab.pendingUrl)) || "";
  try {
    if (tab && tab.id != null && url.startsWith("chrome://newtab")) {
      await chrome.tabs.update(tab.id, { url: GMAIL });
    } else {
      await chrome.tabs.create({ url: GMAIL });
    }
  } catch (e) {
    logError("open Gmail", e);
  }

  await resetAlarm(); // also creates 30-min cooldown (AD-0.4)
});

// ---------- Item 1: browser events (v1.1) ----------

try {
  chrome.idle.setDetectionInterval(300); // AD-1.1: idle after 5 min
} catch (e) {
  logError("idle.setDetectionInterval", e);
}

chrome.idle.onStateChanged.addListener((state) => {
  if (state === "active") {
    triggerCheck("idle-active", EXTRA_COOLDOWN_MIN); // AD-1.2
  }
});

// Single focus handler
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  try {
    if (windowId === chrome.windows.WINDOW_ID_NONE) {
      // Focus left the browser: if Gmail is open, check later
      const tabs = await chrome.tabs.query({ url: GMAIL_PATTERN });
      if (tabs.length > 0) {
        gmailOpen = true;
        await scheduleDelayed(false); // do not restart an existing countdown
      }
      return;
    }
    // Focus came back to the browser
    if (await isUserInGmail()) {
      generation++;
      await clearBadge();
      await cancelDelayed();
    } else {
      triggerCheck("window-focus", EXTRA_COOLDOWN_MIN); // AD-1.3
    }
  } catch (e) {
    logError("onFocusChanged", e);
  }
});

self.addEventListener("online", () => {
  triggerCheck("online", EXTRA_COOLDOWN_MIN); // AD-1.4
});

// ---------- Item 2, option 2A: Gmail tab title (v1.2) ----------

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  const url = (tab && tab.url) || "";

  // Track Gmail presence (also catches navigating away from Gmail)
  if (url.startsWith(GMAIL) || info.url) {
    syncGmailState("updated");
  }
  if (tab && tab.active && (info.url || info.status === "complete")) {
    const nowGmail = url.startsWith(GMAIL);
    const was = lastActiveGmail;
    lastActiveGmail = nowGmail;
    if (nowGmail && was !== true) {
      generation++;
      clearBadge();
      cancelDelayed();
    }
  }

  if (!info.title) return; // AD-2.1
  if (
    url.startsWith("https://mail.google.com/mail/u/0/") &&
    url.includes("#inbox")
  ) {
    triggerCheck("gmail-title", GMAIL_TITLE_COOLDOWN_MIN); // AD-2.3
  }
});

// ---------- Gmail tab closed (v1.3) ----------

chrome.tabs.onRemoved.addListener(() => {
  syncGmailState("removed");
});

// ---------- Left / returned to Gmail without closing it (v1.3.1) ----------

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    const nowGmail = (tab.url || tab.pendingUrl || "").startsWith(GMAIL);
    const prev = lastActiveGmail;
    lastActiveGmail = nowGmail;

    if (nowGmail) {
      generation++;          // discard a result that is still in flight
      await clearBadge();
      await cancelDelayed(); // came back to Gmail
      return;
    }
    if (prev === false) return; // was already outside Gmail

    // Just left Gmail (or state unknown): if Gmail is still open, check later
    const tabs = await chrome.tabs.query({ url: GMAIL_PATTERN });
    if (tabs.length > 0) {
      gmailOpen = true;
      log("left Gmail tab, still open");
      await scheduleDelayed(false);
    }
  } catch (e) {
    logError("onActivated", e);
  }
});

// FR-3.4: verify the alarm on every SW startup
ensureAlarm();
