// Connects the Inbox Manager page to an open linkedin.com tab (where bridge.js runs), to
// Firefox's extension storage and to the background page.
(function (LIM) {
  "use strict";

  const LINKEDIN_URL = "https://www.linkedin.com/messaging/";
  const APP_URL = browser.runtime.getURL("app/app.html");

  let current = null; // id of the LinkedIn tab that answered last

  // Asks the tab's bridge to respond. Tabs opened before the add-on was installed get the bridge now.
  async function ping(tab) {
    try {
      return await browser.tabs.sendMessage(tab.id, { kind: "li-ping" });
    } catch (e) {
      try {
        await browser.tabs.executeScript(tab.id, { file: "/bridge.js", runAt: "document_idle" });
        return await browser.tabs.sendMessage(tab.id, { kind: "li-ping" });
      } catch (e2) {
        return null;
      }
    }
  }

  // LinkedIn tabs, best candidate first: the one used last, loaded tabs, messaging tabs.
  async function candidates() {
    const tabs = (await browser.tabs.query({ url: "https://www.linkedin.com/*" })).filter((t) => !t.discarded);
    const score = (t) => (t.id === current ? 8 : 0) + (t.status === "complete" ? 4 : 0) + (/\/messaging/.test(t.url || "") ? 2 : 0) + (t.active ? 1 : 0);
    return tabs.sort((a, b) => score(b) - score(a));
  }

  // Finds a LinkedIn tab whose bridge answers, preferring one that is signed in (tabs in
  // different containers can be signed in to different accounts, or to none).
  // Returns { tab, pong }, or null when no LinkedIn tab answers.
  async function connect() {
    const tabs = await candidates();
    let fallback = null;
    for (const tab of tabs.slice(0, 6)) {
      const pong = await ping(tab);
      if (!pong) continue;
      if (pong.signedIn && pong.looksSignedIn !== false) { current = tab.id; return { tab, pong }; }
      if (!fallback) fallback = { tab, pong };
    }
    if (fallback) current = fallback.tab.id;
    else current = null;
    return fallback;
  }

  async function transport(req) {
    const msg = Object.assign({ kind: "li-api" }, req);
    if (req.method && req.method !== "GET") {
      // A request that changes something (a message, archiving, deleting): make sure a tab is
      // listening first. After that the request is handed over exactly once: if the hand-over
      // fails, nobody knows whether LinkedIn received it, so it is not repeated.
      const link = await connect().catch(() => null);
      if (!link) { const e = new Error("No LinkedIn tab answered."); e.notDelivered = true; throw e; }
      return browser.tabs.sendMessage(link.tab.id, msg);
    }
    if (current != null) {
      try { return await browser.tabs.sendMessage(current, msg); } catch (e) { current = null; }
    }
    const link = await connect();
    if (!link) throw new Error("No LinkedIn tab answered.");
    return browser.tabs.sendMessage(link.tab.id, msg);
  }

  // Asks the LinkedIn tab which query versions LinkedIn's website is using now.
  async function discoverQueryIds() {
    const link = await connect();
    if (!link) return null;
    try { return await browser.tabs.sendMessage(link.tab.id, { kind: "li-discover" }); } catch (e) { return null; }
  }

  // Opens LinkedIn in a background tab and waits until it can take requests.
  async function openLinkedIn() {
    const tab = await browser.tabs.create({ url: LINKEDIN_URL, active: false });
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const t = await browser.tabs.get(tab.id).catch(() => null);
      if (!t) return null;
      if (t.status === "complete") {
        const pong = await ping(t);
        if (pong) { current = t.id; return t; }
      }
    }
    return null;
  }

  // Another tab that already shows the Inbox Manager, if there is one. Two copies would
  // overwrite each other's tags and notes.
  async function otherAppTab() {
    try {
      const self = await browser.tabs.getCurrent();
      const tabs = await browser.tabs.query({});
      return tabs.find((t) => (t.url || "").split(/[?#]/)[0] === APP_URL && (!self || t.id !== self.id)) || null;
    } catch (e) {
      return null;
    }
  }

  async function focusTab(tab) {
    await browser.tabs.update(tab.id, { active: true });
    if (tab.windowId != null && browser.windows) await browser.windows.update(tab.windowId, { focused: true });
  }

  // A file from a message, shown in a new tab (a PDF, picture, video or text file) or saved to
  // Firefox's downloads. The file stays in memory a few minutes, for the new tab to read it.
  function keepFor(url, ms) { setTimeout(() => URL.revokeObjectURL(url), ms); }
  function openFile(file) {
    const url = URL.createObjectURL(file);
    keepFor(url, 300000);
    const w = window.open(url, "_blank");
    if (w) { try { w.opener = null; } catch (e) {} return Promise.resolve(); }
    return browser.tabs.create({ url }).then(() => {});
  }
  function saveFile(file) {
    const url = URL.createObjectURL(file);
    keepFor(url, 60000);
    const a = document.createElement("a");
    a.href = url;
    a.download = file.name;
    a.hidden = true;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  // A link of LinkedIn's in a new tab, where Firefox opens or saves what it leads to.
  function openUrl(url) { window.open(url, "_blank", "noopener,noreferrer"); }

  // Firefox notifications, for background tasks. The permission is optional: Firefox asks for it
  // when you turn notifications on, and only from inside a click, so requestNotify() must be the
  // first thing the click does.
  const NOTIFY = { permissions: ["notifications"] };
  function requestNotify() { return browser.permissions.request(NOTIFY); }
  function notifyAllowed() { return browser.permissions.contains(NOTIFY); }
  // Firefox adds browser.notifications to an open page only once the permission is granted, so the
  // click listener is added then (checked again before each notification).
  const clickFns = [];
  let listening = false;
  function listenForClicks() {
    if (listening || !browser.notifications || !browser.notifications.onClicked) return;
    listening = true;
    browser.notifications.onClicked.addListener((id) => {
      clickFns.forEach((fn) => fn(id));
      browser.notifications.clear(id).catch(() => {});
    });
  }
  async function notify(id, title, message) {
    if (!browser.notifications) return false;
    listenForClicks();
    await browser.notifications.create(id, { type: "basic", title, message, iconUrl: browser.runtime.getURL("icons/icon.svg") });
    return true;
  }
  function onNotifyClick(fn) {
    clickFns.push(fn);
    listenForClicks();
  }
  // Brings this tab to the front.
  async function focusSelf() {
    const tab = await browser.tabs.getCurrent();
    if (tab) await focusTab(tab);
  }

  // While messages are going out, an update of the extension waits (see background.js): an
  // update reloads the extension, which would close this tab and stop them.
  let holding = null;
  function holdUpdates(on) {
    if (on && !holding) {
      try { holding = browser.runtime.connect({ name: "sending" }); } catch (e) { holding = null; }
    } else if (!on && holding) {
      try { holding.disconnect(); } catch (e) {}
      holding = null;
    }
  }

  LIM.env = {
    openFile,
    saveFile,
    openUrl,
    requestNotify,
    notifyAllowed,
    notify,
    onNotifyClick,
    focusSelf,
    holdUpdates,
    storageArea: browser.storage.local,
    sessionArea: browser.storage.session || null,
    onSessionChanged: (fn) => browser.storage.onChanged.addListener((changes, area) => { if (area === "session") fn(changes); }),
    background: () => browser.runtime.getBackgroundPage(),
    reload: () => location.reload(),
    transport,
    connect,
    ping,
    openLinkedIn,
    discoverQueryIds,
    otherAppTab,
    focusTab,
    onStorageChanged: (fn) => browser.storage.onChanged.addListener((changes, area) => { if (area === "local") fn(changes); }),
  };
})(window.LIM = window.LIM || {});
