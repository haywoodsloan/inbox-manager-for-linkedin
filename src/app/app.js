// Inbox Manager: the page you open from the toolbar button.
(function (LIM) {
  "use strict";

  const { h, clear, highlightInto, avatar, relTime, fullTime } = LIM.dom;
  const Q = LIM.query;
  const L = LIM.linkedin;
  const SEND = LIM.send;
  const M = LIM.macros;
  const LIVE = LIM.live;
  const env = LIM.env;

  const store = LIM.store.createStore(env.storageArea, {
    onError: (e, key) => showError(new L.LinkedInError("storage", "Firefox could not save your " + key + ". Free up disk space, then make the change again.", String((e && e.message) || e))),
  });
  const D = store.data;
  // Encryption: the lock screen, the key and locking again (lib/lock.js).
  const lock = LIM.lock.createLock({
    area: env.storageArea,
    session: env.sessionArea,
    onSessionChanged: env.onSessionChanged,
    background: env.background,
    reload: env.reload,
  }, store);
  const client = L.createClient(env.transport, {
    // Called when LinkedIn rejects a query as out of date.
    refreshQueryIds: async () => {
      const found = env.discoverQueryIds ? await env.discoverQueryIds() : null;
      if (found && Object.keys(found).length) D.queryIds = Object.assign({}, D.queryIds, found);
      return found;
    },
  });

  const PAGE = 200;                          // rows drawn at a time
  const SUGGEST_MAX = 16;                    // options in the filter's suggestion list (every filter fits)
  const OVERLAP_MS = 6 * 3600000;            // how far before the last sync a new sync starts
  const SYNC_TIP = "Sync new activity: reads conversations that changed since the last sync. For everything, use More → Full resync.";
  const SEND_LOG_MAX = 500;
  // Problems that affect every request: a run of reads stops instead of repeating them.
  const STOPS_READING = ["rate-limited", "signed-out", "no-tab", "api-changed", "network", "account-changed"];
  // Problems that affect every change: archiving or deleting stops instead of repeating them.
  const STOPS_CHANGING = STOPS_READING.concat(["unconfirmed", "http", "no-me"]);
  const DELETE_GAP_MS = 1000;                // pause between two deletes (one request each)
  const AUTO_TICK_MS = 15000;                // how often the page asks itself whether a look at LinkedIn is due
  const CHECK_GAP_MS = 700;                  // pause between the folders of one look
  const PING_MS = 30000;                     // how often to look for a LinkedIn tab while none answers
  const RATE_PAUSE_MS = 3600000;             // after LinkedIn limits requests, nothing automatic for an hour
  const ACCEPT = Object.keys(L.FILE_TYPES).map((e) => "." + e).join(",");

  const FOLDER_LABEL = Object.fromEntries(L.FOLDERS.map((f) => [f.id, f.label]));
  const DEGREE_LABEL = { 1: "1st-degree connection", 2: "2nd-degree connection", 3: "3rd-degree or outside your network" };
  const SORTS = [
    { id: "activity-desc", label: "Latest activity first" },
    { id: "activity-asc", label: "Oldest activity first" },
    { id: "name-asc", label: "Name, A to Z" },
    { id: "name-desc", label: "Name, Z to A" },
    { id: "created-desc", label: "Recently started" },
    { id: "unread", label: "Unread first" },
  ];
  const VIEWS = [
    { label: "All conversations", query: "" },
    { label: "Unread", query: "is:unread" },
    { label: "Waiting on you", query: "from:them" },
    { label: "Waiting on them", query: "from:me" },
    { label: "Group conversations", query: "is:group" },
  ];

  const S = {
    parsed: null,
    filtered: [],
    maybe: [],    // conversations the filter can't decide on until their messages are downloaded
    selected: new Set(),
    active: null,
    // The open conversation as it was when opening it marked it read ({ urn, unread, read }): the
    // list keeps showing it where it was until another one is opened.
    pin: null,
    seen: null,   // the open conversation's activity you have seen: { urn, at }
    reading: new Set(), // conversations being marked read on LinkedIn now
    focus: -1,
    anchor: null,
    limit: PAGE,
    listKey: "",
    conn: { state: "unknown", text: "Checking for a LinkedIn tab" },
    busy: null,
    progress: "",
    stopRequested: false,
    error: null,
    views: new Map(),
    suggest: null,
    suggestIndex: 0,
    threadState: {},
    edit: null,   // the message being edited: see startEdit
    editRev: 0,   // goes up with each edit saved, so the thread is drawn again
    editTimer: 0, // redraws the thread when an Edit button's 60 minutes are up
    sendState: {},
    files: {},    // files attached in the reply box, by conversation; kept in memory only
    fileJobs: new Map(), // attachments being opened or saved now: "<message>#<index>" -> "open" | "save"
    fileRev: 0,   // goes up when one starts or ends, so the thread is drawn again
    batch: null,  // what the send dialog shows: a draft, or one of the tasks
    // Batches that have started, in the order they started (see "background tasks"). Each is a
    // batch as the dialog uses it, with id, startedAt, background (it has been out of the dialog),
    // halt ({ code, message }: a problem stopped it), haltNow (stop it with that problem), stopped
    // (you stopped it) and alert (it has a problem nobody has opened yet).
    tasks: [],
    taskSeq: 0,
    alertsHidden: new Set(), // tasks whose banner was dismissed
    notifyAllowed: false,     // Firefox lets the Inbox Manager show notifications
    notifyNote: "",
    connectionsError: "", // why the last sync could not read your connections
    lastListRender: 0,
  };
  // Syncs and looks for new messages that nobody clicked for (see "keeping up" below).
  const AUTO = {
    timer: null,
    running: false,   // a look is under way
    lastCheck: 0,     // when the last look started
    checkedAt: 0,     // when the last look finished without a problem
    resync: false,    // sync as soon as LinkedIn can be reached
    retryAt: 0,       // nothing automatic before this time
    fails: 0,         // automatic syncs that failed in a row
    lastPing: 0,
    stopped: false,   // tests: no timer
  };

  const els = {};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Every batch takes turns through this, so messages leave one GAP_MS apart however many run.
  const pacer = SEND.createPacer();
  const sending = () => S.tasks.some((t) => t.running);
  const isUnread = (c) => c.unread > 0 || c.read === false;
  const fullName = (me) => ((me && (me.first + " " + me.last).trim()) || "another account");

  // Redraws `el` only when `sig` differs from the last time, so text you have selected and
  // the scroll position stay put while a sync is running.
  function paint(el, sig, build) {
    if (el.__sig === sig) return;
    el.__sig = sig;
    clear(el);
    build(el);
  }

  // ---------- derived data ----------

  // Who sent a message that you received. Messages saved by 0.8.0 and earlier can have no name;
  // then the sender is found among the conversation's people, and in a conversation with one
  // other person it can only be them.
  function senderOf(conv, m) {
    if (m.senderName) return m.senderName;
    const ps = conv.participants || [];
    const p = (m.senderUrn && ps.find((x) => x.urn === m.senderUrn)) || (!conv.group && ps.length === 1 ? ps[0] : null);
    return p ? p.name : "";
  }

  function view(conv) {
    let v = S.views.get(conv.urn);
    if (v) return v;
    const thread = D.threads[conv.urn];
    const tags = D.tags[conv.urn] || [];
    const note = D.notes[conv.urn] || "";
    let lastHuman = conv.last && !conv.last.system ? conv.last : null;
    if (thread && Array.isArray(thread.messages) && thread.messages.length) {
      const human = thread.messages.filter((m) => !m.system);
      const latest = human[human.length - 1];
      if (latest && (!lastHuman || latest.at >= lastHuman.at)) lastHuman = latest;
    }
    const p0 = conv.participants[0] || null;
    const displayName = conv.title || conv.participants.map((p) => p.name).join(", ") || "LinkedIn member";
    const names = Q.norm(conv.participants.map((p) => p.name).join(" | ") + " | " + conv.title);
    const parts = [
      names,
      Q.norm(conv.participants.map((p) => p.headline).join(" | ")),
      Q.norm(conv.last ? conv.last.text : ""),
      Q.norm(tags.join(" | ")),
      Q.norm(note),
    ];
    if (thread && Array.isArray(thread.messages)) parts.push(Q.norm(thread.messages.map((m) => m.text).join("\n")));
    const deg = p0 && p0.distance ? { DISTANCE_1: 1, DISTANCE_2: 2, DISTANCE_3: 3, OUT_OF_NETWORK: 3 }[p0.distance] || null : null;
    let msgView = null;
    v = {
      blob: parts.join("\n"),
      names,
      status: lastHuman ? (lastHuman.fromMe ? "them" : "you") : null,
      tags,
      hasNote: !!note.trim(),
      hasThread: !!thread,
      degree: deg,
      // What the message filters (message:, has:attachment) see; worked out the first time one asks.
      get msg() { return msgView || (msgView = Q.messageView(conv, thread)); },
      displayName,
      // For headings and sentences: a group named after everyone in it is cut short.
      shortName: conv.title || fewNames(conv.participants.map((p) => p.name)) || "LinkedIn member",
      primary: p0,
      lastHuman,
    };
    S.views.set(conv.urn, v);
    return v;
  }

  function invalidate(urn) {
    if (urn) S.views.delete(urn);
    else S.views.clear();
  }

  function allTags() {
    const counts = new Map();
    for (const urn of Object.keys(D.tags)) {
      if (!D.conversations[urn]) continue;
      for (const t of D.tags[urn]) counts.set(t, (counts.get(t) || 0) + 1);
    }
    return Array.from(counts, ([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
  }

  function queryCtx() { return { tags: allTags().map((t) => t.name), now: Date.now() }; }

  function sortList(list) {
    const key = D.prefs.sort || "activity-desc";
    const name = (c) => view(c).displayName.toLowerCase();
    const cmp = {
      "activity-desc": (a, b) => b.lastActivityAt - a.lastActivityAt,
      "activity-asc": (a, b) => a.lastActivityAt - b.lastActivityAt,
      "name-asc": (a, b) => name(a).localeCompare(name(b)),
      "name-desc": (a, b) => name(b).localeCompare(name(a)),
      "created-desc": (a, b) => b.createdAt - a.createdAt,
      unread: (a, b) => isUnread(b) - isUnread(a) || b.lastActivityAt - a.lastActivityAt,
    }[key] || ((a, b) => b.lastActivityAt - a.lastActivityAt);
    return list.sort(cmp);
  }

  function applyFilter() {
    S.parsed = Q.parse(D.prefs.query || "", queryCtx());
    const pred = Q.compile(S.parsed, view);
    const hits = [], maybe = [];
    // The row with the keyboard focus keeps it when rows above it come or go.
    const focused = S.focus >= 0 && S.filtered[S.focus] ? S.filtered[S.focus].urn : null;
    if (S.pin && (S.pin.urn !== S.active || !D.conversations[S.pin.urn])) S.pin = null;
    for (const c of Object.values(D.conversations)) {
      // The open conversation is filtered and sorted as it was before opening it marked it read,
      // so it does not leave the Unread view or move while you read it.
      let probe = c;
      if (S.pin && S.pin.urn === c.urn) { view(c); probe = Object.assign({}, c, { unread: S.pin.unread, read: S.pin.read }); }
      const r = pred.check(probe);
      if (r) hits.push(probe);
      else if (r === null) maybe.push(probe);
    }
    const real = (c) => D.conversations[c.urn];
    S.filtered = sortList(hits).map(real);
    S.maybe = sortList(maybe).map(real);
    const key = (D.prefs.query || "") + "\n" + (D.prefs.sort || "");
    if (key !== S.listKey) { S.listKey = key; S.limit = PAGE; }
    if (focused) {
      const i = S.filtered.findIndex((c) => c.urn === focused);
      if (i >= 0) S.focus = i;
    }
    if (S.focus >= S.filtered.length) S.focus = S.filtered.length - 1;
    for (const urn of Array.from(S.selected)) if (!D.conversations[urn]) S.selected.delete(urn);
    if (S.active && !D.conversations[S.active]) S.active = null;
  }

  function countFor(query) {
    const parsed = Q.parse(query, queryCtx());
    if (parsed.errors.length) return 0;
    const pred = Q.compile(parsed, view);
    let n = 0;
    for (const c of Object.values(D.conversations)) if (pred(c)) n++;
    return n;
  }

  // ---------- shell ----------

  function icon(name) {
    const paths = {
      search: "M10.5 3a7.5 7.5 0 0 1 5.9 12.1l4.3 4.3-1.4 1.4-4.3-4.3A7.5 7.5 0 1 1 10.5 3Zm0 2a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z",
      sync: "M12 4a8 8 0 0 1 7.4 5H17v2h6V5h-2v2.3A10 10 0 0 0 2 12h2a8 8 0 0 1 8-8Zm8 8a8 8 0 0 1-15.4 3H7v-2H1v6h2v-2.3A10 10 0 0 0 22 12h-2Z",
      external: "M14 3h7v7h-2V6.4l-8.3 8.3-1.4-1.4L17.6 5H14V3ZM5 5h6v2H5v12h12v-6h2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z",
      close: "M6.4 5 12 10.6 17.6 5 19 6.4 13.4 12l5.6 5.6-1.4 1.4-5.6-5.6L6.4 19 5 17.6l5.6-5.6L5 6.4 6.4 5Z",
      menu: "M3 6h18v2H3V6Zm0 5h18v2H3v-2Zm0 5h18v2H3v-2Z",
      send: "M3 20.5 21.5 12 3 3.5v6.6l11 1.9-11 1.9v6.6Z",
      download: "M11 3h2v9.6l3.3-3.3 1.4 1.4L12 16.4l-5.7-5.7 1.4-1.4 3.3 3.3V3ZM4 18h16v2H4v-2Z",
      attach: "M16.5 6v11.5a4 4 0 0 1-8 0V5a2.5 2.5 0 0 1 5 0v10.5a1 1 0 0 1-2 0V6H10v9.5a2.5 2.5 0 0 0 5 0V5a4 4 0 0 0-8 0v12.5a5.5 5.5 0 0 0 11 0V6h-1.5Z",
      archive: "M3 4h18v5h-1v11H4V9H3V4Zm2 2v1h14V6H5Zm1 3v9h12V9H6Zm3 2h6v2H9v-2Z",
      trash: "M9 3h6v1h5v2H4V4h5V3Zm-3 5h12l-1 13H7L6 8Zm2 2 .8 9h6.4l.8-9H8Z",
    };
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "icon");
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", paths[name]);
    svg.appendChild(p);
    return svg;
  }

  function buildShell(root) {
    els.side = h("nav", { class: "side", "aria-label": "Saved filters" });
    els.qhl = h("div", { class: "q-hl", "aria-hidden": "true" });
    els.qmeasure = h("span", { class: "q-hl q-measure", "aria-hidden": "true" });
    els.qinput = h("input", {
      class: "q-input",
      type: "text",
      spellcheck: "false",
      autocomplete: "off",
      "aria-label": "Filter conversations",
      "aria-autocomplete": "list",
      "aria-controls": "q-suggest",
      "aria-describedby": "q-diag",
      placeholder: "Search names and messages, or type folder:, from:, tag:, since:",
    });
    els.qfield = h("div", { class: "q-field" }, els.qhl, els.qmeasure, els.qinput);
    els.qclear = h("button", { class: "q-clear", type: "button", title: "Clear filter", "aria-label": "Clear filter" }, icon("close"));
    els.qbar = h("div", { class: "q-bar" }, h("span", { class: "q-icon" }, icon("search")), els.qfield, els.qclear);
    els.qdiag = h("div", { class: "q-diag", id: "q-diag", "aria-live": "polite" });
    // Right under the search bar: how many more conversations might match, and the button that
    // downloads their messages. See renderMaybe().
    els.qmaybe = h("div", { class: "q-maybe", role: "status", hidden: true });
    els.suggest = h("ul", { class: "q-suggest", id: "q-suggest", role: "listbox", hidden: true });
    els.syncBtn = h("button", { class: "btn btn-primary", type: "button", dataset: { tip: SYNC_TIP } }, icon("sync"), h("span", { text: "Sync" }));
    els.syncMenu = buildSyncMenu();
    els.helpBtn = h("button", { class: "btn btn-quiet", type: "button", title: "Filters and shortcuts (?)" }, "Filter help");
    els.newBtn = h("button", { class: "btn btn-new", type: "button", title: "New message (n)", "aria-label": "New message", onclick: () => openSendDialog(false) }, icon("send"), h("span", { text: "New message" }));
    els.sideToggle = h("button", { class: "btn btn-quiet side-toggle", type: "button", "aria-label": "Show saved filters" }, icon("menu"));
    els.top = h("header", { class: "top" },
      els.sideToggle,
      h("div", { class: "q-wrap" }, els.qbar, els.qmaybe, els.qdiag, els.suggest),
      h("div", { class: "top-actions" }, els.newBtn, els.tasks = buildTasks(), els.helpBtn, els.syncBtn, els.syncMenu));

    els.taskBanner = h("div", { class: "task-banner", role: "alert", hidden: true });
    els.banner = h("div", { class: "banner", role: "alert", hidden: true });
    els.toolbar = buildToolbar();
    els.listBody = h("div", { class: "list-body" });
    els.list = h("main", { class: "list", "aria-label": "Conversations" }, els.taskBanner, els.banner, els.toolbar, els.listBody);
    els.detail = h("section", { class: "detail", "aria-label": "Conversation details" });
    els.status = h("footer", { class: "status" });
    els.help = buildHelp();
    els.sendDlg = buildSendDialog();
    els.delDlg = h("dialog", { class: "help confirm", "aria-labelledby": "del-title", "aria-describedby": "del-text" });
    els.passDlg = h("dialog", { class: "help confirm pass-dlg", "aria-labelledby": "pass-title" });

    root.appendChild(h("div", { class: "app" }, els.side, els.top, els.list, els.detail, els.status));
    root.appendChild(els.help);
    root.appendChild(els.sendDlg);
    root.appendChild(els.delDlg);
    root.appendChild(els.passDlg);
  }

  // ---------- encryption: the passphrase ----------

  // The Encryption part of the More menu. It changes when a passphrase is turned on or off.
  function renderEncMenu() {
    const box = els.encMenu, item = els.encItem;
    clear(box);
    box.append(h("div", { class: "menu-sep" }), h("div", { class: "menu-head", text: "Encryption" }));
    if (!lock.hasPassphrase()) {
      box.append(item("Set a passphrase", "Your data is encrypted, but its key is stored on this computer too. With a passphrase, nobody can read it without you.", () => openPassDialog("set")));
      return;
    }
    const sel = h("select", { class: "menu-select-input", "aria-label": "Lock the Inbox Manager" },
      LIM.lock.LOCK_CHOICES.map((c) => h("option", { value: String(c.min) }, c.label)));
    sel.value = String(lock.lockAfter());
    sel.addEventListener("change", async () => {
      const choice = LIM.lock.LOCK_CHOICES.find((c) => String(c.min) === sel.value);
      try {
        await lock.setLockAfter(choice.min);
        showNotice("The Inbox Manager now locks " + choice.label.charAt(0).toLowerCase() + choice.label.slice(1) + ".");
      } catch (e) {
        sel.value = String(lock.lockAfter());
        showError(new L.LinkedInError("storage", "Firefox could not save that setting.", String((e && e.message) || e)));
      }
    });
    box.append(
      item("Lock now", "Saves your changes, then locks. Your passphrase opens it again.", () => lock.lockNow()),
      item("Change passphrase", "Asks for your current passphrase first. Your recovery key stays the same.", () => openPassDialog("change")),
      item("Turn off passphrase", "Your data stays encrypted, but its key is stored on this computer again, so it opens without asking.", () => openPassDialog("off")),
      h("label", { class: "menu-select" }, h("span", { text: "Lock" }), sel));
  }

  // kind: "set" turns a passphrase on (then shows the recovery key), "change" changes it,
  // "off" turns it off. Each asks again for what it needs.
  function openPassDialog(kind) {
    const dlg = els.passDlg;
    clear(dlg);
    const F = (label, id) => lock.field(label, { id });
    const cur = kind !== "set" ? F("Current passphrase", "pass-current") : null;
    const next = kind !== "off" ? F(kind === "set" ? "Passphrase" : "New passphrase", "pass-new") : null;
    const again = kind !== "off" ? F("Type it again", "pass-again") : null;
    const boxes = [cur, next, again].filter(Boolean);
    const err = lock.errorLine();
    const label = { set: "Next", change: "Change passphrase", off: "Turn off passphrase" }[kind];
    const go = h("button", { class: "btn btn-primary", type: "submit" }, label);
    const cancel = h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Cancel");
    const busy = (text) => { go.disabled = true; go.textContent = text; err.textContent = ""; };
    const ready = (e) => {
      err.textContent = e && e.code === "wrong-passphrase" && cur ? "Your current passphrase is not right." : (e && e.message) || String(e);
      go.disabled = false;
      go.textContent = label;
    };
    const intro = {
      set: "Your data is already encrypted, but its key is stored on this computer, so someone who copies your Firefox profile could read it. With a passphrase, the key is stored only in encrypted form. You enter the passphrase when Firefox starts, and again after 30 minutes without using the Inbox Manager.",
      change: "Your recovery key stays the same.",
      off: "Your data stays encrypted, but its key is stored on this computer again. The Inbox Manager then opens without asking, and your recovery key is no longer needed.",
    }[kind];
    const form = h("form", { class: "lock-form", onsubmit: async (ev) => {
      ev.preventDefault();
      err.textContent = "";
      const problem = cur && !cur.input.value ? "Enter your current passphrase." : next ? lock.newPassphraseProblem(next.input.value, again.input.value) : "";
      if (problem) { err.textContent = problem; return; }
      if (kind === "set") {
        busy("Making your key");
        let made;
        try { made = await lock.preparePassphrase(next.input.value); } catch (e) { ready(e); return; }
        showRecovery(made);
        return;
      }
      busy(kind === "off" ? "Turning off" : "Changing");
      try {
        if (kind === "off") await lock.removePassphrase(cur.input.value);
        else await lock.changePassphrase(cur.input.value, next.input.value);
      } catch (e) { ready(e); return; }
      dlg.close();
      renderEncMenu();
      showNotice(kind === "off" ? "The passphrase is off. Your data is still encrypted, with its key stored on this computer." : "Your passphrase was changed. Use the new one from now on.");
    } },
      boxes.map((f) => f.el),
      lock.showToggle(boxes.map((f) => f.input), boxes.length > 1 ? "Show passphrases" : "Show passphrase"),
      err,
      h("div", { class: "confirm-actions" }, cancel, go));
    const title = { set: "Set a passphrase", change: "Change your passphrase", off: "Turn off your passphrase" }[kind];
    dlg.append(h("h2", { id: "pass-title", text: title }), h("p", { text: intro }), form);

    // Step 2 of "set": nothing is stored until the recovery key is saved.
    function showRecovery(made) {
      clear(dlg);
      const err2 = lock.errorLine();
      const on = h("button", { class: "btn btn-primary", type: "button", disabled: true }, "Turn on passphrase");
      on.addEventListener("click", async () => {
        on.disabled = true; on.textContent = "Encrypting"; err2.textContent = "";
        try { await lock.commitPassphrase(made); } catch (e) {
          err2.textContent = "The passphrase could not be turned on, so nothing was changed. " + ((e && e.message) || e);
          on.disabled = false; on.textContent = "Turn on passphrase";
          return;
        }
        dlg.close();
        renderEncMenu();
        showNotice("Your passphrase is on. You'll enter it when Firefox starts and after 30 minutes without use (change that under More).");
      });
      dlg.append(h("h2", { id: "pass-title", text: "Save your recovery key" }),
        ...lock.recoveryBlock(made.recovery, (saved) => { on.disabled = !saved; }),
        err2,
        h("div", { class: "confirm-actions" }, h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Cancel"), on));
      on.focus();
    }

    dlg.showModal();
    boxes[0].input.focus();
  }

  function buildSyncMenu() {
    const details = h("details", { class: "menu" });
    const summary = h("summary", { class: "btn btn-quiet", "aria-label": "More options" }, "More");
    const panel = h("div", { class: "menu-panel" });
    const item = (label, desc, fn) => h("button", { class: "menu-item", type: "button", onclick: () => { details.open = false; fn(); } },
      h("span", { class: "menu-label", text: label }), h("span", { class: "menu-desc", text: desc }));
    // These start a task, so they are turned off while one runs (see renderStatus).
    els.taskItems = [
      item("Sync new activity", "Same as Sync: reads conversations that changed since the last sync.", () => sync("new")),
      item("Full resync", "Reads every conversation in the folders below, and your connections, again. Catches anything a sync missed, and drops people you are no longer connected with.", () => sync("full")),
      item("Download message text", "Fetches each thread so search covers whole conversations. One request every 1.5 seconds.", () => downloadThreads()),
    ];
    panel.append(
      ...els.taskItems,
      h("div", { class: "menu-sep" }),
      h("div", { class: "menu-head", text: "Folders to sync" }));
    for (const f of L.FOLDERS) {
      const cb = h("input", { type: "checkbox", checked: (D.prefs.syncFolders || []).includes(f.id) });
      cb.addEventListener("change", () => {
        const set = new Set(D.prefs.syncFolders || []);
        if (cb.checked) set.add(f.id); else set.delete(f.id);
        D.prefs.syncFolders = L.FOLDERS.map((x) => x.id).filter((id) => set.has(id));
        store.save("prefs");
      });
      panel.append(h("label", { class: "menu-check" }, cb, f.label));
    }
    // Keeping up with LinkedIn without pressing Sync.
    const onOpen = h("input", { type: "checkbox", checked: D.prefs.syncOnOpen !== false });
    onOpen.addEventListener("change", () => { D.prefs.syncOnOpen = onOpen.checked; store.save("prefs"); });
    const every = h("select", { class: "menu-select-input", "aria-label": "Look for new messages" },
      LIVE.CHECK_CHOICES.map((c) => h("option", { value: String(c.min) }, c.label)));
    every.value = String(LIVE.checkMinutes(D.prefs));
    every.addEventListener("change", () => {
      D.prefs.checkMinutes = Number(every.value);
      store.save("prefs");
      renderStatus();
      autoTick();
    });
    panel.append(
      h("div", { class: "menu-sep" }),
      h("div", { class: "menu-head", text: "Automatic" }),
      h("label", { class: "menu-check" }, onOpen, "Sync when this page opens"),
      h("label", { class: "menu-select" }, h("span", { text: "New messages" }), every),
      h("p", { class: "menu-desc menu-note", text: "Looks at the newest conversations in Focused, Other and Message requests while this page is open, and syncs when there is more. In a background tab, at most every " + LIVE.HIDDEN_MIN + " minutes." }));
    els.encMenu = h("div", { class: "menu-enc" });
    els.encItem = item;
    panel.append(els.encMenu);
    renderEncMenu();
    details.append(summary, panel);
    // Close the menu when the click lands anywhere else.
    document.addEventListener("click", (ev) => { if (details.open && !details.contains(ev.target)) details.open = false; });
    return details;
  }

  function buildHelp() {
    const dlg = h("dialog", { class: "help", "aria-labelledby": "help-title" });
    // One row per filter; a list of values is written once (is:unread | read ...), and since: and
    // before: share a row.
    const rows = Object.keys(Q.KEYS).filter((k) => k !== "before").map((k) => {
      const spec = Q.KEYS[k];
      let ex = spec.example || k + ":text", help = spec.help;
      if (k === "since") { ex = "since:7d  before:2026-12-01"; help = "Active since, or before, a date: 7d, 2w, 3m, 1y, today or 2026-12-01"; }
      else if (spec.values && typeof spec.values === "object") ex = k + ":" + Object.keys(spec.values).join(" | ");
      return h("tr", {}, h("td", {}, h("code", { text: ex })), h("td", { text: help }));
    });
    const keys = [
      ["/", "Focus the filter"],
      ["j k  ↓ ↑", "Next, previous"],
      ["Enter", "Open"],
      ["x", "Select (Shift: a range)"],
      ["n", "New message"],
      ["e", "Archive, or back to the inbox"],
      ["#  Delete", "Delete (asks first)"],
      ["Ctrl+Enter", "Send, or save an edit"],
      ["Esc", "Close, or step back"],
    ];
    // Two pairs of columns: the first half of the keys on the left, the rest on the right.
    const half = Math.ceil(keys.length / 2);
    const keyRows = keys.slice(0, half).map(([k, d], i) => h("tr", {},
      h("td", {}, h("kbd", { text: k })), h("td", { text: d }),
      ...(keys[i + half] ? [h("td", {}, h("kbd", { text: keys[i + half][0] })), h("td", { text: keys[i + half][1] })] : [h("td"), h("td")])));
    const example = (text) => h("p", { class: "help-example" }, h("code", { text }));
    dlg.append(
      h("div", { class: "help-head" }, h("h2", { id: "help-title", text: "Filters and shortcuts" }),
        h("button", { class: "btn btn-quiet", type: "button", onclick: () => dlg.close(), "aria-label": "Close" }, icon("close"))),
      h("p", { text: "Every part has to match. Put or between parts when either will do, parentheses around a group, quotes around a phrase, and - in front of a part to leave it out." }),
      example('folder:focused (is:unread or tag:vip) -tag:done "budget"'),
      h("table", {}, h("tbody", {}, rows)),
      h("p", { class: "help-after", text: "message: and has:attachment take last: for only the latest message, and mine: or theirs: for who sent it. An attachment is a file, picture, video or voice message." }),
      example('message:last:theirs:"next week"  has:mine:attachment'),
      h("h3", { text: "Keyboard" }),
      h("table", { class: "help-keys" }, h("tbody", {}, keyRows)));
    return dlg;
  }

  // ---------- sidebar ----------

  function renderSide() {
    const q = (D.prefs.query || "").trim();
    const item = (label, query, count, extraClass) => {
      const active = q === query;
      return h("li", {}, h("button", {
        class: "side-item" + (active ? " is-active" : "") + (extraClass ? " " + extraClass : ""),
        type: "button",
        "aria-current": active ? "true" : null,
        title: query ? "Filter: " + query + " (Shift-click adds it to the current filter)" : "Show everything",
        onclick: (ev) => {
          if (ev.shiftKey && query) setQuery(addToQuery(D.prefs.query || "", query));
          else setQuery(query);
          document.body.classList.remove("side-open");
        },
      }, h("span", { class: "side-label", text: label }), h("span", { class: "side-count", text: String(count) })));
    };
    const total = Object.keys(D.conversations).length;
    clear(els.side).append(
      h("div", { class: "brand" }, h("span", { class: "brand-mark", "aria-hidden": "true" }, "{ }"), h("span", { class: "brand-name", text: "Inbox Manager" })),
      h("h2", { class: "side-head", text: "Views" }),
      h("ul", { class: "side-list" }, VIEWS.map((v) => item(v.label, v.query, v.query ? countFor(v.query) : total))),
      h("h2", { class: "side-head", text: "Folders" }),
      h("ul", { class: "side-list" }, L.FOLDERS.filter((f) => f.id !== "spam" || countFor("folder:spam")).map((f) => item(f.label, "folder:" + f.id, countFor("folder:" + f.id)))));
    const tags = allTags();
    els.side.append(h("h2", { class: "side-head", text: "Tags" }));
    if (tags.length) {
      els.side.append(h("ul", { class: "side-list" }, tags.map((t) => item(t.name, "tag:" + (/[\s"]/.test(t.name) ? '"' + t.name.replace(/"/g, "") + '"' : t.name), t.count, "side-tag"))));
    } else {
      els.side.append(h("p", { class: "side-empty", text: "Tag a conversation to group it here, for example everyone you check in with each week." }));
    }
  }

  // The current filter and one more part that also has to match. A filter that uses or goes in
  // parentheses first, so  a or b  plus tag:x  is  (a or b) tag:x, not  a or (b tag:x).
  function addToQuery(current, part) {
    const q = current.trim();
    if (!q) return part;
    const tree = Q.parse(q, queryCtx()).tree;
    return (tree && tree.op === "or" ? "(" + q + ")" : q) + " " + part;
  }

  // ---------- filter bar ----------

  function setQuery(q, opts) {
    D.prefs.query = q;
    store.save("prefs", 400);
    if (!opts || !opts.keepInput) els.qinput.value = q;
    renderQueryHighlight();
    closeSuggest();
    refresh();
  }

  function renderQueryHighlight() {
    const q = els.qinput.value;
    const parsed = Q.parse(q, queryCtx());
    clear(els.qhl);
    for (const t of parsed.tokens) {
      const diag = t.diag ? " tk-" + t.diag.level : "";
      if (t.type === "ws") { els.qhl.append(t.raw); continue; }
      const wrap = h("span", { class: "tk" + diag });
      if (t.neg) wrap.append(h("span", { class: "tk-neg", text: "-" }));
      if (t.type === "filter") {
        wrap.append(h("span", { class: "tk-key", text: q.slice(t.keyStart, t.keyEnd) }), h("span", { class: "tk-colon", text: ":" }));
        for (const x of t.subs || []) wrap.append(h("span", { class: "tk-sub", text: q.slice(x.start, x.end) }), h("span", { class: "tk-colon", text: ":" }));
        wrap.append(h("span", { class: "tk-val", text: q.slice(t.valueStart, t.valueEnd) }));
      } else if (t.type === "phrase") {
        wrap.append(h("span", { class: "tk-phrase", text: q.slice(t.start + (t.neg ? 1 : 0), t.end) }));
      } else if (t.type === "op") {
        wrap.append(h("span", { class: "tk-op", text: t.raw }));
      } else if (t.type === "open" || t.type === "close") {
        wrap.append(h("span", { class: "tk-paren", text: t.type === "open" ? "(" : ")" }));
      } else {
        wrap.append(h("span", { class: "tk-term", text: q.slice(t.start + (t.neg ? 1 : 0), t.end) }));
      }
      els.qhl.append(wrap);
    }
    els.qhl.append(" ");
    syncScroll();
    els.qbar.classList.toggle("has-error", parsed.errors.length > 0);
    els.qclear.hidden = !q;
    renderDiag();
  }

  function syncScroll() { els.qhl.style.transform = "translateX(" + -els.qinput.scrollLeft + "px)"; }

  function renderDiag() {
    const q = els.qinput.value;
    const caret = els.qinput.selectionStart || 0;
    const parsed = Q.parse(q, queryCtx());
    let d = document.activeElement === els.qinput ? Q.describe(q, caret, queryCtx()) : null;
    if (!d && parsed.errors.length) d = { level: "error", text: parsed.errors[0].diag.message };
    clear(els.qdiag);
    els.qdiag.className = "q-diag" + (d ? " is-" + d.level : "") + (S.suggest ? " is-covered" : "");
    if (d) els.qdiag.append(h("span", { class: "q-diag-text", text: d.text }));
  }

  // Width of `s` as the filter bar draws it, measured with the bar's own font settings.
  function textWidth(s) {
    els.qmeasure.textContent = s;
    return els.qmeasure.getBoundingClientRect().width;
  }

  function openSuggest() {
    const q = els.qinput.value;
    const caret = els.qinput.selectionStart || 0;
    const s = Q.suggest(q, caret, queryCtx());
    if (!s || !s.items.length) { closeSuggest(); return; }
    S.suggest = s;
    S.suggestIndex = Math.min(S.suggestIndex, Math.min(s.items.length, SUGGEST_MAX) - 1);
    clear(els.suggest);
    // Like an editor's quick fix: the problem with the current token sits above the options.
    const d = Q.describe(q, caret, queryCtx());
    if (d && d.level !== "info") els.suggest.append(h("li", { class: "q-option-diag is-" + d.level, role: "presentation", text: d.text }));
    s.items.slice(0, SUGGEST_MAX).forEach((it, i) => {
      const li = h("li", {
        id: "sugg-" + i,
        role: "option",
        class: "q-option" + (i === S.suggestIndex ? " is-active" : ""),
        "aria-selected": i === S.suggestIndex ? "true" : "false",
        onmousedown: (ev) => { ev.preventDefault(); acceptSuggest(i); },
      }, h("span", { class: "q-option-label", text: it.label }), h("span", { class: "q-option-detail", text: it.detail }));
      els.suggest.append(li);
    });
    const active = els.suggest.querySelector(".q-option.is-active");
    if (active && active.scrollIntoView) active.scrollIntoView({ block: "nearest" });
    const x = els.qfield.offsetLeft + textWidth(q.slice(0, s.from)) - els.qinput.scrollLeft;
    els.suggest.style.left = Math.max(0, Math.min(x, els.qbar.clientWidth - 280)) + "px";
    els.suggest.hidden = false;
    els.qdiag.classList.add("is-covered");
    els.qinput.setAttribute("aria-expanded", "true");
    els.qinput.setAttribute("aria-activedescendant", "sugg-" + S.suggestIndex);
  }

  function closeSuggest() {
    S.suggest = null;
    S.suggestIndex = 0;
    els.suggest.hidden = true;
    els.qdiag.classList.remove("is-covered");
    els.qinput.setAttribute("aria-expanded", "false");
    els.qinput.removeAttribute("aria-activedescendant");
  }

  function acceptSuggest(i) {
    const s = S.suggest;
    if (!s || !s.items[i]) return;
    const it = s.items[i];
    const q = els.qinput.value;
    let insert = it.insert;
    const after = q.slice(s.to);
    if (!it.keepOpen && !/^\s/.test(after)) insert += " ";
    const next = q.slice(0, s.from) + insert + after;
    const caret = s.from + insert.length;
    els.qinput.value = next;
    els.qinput.setSelectionRange(caret, caret);
    setQuery(next, { keepInput: true });
    if (it.keepOpen) { S.suggestIndex = 0; openSuggest(); }
  }

  // The list follows the filter box a moment after typing stops.
  let filterTimer = null;
  function applyTypedQuery() {
    clearTimeout(filterTimer);
    filterTimer = null;
    D.prefs.query = els.qinput.value;
    store.save("prefs", 400);
    refresh();
  }

  function onQueryInput() {
    renderQueryHighlight();
    S.suggestIndex = 0;
    openSuggest();
    clearTimeout(filterTimer);
    filterTimer = setTimeout(applyTypedQuery, 80);
  }

  function onQueryKey(ev) {
    if (S.suggest && !els.suggest.hidden) {
      const n = Math.min(S.suggest.items.length, SUGGEST_MAX);
      if (ev.key === "ArrowDown") { ev.preventDefault(); S.suggestIndex = (S.suggestIndex + 1) % n; openSuggest(); return; }
      if (ev.key === "ArrowUp") { ev.preventDefault(); S.suggestIndex = (S.suggestIndex - 1 + n) % n; openSuggest(); return; }
      if (ev.key === "Tab" || ev.key === "Enter") { ev.preventDefault(); acceptSuggest(S.suggestIndex); return; }
      if (ev.key === "Escape") { ev.preventDefault(); closeSuggest(); return; }
    }
    if (ev.key === "Escape") { els.qinput.blur(); return; }
    if (ev.key === "Enter" || ev.key === "ArrowDown") {
      ev.preventDefault();
      // Typed just now: filter first, so the redraw does not take the focus off the row.
      if (filterTimer) applyTypedQuery();
      if (S.filtered.length) { S.focus = Math.max(0, S.focus); renderList(); focusRow(); }
    }
  }

  // ---------- list ----------

  // The toolbar's controls are built once and kept, so a tag name you are typing survives
  // the redraws that happen while a sync is running.
  function buildToolbar() {
    els.resultCount = h("span", { class: "result-count" });
    els.sortSel = h("select", { class: "sort", "aria-label": "Sort conversations" }, SORTS.map((s) => h("option", { value: s.id, text: s.label })));
    els.sortSel.addEventListener("change", () => { D.prefs.sort = els.sortSel.value; store.save("prefs"); refresh(); });
    els.tbNormal = h("div", { class: "tb-group" }, els.resultCount, h("label", { class: "sort-wrap" }, h("span", { text: "Sort" }), els.sortSel));

    els.selCount = h("span", { class: "sel-count" });
    els.selMsg = h("button", { class: "btn btn-primary", type: "button", onclick: () => openSendDialog(true) }, icon("send"), h("span", { text: "Message" }));
    els.selTag = h("input", { class: "tag-input", type: "text", placeholder: "Tag name", list: "tag-options", "aria-label": "Tag to add or remove" });
    els.selTagList = h("datalist", { id: "tag-options" });
    const apply = (add) => {
      const name = cleanTag(els.selTag.value);
      if (!name) { els.selTag.focus(); return; }
      for (const urn of S.selected) setTag(urn, name, add);
      els.selTag.value = "";
      refresh();
    };
    els.selTag.addEventListener("keydown", (ev) => { if (ev.key === "Enter") apply(true); });
    els.selAll = h("button", { class: "btn btn-quiet", type: "button", onclick: () => { S.filtered.forEach((c) => S.selected.add(c.urn)); refresh(); } });
    els.selArchive = h("button", { class: "btn sel-archive", type: "button", onclick: () => archive(Array.from(S.selected), true) }, icon("archive"), h("span", { text: "Archive" }));
    els.selUnarchive = h("button", { class: "btn sel-unarchive", type: "button", onclick: () => archive(Array.from(S.selected), false) }, icon("archive"), h("span", { text: "Move to inbox" }));
    els.selDelete = h("button", { class: "btn btn-danger sel-delete", type: "button", onclick: () => confirmDelete(Array.from(S.selected)) }, icon("trash"), h("span", { text: "Delete" }));
    els.tbSel = h("div", { class: "tb-group", hidden: true },
      h("button", { class: "btn btn-quiet sel-clear", type: "button", title: "Clear selection (Esc)", "aria-label": "Clear selection", onclick: () => { S.selected.clear(); refresh(); } }, icon("close")),
      els.selCount,
      els.selMsg,
      els.selArchive,
      els.selUnarchive,
      els.selDelete,
      els.selTag,
      els.selTagList,
      h("button", { class: "btn", type: "button", onclick: () => apply(true) }, "Add tag"),
      h("button", { class: "btn btn-quiet", type: "button", onclick: () => apply(false) }, "Remove tag"),
      els.selAll);
    return h("div", { class: "toolbar" }, els.tbNormal, els.tbSel);
  }

  function renderToolbar() {
    const total = Object.keys(D.conversations).length;
    const sel = S.selected.size;
    els.tbNormal.hidden = sel > 0;
    els.tbSel.hidden = sel === 0;
    if (sel) {
      els.selCount.textContent = sel + " selected";
      const convs = Array.from(S.selected, (u) => D.conversations[u]);
      const arch = convs.filter(canArchive).length, unarch = convs.filter(canUnarchive).length;
      const blocked = changeBlocked();
      els.selArchive.hidden = !arch;
      els.selUnarchive.hidden = !unarch;
      for (const [b, what] of [[els.selArchive, arch < sel ? "Archive the " + arch + " in your inbox" : "Archive (e)"], [els.selUnarchive, unarch < sel ? "Move the " + unarch + " archived back to the inbox" : "Move to inbox (e)"], [els.selDelete, "Delete (#)"]]) {
        b.disabled = !!blocked;
        b.title = blocked || what;
      }
      els.selAll.hidden = sel >= S.filtered.length;
      els.selAll.textContent = "Select all " + S.filtered.length;
      paint(els.selTagList, allTags().map((t) => t.name).join("\u0001"), (el) => allTags().forEach((t) => el.append(h("option", { value: t.name }))));
    } else {
      const shown = S.filtered.length;
      els.resultCount.textContent = total ? (shown === total ? shown + " conversations" : shown + " of " + total + " conversations") : "";
      if (els.sortSel.value !== (D.prefs.sort || "activity-desc")) els.sortSel.value = D.prefs.sort || "activity-desc";
    }
  }

  function renderList() {
    S.lastListRender = Date.now();
    renderToolbar();
    renderMaybe();
    const top = els.listBody.scrollTop;
    if (els.moreObserver) els.moreObserver.disconnect();
    clear(els.listBody);
    const total = Object.keys(D.conversations).length;
    if (!total) {
      els.listBody.append(h("div", { class: "empty" },
        h("h2", { text: "Bring in your LinkedIn conversations" }),
        h("p", { text: "Keep LinkedIn open in a Firefox tab, then sync. The first sync reads every folder you picked and takes a minute or two." }),
        h("button", { class: "btn btn-primary", type: "button", disabled: S.busy ? true : null, title: waitingFor() || null, onclick: () => sync("new") }, S.busy === "sync" ? "Syncing…" : "Sync now")));
      return;
    }
    if (!S.filtered.length) {
      const maybe = S.maybe.length;
      els.listBody.append(h("div", { class: "empty" },
        h("h2", { text: maybe ? "No conversations match yet" : "No conversations match this filter" }),
        h("p", { text: maybe ? "Some might, once their messages are downloaded. The note under the search bar downloads them." : S.parsed && S.parsed.errors.length ? "Fix the part of the filter that is underlined in red." : "Remove a part of the filter to widen the search." }),
        h("div", { class: "empty-actions" }, h("button", { class: "btn", type: "button", onclick: () => setQuery("") }, "Clear filter"))));
      return;
    }
    const terms = Q.highlightTerms(S.parsed);
    const allSel = S.filtered.every((c) => S.selected.has(c.urn));
    const someSel = !allSel && S.filtered.some((c) => S.selected.has(c.urn));
    const headCb = h("input", { type: "checkbox", "aria-label": "Select every conversation that matches the filter", checked: allSel });
    headCb.indeterminate = someSel;
    headCb.addEventListener("change", () => {
      if (headCb.checked) S.filtered.forEach((c) => S.selected.add(c.urn));
      else S.filtered.forEach((c) => S.selected.delete(c.urn));
      refresh();
    });
    const table = h("table", { class: "grid" },
      h("thead", {}, h("tr", {},
        h("th", { class: "c-sel", scope: "col" }, headCb),
        h("th", { class: "c-who", scope: "col", text: "Person" }),
        h("th", { class: "c-msg", scope: "col", text: "Latest message" }),
        h("th", { class: "c-state", scope: "col", text: "Status" }),
        h("th", { class: "c-when", scope: "col", text: "When" }))));
    const tbody = h("tbody", {});
    const now = Date.now();
    const shown = Math.min(S.filtered.length, S.limit);
    for (let i = 0; i < shown; i++) tbody.append(renderRow(S.filtered[i], i, terms, now));
    table.append(tbody);
    els.listBody.append(table);
    if (shown < S.filtered.length) {
      const rest = S.filtered.length - shown;
      const more = h("button", { class: "more-rows", type: "button", onclick: showMore }, "Show " + Math.min(PAGE, rest) + " more (" + rest + " not shown yet)");
      els.listBody.append(more);
      if (typeof IntersectionObserver === "function") {
        els.moreObserver = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) showMore(); }, { root: els.listBody, rootMargin: "300px" });
        els.moreObserver.observe(more);
      }
    }
    els.listBody.scrollTop = top;
  }

  // Conversations that a message filter (message:, has:attachment) can't decide on, because
  // not all of their messages are downloaded: whenever there are any, with or without matches,
  // the note under the search bar counts them and downloads them.
  function renderMaybe() {
    const n = S.maybe.length;
    els.qmaybe.hidden = !n;
    clear(els.qmaybe);
    if (n) els.qmaybe.append(h("span", { class: "q-maybe-text", text: maybeText() }), maybeButton("btn"));
  }

  function maybeText() {
    const n = S.maybe.length;
    return (S.filtered.length ? plural(n, "more conversation") : plural(n, "conversation")) + " might match. Not all of " + (n === 1 ? "its" : "their") + " messages are downloaded yet.";
  }

  function maybeButton(cls) {
    const n = S.maybe.length;
    const secs = Math.ceil((n - 1) * 1.5);
    const time = secs < 60 ? "under a minute" : "about " + plural(Math.ceil(secs / 60), "minute");
    return h("button", {
      class: cls + " maybe-download",
      type: "button",
      disabled: !!S.busy,
      title: waitingFor() || "One conversation every 1.5 seconds, " + time,
      onclick: () => downloadThreads(S.maybe.slice()),
    }, S.busy === "threads" ? "Downloading messages…" : "Download " + (n === 1 ? "its" : "their") + " messages");
  }

  function showMore() {
    if (S.limit >= S.filtered.length) return;
    S.limit += PAGE;
    renderList();
  }

  function renderRow(conv, i, terms, now) {
    const v = view(conv);
    const unread = isUnread(conv);
    const isActive = S.active === conv.urn;
    const isSel = S.selected.has(conv.urn);
    const cb = h("input", { type: "checkbox", checked: isSel, "aria-label": "Select " + v.displayName, tabindex: "-1" });
    cb.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleSelect(conv.urn, i, ev.shiftKey, cb.checked);
    });
    const name = highlightInto(h("span", { class: "who-name" }), v.displayName, terms);
    const headline = highlightInto(h("span", { class: "who-headline" }), conv.group ? conv.participants.length + 1 + " people" : (v.primary ? v.primary.headline : ""), terms);
    const last = conv.last;
    const preview = h("div", { class: "preview" + (last && last.system ? " is-system" : "") });
    if (last) {
      if (last.fromMe && !last.system) preview.append(h("span", { class: "preview-you", text: "You: " }));
      else if (conv.group && senderOf(conv, last) && !last.system) preview.append(h("span", { class: "preview-you", text: senderOf(conv, last).split(" ")[0] + ": " }));
      const parts = attachmentsOf(last);
      const text = last.recalled ? "Message deleted" : (last.text || (parts.length ? "Attachment: " + parts.map((a) => L.mediaLabel(a)).join(", ") : last.attachments ? "Attachment" : ""));
      preview.append(highlightInto(h("span", {}), text.replace(/\s+/g, " ").slice(0, 240), terms));
    }
    // One line of tags per row; the rest collapse into a count with the full list on hover.
    const shown = v.tags.slice(0, 2), extra = v.tags.length - shown.length;
    const tagsEl = v.tags.length ? h("div", { class: "chips chips-row", title: v.tags.length > 1 ? "Tags: " + v.tags.join(", ") : null },
      shown.map((t) => h("span", { class: "chip", text: t })),
      extra > 0 ? h("span", { class: "chip-more", text: "+" + extra }) : null) : null;
    let pill = null;
    if (v.status === "you") pill = h("span", { class: "pill pill-you", text: "Waiting on you" });
    else if (v.status === "them") pill = h("span", { class: "pill pill-them", text: "Waiting on them" });
    return h("tr", {
      class: "row" + (isActive ? " is-active" : "") + (isSel ? " is-selected" : "") + (unread ? " is-unread" : ""),
      tabindex: i === S.focus ? "0" : "-1",
      "aria-selected": isSel ? "true" : "false",
      dataset: { index: String(i), urn: conv.urn },
      onclick: (ev) => {
        if (ev.shiftKey || ev.ctrlKey || ev.metaKey) { toggleSelect(conv.urn, i, ev.shiftKey, !S.selected.has(conv.urn)); return; }
        S.focus = i;
        openConversation(conv.urn);
      },
      onfocus: () => { S.focus = i; },
    },
      h("td", { class: "c-sel" }, cb),
      h("td", { class: "c-who" }, h("div", { class: "who" }, avatar(conv.group || !v.primary ? { name: v.displayName } : v.primary, 34),
        h("div", { class: "who-text" }, h("div", { class: "who-line" }, unread ? h("span", { class: "dot", title: "Unread" }) : null, name,
          conv.folder === "archived" && !/(^|\s)folder:archived(\s|$)/.test(D.prefs.query || "") ? h("span", { class: "row-folder", text: "Archived" }) : null), headline))),
      h("td", { class: "c-msg" }, preview, tagsEl),
      h("td", { class: "c-state" }, pill),
      h("td", { class: "c-when" }, h("time", { title: fullTime(conv.lastActivityAt), text: relTime(conv.lastActivityAt, now) })));
  }

  // A range runs from the conversation picked last (by ID, so a sync that moves the rows does
  // not move the range) to this one.
  function toggleSelect(urn, index, range, on) {
    const from = range && S.anchor ? S.filtered.findIndex((c) => c.urn === S.anchor) : -1;
    if (from >= 0) {
      const [a, b] = [Math.min(from, index), Math.max(from, index)];
      for (let k = a; k <= b; k++) { const c = S.filtered[k]; if (c) { if (on) S.selected.add(c.urn); else S.selected.delete(c.urn); } }
    } else if (on) S.selected.add(urn);
    else S.selected.delete(urn);
    S.anchor = urn;
    refresh({ keepFocus: true });
  }

  function focusRow() {
    if (S.focus >= S.limit) { S.limit = S.focus + PAGE; renderList(); }
    const row = els.listBody.querySelector('tr.row[data-index="' + S.focus + '"]');
    if (row) { row.focus(); row.scrollIntoView({ block: "nearest" }); }
  }

  // ---------- tags and notes ----------

  const cleanTag = (s) => String(s || "").replace(/["\s]+/g, " ").trim().slice(0, 40);

  function setTag(urn, name, add) {
    const list = (D.tags[urn] || []).filter((t) => t.toLowerCase() !== name.toLowerCase());
    if (add) list.push(name);
    if (list.length) D.tags[urn] = list.sort((a, b) => a.localeCompare(b));
    else delete D.tags[urn];
    invalidate(urn);
    store.save("tags");
  }

  // ---------- archiving and deleting ----------

  // LinkedIn's Archive is for the inbox: message requests and Spam are left as they are.
  const canArchive = (c) => !!c && (c.folder === "focused" || c.folder === "other");
  const canUnarchive = (c) => !!c && c.folder === "archived";

  // Why archiving or deleting has to wait, or "" when it can go ahead. Messages being sent don't
  // hold it up: each one checks its conversation is still there just before it goes out.
  function changeBlocked() {
    return S.busy ? waitingFor() : "";
  }

  // What the e and # keys act on: the selected conversations, or else the current row, or else
  // the open conversation.
  function keyTargets() {
    if (S.selected.size) return Array.from(S.selected);
    const row = S.focus >= 0 ? S.filtered[S.focus] : null;
    if (row) return [row.urn];
    return S.active ? [S.active] : [];
  }

  // The same problem, with what was done before it.
  function withDone(e, prefix) {
    if (!prefix) return e;
    const out = new L.LinkedInError(e.code || "error", prefix + (e.message || String(e)), e.detail);
    if (e.me) out.me = e.me;
    return out;
  }

  const convName = (urn) => (D.conversations[urn] ? view(D.conversations[urn]).shortName : "LinkedIn member");

  // Moves the conversation here the way LinkedIn just moved it: to Archived, or back to the inbox.
  function moveFolder(urn, archived) {
    const c = D.conversations[urn];
    if (!c) return;
    const from = c.folder;
    c.categories = L.archivedCategories(c.categories, archived, c.archivedFrom);
    c.folder = L.folderFromCategories(c.categories);
    if (archived) c.archivedFrom = from; else delete c.archivedFrom;
    // LinkedIn's lists can take a moment to show the move: the next sync leaves it alone for a while.
    c.local = Date.now();
    invalidate(urn);
  }

  // Archives conversations on LinkedIn (archived: true) or moves them back to the inbox
  // (false), then does the same here. The ones already there, message requests and Spam are
  // left out. Up to 25 go in one request, a second apart.
  async function archive(urns, archived) {
    if (changeBlocked()) return;
    const todo = Array.from(new Set(urns)).filter((u) => (archived ? canArchive : canUnarchive)(D.conversations[u]));
    if (!todo.length) return;
    const verb = archived ? "Archiving" : "Moving to the inbox";
    const done = [];
    S.busy = archived ? "archive" : "unarchive";
    S.stopRequested = false;
    S.progress = verb;
    hideError();
    refresh({ keepFocus: true });
    try {
      // Checks which account LinkedIn is signed in to, so nothing changes in another one.
      await ensureReady({ verify: true });
      for (let i = 0; i < todo.length; i += L.MAX_ARCHIVE_BATCH) {
        if (i) await sleep(1000);
        if (S.stopRequested) break;
        const part = todo.slice(i, i + L.MAX_ARCHIVE_BATCH);
        if (todo.length > L.MAX_ARCHIVE_BATCH) { S.progress = verb + ": " + (i + part.length) + " of " + todo.length; renderStatus(); }
        await client.setArchived(part, archived);
        for (const urn of part) { moveFolder(urn, archived); S.selected.delete(urn); done.push(urn); }
        store.save("conversations");
        refresh({ keepFocus: true });
      }
      if (done.length) {
        const what = done.length === 1 ? "the conversation with " + convName(done[0]) : plural(done.length, "conversation");
        const text = archived ? "Archived " + what + "." : "Moved " + what + " to your inbox.";
        showNotice(done.length < todo.length ? text + " Stopped before the other " + (todo.length - done.length) + "." : text, "Undo", () => archive(done, !archived));
      }
    } catch (e) {
      showError(withDone(e, done.length ? (archived ? "Archived " : "Moved ") + done.length + " of " + todo.length + " conversations" + (archived ? "" : " to your inbox") + ". " : ""));
    } finally {
      await store.save("conversations");
      S.busy = null;
      S.progress = "";
      refresh({ keepFocus: true });
      if (S.batch) renderSendDialog();
    }
  }

  // Removes everything kept here about a conversation that was deleted on LinkedIn.
  function forget(urn) {
    for (const k of ["conversations", "threads", "drafts", "tags", "notes"]) delete D[k][urn];
    delete S.files[urn];
    delete S.sendState[urn];
    delete S.threadState[urn];
    S.selected.delete(urn);
    if (S.active === urn) S.active = null;
    if (S.anchor === urn) S.anchor = null;
    invalidate(urn);
  }

  // Asks before deleting: LinkedIn cannot bring a deleted conversation back.
  function confirmDelete(urns) {
    if (changeBlocked() || els.delDlg.open) return;
    const list = Array.from(new Set(urns)).filter((u) => D.conversations[u]);
    if (!list.length) return;
    const one = list.length === 1;
    const it = one ? "it" : "them";
    const kept = list.some((u) => (D.tags[u] && D.tags[u].length) || (D.notes[u] || "").trim());
    const archivable = list.filter((u) => canArchive(D.conversations[u]));
    const dlg = els.delDlg;
    const close = () => dlg.close();
    const cancel = h("button", { class: "btn", type: "button", onclick: close }, "Cancel");
    clear(dlg).append(
      h("h2", { id: "del-title", text: one ? "Delete the conversation with " + convName(list[0]) + "?" : "Delete " + list.length + " conversations?" }),
      h("div", { id: "del-text" },
        h("p", { text: "LinkedIn removes " + it + " from your inbox only: everyone else in " + it + " keeps their copy. " + (one ? "A deleted conversation" : "Deleted conversations") + " can't be brought back." }),
        kept ? h("p", { text: "Your tags and notes on " + it + " are deleted here too." }) : null,
        archivable.length ? h("p", { text: "To keep " + it + " but out of your inbox, archive " + (archivable.length < list.length ? "the " + archivable.length + " in your inbox" : it) + " instead." }) : null),
      h("div", { class: "confirm-actions" },
        cancel,
        archivable.length ? h("button", { class: "btn", type: "button", onclick: () => { close(); archive(archivable, true); } }, icon("archive"), h("span", { text: "Archive instead" })) : null,
        h("button", { class: "btn btn-danger-solid", type: "button", onclick: () => { close(); deleteConversations(list); } }, icon("trash"), h("span", { text: one ? "Delete" : "Delete " + list.length }))));
    dlg.showModal();
    cancel.focus();
  }

  // Deletes conversations on LinkedIn one at a time, a second apart, and removes each one here
  // once LinkedIn has deleted it. A conversation LinkedIn refuses is noted and skipped; a problem
  // that affects every request stops the rest.
  async function deleteConversations(urns) {
    if (changeBlocked()) return;
    const todo = Array.from(new Set(urns)).filter((u) => D.conversations[u]);
    if (!todo.length) return;
    const one = todo.length === 1;
    const firstName = convName(todo[0]);
    const failed = [];
    let deleted = 0;
    S.busy = "delete";
    S.stopRequested = false;
    S.progress = "Deleting";
    hideError();
    refresh({ keepFocus: true });
    try {
      await ensureReady({ verify: true });
      for (let i = 0; i < todo.length; i++) {
        if (i) await sleep(DELETE_GAP_MS);
        if (S.stopRequested) break;
        if (!one) { S.progress = "Deleting " + (i + 1) + " of " + todo.length; renderStatus(); }
        try {
          await client.deleteConversation(todo[i]);
          forget(todo[i]);
          deleted++;
        } catch (e) {
          if (STOPS_CHANGING.includes(e.code)) throw e;
          failed.push(e);
        }
        for (const k of ["conversations", "threads", "drafts", "tags", "notes"]) store.save(k, 500);
        refresh({ keepFocus: true });
      }
      const before = deleted ? "Deleted " + deleted + " of " + todo.length + " conversations. " : "";
      if (failed.length) showError(withDone(failed[0], one ? "" : before + (failed.length === 1 ? "One" : failed.length) + " could not be deleted: "));
      else if (deleted < todo.length) showNotice(before + "Stopped before the rest.");
      else showNotice(one ? "Deleted the conversation with " + firstName + "." : "Deleted " + plural(deleted, "conversation") + ".");
    } catch (e) {
      showError(withDone(e, deleted ? "Deleted " + deleted + " of " + todo.length + " conversations. " : ""));
    } finally {
      await Promise.all(["conversations", "threads", "drafts", "tags", "notes"].map((k) => store.save(k)));
      S.busy = null;
      S.progress = "";
      refresh({ keepFocus: true });
      if (S.batch) renderSendDialog();
    }
  }

  // ---------- detail ----------

  function renderDetail() {
    const conv = S.active && D.conversations[S.active];
    document.body.classList.toggle("detail-open", !!conv);
    if (!conv) {
      if (els.d || !els.detail.firstChild) {
        els.d = null;
        if (paneWatch) paneWatch.disconnect();
        clear(els.detail).append(h("div", { class: "detail-empty" }, h("p", { text: "Pick a conversation to read the thread, reply, add tags and keep notes." })));
      }
      return;
    }
    if (!els.d || els.d.urn !== conv.urn) buildDetail(conv);
    updateDetail(conv);
  }

  // Builds the pane for one conversation. The inputs (tag, notes, message) are created here
  // once and are left alone by later redraws, so nothing you type is lost.
  function buildDetail(conv) {
    const urn = conv.urn;
    const d = { urn };
    d.head = h("header", { class: "d-head" });
    d.actions = h("div", { class: "d-actions" });
    d.chips = h("span", { class: "chips-live" });
    d.tagList = h("datalist", { id: "tag-options-d" });
    d.tagInput = h("input", { class: "tag-input", type: "text", placeholder: "Add a tag", list: "tag-options-d", "aria-label": "Add a tag" });
    d.tagInput.addEventListener("keydown", (ev) => {
      const name = cleanTag(d.tagInput.value);
      if (ev.key === "Enter" && name) { setTag(urn, name, true); d.tagInput.value = ""; refresh(); }
    });
    d.note = h("textarea", { class: "note", rows: "2", placeholder: "Notes stay on this computer.", "aria-label": "Notes" });
    d.note.value = D.notes[urn] || "";
    // The note goes into the stored data on every keystroke; only the write to disk waits.
    d.note.addEventListener("input", () => {
      if (d.note.value.trim()) D.notes[urn] = d.note.value; else delete D.notes[urn];
      invalidate(urn);
      store.save("notes", 500);
    });
    d.note.addEventListener("blur", () => { store.save("notes"); });
    d.thread = h("div", { class: "d-thread-body" });
    // Tags and notes stay in view; only the messages scroll, with the newest next to the reply box.
    d.fixed = h("div", { class: "d-fixed" },
      h("section", { class: "d-sec d-tags" }, h("h3", { text: "Tags" }), h("div", { class: "chips" }, d.chips, d.tagInput, d.tagList)),
      h("section", { class: "d-sec" }, h("h3", { text: "Notes" }), d.note));
    d.scroll = h("div", { class: "d-scroll" }, h("section", { class: "d-sec d-thread" }, h("h3", { text: "Messages" }), d.thread));
    // Whether the newest message was in view when the messages last scrolled. The pane can shrink
    // the messages before the reply box makes room again (a shorter window, the preview opening),
    // and the box still brings the newest message back into view if it was.
    d.atEnd = true;
    d.scroll.addEventListener("scroll", () => { d.atEnd = atEnd(d.scroll); }, { passive: true });
    d.composer = buildComposer(urn);
    els.d = d;
    clear(els.detail).append(d.head, d.actions, d.fixed, d.scroll, d.composer.root);
    // How tall the reply box may be depends on everything else in the pane, so it is fitted
    // again whenever any of it changes size: the window, the tags and notes, the preview and
    // file list under the box, and the box itself.
    if (paneWatch) {
      paneWatch.disconnect();
      for (const el of [els.detail, d.head, d.actions, d.fixed, d.composer.root]) paneWatch.observe(el);
    }
  }
  // Called after the sizes have settled, a frame later, so fitting the box never resizes what is
  // being observed while its sizes are handed out.
  let paneFrame = 0;
  const paneWatch = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
    if (!paneFrame) paneFrame = requestAnimationFrame(() => { paneFrame = 0; if (els.d) els.d.composer.mx.fit(); });
  }) : null;

  function updateDetail(conv) {
    const d = els.d;
    const v = view(conv);
    const terms = Q.highlightTerms(S.parsed || { clauses: [] });
    const p = v.primary;
    const st = S.threadState[conv.urn] || {};
    const meta = [];
    if (!conv.group && v.degree) meta.push(DEGREE_LABEL[v.degree]);
    meta.push(FOLDER_LABEL[conv.folder] || conv.folder);
    if (conv.inmail) meta.push("InMail");
    if (conv.createdAt) meta.push("Started " + new Date(conv.createdAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }));
    // In a group: who is in it, the first two by name and the rest as a count.
    const headline = conv.group ? fewParts(conv.participants.map((x) => ({ name: x.name, url: x.profileUrl || "" }))) : (p && p.headline) ? [p.headline] : [];

    paint(d.head, [v.displayName, JSON.stringify(headline), meta.join("|"), p && p.photo].join("\u0001"), (el) => el.append(
      h("button", { class: "btn btn-quiet d-close", type: "button", "aria-label": "Close details", onclick: () => { S.active = null; refresh(); } }, icon("close")),
      avatar(conv.group || !p ? { name: v.displayName } : p, 48),
      h("div", { class: "d-title" },
        h("h2", { text: v.shortName, title: v.shortName === v.displayName ? null : v.displayName }),
        headline.length ? h("p", { class: "d-headline" }, partsNodes(headline)) : null,
        h("ul", { class: "d-meta" }, meta.map((m) => h("li", { text: m }))))));
    syncWho();

    const blocked = changeBlocked();
    paint(d.actions, [conv.url, !conv.group && p && p.profileUrl, st.loading ? 1 : 0, conv.folder, blocked].join("\u0001"), (el) => el.append(...[
      conv.url ? h("a", { class: "btn", href: conv.url, target: "_blank", rel: "noopener noreferrer" }, icon("external"), h("span", { text: "Open in LinkedIn" })) : null,
      !conv.group && p && p.profileUrl ? h("a", { class: "btn btn-quiet", href: p.profileUrl, target: "_blank", rel: "noopener noreferrer" }, "View profile") : null,
      h("button", { class: "btn btn-quiet", type: "button", disabled: st.loading || null, onclick: () => loadThread(conv.urn, { force: true }) }, st.loading ? "Loading messages" : "Reload messages"),
      h("span", { class: "d-actions-end" },
        canArchive(conv) ? h("button", { class: "btn btn-quiet d-archive", type: "button", disabled: blocked ? true : null, title: blocked || "Archive (e)", onclick: () => archive([conv.urn], true) }, icon("archive"), h("span", { text: "Archive" })) : null,
        canUnarchive(conv) ? h("button", { class: "btn btn-quiet d-unarchive", type: "button", disabled: blocked ? true : null, title: blocked || "Move to inbox (e)", onclick: () => archive([conv.urn], false) }, icon("archive"), h("span", { text: "Move to inbox" })) : null,
        h("button", { class: "btn btn-quiet btn-danger d-delete", type: "button", disabled: blocked ? true : null, title: blocked || "Delete (#)", onclick: () => confirmDelete([conv.urn]) }, icon("trash"), h("span", { text: "Delete" })))].filter(Boolean)));

    paint(d.chips, v.tags.join("\u0001"), (el) => v.tags.forEach((t) => el.append(h("span", { class: "chip chip-edit" }, t,
      h("button", { type: "button", class: "chip-x", "aria-label": "Remove tag " + t, onclick: () => { setTag(conv.urn, t, false); refresh(); } }, icon("close"))))));
    paint(d.tagList, allTags().map((t) => t.name).join("\u0001"), (el) => allTags().forEach((t) => el.append(h("option", { value: t.name }))));

    const thread = D.threads[conv.urn];
    const msgs = thread && Array.isArray(thread.messages) ? thread.messages : null;
    // Your messages that can be edited now, and the one being edited.
    const now = Date.now();
    const canEdit = new Map();
    if (msgs) for (const m of msgs) { const e = m.fromMe ? L.editable(m, conv, now) : null; if (e && e.ok) canEdit.set(m.urn, e); }
    let editing = S.edit && S.edit.conv === conv.urn ? S.edit : null;
    // A message that is gone after a reload can't be edited any more.
    if (editing && msgs && !editing.saving && !msgs.some((m) => m.urn === editing.msg)) { S.edit = editing = null; }
    const base = [msgs ? msgs.length : -1, thread ? thread.fetchedAt : 0, st.loading ? 1 : 0, st.error || "", terms.join("\u0002"), conv.last ? 1 : 0].join("\u0001");
    const sig = [base, Array.from(canEdit.keys()).join("\u0002"), editing ? editing.msg : "", S.editRev, S.fileRev].join("\u0001");
    const before = d.thread.__base;
    // Redrawing moves the edit box, which would lose the cursor.
    const typing = editing && document.activeElement === editing.input ? [editing.input.selectionStart, editing.input.selectionEnd] : null;
    paint(d.thread, sig, (el) => {
      if (st.error) el.append(h("p", { class: "d-error", role: "alert", text: st.error }));
      if (msgs) {
        const list = h("ol", { class: "msgs" });
        let lastDay = "";
        for (const m of msgs) {
          const day = new Date(m.at).toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
          if (day !== lastDay) { list.append(h("li", { class: "msg-day", text: day })); lastDay = day; }
          if (m.system) { list.append(h("li", { class: "msg msg-system", text: m.text })); continue; }
          const who = m.fromMe ? "You" : senderOf(conv, m) || "LinkedIn member";
          if (m.recalled) { list.append(h("li", { class: "msg msg-system", text: who + " deleted a message" })); continue; }
          const ed = m.fromMe && editing && editing.msg === m.urn ? editing : null;
          const can = ed ? null : canEdit.get(m.urn);
          list.append(h("li", { class: "msg" + (m.fromMe ? " msg-me" : "") + (ed ? " is-editing" : "") },
            h("div", { class: "msg-meta" }, h("span", { class: "msg-who", text: who }),
              h("span", { class: "msg-meta-end" },
                can ? h("button", { class: "msg-edit-btn", type: "button", "data-urn": m.urn, "aria-label": "Edit your message from " + clock(m.at), title: "LinkedIn allows edits until " + clock(can.until), onclick: () => startEdit(conv.urn, m.urn) }, "Edit") : null,
                h("time", { title: fullTime(m.at), text: clock(m.at) + (m.edited ? " (edited)" : "") }))),
            m.subject ? h("div", { class: "msg-subject", text: m.subject }) : null,
            ed ? ed.form : highlightInto(h("div", { class: "msg-body" }), m.text || (m.attachments && !attachmentsOf(m).length ? "Attachment. Open the conversation in LinkedIn to see it." : ""), terms),
            attachmentList(conv, m)));
        }
        el.append(list);
        if (msgs.length >= 20) el.append(h("p", { class: "d-note", text: "Showing the latest " + msgs.length + " messages. Open the conversation in LinkedIn for older ones." }));
      } else if (st.loading) {
        el.append(h("p", { class: "d-note", text: "Loading messages from LinkedIn." }));
      } else if (conv.last) {
        el.append(h("p", { class: "d-note", text: "Only the latest message is downloaded." }));
      }
    });
    // New messages appear at the end: bring them into view, as a chat does.
    if (before !== base && msgs && msgs.length) d.scroll.scrollTop = d.scroll.scrollHeight;
    d.thread.__base = base;
    if (typing && editing.input.isConnected && document.activeElement !== editing.input) {
      editing.input.focus({ preventScroll: true });
      editing.input.setSelectionRange(typing[0], typing[1]);
    }
    // When an Edit button's 60 minutes are up, it goes.
    clearTimeout(S.editTimer);
    const next = Math.min(...Array.from(canEdit.values(), (e) => e.until));
    if (isFinite(next)) S.editTimer = setTimeout(() => { if (els.d && els.d.urn === conv.urn) renderDetail(); }, Math.max(0, next - Date.now()) + 50);
    updateEdit();
    updateComposer();
  }

  const clock = (t) => new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

  // ---------- editing a message you sent ----------

  const findMessage = (convUrn, msgUrn) => {
    const thread = D.threads[convUrn];
    return (thread && Array.isArray(thread.messages) && thread.messages.find((m) => m.urn === msgUrn)) || null;
  };

  // ---------- opening and saving the files a message carries ----------

  // A message's attachments as the thread shows them: what LinkedIn sent about each one, or, for
  // a message stored by an earlier version or sent from here, only the names of its files (legacy: the
  // messages are downloaded again before one of those is opened).
  function attachmentsOf(m) {
    if (!m) return [];
    if (Array.isArray(m.media) && m.media.length) return m.media;
    return (Array.isArray(m.files) ? m.files : []).map((name) => ({ kind: "file", name, size: 0, type: "", url: null, legacy: true }));
  }

  // Can this attachment be shown in a tab, as far as is known before fetching it? Pictures, GIFs
  // and voice messages can; videos unless LinkedIn says they are a kind Firefox can't play.
  function canView(a) {
    if (a.kind === "file") return L.viewable(a.type, a.name);
    if (a.kind === "video") return !a.type || L.viewable(a.type);
    return true;
  }

  // The attachment at `index` of a message. After the messages are downloaded again, `prev` says
  // which one is wanted: the one of the same kind and name (a legacy entry counts files only).
  function attachmentAt(convUrn, msgUrn, index, prev) {
    const list = attachmentsOf(findMessage(convUrn, msgUrn));
    if (!prev) return list[index] || null;
    const same = (a) => !!a && a.kind === prev.kind && (a.name || "") === (prev.name || "");
    if (same(list[index])) return list[index];
    if (prev.legacy) { const files = list.filter((a) => a.kind === "file"); if (same(files[index])) return files[index]; }
    return list.find(same) || null;
  }

  // The attachments under a message, each with Open (when Firefox can show it) and Download.
  function attachmentList(conv, m) {
    const list = attachmentsOf(m);
    if (!list.length) return null;
    return h("ul", { class: "msg-files", "aria-label": list.length === 1 ? "Attachment" : list.length + " attachments" }, list.map((a, i) => {
      const label = L.mediaLabel(a);
      const job = S.fileJobs.get(m.urn + "#" + i);
      const wait = job ? "Getting " + label + " from LinkedIn" : null;
      return h("li", { class: "msg-file" },
        icon("attach"),
        h("span", { class: "msg-file-name", text: label, title: label }),
        a.size ? h("span", { class: "msg-file-size", text: L.formatBytes(a.size) }) : null,
        h("span", { class: "msg-file-actions" },
          canView(a) ? h("button", { class: "msg-file-btn", type: "button", disabled: job ? true : null, "aria-label": "Open " + label, title: wait || "Open in a new tab", onclick: () => getAttachment(conv.urn, m.urn, i, "open") }, icon("external"), h("span", { text: job === "open" ? "Opening" : "Open" })) : null,
          h("button", { class: "msg-file-btn", type: "button", disabled: job ? true : null, "aria-label": "Download " + label, title: wait || "Save to your downloads", onclick: () => getAttachment(conv.urn, m.urn, i, "save") }, icon("download"), h("span", { text: job === "save" ? "Downloading" : "Download" }))));
    }));
  }

  // Downloads a conversation's messages again, for new links to its files. Throws its problem.
  async function reloadThread(urn) {
    await loadThread(urn, { throws: true });
    const st = S.threadState[urn];
    if (st && st.error) throw new L.LinkedInError("reload-failed", st.error);
  }

  // Opens an attachment in a new tab (how "open") or saves it to Firefox's downloads (how
  // "save"). The links LinkedIn sends with messages stop working after a while: when LinkedIn
  // turns one down, the messages are downloaded again, which brings new links, and the file is
  // fetched once more. Files the LinkedIn tab can't fetch open in a tab of their own instead.
  async function getAttachment(convUrn, msgUrn, index, how) {
    const key = msgUrn + "#" + index;
    if (S.fileJobs.has(key)) return;
    let a = attachmentAt(convUrn, msgUrn, index, null);
    const what = a ? L.mediaLabel(a) : "the attachment";
    S.fileJobs.set(key, how);
    S.fileRev++;
    renderDetail();
    try {
      if (!a) throw new L.LinkedInError("gone", "This message is no longer here. Reload the messages, then try again.");
      await ensureReady();
      let fresh = false;
      const renew = async () => {
        fresh = true;
        await reloadThread(convUrn);
        a = attachmentAt(convUrn, msgUrn, index, a);
        if (!a) throw new L.LinkedInError("gone", "This message is no longer among the latest messages here. Open the conversation in LinkedIn to get it.");
        if (!a.url) throw new L.LinkedInError("no-link", "LinkedIn sent no link for it. Open the conversation in LinkedIn to get it.");
      };
      if (a.legacy || !a.url || (a.expires && a.expires < Date.now() + 60000)) await renew();
      let got;
      try {
        got = await client.getMedia(a.url);
      } catch (e) {
        if (e.code !== "link-expired" || fresh) throw e;
        await renew();
        got = await client.getMedia(a.url);
      }
      const type = got.type && got.type !== "application/octet-stream" ? got.type : L.cleanType(a.type) || L.typeFromName(a.name);
      const sent = findMessage(convUrn, msgUrn);
      const name = L.mediaFileName(a, type, sent ? sent.at : 0);
      const show = L.viewable(type) ? type : L.viewable("", name) ? L.typeFromName(name) : "";
      if (how === "open" && show) {
        await env.openFile(new File([got.data], name, { type: show === "text/plain" ? "text/plain;charset=utf-8" : show }));
      } else {
        env.saveFile(new File([got.data], name, { type: "application/octet-stream" }));
        if (how === "open") showNotice("Firefox can't show " + name + " in a tab, so it was saved to your downloads.");
      }
    } catch (e) {
      if (e.code === "fetch-here-failed" && a && a.url) { env.openUrl(a.url); return; }
      showError(withDone(e, "Could not " + (how === "open" ? "open " : "download ") + what + ". "));
    } finally {
      S.fileJobs.delete(key);
      S.fileRev++;
      renderDetail();
    }
  }

  // Puts an edit box in place of one of your messages, as LinkedIn's Edit does. LinkedIn lets you
  // change the text, for 60 minutes after sending. One message is edited at a time; its box is
  // kept while you look at other conversations.
  function startEdit(convUrn, msgUrn) {
    if (S.edit && S.edit.saving) return;
    const conv = D.conversations[convUrn];
    const m = findMessage(convUrn, msgUrn);
    if (!conv || !m || !L.editable(m, conv).ok) { refresh({ keepFocus: true }); return; }
    const e = { conv: convUrn, msg: msgUrn, saving: false, error: "" };
    e.input = h("textarea", { class: "composer-input msg-edit-input", rows: "3", "aria-label": "Edit message" });
    e.input.value = m.text;
    // Macros work here as in the reply box, filled in for this conversation.
    e.ed = macroEditor(e.input, { id: "mx-edit", sample: () => replySample(convUrn), enabled: () => !e.saving, hideEmpty: true });
    e.preview = buildPreview("mx-edit-preview");
    e.status = h("p", { class: "composer-status", role: "status" });
    e.count = h("span", { class: "composer-count" });
    e.cancel = h("button", { class: "btn btn-quiet msg-edit-cancel", type: "button", title: "Cancel (Esc)", onclick: () => cancelEdit() }, "Cancel");
    e.save = h("button", { class: "btn btn-primary msg-edit-save", type: "button", title: "Save (Ctrl+Enter)", onclick: () => saveEdit() }, "Save");
    e.form = h("div", { class: "msg-edit" }, e.ed.field, e.ed.diag, e.preview.root, h("div", { class: "composer-row" }, e.status, e.count, e.cancel, e.save));
    e.input.addEventListener("input", () => { if (!e.saving) e.error = ""; updateEdit(); });
    e.input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); saveEdit(); return; }
      // Esc closes the macro suggestions first.
      if (ev.key === "Escape" && !e.ed.suggesting()) { ev.preventDefault(); cancelEdit(); }
    });
    S.edit = e;
    renderDetail();
    e.input.focus({ preventScroll: true });
    e.input.setSelectionRange(e.input.value.length, e.input.value.length);
    e.form.scrollIntoView({ block: "nearest" });
  }

  function cancelEdit() {
    const e = S.edit;
    if (!e || e.saving) return;
    const had = e.form.contains(document.activeElement);
    S.edit = null;
    refresh({ keepFocus: true });
    if (had) focusEditButton(e.msg);
  }

  // After editing, the keyboard goes back to the message's Edit button.
  function focusEditButton(msgUrn) {
    const b = els.d && Array.from(els.d.thread.querySelectorAll(".msg-edit-btn")).find((x) => x.dataset.urn === msgUrn);
    if (b) b.focus({ preventScroll: true });
  }

  // What the edit box would save: the text with its macros filled in, and why it can't be saved.
  function editCheck(e) {
    const conv = D.conversations[e.conv];
    const m = findMessage(e.conv, e.msg);
    const raw = e.input.value.trim();
    const mx = replyMacros(e.conv, raw);
    const text = mx.text.trim();
    const allowed = conv && m ? L.editable(m, conv) : { ok: false, reason: "This message is no longer here. Reload the messages.", until: 0 };
    const over = text.length > L.MAX_MESSAGE_LENGTH;
    let problem = mx.problem.replace(/ send this\.$/, " save this.");
    if (!problem && !allowed.ok) problem = allowed.reason;
    if (!problem && over) problem = "Shorten the message to save it.";
    if (!problem && !text) problem = raw ? "With the macros filled in, the message is empty." : "The message can't be empty. To remove it, delete it in LinkedIn.";
    return { conv, m, text, raw, mx, allowed, over, problem, unchanged: !!m && text === (m.text || "").trim() };
  }

  function updateEdit() {
    const e = S.edit;
    if (!e || !e.input.isConnected) return;
    const k = editCheck(e);
    e.input.readOnly = e.saving; // read-only, not disabled: a disabled box would lose the cursor
    e.ed.refresh();
    renderPreview(e.preview, replyPreview(e.conv, e.input.value));
    e.save.disabled = e.saving || !!k.problem || k.unchanged;
    e.save.textContent = e.saving ? "Saving" : "Save";
    e.cancel.disabled = e.saving;
    e.count.textContent = k.text.length > L.MAX_MESSAGE_LENGTH - 500 ? k.text.length.toLocaleString() + " / " + L.MAX_MESSAGE_LENGTH.toLocaleString() : "";
    e.count.classList.toggle("is-over", k.over);
    const error = e.error || (e.saving ? "" : k.problem);
    const note = e.saving ? "Saving the edit" : k.mx.note || "LinkedIn allows edits until " + clock(k.allowed.until) + ".";
    e.status.textContent = error || note;
    e.status.className = "composer-status" + (error ? " is-error" : "");
  }

  async function saveEdit() {
    const e = S.edit;
    if (!e || e.saving) return;
    const k = editCheck(e);
    if (k.problem || k.unchanged) { updateEdit(); return; }
    // The flag is set before anything else happens, so a double click cannot save twice.
    e.saving = true;
    e.error = "";
    updateEdit();
    try {
      // Checks which account LinkedIn is signed in to, so the edit never goes to another one.
      await ensureReady({ verify: true });
      await client.editMessage(k.m.urn, k.text);
      applyEdit(e.conv, e.msg, k.text);
      if (S.edit === e) S.edit = null;
    } catch (err) {
      e.error = err.message || String(err);
      if (["rate-limited", "signed-out", "no-tab", "account-changed"].includes(err.code)) showError(err);
    } finally {
      e.saving = false;
      const had = e.form.contains(document.activeElement);
      refresh({ keepFocus: true });
      if (had && S.edit !== e) focusEditButton(e.msg);
    }
  }

  // Shows an edit LinkedIn accepted in the stored copy of the conversation.
  function applyEdit(convUrn, msgUrn, text) {
    const m = findMessage(convUrn, msgUrn);
    if (m) { m.text = text; m.edited = true; store.save("threads", 800); }
    const conv = D.conversations[convUrn];
    if (conv && conv.last && conv.last.urn === msgUrn) { conv.last.text = text; conv.last.edited = true; store.save("conversations", 500); }
    S.editRev++;
    invalidate(convUrn);
  }

  function openConversation(urn) {
    const conv = D.conversations[urn];
    S.active = urn;
    S.seen = conv ? { urn, at: conv.lastActivityAt } : null;
    // Opening a conversation reads it, here and on LinkedIn.
    if (conv && isUnread(conv)) markRead(urn);
    refresh({ keepFocus: true });
    const thread = D.threads[urn];
    if (conv && (!thread || thread.fetchedAt < conv.lastActivityAt)) loadThread(urn);
  }

  // ---------- marking conversations read ----------

  // Marks a conversation read here and on LinkedIn, the way opening it on the LinkedIn website
  // does (nobody is sent a "Seen" receipt). It shows as read at once. If LinkedIn does not mark it,
  // it shows as unread again and the problem is shown, unless the page did this by itself
  // (opts.auto). When LinkedIn's answer is lost, it stays read: the next sync or look shows.
  async function markRead(urn, opts) {
    const c = D.conversations[urn];
    if (!c || !isUnread(c) || S.reading.has(urn)) return;
    const was = { unread: c.unread, read: c.read };
    const stamp = Date.now();
    if (S.active === urn && !(S.pin && S.pin.urn === urn)) S.pin = { urn, unread: c.unread, read: c.read };
    c.unread = 0;
    c.read = true;
    c.readHere = stamp; // LinkedIn's lists can lag behind: see LIVE.keepRead
    S.reading.add(urn);
    store.save("conversations", 500);
    // A problem shown earlier with marking this conversation read is over once it goes through.
    const over = () => { if (S.error && S.error.readUrn === urn) hideError(); };
    try {
      await ensureReady();
      await client.markRead([urn]);
      over();
    } catch (e) {
      if (e.code === "unconfirmed") { over(); return; }
      const now = D.conversations[urn];
      // Unless a sync or look has since brought LinkedIn's own copy, which tells the truth.
      if (now && now.readHere === stamp) {
        now.unread = was.unread;
        now.read = was.read;
        delete now.readHere;
        store.save("conversations", 500);
      }
      if (!(opts && opts.auto)) {
        const own = ["refused", "not-found", "rejected"].includes(e.code);
        const err = own ? e : withDone(e, "The conversation with " + convName(urn) + " is still unread on LinkedIn. ");
        err.readUrn = urn;
        showError(err);
      }
    } finally {
      S.reading.delete(urn);
      refresh({ keepFocus: true });
    }
  }

  // The open conversation is read while you look at it: a message that arrives in it while this
  // page is in front is marked read, and one that arrived while it was not is marked read when you
  // come back. Marking it unread on LinkedIn sticks until something new arrives.
  function readOpen() {
    if (!S.active || document.hidden || !document.hasFocus()) return;
    const c = D.conversations[S.active];
    if (!c || !isUnread(c) || (S.seen && S.seen.urn === c.urn && c.lastActivityAt <= S.seen.at)) return;
    S.seen = { urn: c.urn, at: c.lastActivityAt };
    markRead(c.urn, { auto: true });
  }

  // Downloads a conversation's messages. While a download of it is under way, waits for that one.
  // opts.quiet: part of a bulk download (no "Loading" shown, saved less often, throws problems);
  // opts.throws: throws problems too.
  function loadThread(urn, opts) {
    const st = (S.threadState[urn] = S.threadState[urn] || {});
    if (st.loading) return st.running ? st.running.catch(() => {}) : Promise.resolve();
    st.running = runLoadThread(urn, st, opts);
    return st.running;
  }

  async function runLoadThread(urn, st, opts) {
    st.loading = true;
    st.error = null;
    if (!opts || !opts.quiet) renderDetail();
    try {
      await ensureReady();
      const messages = await client.getMessages(urn);
      D.threads[urn] = { messages, fetchedAt: Date.now() };
      invalidate(urn);
      // During a bulk download the whole set is written every 20 seconds, not after every thread.
      store.save("threads", opts && opts.quiet ? 20000 : 800);
    } catch (e) {
      st.error = e.message || String(e);
      if (["rate-limited", "signed-out", "api-changed", "no-tab", "account-changed"].includes(e.code)) showError(e);
      if (opts && (opts.quiet || opts.throws)) throw e;
    } finally {
      st.loading = false;
      if (!opts || !opts.quiet || S.active === urn) refresh({ keepFocus: true });
    }
  }

  // ---------- attaching files ----------

  const hasFiles = (ev) => !!(ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes("Files"));

  // A paperclip button with a file picker, and the list of attached files. Attached files are
  // kept in memory only: they are not saved with drafts, and are gone when this tab closes.
  // Several files can be picked at once, or one after another, up to L.MAX_ATTACHMENTS.
  // o: { get() -> files, set(files), changed(note), busy() -> true while sending }
  function attachPicker(o) {
    const many = L.MAX_ATTACHMENTS > 1;
    const input = h("input", { class: "file-input", type: "file", accept: ACCEPT, multiple: many || null, tabindex: "-1", "aria-hidden": "true" });
    input.hidden = true;
    const title = many
      ? "Attach up to " + L.MAX_ATTACHMENTS + " files, each up to " + L.formatBytes(L.MAX_FILE_BYTES) + ": " + L.FILE_KINDS
      : "Attach a file up to " + L.formatBytes(L.MAX_FILE_BYTES) + ": " + L.FILE_KINDS;
    const btn = h("button", { class: "btn btn-quiet attach-btn", type: "button", title }, icon("attach"), h("span", { text: many ? "Attach files" : "Attach file" }));
    const list = h("ul", { class: "files", "aria-label": "Attached files", hidden: true });
    btn.addEventListener("click", () => { if (!o.busy() && !full()) input.click(); });
    input.addEventListener("change", () => { const picked = Array.from(input.files || []); input.value = ""; add(picked); });
    const full = () => many && o.get().length >= L.MAX_ATTACHMENTS;
    const same = (a, b) => a === b || (a.name === b.name && a.size === b.size && a.lastModified === b.lastModified);
    function add(picked) {
      if (o.busy() || !picked.length) return;
      let files = o.get().slice();
      const refused = [];
      const twice = [];
      const over = [];
      for (const f of picked) {
        const chk = L.checkFile(f);
        if (!chk.ok) { refused.push(chk); continue; }
        // With room for one file, a new one takes the place of the one attached before.
        if (!many) { files = [f]; continue; }
        if (files.some((x) => same(x, f))) twice.push(f.name);
        else if (files.length < L.MAX_ATTACHMENTS) files.push(f);
        else over.push(f.name);
      }
      const notes = refusedNotes(refused);
      if (twice.length) notes.push(fileNames(twice) + (twice.length === 1 ? " is" : " are") + " already attached.");
      if (over.length) notes.push("A message can carry up to " + L.MAX_ATTACHMENTS + " files, so " + (over.length === 1 ? over[0] + " was" : fileNames(over) + " were") + " not attached.");
      if (!many && picked.length - refused.length > 1) notes.push("A message can carry one file, so only " + files[0].name + " is attached.");
      o.set(files);
      o.changed(notes.join(" "));
    }
    // What was wrong with the files that were turned away: one file gets its own reason; several
    // with the same problem share one sentence, so the note stays short however many were picked.
    function refusedNotes(refused) {
      const out = [];
      groupBy(refused, (c) => c.problem).forEach((cs) => {
        if (cs.length === 1) { out.push(cs[0].reason); return; }
        const names = fileNames(cs.map((c) => c.name || "(no name)"));
        const n = cs.length + " files";
        const p = cs[0].problem;
        out.push(p === "kind" ? n + " are kinds LinkedIn does not take in messages: " + names + ". It takes " + L.FILE_KINDS + "."
          : p === "size" ? n + " are over " + L.formatBytes(L.MAX_FILE_BYTES) + ", the most LinkedIn takes: " + names + "."
          : p === "empty" ? n + " are empty: " + names + "."
          : p === "long-name" ? n + " have names too long for LinkedIn: " + names + ". Rename them to under 255 characters."
          : n + " have no usable name.");
      });
      return out;
    }
    function render() {
      const files = o.get();
      const busy = o.busy();
      paint(list, files.map((f) => f.name + "\u0002" + f.size).join("\u0001") + (busy ? "\u0001busy" : ""), (el) => files.forEach((f) => el.append(h("li", { class: "file" },
        icon("attach"),
        h("span", { class: "file-name", text: f.name, title: f.name }),
        h("span", { class: "file-size", text: L.formatBytes(f.size) }),
        busy ? null : h("button", { class: "chip-x", type: "button", "aria-label": "Remove " + f.name, onclick: () => { o.set(o.get().filter((x) => x !== f)); o.changed(""); } }, icon("close"))))));
      list.hidden = !files.length;
      // Full or busy: the button is off, and its tooltip says why.
      btn.disabled = busy || full();
      btn.title = busy ? "Wait for the message to be sent" : full() ? "A message can carry up to " + L.MAX_ATTACHMENTS + " files. Remove one to attach another." : title;
      btn.lastChild.textContent = !many ? (files.length ? "Replace file" : "Attach file") : "Attach files";
    }
    // Files dropped on `zone`, or pasted into `box`, are attached too.
    function dropZone(zone, box) {
      zone.addEventListener("dragover", (ev) => { if (hasFiles(ev) && !o.busy()) { ev.preventDefault(); zone.classList.add("is-drop"); } });
      zone.addEventListener("dragleave", (ev) => { if (!ev.relatedTarget || !zone.contains(ev.relatedTarget)) zone.classList.remove("is-drop"); });
      zone.addEventListener("drop", (ev) => {
        zone.classList.remove("is-drop");
        if (!hasFiles(ev)) return;
        ev.preventDefault();
        add(Array.from(ev.dataTransfer.files || []));
      });
      if (box) box.addEventListener("paste", (ev) => {
        const files = Array.from((ev.clipboardData && ev.clipboardData.files) || []);
        if (!files.length || (ev.clipboardData.getData("text") || "").trim()) return;
        ev.preventDefault();
        add(files);
      });
    }
    return { btn, input, list, add, render, dropZone };
  }

  // ---------- writing and sending one message ----------

  function buildComposer(urn) {
    const c = {};
    c.input = h("textarea", { class: "composer-input", rows: "3", placeholder: "Write a message", "aria-label": "Message" });
    c.input.value = D.drafts[urn] || "";
    // The box grows with its text (macroEditor's fit), and its grip sets where it rests (see
    // replyGrip). It may only take room the messages above can give up: they keep their
    // min-height, and nothing in the pane, the Send button least of all, is pushed out of view.
    const scroller = () => (els.d && els.d.urn === urn ? els.d.scroll : null);
    c.size = {
      rest: 0,
      scroller,
      pinned: () => { const s = scroller(); return !!s && (els.d.atEnd || atEnd(s)); },
      room: () => {
        const s = scroller();
        if (!s) return Infinity;
        const pane = s.parentElement;
        return s.offsetHeight - (parseFloat(getComputedStyle(s).minHeight) || 0) - Math.max(0, pane.scrollHeight - pane.clientHeight);
      },
    };
    // Macros work here as in the new message dialog, filled in for this conversation.
    c.mx = macroEditor(c.input, { id: "mx-reply", sample: () => replySample(urn), enabled: () => !(S.sendState[urn] && S.sendState[urn].sending), hideEmpty: true, grow: c.size });
    c.count = h("span", { class: "composer-count" });
    c.status = h("p", { class: "composer-status", role: "status" });
    c.btn = h("button", { class: "btn btn-primary", type: "button", title: "Send (Ctrl+Enter)" }, icon("send"), h("span", { text: "Send" }));
    c.blocked = h("p", { class: "composer-blocked", hidden: true });
    c.picker = attachPicker({
      get: () => S.files[urn] || [],
      set: (files) => {
        if (files.length) S.files[urn] = files; else delete S.files[urn];
        const st = S.sendState[urn];
        if (st && !st.sending) { st.error = ""; st.note = ""; }
      },
      changed: (note) => {
        if (note) (S.sendState[urn] = S.sendState[urn] || {}).error = note;
        updateComposer();
      },
      busy: () => !!(S.sendState[urn] && S.sendState[urn].sending),
    });
    c.preview = buildPreview("mx-reply-preview");
    c.mx.field.append(replyGrip(c.input, c.size));
    c.form = h("div", { class: "composer-form" }, c.mx.field, c.mx.diag, c.preview.root, c.picker.list, c.picker.input, h("div", { class: "composer-row" }, c.picker.btn, c.status, c.count, c.btn));
    c.picker.dropZone(c.form, c.input);
    c.root = h("footer", { class: "composer" }, c.blocked, c.form);
    c.input.addEventListener("input", () => {
      if (c.input.value) D.drafts[urn] = c.input.value; else delete D.drafts[urn];
      store.save("drafts", 600);
      const st = S.sendState[urn];
      if (st && !st.sending) { st.error = ""; st.note = ""; }
      updateComposer();
    });
    c.input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); sendFromComposer(urn); }
    });
    c.btn.addEventListener("click", () => sendFromComposer(urn));
    return c;
  }

  const atEnd = (s) => s.scrollTop + s.clientHeight >= s.scrollHeight - 4;

  // The reply box sits at the foot of the conversation, so it can only grow upward. It grows with
  // its text by itself (macroEditor's fit), and can also be sized from a grip at its top right
  // corner: drag up for a taller box, down for a shorter one, within the box's min-height and its
  // max-height or the room there is (size.room). Where the grip leaves it is where it rests: the
  // text can still grow it from there, and it shrinks back to there. If the newest message was in
  // view, it stays in view just above the box. Like the browser's own grip, which app.css turns
  // off for this box, it is for the mouse (or a finger) only.
  function replyGrip(input, size) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 9 9");
    for (const [x1, y1, x2, y2] of [[1, 1, 8, 8], [5, 1, 8, 4]]) {
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("x1", x1); line.setAttribute("y1", y1); line.setAttribute("x2", x2); line.setAttribute("y2", y2);
      svg.appendChild(line);
    }
    const grip = h("div", { class: "reply-grip", "aria-hidden": "true" }, svg);
    grip.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault(); // no text selection, and the cursor stays where it was
      const cs = getComputedStyle(input);
      const min = parseFloat(cs.minHeight) || 0;
      const y0 = ev.clientY, h0 = input.offsetHeight;
      const max = Math.max(min, Math.min(parseFloat(cs.maxHeight) || Infinity, h0 + size.room())); // "none" is no limit
      const s = size.scroller();
      const pinned = size.pinned();
      const move = (e) => {
        size.rest = size.want = Math.round(Math.min(max, Math.max(min, h0 + y0 - e.clientY)));
        input.style.height = size.rest + "px";
        if (pinned) s.scrollTop = s.scrollHeight;
      };
      const end = () => {
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", end);
        grip.removeEventListener("pointercancel", end);
        grip.classList.remove("is-dragging");
        document.documentElement.classList.remove("is-resizing");
      };
      grip.setPointerCapture(ev.pointerId);
      grip.classList.add("is-dragging");
      document.documentElement.classList.add("is-resizing");
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", end);
      grip.addEventListener("pointercancel", end);
    });
    return grip;
  }

  function updateComposer() {
    const d = els.d;
    if (!d) return;
    const c = d.composer;
    const conv = D.conversations[d.urn];
    const ok = SEND.eligibility(conv);
    c.blocked.hidden = ok.ok;
    c.form.hidden = !ok.ok;
    if (!ok.ok) { c.blocked.textContent = ok.reason + " Use Open in LinkedIn to reply."; return; }
    const st = S.sendState[d.urn] || {};
    const raw = c.input.value.trim();
    // With macros, the length that counts is the reply's once they are filled in.
    const mx = replyMacros(d.urn, raw);
    const len = mx.text.trim().length;
    const files = S.files[d.urn] || [];
    const over = len > L.MAX_MESSAGE_LENGTH;
    const emptied = !!raw && !len && !files.length && !mx.problem;
    c.input.readOnly = !!st.sending; // read-only, not disabled: a disabled box would lose the cursor
    c.mx.refresh();
    renderPreview(c.preview, replyPreview(d.urn, c.input.value));
    c.picker.render();
    c.btn.disabled = (!len && !files.length) || over || !!mx.problem || !!st.sending;
    c.btn.lastChild.textContent = st.sending ? "Sending" : "Send";
    c.count.textContent = len > L.MAX_MESSAGE_LENGTH - 500 ? len.toLocaleString() + " / " + L.MAX_MESSAGE_LENGTH.toLocaleString() : "";
    c.count.classList.toggle("is-over", over);
    const problem = mx.problem || (emptied ? "With the macros filled in, the message is empty." : "");
    const text = st.error || (over ? "Shorten the message to send it." : problem || st.note || mx.note);
    c.status.textContent = text;
    c.status.className = "composer-status" + (st.error || over || problem ? " is-error" : "");
  }

  async function sendFromComposer(urn) {
    const d = els.d;
    if (!d || d.urn !== urn) return;
    const st = (S.sendState[urn] = S.sendState[urn] || {});
    // Macros are filled in for this conversation; the draft keeps them as typed.
    const mx = replyMacros(urn, d.composer.input.value.trim());
    const text = mx.text.trim();
    const files = (S.files[urn] || []).slice();
    // The flag is set before anything else happens, so a double click cannot send twice.
    if (st.sending || mx.problem || (!text && !files.length) || text.length > L.MAX_MESSAGE_LENGTH) return;
    st.sending = true;
    st.error = "";
    st.note = "";
    updateComposer();
    try {
      // Checks which account LinkedIn is signed in to, so a reply never goes out from another one.
      await ensureReady({ verify: true });
      // With several files, the line beside Send says which one is going up.
      const onUpload = (i, n) => { if (n > 1) { st.note = "Uploading file " + (i + 1) + " of " + n; updateComposer(); } };
      const sent = await client.sendMessage(urn, text, files.length ? { files, onUpload } : undefined);
      recordSent(urn, sent);
      delete D.drafts[urn];
      delete S.files[urn];
      store.save("drafts");
      if (els.d && els.d.urn === urn) els.d.composer.input.value = "";
      st.note = "Sent " + new Date(sent.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    } catch (e) {
      st.note = "";
      st.error = e.message || String(e);
      if (["rate-limited", "signed-out", "no-tab", "account-changed"].includes(e.code)) showError(e);
    } finally {
      st.sending = false;
      refresh({ keepFocus: true });
    }
  }

  // Shows a message that LinkedIn accepted in the local copy of the conversation. `person` is
  // given when the conversation may not be stored here yet (started from a profile link);
  // `inmail` when that conversation was started with InMail; `people` when it is a new group.
  function recordSent(urn, sent, person, inmail, people) {
    const at = sent.at || Date.now();
    const files = Array.isArray(sent.files) ? sent.files.slice() : [];
    const m = { urn: sent.urn || "", at, text: sent.text, subject: sent.subject || "", system: false, fromMe: true, senderUrn: D.me ? D.me.urn : "", senderName: D.me ? fullName(D.me) : "", attachments: files.length, attached: files.length };
    if (files.length) m.files = files;
    let conv = urn ? D.conversations[urn] : null;
    const members = people && people.length ? people : person ? [person] : null;
    if (!conv && urn && members) {
      const id = (urn.match(/,([^,()]+)\)$/) || [])[1];
      conv = D.conversations[urn] = {
        urn, url: id ? L.safeUrl("https://www.linkedin.com/messaging/thread/" + encodeURIComponent(id) + "/", ["linkedin.com"]) : null,
        title: "", group: members.length > 1, participants: members, categories: inmail ? ["INBOX", "PRIMARY_INBOX", "INMAIL"] : ["INBOX", "PRIMARY_INBOX"], folder: "focused", inmail: !!inmail,
        unread: 0, read: true, lastActivityAt: at, createdAt: at, last: m, local: Date.now(),
      };
    }
    if (conv) {
      conv.last = m;
      conv.lastActivityAt = Math.max(conv.lastActivityAt || 0, at);
      store.save("conversations", 500);
    }
    const thread = urn ? D.threads[urn] : null;
    if (thread && Array.isArray(thread.messages)) {
      thread.messages.push(m);
      thread.fetchedAt = Math.max(Date.now(), at);
      store.save("threads", 800);
    }
    D.sendLog.push({ at: Date.now(), urn: urn || (person && person.urn) || "" });
    if (D.sendLog.length > SEND_LOG_MAX) D.sendLog.splice(0, D.sendLog.length - SEND_LOG_MAX);
    store.save("sendLog");
    if (urn) invalidate(urn);
  }

  const sentLastDay = () => D.sendLog.filter((x) => x && x.at > Date.now() - 86400000).length;

  // ---------- one message to several conversations ----------

  function buildSendDialog() {
    const dlg = h("dialog", { class: "send-dlg", "aria-labelledby": "send-title" });
    els.sd = {
      title: h("h2", { id: "send-title" }),
      close: h("button", { class: "btn btn-quiet", type: "button", "aria-label": "Close", onclick: () => closeSendDialog() }, icon("close")),
      compose: h("div", { class: "dlg-part" }),
      rcpts: h("ul", { class: "rcpts", "aria-label": "Who will get this message" }),
      add: h("input", { class: "add-input", type: "text", autocomplete: "off", spellcheck: "false", "aria-label": "Add people", "aria-controls": "add-options", placeholder: "Add a name, or paste LinkedIn profile links" }),
      addList: h("ul", { class: "add-options", id: "add-options", role: "listbox", hidden: true }),
      addNote: h("p", { class: "dlg-note add-note", role: "status" }),
      reqNote: h("p", { class: "dlg-note req-note", role: "note" }),
      inNote: h("p", { class: "dlg-note in-note", role: "note" }),
      credits: h("p", { class: "dlg-warn credit-warn", role: "alert" }),
      subjectHead: h("h3", { text: "Subject" }),
      subject: h("textarea", { class: "subject-input", rows: "1", autocomplete: "off", maxlength: String(L.MAX_SUBJECT_LENGTH), "aria-label": "InMail subject", placeholder: "Subject (optional)" }),
      mode: h("fieldset", { class: "send-mode" }, h("legend", { text: "Send as" })),
      groupWarn: h("div", { class: "group-warn", role: "alert" }),
      fileNote: h("p", { class: "dlg-warn file-note", role: "alert" }),
      sentFiles: h("p", { class: "send-files" }),
      leftOut: h("div", { class: "dlg-note left-out" }),
      over: h("p", { class: "dlg-warn", role: "alert" }),
      text: h("textarea", { class: "composer-input dlg-text", rows: "7", "aria-label": "Message", placeholder: "Write your message" }),
      mxWarn: h("div", { class: "dlg-warn mx-warn", role: "alert", hidden: true }),
      preview: buildPreview("mx-preview"),
      howNote: h("p", { class: "dlg-note" }),
      count: h("span", { class: "composer-count" }),
      progress: h("div", { class: "dlg-part", hidden: true }),
      list: h("ol", { class: "send-list" }),
      sentSubject: h("p", { class: "send-subject" }),
      quote: h("blockquote", { class: "send-quote" }),
      summary: h("p", { class: "dlg-summary", role: "status" }),
      error: h("p", { class: "dlg-warn", role: "alert" }),
      log: h("span", { class: "dlg-log" }),
      cancel: h("button", { class: "btn btn-cancel", type: "button" }),
      go: h("button", { class: "btn btn-primary btn-go", type: "button" }, icon("send"), h("span", {})),
      // While messages go out: close the dialog and let them carry on (see "background tasks").
      bg: h("button", { class: "btn btn-primary btn-bg", type: "button", hidden: true, title: "Keep sending while you do other things. Find it again under Tasks." }, "Move to background"),
    };
    const sd = els.sd;
    // Separate messages, or one new group conversation with everyone.
    sd.modeInputs = {};
    for (const [value, label, detail] of [
      ["separate", "Separate messages", "Each person gets the message in their own conversation."],
      ["group", "One group conversation", "Everyone gets it in one new conversation and sees who else is in it."],
    ]) {
      const input = h("input", { type: "radio", name: "send-mode", value });
      input.addEventListener("change", () => { if (S.batch && input.checked) { S.batch.mode = value; renderSendDialog(); } });
      sd.modeInputs[value] = input;
      sd.mode.append(h("label", { class: "mode-option" }, input, h("span", { class: "mode-text" }, h("span", { class: "mode-label", text: label }), h("span", { class: "mode-detail", text: detail }))));
    }
    sd.picker = attachPicker({
      get: () => (S.batch ? S.batch.files : []),
      set: (files) => { if (S.batch) S.batch.files = files; },
      changed: (note) => { if (S.batch) { S.batch.fileNote = note; renderSendDialog(); } },
      busy: () => !S.batch || S.batch.phase !== "compose",
    });
    // Macros in the message and in the InMail subject. They share the line under the message box.
    const composing = () => !!(S.batch && S.batch.phase === "compose");
    sd.mx = macroEditor(sd.text, { id: "mx", sample: (p) => macroSample(S.batch, p), enabled: composing, hint: (ctx) => macroHint(S.batch, ctx) });
    sd.subjectMx = macroEditor(sd.subject, {
      id: "mx-subject", line: true, diag: sd.mx.diag, home: sd.mx, prefix: "Subject: ",
      sample: (p) => subjectSample(S.batch, p), enabled: composing,
    });
    sd.compose.append(
      h("h3", { text: "To" }), sd.rcpts, h("div", { class: "add-wrap" }, sd.add, sd.addList),
      sd.mode, sd.groupWarn,
      sd.reqNote, sd.inNote, sd.addNote, sd.over, sd.credits, sd.leftOut,
      sd.subjectHead, sd.subjectMx.field,
      h("h3", { text: "Message" }), sd.mx.field, sd.mx.diag, sd.mxWarn, sd.preview.root, sd.picker.list, sd.picker.input, sd.fileNote,
      h("div", { class: "dlg-under" }, sd.picker.btn, sd.howNote, sd.count));
    sd.picker.dropZone(sd.compose, sd.text);
    sd.progress.append(sd.sentSubject, sd.quote, sd.sentFiles, sd.list, sd.summary);
    dlg.append(
      h("div", { class: "help-head" }, sd.title, sd.close),
      sd.compose, sd.progress, sd.error,
      h("div", { class: "dlg-foot" }, sd.log, sd.cancel, sd.go, sd.bg));
    sd.text.addEventListener("input", () => { if (S.batch) { S.batch.text = sd.text.value; renderSendDialog(); } });
    sd.subject.addEventListener("input", () => { if (S.batch) { S.batch.subject = sd.subject.value; renderSendDialog(); } });
    sd.add.addEventListener("input", () => { if (S.batch) { S.batch.addIndex = 0; renderAddOptions(); } });
    sd.add.addEventListener("keydown", onAddKey);
    sd.add.addEventListener("blur", () => setTimeout(() => { els.sd.addList.hidden = true; }, 150));
    sd.add.addEventListener("focus", () => renderAddOptions());
    // Pasted profile links are looked up straight away.
    sd.add.addEventListener("paste", (ev) => {
      const text = (ev.clipboardData && ev.clipboardData.getData("text")) || "";
      const ids = L.parseProfileLinks(text).ids;
      if (!ids.length || !S.batch) return;
      ev.preventDefault();
      sd.add.value = "";
      addLinks(ids);
    });
    sd.cancel.addEventListener("click", () => {
      const b = S.batch;
      if (b && b.running) { b.stop = true; renderSendDialog(); } else closeSendDialog();
    });
    sd.go.addEventListener("click", () => {
      const b = S.batch;
      if (!b || b.running) return;
      if (b.phase === "compose") startBatch(b);
      else if (b.phase === "done") { if (SEND.requeue(b.items)) startBatch(b); }
    });
    sd.bg.addEventListener("click", () => closeSendDialog());
    // With macro suggestions or a list of names open, Esc closes those. Otherwise it closes the
    // dialog; messages that are going out carry on in the background.
    dlg.addEventListener("cancel", (ev) => {
      if (whoOpen()) { ev.preventDefault(); hideWho(); return; }
      if (sd.mx.suggesting() || sd.subjectMx.suggesting()) { ev.preventDefault(); sd.mx.close(); sd.subjectMx.close(); return; }
    });
    // Firefox fires "close" a moment after the dialog closes; by then it may show another task.
    dlg.addEventListener("close", () => { if (dlg.open) return; hideWho(); finishSendDialog(); });
    return dlg;
  }

  // fromSelection: start with the selected conversations. Otherwise start empty and add people in the dialog.
  function openSendDialog(fromSelection) {
    if (els.sendDlg.open) return;
    // credits: InMail credits as LinkedIn last said (undefined: not asked yet, null: unknown).
    // mode: "separate" (each gets their own message) or "group" (one new group conversation).
    // files: attached files, in memory only.
    S.batch = { phase: "compose", items: [], left: [], pending: [], text: "", subject: "", note: "", addIndex: 0, running: false, stop: false, error: "", credits: undefined, creditsBusy: false, mode: "separate", files: [], fileNote: "", recipients: null };
    if (fromSelection) {
      Array.from(S.selected).map((urn) => D.conversations[urn]).filter(Boolean)
        .sort((x, y) => view(x).displayName.localeCompare(view(y).displayName))
        .forEach((c) => addConversation(c));
    }
    els.sd.text.value = "";
    els.sd.subject.value = "";
    els.sd.add.value = "";
    renderSendDialog();
    els.sendDlg.showModal();
    (S.batch.items.length ? els.sd.text : els.sd.add).focus();
  }

  // ---- adding people in the dialog ----

  function addConversation(conv, person) {
    const b = S.batch;
    const name = view(conv).shortName;
    if (b.items.some((it) => it.urn === conv.urn)) { b.note = name + " is already in the list."; return; }
    const ok = SEND.eligibility(conv);
    if (!ok.ok) { b.left.push({ name, reason: ok.reason, url: conv.url }); return; }
    pushItem({ urn: conv.urn, name, person: person || null });
  }

  // Adds a recipient: a conversation, a connection, or someone reached by a message request or InMail.
  function pushItem(spec) {
    S.batch.items.push(SEND.createItems([spec], L.newOriginToken)[0]);
  }

  // "Ana", "Ana and Ben", "Ana, Ben and Cy".
  function nameList(names) {
    return names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
  }

  // A one-to-one conversation with this person that is already stored here.
  function conversationWith(profileUrn) {
    return Object.values(D.conversations).find((c) => !c.group && c.participants.length === 1 && c.participants[0].urn === profileUrn) || null;
  }

  // Names of connections in the form the To box compares, kept while the name stays the same.
  const connNames = new Map();
  function connName(c) {
    const hit = connNames.get(c.urn);
    if (hit && hit.name === c.name) return hit.norm;
    const norm = Q.norm(c.name);
    connNames.set(c.urn, { name: c.name, norm });
    return norm;
  }

  // Stored conversations and connections whose name matches every word typed, best matches
  // first: names that start with the first word, then conversations (latest activity first),
  // then connections (most recently connected first). A connection you have a stored
  // one-to-one conversation with is offered as that conversation.
  function matchPeople(text) {
    const words = Q.norm(text).split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const b = S.batch;
    const taken = new Set();
    for (const it of b.items) {
      if (it.recipientUrn) taken.add(it.recipientUrn);
      if (it.urn) taken.add(it.urn);
    }
    b.pending.forEach((id) => taken.add(id));
    const withConversation = new Set();
    const convs = [];
    for (const c of Object.values(D.conversations)) {
      if (!c.group && c.participants.length === 1) withConversation.add(c.participants[0].urn);
      if (taken.has(c.urn)) continue;
      const names = view(c).names;
      if (words.every((w) => names.includes(w))) convs.push({ conv: c, starts: names.startsWith(words[0]), at: c.lastActivityAt });
    }
    // Someone in the list through their conversation is not offered again as a connection.
    for (const it of b.items) {
      const c = it.urn && D.conversations[it.urn];
      if (c && !c.group && c.participants.length === 1) taken.add(c.participants[0].urn);
    }
    const people = [];
    for (const p of Object.values(D.connections)) {
      if (!p || taken.has(p.urn) || withConversation.has(p.urn)) continue;
      const names = connName(p);
      if (words.every((w) => names.includes(w))) people.push({ person: p, starts: names.startsWith(words[0]), at: p.connectedAt || 0 });
    }
    const rank = (x, y) => (y.starts - x.starts) || y.at - x.at;
    convs.sort(rank);
    people.sort(rank);
    // Names that start with what was typed come first, whichever kind they are.
    return convs.filter((o) => o.starts).concat(people.filter((o) => o.starts), convs.filter((o) => !o.starts), people.filter((o) => !o.starts))
      .slice(0, 8)
      .map((o) => (o.conv ? { conv: o.conv } : { person: o.person }));
  }

  // What the To box says when nothing matches: how to add someone else, and why connections are
  // missing when they are.
  function noMatchText() {
    let s = "No conversation or connection matches. Paste the person's LinkedIn profile link to look them up.";
    if (S.connectionsError) s += " " + S.connectionsError;
    else if (!(D.sync.connections && D.sync.connections.lastSyncAt)) s += " Your connections are added with the next sync.";
    return s;
  }

  function renderAddOptions() {
    const b = S.batch;
    const sd = els.sd;
    if (!b || b.phase !== "compose") { sd.addList.hidden = true; return; }
    const text = sd.add.value;
    const links = L.parseProfileLinks(text).ids;
    clear(sd.addList);
    b.addOptions = [];
    if (links.length) {
      b.addOptions = [{ links }];
      sd.addList.append(h("li", { class: "add-option is-active", role: "option", "aria-selected": "true", onmousedown: (ev) => { ev.preventDefault(); pickAddOption(0); } },
        h("span", { class: "add-name", text: links.length === 1 ? "Look up this profile" : "Look up these " + links.length + " profiles" }),
        h("span", { class: "add-detail", text: "Press Enter" })));
    } else {
      b.addOptions = matchPeople(text);
      b.addIndex = Math.min(b.addIndex, Math.max(0, b.addOptions.length - 1));
      b.addOptions.forEach((o, i) => {
        const attrs = { class: "add-option" + (o.person ? " is-connection" : "") + (i === b.addIndex ? " is-active" : ""), role: "option", "aria-selected": i === b.addIndex ? "true" : "false", onmousedown: (ev) => { ev.preventDefault(); pickAddOption(i); } };
        if (o.person) {
          sd.addList.append(h("li", Object.assign(attrs, { title: "One of your connections. You have no conversation with them stored here." }),
            h("span", { class: "add-name" }, o.person.name, h("span", { class: "add-kind", text: "Connection" })),
            h("span", { class: "add-detail", text: o.person.headline || "" })));
          return;
        }
        const v = view(o.conv);
        sd.addList.append(h("li", attrs,
          h("span", { class: "add-name", text: v.shortName, title: v.shortName === v.displayName ? null : v.displayName }),
          h("span", { class: "add-detail", text: o.conv.group ? o.conv.participants.length + 1 + " people" : (v.primary && v.primary.headline) || "" })));
      });
      if (!b.addOptions.length && text.trim().length >= 2) {
        sd.addList.append(h("li", { class: "add-empty", role: "presentation", text: noMatchText() }));
      }
    }
    sd.addList.hidden = !sd.addList.firstChild || document.activeElement !== sd.add;
  }

  function pickAddOption(i) {
    const b = S.batch;
    const o = b && b.addOptions && b.addOptions[i];
    if (!o) return;
    els.sd.add.value = "";
    b.note = "";
    if (o.links) addLinks(o.links);
    else if (o.person) addLinks([o.person.urn]);
    else { addConversation(o.conv); renderSendDialog(); }
    renderAddOptions();
    els.sd.add.focus();
  }

  function onAddKey(ev) {
    const b = S.batch;
    if (!b) return;
    const n = (b.addOptions || []).length;
    if (ev.key === "ArrowDown" && n) { ev.preventDefault(); b.addIndex = (b.addIndex + 1) % n; renderAddOptions(); return; }
    if (ev.key === "ArrowUp" && n) { ev.preventDefault(); b.addIndex = (b.addIndex - 1 + n) % n; renderAddOptions(); return; }
    if (ev.key === "Enter") { ev.preventDefault(); if (n) pickAddOption(b.addOptions[0].links ? 0 : b.addIndex); return; }
    if (ev.key === "Escape" && !els.sd.addList.hidden) { ev.preventDefault(); ev.stopPropagation(); els.sd.addList.hidden = true; return; }
    if (ev.key === "Backspace" && !els.sd.add.value && b.items.length && !b.pending.length) { b.items.pop(); renderSendDialog(); }
  }

  // Looks up people one at a time and adds each one the Inbox Manager can message: someone you
  // already have a conversation with, a connection, someone you share a company or group with (a
  // message request), or someone LinkedIn offers InMail for. ids: the names or IDs from pasted
  // profile links, or the IDs of connections picked in the To box (LinkedIn is asked only how a
  // message to them would go).
  async function addLinks(ids) {
    const b = S.batch;
    if (!b || b.phase !== "compose") return;
    const room = Math.max(0, SEND.MAX_BATCH - b.items.length - b.pending.length);
    const take = ids.filter((id) => !b.pending.includes(id)).slice(0, room);
    const skipped = ids.length - take.length;
    const picked = ids.length === 1 && L.PROFILE_URN.test(ids[0]) && D.connections[ids[0]];
    b.note = !skipped ? ""
      : (picked ? picked.name + " was not added" : skipped + (skipped === 1 ? " link was" : " links were") + " not looked up") + ": a batch holds up to " + SEND.MAX_BATCH + " conversations.";
    b.error = "";
    const idle = !b.pending.length;
    b.pending.push(...take);
    renderSendDialog();
    if (!idle || !take.length) return; // a lookup run is already working through the list
    try {
      await ensureReady();
      while (b.pending.length && S.batch === b && b.phase === "compose") {
        const id = b.pending[0];
        try {
          const known = L.PROFILE_URN.test(id) ? D.connections[id] : null;
          const r = known ? await client.resolveMember(known) : await client.resolveRecipient(id);
          if (S.batch !== b) return;
          const person = { urn: r.urn, first: r.first, last: r.last, name: r.name, headline: r.headline, distance: null, profileUrl: r.profileUrl, photo: null };
          const local = (r.conversationUrn && D.conversations[r.conversationUrn]) || conversationWith(r.urn);
          if (local) addConversation(local, person);
          else if (b.items.some((it) => (it.recipientUrn && it.recipientUrn === r.urn) || (r.conversationUrn && it.urn === r.conversationUrn))) b.note = r.name + " is already in the list.";
          else if (r.kind === "conversation") pushItem({ urn: r.conversationUrn, name: r.name, person });
          else if (r.kind === "new") pushItem({ recipientUrn: r.urn, name: r.name, person });
          else if (r.kind === "request") pushItem({ recipientUrn: r.urn, requestContextUrn: r.contextUrn, name: r.name, person });
          else if (r.kind === "inmail") {
            pushItem({ recipientUrn: r.urn, inmail: true, free: r.free, name: r.name, person });
            if (!r.free && b.credits === undefined) await loadCredits(b);
          } else b.left.push({ name: r.name, reason: r.reason, url: r.profileUrl });
        } catch (e) {
          if (e.code !== "not-found") throw e;
          b.left.push({ name: id, reason: e.message, url: null });
        }
        b.pending.shift();
        renderSendDialog();
        if (b.pending.length) await sleep(1000);
      }
    } catch (e) {
      // Signed out, rate limited or no LinkedIn tab: stop looking up and say why.
      if (S.batch !== b) return;
      b.error = (e.message || String(e)) + (b.pending.length > 1 ? " " + b.pending.length + " links were not looked up." : "");
      b.pending.length = 0;
      renderSendDialog();
    }
  }

  // Asks LinkedIn how many InMail credits are left, once per dialog: when the first InMail that
  // needs a credit is added. Sending asks again.
  async function loadCredits(b) {
    b.credits = null;
    b.creditsBusy = true;
    renderSendDialog();
    try {
      b.credits = await client.getInMailCredits();
    } finally {
      b.creditsBusy = false;
      if (S.batch === b) renderSendDialog();
    }
  }

  const plural = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");

  // ---------- counts of people, and the list behind each ----------
  // A list of names can be as long as a batch (up to 100 people) or a group conversation. Where
  // one would be written out, one person is named and two or more are a count, such as
  // "12 people", which lists them when pointed at, focused or clicked. So no note, warning or
  // heading grows with the number of people.
  // A note is a list of parts: text, { label, people } for a count, and { button, onclick } for an
  // action. An action must not hold on to the batch: the same note can stay on through the next one.
  const POP = { el: null, btn: null, timer: 0, quiet: false };

  // One person's name, or a count of them. tag: a word to show after a name in the list;
  // url: where the name links to.
  function who(items, label, tag, url) {
    return items.length === 1 ? items[0].name
      : { label, people: items.map((it) => ({ name: it.name, tag: (tag && tag(it)) || "", url: (url && url(it)) || "" })) };
  }

  // "Ana", "Ana and Ben", "Ana, Ben and Cy", then "Ana, Ben and 47 others".
  function fewNames(names) {
    return names.length <= 3 ? nameList(names) : names.slice(0, 2).join(", ") + " and " + (names.length - 2) + " others";
  }

  // File names the same way: "a.pdf, b.png and 4 more".
  function fileNames(names) {
    return names.length <= 3 ? nameList(names) : names.slice(0, 2).join(", ") + " and " + (names.length - 2) + " more";
  }

  // The same, with the others as a count that lists them. people: [{ name, url }].
  function fewParts(people) {
    if (people.length <= 3) return [nameList(people.map((p) => p.name))];
    const rest = people.slice(2);
    return [people.slice(0, 2).map((p) => p.name).join(", ") + " and ", who(rest, rest.length + " others", null, (p) => p.url)];
  }

  function groupBy(xs, key) {
    const m = new Map();
    xs.forEach((x) => { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); });
    return m;
  }

  function partsNodes(parts) {
    return parts.map((p) => (typeof p === "string" ? p
      : p.button ? h("button", { class: "linklike", type: "button", text: p.button, onclick: p.onclick }) : whoButton(p)));
  }

  // Writes a note's parts into `el`, unless they are what it already shows.
  function paintNote(el, parts) {
    paint(el, JSON.stringify(parts), () => el.append(...partsNodes(parts)));
  }

  function whoButton(p) {
    const btn = h("button", { class: "people-count", type: "button", text: p.label });
    // A list with links is something to go into, the others only describe the count.
    if (p.people.some((x) => x.url)) { btn.setAttribute("aria-expanded", "false"); btn.setAttribute("aria-controls", "people-list"); }
    else btn.setAttribute("aria-describedby", "people-list");
    btn.people = p.people;
    btn.addEventListener("mouseenter", () => showWho(btn));
    btn.addEventListener("mouseleave", () => hideWhoSoon());
    btn.addEventListener("focus", () => showWho(btn));
    btn.addEventListener("blur", (ev) => { if (!btn.pinned && !peopleList().contains(ev.relatedTarget)) hideWho(); });
    // A click keeps the list open after the pointer leaves, for touch screens and browsers that
    // don't focus a clicked button. Clicking again closes it.
    btn.addEventListener("click", () => {
      if (POP.btn === btn && btn.pinned) { hideWho(); return; }
      showWho(btn);
      btn.pinned = true;
    });
    return btn;
  }

  // One list for every count, made the first time one is shown.
  function peopleList() {
    if (POP.el) return POP.el;
    const el = (POP.el = h("div", { class: "people-list", id: "people-list", hidden: true }));
    // It stays open while the pointer is over it, so a long one can be scrolled and its links used.
    el.addEventListener("mouseenter", () => clearTimeout(POP.timer));
    el.addEventListener("mouseleave", () => hideWhoSoon());
    el.addEventListener("focusout", (ev) => { if (!el.contains(ev.relatedTarget) && ev.relatedTarget !== POP.btn) hideWho(); });
    document.addEventListener("scroll", (ev) => { if (POP.btn && !el.contains(ev.target)) hideWho(); }, true);
    document.addEventListener("pointerdown", (ev) => { if (POP.btn && !POP.btn.contains(ev.target) && !el.contains(ev.target)) hideWho(); }, true);
    window.addEventListener("resize", () => hideWho());
    // Esc closes the list, and only the list. Caught before anything else sees the key.
    window.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape" || !whoOpen()) return;
      ev.preventDefault();
      ev.stopPropagation();
      const back = el.contains(document.activeElement) ? POP.btn : null;
      hideWho();
      if (back) { POP.quiet = true; back.focus(); POP.quiet = false; }
    }, true);
    return el;
  }

  function whoOpen() {
    return !!(POP.btn && POP.el.isConnected && !POP.el.hidden);
  }

  function showWho(btn) {
    if (POP.quiet) return;
    const el = peopleList();
    clearTimeout(POP.timer);
    if (POP.btn !== btn) {
      hideWho();
      POP.btn = btn;
      const links = btn.people.some((p) => p.url);
      if (links) el.removeAttribute("role"); else el.setAttribute("role", "tooltip");
      const list = h("ul", { class: "people-ul" });
      btn.people.forEach((p) => list.append(h("li", {},
        p.url ? h("a", { href: p.url, target: "_blank", rel: "noopener noreferrer", text: p.name }) : p.name,
        p.tag ? h("span", { class: "people-tag", text: p.tag }) : null)));
      clear(el).append(list);
    }
    // Right after the count, so Tab goes from the count into the list's links. It is drawn over
    // the page, wherever it sits.
    if (btn.nextSibling !== el) btn.after(el);
    if (btn.hasAttribute("aria-expanded")) btn.setAttribute("aria-expanded", "true");
    el.hidden = false;
    placeWho();
  }

  // Under the count, or above it when there is more room there. Kept inside the window; a list
  // taller than the room scrolls.
  function placeWho() {
    const t = POP.el;
    const r = POP.btn.getBoundingClientRect();
    t.style.maxHeight = "";
    t.style.left = t.style.top = "0px";
    const gap = 6, edge = 8;
    const below = innerHeight - r.bottom - gap - edge;
    const above = r.top - gap - edge;
    const down = t.offsetHeight <= below || below >= above;
    const room = Math.max(0, down ? below : above);
    if (t.offsetHeight > room) t.style.maxHeight = room + "px";
    t.style.top = (down ? r.bottom + gap : r.top - gap - t.offsetHeight) + "px";
    t.style.left = Math.max(edge, Math.min(r.left, innerWidth - t.offsetWidth - edge)) + "px";
  }

  function hideWho() {
    clearTimeout(POP.timer);
    const btn = POP.btn;
    if (!btn) return;
    btn.pinned = false;
    if (btn.hasAttribute("aria-expanded")) btn.setAttribute("aria-expanded", "false");
    POP.btn = null;
    POP.el.hidden = true;
  }

  // Leaving the count for the list itself keeps it open, and so does a click or the keyboard focus.
  function hideWhoSoon() {
    const btn = POP.btn;
    if (!btn || btn.pinned || document.activeElement === btn || POP.el.contains(document.activeElement)) return;
    clearTimeout(POP.timer);
    POP.timer = setTimeout(() => hideWho(), 200);
  }

  // After a redraw: a list whose count is gone or hidden closes; one that stays moves with it.
  function syncWho() {
    const btn = POP.btn;
    if (!btn) return;
    if (!btn.isConnected || !btn.getClientRects().length) hideWho();
    else if (whoOpen()) placeWho();
  }

  // The note under the recipients for everyone who gets a message request.
  function requestNote(b, reqs) {
    const n = b.items.length;
    return reqs.length === 1
      ? [reqs[0].name + " is not one of your connections. LinkedIn delivers " + (n === 1 ? "this" : "the message to them") + " as a message request, which they can accept or decline."]
      : [who(reqs, plural(reqs.length, "person", "people")), " are not your connections. LinkedIn delivers the message to each of them as a separate message request, which they can accept or decline."];
  }

  // The note under the recipients for everyone who gets InMail.
  function inmailNote(b) {
    const ins = b.items.filter((it) => it.isInmail);
    const paid = ins.filter((it) => !it.free);
    const free = ins.filter((it) => it.free);
    const n = b.items.length;
    const parts = ins.length === 1
      ? [ins[0].name + " is not one of your connections. LinkedIn delivers " + (n === 1 ? "this" : "the message to them") + " as InMail"]
      : [who(ins, plural(ins.length, "person", "people"), (it) => (it.free ? "free InMail" : "")), " are not your connections. LinkedIn delivers the message to each of them as a separate InMail"];
    if (!paid.length) return parts.concat(ins.length === 1 ? ", free because they have an Open Profile." : ", free because they have Open Profiles.");
    const need = SEND.creditsNeeded(b.items);
    if (b.creditsBusy) parts.push(". Checking your InMail credits.");
    else if (typeof b.credits === "number") parts.push(", which uses " + need + " of your " + plural(b.credits, "InMail credit") + ".");
    else parts.push(", which uses " + plural(need, "InMail credit") + ". LinkedIn did not say how many you have.");
    if (free.length) parts.push(" ", who(free, free.length + " of them"), free.length === 1 ? " has an Open Profile, so theirs is free." : " have Open Profiles, so theirs are free.");
    return parts;
  }

  // Closes the dialog. Messages that are still going out carry on in the background.
  function closeSendDialog() {
    if (els.sendDlg.open) els.sendDlg.close();
    finishSendDialog();
  }

  // After the dialog closes. A batch that is sending becomes a background task. Once one has
  // finished, conversations that got the message leave the selection and the rest stay selected;
  // it is forgotten unless it is listed under Tasks.
  function finishSendDialog() {
    const b = S.batch;
    if (!b) return;
    S.batch = null;
    els.sd.mx.close();
    els.sd.subjectMx.close();
    if (b.running) {
      b.background = true;
      renderTasks();
      refresh({ keepFocus: true });
      if (els.tasksBtn && !els.tasks.hidden) els.tasksBtn.focus();
      return;
    }
    if (b.phase === "done") {
      deselectSent(b);
      b.alert = false;
      if (!b.background) S.tasks = S.tasks.filter((t) => t !== b);
    }
    renderTasks();
    refresh();
  }

  // Conversations that got the message leave the selection, once for each time the batch ran.
  function deselectSent(b) {
    if (!b.deselect) return;
    b.deselect = false;
    for (const it of b.items) if (it.state === "sent") { S.selected.delete(it.urn); it.covers.forEach((u) => S.selected.delete(u)); }
  }

  // Why a control is turned off while a task in the status bar runs (a sync, a download, archiving
  // or deleting), or "" when none is running. It is the control's tooltip. Sending messages is not
  // one of these: it runs beside them (see "background tasks").
  function waitingFor() {
    if (!S.busy) return "";
    return {
      sync: "Wait for the sync to finish",
      threads: "Wait for the download to finish",
      archive: "Wait for the archiving to finish",
      unarchive: "Wait for the move to the inbox to finish",
      delete: "Wait for the deleting to finish",
    }[S.busy] || "Wait for the current task in the status bar to finish";
  }

  // ---- macros in a message: {firstName}, {lastName}, {fullName} and {tag:...} ----

  // Every box a message is typed in has macros, and they work the same in each: the reply box of a
  // conversation, and the message and InMail subject of the new message dialog. The box draws its
  // text a second time underneath, with each macro colored, the same way the search bar does; the
  // box's own text is transparent, and the caret and selection are its own. Typing { lists the
  // macros, hovering over one says what it becomes, and the line under the box (diag) says what
  // the macro at the cursor does, or the first mistake. The preview (buildPreview) shows the whole
  // message as it will be sent.
  //   o.id        names the list of suggestions and the line under the box (id-suggest, id-diag)
  //   o.sample(p) whose version to show: { who, person, fields } (see macroSample), or null
  //   o.enabled() whether suggestions may open (not while the message is going out)
  //   o.hint(ctx) what the line says while there are no macros, if anything
  //   o.diag      a line shared with another box; the box with the focus writes it, else o.home
  //   o.prefix    put before what the line says about this box ("Subject: ")
  //   o.line      a one-line box: no new lines, and it grows to show the whole text
  //   o.hideEmpty hide the line while it has nothing to say
  function macroEditor(input, o) {
    const ed = {
      input,
      hl: h("div", { class: "mx-hl", id: o.id + "-hl", "aria-hidden": "true" }),
      suggest: h("ul", { class: "q-suggest mx-suggest", id: o.id + "-suggest", role: "listbox", hidden: true }),
      diag: o.diag || h("p", { class: "mx-diag", id: o.id + "-diag", "aria-live": "polite" }),
      open: null,     // the suggestions on show: { from, to, items }
      index: 0,
      drawn: null,    // what the copy underneath was drawn from
      escaped: false, // Esc just closed the suggestions, so it must not close a dialog too
    };
    ed.field = h("div", { class: "mx-field" + (o.line ? " is-line" : "") }, ed.hl, input, ed.suggest);
    input.classList.add("mx-input");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", ed.suggest.id);
    input.setAttribute("aria-describedby", ed.diag.id);
    input.setAttribute("aria-expanded", "false");
    const sample = (p) => o.sample(p);

    // The colored copy of the text under the box. Drawn again only when the text, whose version
    // it shows, or the tags change.
    ed.render = (force) => {
      const text = input.value;
      const ctx = macroCtx();
      const parsed = M.parse(text, ctx);
      const smp = sample(parsed);
      const key = JSON.stringify([text, smp, Object.keys(ctx.fields)]);
      if (force || key !== ed.drawn) {
        const hl = clear(ed.hl);
        for (const t of parsed.tokens) {
          if (t.type === "text") { hl.append(t.raw); continue; }
          const span = h("span", { class: "mx" + (t.diag ? " mx-error" : t.field ? " mx-tag" : ""), text: t.raw });
          const d = t.diag ? { text: t.diag.message } : M.describe(text, t.start + 1, smp, ctx);
          span.tip = d ? d.text : "";
          hl.append(span);
        }
        // A last empty line still takes up a line in the box.
        hl.append("​");
        ed.drawn = key;
      }
      ed.sync();
      ed.fit();
      ed.renderDiag(parsed, ctx, smp);
    };
    ed.refresh = () => ed.render(false);

    ed.sync = () => {
      const cs = getComputedStyle(input);
      const px = (v) => parseFloat(v) || 0;
      // A box that grows with its text: one line, or as many as the text wraps to.
      if (o.line && input.offsetParent !== null) {
        input.style.height = "auto";
        input.style.height = input.scrollHeight + px(cs.borderTopWidth) + px(cs.borderBottomWidth) + "px";
      }
      // The copy lays its text out exactly as the box does. A scroll bar takes width from the
      // box's text, so the copy leaves the same room.
      const bar = Math.max(0, input.offsetWidth - input.clientWidth - px(cs.borderLeftWidth) - px(cs.borderRightWidth));
      ed.field.style.setProperty("--mx-bar", bar + "px"); // the reply box's grip keeps clear of it
      ed.hl.style.paddingTop = cs.paddingTop;
      ed.hl.style.paddingBottom = cs.paddingBottom;
      ed.hl.style.paddingLeft = cs.paddingLeft;
      ed.hl.style.paddingRight = px(cs.paddingRight) + bar + "px";
      ed.hl.style.lineHeight = cs.lineHeight;
      ed.hl.scrollTop = input.scrollTop;
    };

    // A box that grows with its text (the reply box). o.grow keeps what it needs: rest, the
    // height it rests at (its rows, or where its grip last left it); room(), how much taller it
    // can get before something else in its pane is squeezed or pushed out of view; scroller()
    // and pinned(), the messages above it and whether the newest one is in view.
    // The box wants to be as tall as its text, and no shorter than where it rests. That is worked
    // out again only when the text or the box's width changes, so the grip can still make it
    // shorter than its text until the next keystroke. Whatever it wants, it is kept between its
    // min-height and the lower of its max-height and the room there is, past which the text
    // scrolls. The copy underneath lays the text out as the box does, so with its bottom let go,
    // its height is the height the text needs. If the newest message was in view, it stays so.
    ed.fit = () => {
      const g = o.grow;
      if (!g || input.offsetParent === null) return;
      const cs = getComputedStyle(input);
      const px = (v) => parseFloat(v) || 0;
      const cur = input.offsetHeight;
      if (!input.style.height) g.rest = g.rest || cur;
      const width = input.offsetWidth;
      if (input.value !== g.text || width !== g.width) {
        g.text = input.value;
        g.width = width;
        ed.hl.style.bottom = "auto";
        const need = ed.hl.clientHeight + px(cs.borderTopWidth) + px(cs.borderBottomWidth);
        ed.hl.style.bottom = "";
        g.want = Math.max(g.rest, need);
      }
      const min = px(cs.minHeight);
      const max = Math.max(min, Math.min(parseFloat(cs.maxHeight) || Infinity, cur + g.room()));
      const want = Math.ceil(Math.max(min, Math.min(max, g.want)));
      if (want === cur) return;
      const s = g.scroller();
      const pinned = g.pinned();
      input.style.height = want + "px";
      if (pinned) s.scrollTop = s.scrollHeight;
    };

    // The line under the box.
    ed.renderDiag = (parsed, context, smp) => {
      const line = ed.diag;
      if (o.diag ? line.owner !== ed : line.owner && line.owner !== ed) return;
      const text = input.value;
      const ctx = context || macroCtx();
      const p = parsed || M.parse(text, ctx);
      const s = smp !== undefined ? smp : sample(p);
      let d = document.activeElement === input && input.selectionStart === input.selectionEnd ? M.describe(text, input.selectionStart || 0, s, ctx) : null;
      if (d) d = { level: d.level, text: (o.prefix || "") + d.text };
      if (!d && p.errors.length) d = { level: "error", text: (o.prefix || "") + p.errors[0].diag.message };
      if (!d && !p.used.length && !p.fields.length && o.hint) {
        const hint = o.hint(ctx);
        if (hint) d = { level: "hint", text: hint };
      }
      line.className = "mx-diag" + (d ? " is-" + d.level : "");
      line.textContent = d ? d.text : "";
      line.title = d ? d.text : "";
      if (o.hideEmpty) line.hidden = !d;
    };

    // Where the character at `pos` is drawn, from the copy under the box.
    function charBox(pos) {
      const walker = document.createTreeWalker(ed.hl, NodeFilter.SHOW_TEXT);
      let n, at = 0;
      while ((n = walker.nextNode())) {
        const len = n.data.length;
        if (pos < at + len) {
          const r = document.createRange();
          r.setStart(n, pos - at);
          r.setEnd(n, pos - at + 1);
          return r.getBoundingClientRect();
        }
        at += len;
      }
      return null;
    }

    function tipAt(x, y) {
      for (const span of ed.hl.querySelectorAll(".mx")) {
        for (const r of span.getClientRects()) if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return span.tip || "";
      }
      return "";
    }

    ed.openSuggest = () => {
      const ctx = macroCtx();
      const s = o.enabled() && document.activeElement === input && input.selectionStart === input.selectionEnd ? M.suggest(input.value, input.selectionStart, ctx) : null;
      if (!s) { ed.close(); return; }
      ed.open = s;
      ed.index = Math.max(0, Math.min(ed.index, s.items.length - 1));
      const smp = sample({ used: ["firstName"] });
      const names = smp && smp.person ? M.namesOf(smp.person) : null;
      clear(ed.suggest);
      s.items.forEach((it, i) => ed.suggest.append(h("li", {
        id: o.id + "-sugg-" + i,
        role: "option",
        class: "q-option" + (i === ed.index ? " is-active" : ""),
        "aria-selected": i === ed.index ? "true" : "false",
        onmousedown: (ev) => { ev.preventDefault(); ed.accept(i); },
      }, h("span", { class: "q-option-label", text: it.label }), h("span", { class: "q-option-detail", text: names && names[it.id] ? it.detail + ", like " + names[it.id] : it.detail }))));
      // Under the line being typed, lined up with the {. Above it when there is no room below,
      // as at the foot of a conversation.
      ed.suggest.hidden = false;
      const box = charBox(s.from);
      const field = ed.field.getBoundingClientRect();
      if (box) {
        ed.suggest.style.left = Math.max(0, Math.min(box.left - field.left, ed.field.clientWidth - ed.suggest.offsetWidth)) + "px";
        const below = Math.min(box.bottom - field.top, input.offsetHeight) + 4;
        const tall = ed.suggest.offsetHeight;
        const above = box.top - field.top - tall - 4;
        ed.suggest.style.top = (field.top + below + tall > window.innerHeight - 4 && field.top + above >= 4 ? above : below) + "px";
      }
      input.setAttribute("aria-expanded", "true");
      input.setAttribute("aria-activedescendant", o.id + "-sugg-" + ed.index);
    };

    ed.close = () => {
      ed.open = null;
      ed.index = 0;
      ed.suggest.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    };

    ed.suggesting = () => !ed.suggest.hidden || ed.escaped;

    // Puts the chosen macro in, as if it had been typed, so the box's owner hears about it.
    ed.accept = (i) => {
      const s = ed.open;
      if (!s || !s.items[i]) return;
      const next = input.value.slice(0, s.from) + s.items[i].insert + input.value.slice(s.to);
      const caret = s.from + s.items[i].insert.length;
      input.value = next;
      input.setSelectionRange(caret, caret);
      ed.close();
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    input.addEventListener("input", () => {
      // A one-line box (a subject) takes pasted lines as one.
      if (o.line && /[\r\n]/.test(input.value)) {
        const at = input.selectionStart;
        input.value = input.value.replace(/\r\n?|\n/g, " ");
        input.setSelectionRange(at, at);
      }
      ed.index = 0;
      ed.render();
      ed.openSuggest();
    });
    input.addEventListener("keydown", (ev) => {
      const open = ed.open && !ed.suggest.hidden;
      const plain = !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey;
      if (open) {
        const n = ed.open.items.length;
        const move = (k) => { ev.preventDefault(); ed.index = (ed.index + k + n) % n; ed.openSuggest(); };
        if (ev.key === "ArrowDown") return move(1);
        if (ev.key === "ArrowUp") return move(-1);
        if ((ev.key === "Tab" || ev.key === "Enter") && plain) { ev.preventDefault(); ed.accept(ed.index); return; }
        if (ev.key === "Escape") {
          ev.preventDefault();
          ed.close();
          ed.escaped = true;
          setTimeout(() => { ed.escaped = false; }, 0);
          return;
        }
      }
      if (o.line && ev.key === "Enter") ev.preventDefault();
    });
    input.addEventListener("scroll", () => ed.sync());
    input.addEventListener("keyup", (ev) => { if (/^(Arrow|Home|End|Page)/.test(ev.key)) { ed.renderDiag(); ed.openSuggest(); } });
    input.addEventListener("click", () => { ed.renderDiag(); ed.openSuggest(); });
    input.addEventListener("focus", () => { if (o.diag) ed.diag.owner = ed; ed.renderDiag(); });
    input.addEventListener("blur", () => {
      setTimeout(ed.close, 120);
      if (o.diag && ed.diag.owner === ed) { ed.diag.owner = null; if (o.home) { o.home.renderDiag(); return; } }
      ed.renderDiag();
    });
    // Hovering over a macro says what it is, or what is wrong with it.
    input.addEventListener("mousemove", (ev) => {
      const tip = tipAt(ev.clientX, ev.clientY);
      if (tip) { if (input.title !== tip) input.title = tip; } else if (input.hasAttribute("title")) input.removeAttribute("title");
    });
    input.addEventListener("mouseleave", () => input.removeAttribute("title"));
    if (typeof ResizeObserver === "function") new ResizeObserver(() => ed.sync()).observe(input);
    return ed;
  }

  // ---- the preview: the whole message as one person gets it, macros filled in ----

  // Shown under a message box while the message (or InMail subject) has macros. Its head names
  // whose message it is; with several people in the To box, a dropdown picks whose. Filled-in
  // parts are marked, and a macro with nothing to put in for that person is shown as typed, in red.
  function buildPreview(id) {
    const pv = {
      who: h("span", { class: "pv-who" }),
      select: h("select", { class: "pv-select", id: id + "-who", "aria-label": "Whose message to preview" }),
      subject: h("div", { class: "pv-subject" }),
      body: h("div", { class: "pv-body", id: id + "-body", tabindex: "0", role: "document", "aria-label": "The message, as it will be sent" }),
      onPick: null,
    };
    pv.root = h("section", { class: "mx-preview", id, hidden: true, "aria-label": "Preview" },
      h("div", { class: "pv-head" }, h("span", { class: "pv-label", text: "Preview" }), pv.who, pv.select), pv.subject, pv.body);
    pv.select.addEventListener("change", () => { if (pv.onPick) pv.onPick(pv.select.value); });
    return pv;
  }

  // m: null (nothing to preview) or { who, person, fields, ctx, parts, subject (parts or null),
  // choices ([{ key, label }], several people only), key (the one shown), onPick, group }.
  function renderPreview(pv, m) {
    pv.root.hidden = !m;
    if (!m) return;
    const many = !!(m.choices && m.choices.length > 1);
    pv.who.textContent = many ? "for" : "for " + m.who;
    pv.select.hidden = !many;
    pv.onPick = m.onPick || null;
    if (many) {
      paint(pv.select, JSON.stringify(m.choices), (el) => m.choices.forEach((c) => el.append(h("option", { value: c.key, text: c.label }))));
      if (pv.select.value !== m.key) pv.select.value = m.key;
    }
    // Drawn again only when something in it changes, so a scrolled preview stays where it is.
    const sig = JSON.stringify([m.who, !!m.person, m.group, m.fields]);
    pv.subject.hidden = !m.subject;
    paint(pv.subject, m.subject ? JSON.stringify([sig, m.subject]) : "", (el) => {
      if (!m.subject) return;
      el.append(h("span", { class: "pv-subject-label", text: "Subject: " }));
      previewInto(el.appendChild(h("span", { class: "pv-subject-text" })), m.subject, m);
    });
    paint(pv.body, JSON.stringify([sig, m.parts]), (el) => previewInto(el, m.parts, m));
  }

  function previewInto(el, parts, m) {
    for (const x of parts) {
      if (x.error) { el.append(h("span", { class: "pv-error", title: "Fix this macro to send the message.", text: x.text })); continue; }
      if (!x.raw) { el.append(x.text); continue; }
      if (!x.missing) { el.append(h("span", { class: "pv-fill" + (x.field ? " is-tag" : ""), title: x.raw, text: x.text })); continue; }
      // Nothing to put in. A name LinkedIn doesn't have is left out; anything else stops the send.
      if (x.id && m.person) {
        el.append(h("span", { class: "pv-blank", title: "LinkedIn has no " + MACRO_WORD[x.id] + " for " + m.who + ", so " + x.raw + " is left out.", text: "no " + MACRO_WORD[x.id] }));
        continue;
      }
      const f = x.field ? m.fields[x.field] : null;
      const why = x.id ? x.raw + " needs one person's name, so it can't be filled in for " + (m.group ? "a group conversation." : m.who + ".")
        : f ? m.who + " has more than one " + tagWord(x.field, m.ctx) + " tag (" + f.values.join(", ") + "), so " + x.raw + " isn't clear."
        : "No " + tagWord(x.field, m.ctx) + " tag on " + m.who + ", so " + x.raw + " can't be filled in.";
      el.append(h("span", { class: "pv-missing", title: why, text: x.raw }));
    }
    // An empty last line still shows.
    if (!el.textContent) el.append(h("span", { class: "pv-empty", text: "Nothing to send" }));
  }

  // The key that picks a person in the dialog's preview.
  const itemKey = (it) => it.urn || it.recipientUrn || it.name;

  // Whose message the dialog shows: the one picked in the preview, else the first in the To box
  // (with name macros, the first who has one name).
  function previewItem(b, parsed) {
    if (!b || !b.items.length) return null;
    const picked = b.previewKey ? b.items.find((it) => itemKey(it) === b.previewKey) : null;
    return picked || (parsed && parsed.used.length && b.items.find((it) => macroPerson(it))) || b.items[0];
  }

  // The dialog's preview, from what macroCheck found.
  function dialogPreview(b, mc) {
    if (b.phase !== "compose" || !b.items.length || (!mc.used.length && !mc.fields.length)) return null;
    const ctx = mc.ctx;
    const text = b.text.trim();
    if (isGroupSend(b)) {
      const fields = M.sharedFields(b.items.map((it) => macroFields(it, b)));
      return { who: "everyone in the group", person: null, fields, ctx, group: true, parts: M.fillParts(text, null, fields, ctx), subject: null };
    }
    const pick = previewItem(b, M.parse(b.text, ctx));
    const person = macroPerson(pick);
    const fields = macroFields(pick, b);
    // Each name in the dropdown says what is missing for them.
    const note = (it) => {
      if (mc.noPerson.includes(it)) return "no one name";
      const t = mc.noTag.find((x) => x.items.includes(it));
      if (t) return "no " + tagWord(t.key, ctx) + " tag";
      const u = mc.unclear.find((x) => x.it === it);
      if (u) return "two " + tagWord(u.key, ctx) + " tags";
      const bl = mc.blank.find((x) => x.it === it);
      if (bl) return "no " + nameList(bl.ids.map((id) => MACRO_WORD[id]));
      return "";
    };
    return {
      who: pick.name, person, fields, ctx, group: false, key: itemKey(pick),
      choices: b.items.map((it) => { const n = note(it); return { key: itemKey(it), label: it.name + (n ? " · " + n : "") }; }),
      onPick: (key) => { b.previewKey = key; renderSendDialog(); },
      parts: M.fillParts(text, person, fields, ctx),
      subject: pick.isInmail && b.subject.trim() ? M.fillParts(b.subject.trim(), person, fields, ctx) : null,
    };
  }

  // The reply box's preview: the conversation's version.
  function replyPreview(urn, raw) {
    const ctx = macroCtx();
    const p = M.parse(raw, ctx);
    if (!p.used.length && !p.fields.length) return null;
    const s = replySample(urn);
    const conv = D.conversations[urn];
    return { who: s.who, person: s.person, fields: s.fields, ctx, group: !!(conv && conv.group), parts: M.fillParts(raw.trim(), s.person, s.fields, ctx), subject: null };
  }

  // An example tag macro, from the tags there are.
  function exampleTag(ctx) {
    const keys = Object.keys(ctx.fields).sort();
    return keys.length ? tagLabel(keys[0], ctx) : "{tag:event}";
  }

  // The one person whose name fills in the name macros for an entry: the other person in a
  // one-to-one conversation, or the person added from a profile link (a connection, a message
  // request or InMail). Group conversations, and a new group, have no one person: null.
  function macroPerson(it) {
    if (!it || it.isGroup) return null;
    const conv = it.urn ? D.conversations[it.urn] : null;
    if (conv && conv.group) return null;
    if (it.person) return it.person;
    const ps = conv && Array.isArray(conv.participants) ? conv.participants : [];
    return ps.length === 1 ? ps[0] : null;
  }

  // The tag macros of an entry, from its conversation's tags ("event: DevDays"). People with no
  // conversation yet have no tags. A new group has the ones everyone in it shares.
  function macroFields(it, b) {
    if (it && it.isGroup) return M.sharedFields(((b && b.recipients) || []).map((x) => macroFields(x)));
    return M.fieldsOf(it && it.urn ? D.tags[it.urn] || [] : []);
  }

  // The tag macros that exist: every "name: value" tag on a stored conversation.
  function macroCtx() { return { fields: M.fieldsOf(allTags().map((t) => t.name)) }; }
  const tagLabel = (key, ctx) => M.label("tag:" + (ctx.fields[key] ? ctx.fields[key].name : key));
  const tagWord = (key, ctx) => "“" + (ctx.fields[key] ? ctx.fields[key].name : key) + ": …”";
  const isGroupSend = (b) => b.mode === "group" && b.items.length > 1;

  // Whose version of the message the dialog shows: { who, person, fields }. For a new group,
  // everyone's: the tags they all share. Otherwise the first in the To box, or with name macros,
  // the first who has one name.
  function macroSample(b, parsed) {
    if (!b || !b.items.length) return null;
    if (isGroupSend(b)) return { who: "Everyone", person: null, fields: M.sharedFields(b.items.map((it) => macroFields(it, b))), shared: true };
    const pick = previewItem(b, parsed);
    return { who: pick.name, person: macroPerson(pick), fields: macroFields(pick, b) };
  }

  // The InMail subject's version: the first who gets InMail (with name macros, the first with a name).
  function subjectSample(b, parsed) {
    const ins = b ? b.items.filter((it) => it.isInmail) : [];
    if (!ins.length) return null;
    const shown = previewItem(b, parsed);
    const pick = shown && shown.isInmail ? shown : (parsed && parsed.used.length && ins.find((it) => macroPerson(it))) || ins[0];
    return { who: pick.name, person: macroPerson(pick), fields: macroFields(pick, b) };
  }

  // What the line under the dialog's message box says while there are no macros, when the
  // message goes to two or more conversations.
  function macroHint(b, ctx) {
    if (!b || b.items.length < 2) return "";
    return isGroupSend(b) ? "Type { for a tag macro everyone shares, like " + exampleTag(ctx) + "."
      : "Type { to put in each person's own name, like {firstName}, or a tag macro, like " + exampleTag(ctx) + ".";
  }

  // The reply box's version: the conversation's one person (none in a group conversation) and its tags.
  function replySample(urn) {
    const conv = D.conversations[urn];
    return { who: conv ? view(conv).shortName : "They", person: macroPerson({ urn }), fields: macroFields({ urn }) };
  }

  // What the macros in a reply need before it can go out. text: the reply, filled in. problem:
  // why it can't go out. note: names LinkedIn doesn't have, left blank.
  function replyMacros(urn, raw) {
    const ctx = macroCtx();
    const p = M.parse(raw, ctx);
    const res = { text: raw, problem: "", note: "" };
    if (!p.used.length && !p.fields.length && !p.errors.length) return res;
    if (p.errors.length) { res.problem = p.errors.length === 1 ? "Fix the macro marked in red to send this." : "Fix the macros marked in red to send this."; return res; }
    const s = replySample(urn);
    const conv = D.conversations[urn];
    if (p.used.length && !s.person) {
      res.problem = M.label(p.used[0]) + " needs one person's name, so it can't be filled in " + (conv && conv.group ? "in a group conversation" : "here") + ". Tag macros such as " + exampleTag(ctx) + " work " + (conv && conv.group ? "in group conversations." : "here.");
      return res;
    }
    for (const key of p.fields) {
      const f = s.fields[key];
      if (!f) { res.problem = "This conversation has no " + tagWord(key, ctx) + " tag, so " + tagLabel(key, ctx) + " can't be filled in. Tag it to send this."; return res; }
      if (f.values.length > 1) { res.problem = "This conversation has more than one " + tagWord(key, ctx) + " tag (" + f.values.join(", ") + "). Keep one, so " + tagLabel(key, ctx) + " is clear."; return res; }
    }
    if (p.used.length) {
      const names = M.namesOf(s.person);
      const empty = p.used.filter((id) => !names[id]);
      if (empty.length) res.note = "LinkedIn has no " + nameList(empty.map((id) => MACRO_WORD[id])) + " for " + s.who + ", so " + nameList(empty.map(M.label)) + " will be blank.";
    }
    res.text = M.fill(raw, s.person, s.fields, ctx);
    return res;
  }

  const MACRO_WORD = { firstName: "first name", lastName: "last name", fullName: "name" };

  // What the macros in the draft need before it can go out. used / fields: the name and tag
  // macros in the message or, for InMail, the subject. errors / subjectErrors: macros that are
  // unknown or unfinished. groupNames: name macros in a message for a new group, where everyone
  // sees the same text. noPerson: entries with no one name (group conversations). noTag: per tag
  // macro, the entries without that tag. unclear: an entry with two values for one tag macro.
  // differ: tag macros a new group's people don't all share the same value of. blank: entries
  // whose name LinkedIn does not have (sent with the macro left blank). longest: the longest
  // message anyone gets, filled in. blocked: it can't be sent.
  function macroCheck(b) {
    const ctx = macroCtx();
    const text = M.parse(b.text, ctx);
    const inmail = b.items.some((it) => it.isInmail);
    const subject = M.parse(inmail ? b.subject : "", ctx);
    const union = (x, y) => x.concat(y.filter((v) => !x.includes(v)));
    const res = {
      ctx, used: union(text.used, subject.used), fields: union(text.fields, subject.fields), errors: text.errors, subjectErrors: subject.errors,
      groupNames: false, noPerson: [], noTag: [], unclear: [], differ: [], blank: [], longest: b.text.trim().length, blocked: false,
    };
    const noTag = (key, it) => { let x = res.noTag.find((y) => y.key === key); if (!x) res.noTag.push(x = { key, items: [] }); x.items.push(it); };
    if (b.phase === "compose" && isGroupSend(b)) {
      res.groupNames = text.used.length > 0;
      const each = b.items.map((it) => ({ it, f: macroFields(it, b) }));
      for (const key of text.fields) {
        each.forEach((x) => { if (!x.f[key]) noTag(key, x.it); else if (x.f[key].values.length > 1) res.unclear.push({ key, it: x.it, values: x.f[key].values }); });
        const values = [];
        each.forEach((x) => { const v = M.valueOf(x.f, key); if (v && !values.includes(v)) values.push(v); });
        if (values.length > 1) res.differ.push({ key, values });
      }
      if (text.fields.length) res.longest = M.fill(b.text, null, M.sharedFields(each.map((x) => x.f)), ctx).trim().length;
    } else if (res.used.length || res.fields.length) {
      let longest = -1;
      for (const it of b.items) {
        const ids = it.isInmail ? res.used : text.used;
        const keys = it.isInmail ? res.fields : text.fields;
        if (!ids.length && !keys.length) continue;
        const p = macroPerson(it);
        const f = macroFields(it, b);
        if (ids.length && !p) res.noPerson.push(it);
        else if (ids.length) {
          const names = M.namesOf(p);
          const empty = ids.filter((id) => !names[id]);
          if (empty.length) res.blank.push({ it, ids: empty });
        }
        for (const key of keys) {
          if (!f[key]) noTag(key, it);
          else if (f[key].values.length > 1) res.unclear.push({ key, it, values: f[key].values });
        }
        longest = Math.max(longest, M.fill(b.text, p, f, ctx).trim().length);
      }
      if (longest >= 0) res.longest = longest;
    }
    res.blocked = res.errors.length > 0 || res.subjectErrors.length > 0 || res.groupNames || res.noPerson.length > 0 || res.noTag.length > 0 || res.unclear.length > 0 || res.differ.length > 0;
    return res;
  }

  // Problems with the macros, shown under the message box.
  function renderMacroWarn(b, mc) {
    const sd = els.sd;
    const ctx = mc.ctx;
    const sig = JSON.stringify([mc.groupNames, mc.used, mc.noPerson.map((it) => it.name), mc.noTag.map((x) => [x.key, x.items.map((it) => it.name)]),
      mc.unclear.map((x) => [x.key, x.it.name, x.values]), mc.differ, mc.blank.map((x) => [x.it.name, x.ids]), mc.subjectErrors.map((t) => t.diag.message), Object.keys(ctx.fields)]);
    const show = mc.groupNames || mc.noPerson.length || mc.noTag.length || mc.unclear.length || mc.differ.length || mc.blank.length || mc.subjectErrors.length;
    sd.mxWarn.hidden = !show;
    // The buttons act on the dialog's batch as it is when clicked, not on the one this was drawn for.
    const remove = (its, what) => {
      const keys = new Set(its.map(itemKey));
      return h("button", { class: "linklike", type: "button", onclick: () => { const cb = S.batch; if (!cb) return; cb.items = cb.items.filter((x) => !keys.has(itemKey(x))); renderSendDialog(); } },
        its.length === 1 ? "Remove " + its[0].name : "Remove these " + its.length + " " + what);
    };
    const separate = () => h("button", { class: "linklike", type: "button", onclick: () => { if (S.batch) { S.batch.mode = "separate"; renderSendDialog(); } } }, "Send separate messages instead");
    const example = exampleTag(ctx);
    const people = (its) => who(its, plural(its.length, "person", "people"));
    const say = (parts) => h("p", {}, partsNodes(parts));
    paint(sd.mxWarn, sig, (el) => {
      if (!show) return;
      const first = M.label(mc.used[0] || "firstName");
      if (mc.groupNames) {
        el.append(h("p", { text: "Everyone in a group conversation sees the same message, so " + first + " can't be filled in for each person. Tag macros such as " + example + " work when everyone has the same tag." }), separate());
      }
      if (mc.noPerson.length) {
        const out = mc.noPerson;
        el.append(say([first + " needs one person's name, so it can't be filled in for " + (out.length === 1 ? "the group conversation " : ""),
          who(out, plural(out.length, "group conversation")), ". Tag macros such as " + example + " work there."]),
          remove(out, "conversations"));
      }
      for (const x of mc.noTag) {
        const one = x.items.length === 1;
        const fresh = x.items.filter((it) => !it.urn).length;
        el.append(say(["No " + tagWord(x.key, ctx) + " tag on ", people(x.items), ", so " + tagLabel(x.key, ctx) + " can't be filled in. "
          + (fresh === x.items.length ? (one ? "There is no conversation with them to tag yet. Take them out" : "There are no conversations with them to tag yet. Take them out") : "Tag " + (one ? "the conversation" : "their conversations") + ", or take " + (one ? "it" : "them") + " out") + "."]),
          remove(x.items, "from the list"));
      }
      // Two values for one tag: one line for each tag, the values of each person in the list.
      groupBy(mc.unclear, (x) => x.key).forEach((xs, key) => {
        if (xs.length === 1) el.append(h("p", { text: xs[0].it.name + " has more than one " + tagWord(key, ctx) + " tag (" + xs[0].values.join(", ") + "). Keep one, so " + tagLabel(key, ctx) + " is clear." }));
        else el.append(say([who(xs.map((x) => ({ name: x.it.name, values: x.values })), xs.length + " people", (y) => y.values.join(", ")),
          " have more than one " + tagWord(key, ctx) + " tag. Keep one each, so " + tagLabel(key, ctx) + " is clear."]));
      });
      for (const x of mc.differ) {
        const tags = x.values.length <= 3 ? "different " + tagWord(x.key, ctx) + " tags (" + x.values.join(", ") + ")"
          : who(x.values.map((v) => ({ name: v })), x.values.length + " different " + tagWord(x.key, ctx) + " tags");
        el.append(say(["The people in the group have ", tags, ", and everyone sees the same message. Give them the same one, or send separate messages."]), separate());
      }
      for (const t of mc.subjectErrors) el.append(h("p", { text: "Subject: " + t.diag.message }));
      // Missing names: one line for each set of missing names.
      groupBy(mc.blank, (x) => x.ids.join(" ")).forEach((xs) => {
        const ids = xs[0].ids;
        el.append(say(["LinkedIn has no " + nameList(ids.map((id) => MACRO_WORD[id])) + " for ", people(xs.map((x) => x.it)),
          ", so " + nameList(ids.map(M.label)) + " will be blank in " + (xs.length === 1 ? "their message." : "their messages.")]));
      });
    });
  }

  function renderSendDialog() {
    const b = S.batch;
    const sd = els.sd;
    if (!b) return;
    const n = b.items.length;
    const composing = b.phase === "compose";
    sd.compose.hidden = !composing;
    sd.progress.hidden = composing;
    sd.close.hidden = false;
    sd.close.title = b.running ? "Move to background" : "";
    sd.close.setAttribute("aria-label", b.running ? "Move to background" : "Close");
    sd.bg.hidden = !b.running;
    sd.error.textContent = b.error || "";
    sd.error.hidden = !b.error;
    const day = sentLastDay();
    sd.log.textContent = day ? "Sent from the Inbox Manager in the last 24 hours: " + day : "";
    if (composing) {
      const group = b.mode === "group" && n > 1;
      const reqs = group ? [] : b.items.filter((it) => it.isRequest);
      const ins = group ? [] : b.items.filter((it) => it.isInmail);
      const oneRequest = n === 1 && reqs.length === 1;
      const oneInmail = n === 1 && ins.length === 1;
      sd.title.textContent = !n ? "New message" : group ? "Start a group conversation with " + n + " people" : oneRequest ? "Send a message request to " + reqs[0].name : oneInmail ? "Send an InMail to " + ins[0].name : n === 1 ? "Send a message to " + b.items[0].name : "Send one message to " + n + " conversations";
      const tip = (it) => it.isRequest ? "Not one of your connections. LinkedIn delivers this as a message request."
        : it.isInmail ? (it.free ? "Not one of your connections. They have an Open Profile, so LinkedIn delivers this as a free InMail." : "Not one of your connections. LinkedIn delivers this as InMail, which uses one of your InMail credits.")
        : it.isNew ? "No conversation yet. Sending starts one." : null;
      paint(sd.rcpts, b.items.map((i) => i.urn || i.recipientUrn).concat(["|"], b.pending).join("\u0001"), (el) => {
        b.items.forEach((it) => el.append(h("li", { class: "rcpt" + (it.isRequest ? " is-request" : it.isInmail ? " is-inmail" : it.isNew ? " is-new" : ""), title: tip(it) },
          h("span", { class: "rcpt-name", text: it.name }),
          it.isNew ? h("span", { class: "rcpt-tag", text: it.isRequest ? "request" : it.isInmail ? (it.free ? "free InMail" : "InMail") : "new" }) : null,
          h("button", { class: "chip-x", type: "button", "aria-label": "Remove " + it.name, onclick: () => { b.items = b.items.filter((x) => x !== it); renderSendDialog(); } }, icon("close")))));
        b.pending.forEach((id) => {
          const label = (L.PROFILE_URN.test(id) && D.connections[id] && D.connections[id].name) || id;
          el.append(h("li", { class: "rcpt is-pending" }, h("span", { class: "spinner", "aria-hidden": "true" }), h("span", { class: "rcpt-name", text: "Looking up " + (label.length > 28 ? label.slice(0, 27) + "…" : label) })));
        });
      });
      sd.rcpts.hidden = !n && !b.pending.length;
      sd.addNote.textContent = b.note || "";
      sd.addNote.hidden = !b.note;
      // Separate messages or one group conversation, when there are two or more people.
      sd.mode.hidden = n < 2;
      sd.modeInputs.separate.checked = b.mode !== "group";
      sd.modeInputs.group.checked = b.mode === "group";
      const blocked = group ? groupBlocked(b) : [];
      sd.groupWarn.hidden = !blocked.length;
      // One line for each reason, so the warning is as long with 40 people as with 2.
      paint(sd.groupWarn, blocked.map((x) => x.it.name + x.m.reason).join("\u0001"), (el) => {
        if (!blocked.length) return;
        el.append(h("span", { text: (blocked.length === 1 ? "1 person can't" : blocked.length + " people can't") + " be in a group conversation:" }));
        const list = h("ul", {});
        groupBy(blocked, (x) => x.m.reason).forEach((xs, reason) => list.append(h("li", {},
          xs.length === 1 ? h("strong", { text: xs[0].it.name }) : whoButton(who(xs.map((x) => x.it), plural(xs.length, "person", "people"))), " ", reason)));
        // These act on the dialog's batch as it is when clicked, not on the one this was drawn for.
        el.append(list,
          h("button", { class: "linklike", type: "button", onclick: () => { const cb = S.batch; if (!cb) return; const out = new Set(groupBlocked(cb).map((x) => x.it)); cb.items = cb.items.filter((x) => !out.has(x)); renderSendDialog(); } }, blocked.length === 1 ? "Remove " + blocked[0].it.name : "Remove these " + blocked.length + " people"),
          h("button", { class: "linklike", type: "button", onclick: () => { if (S.batch) { S.batch.mode = "separate"; renderSendDialog(); } } }, "Send separate messages instead"));
      });
      const files = b.files;
      sd.howNote.hidden = n < 2;
      sd.howNote.textContent = group
        ? "Everyone gets this message in one new group conversation, and can see who else is in it" + (files.length ? " and open " + (files.length === 1 ? "the file." : "the files.") : ".")
        : "Each conversation gets this text as its own message, " + Math.round(SEND.GAP_MS / 1000) + " seconds apart" + (files.length ? ", with its own copy of " + (files.length === 1 ? "the file" : "the " + files.length + " files") : "") + ". You can keep working while they go out, as long as this tab stays open.";
      sd.text.placeholder = group ? "Write the message for the group" : n > 1 ? "Write the message every conversation will get" : "Write your message";
      sd.fileNote.textContent = b.fileNote || "";
      sd.fileNote.hidden = !b.fileNote;
      sd.picker.render();
      sd.reqNote.hidden = !reqs.length;
      paintNote(sd.reqNote, reqs.length ? requestNote(b, reqs) : []);
      sd.inNote.hidden = !ins.length;
      paintNote(sd.inNote, ins.length ? inmailNote(b) : []);
      // Not enough InMail credits: say so, and offer to take out the people who need one.
      const need = SEND.creditsNeeded(b.items);
      const short = typeof b.credits === "number" && need > b.credits;
      sd.credits.hidden = !short;
      const paid = short ? ins.filter((it) => !it.free) : [];
      const removePaid = () => { const cb = S.batch; if (!cb) return; cb.items = cb.items.filter((x) => !(x.isInmail && !x.free)); cb.error = ""; renderSendDialog(); };
      paintNote(sd.credits, short ? ["You have " + plural(b.credits, "InMail credit") + " left, and InMail to ", who(paid, plural(paid.length, "person", "people")), " needs " + need + ". ",
        { button: paid.length === 1 ? "Remove " + paid[0].name : "Remove these " + paid.length + " people", onclick: removePaid }] : []);
      sd.subjectHead.hidden = sd.subjectMx.field.hidden = !ins.length;
      sd.credits.hidden = sd.credits.hidden || group;
      sd.subjectHead.textContent = ins.length === n ? "Subject" : "InMail subject";
      sd.subject.placeholder = ins.length === n ? "Subject (optional)" : "Optional. Only InMail has a subject; the others get the message without it.";
      const cap = batchCap(b);
      const extra = n - cap;
      sd.over.hidden = extra <= 0;
      if (extra > 0) {
        clear(sd.over).append(
          group ? "A group conversation started here can have up to " + cap + " people besides you. Remove " + extra + ", or keep the first " + cap + ". "
            : "A batch can hold up to " + cap + " conversations. Remove " + extra + ", or keep the first " + cap + " and send the rest in the next batch: they stay selected. ",
          h("button", { class: "linklike", type: "button", onclick: () => { b.items = b.items.slice(0, cap); renderSendDialog(); } }, "Keep the first " + cap));
      }
      sd.leftOut.hidden = !b.left.length;
      // One line for each reason. Several people with the same reason are a count, whose list
      // links each name to LinkedIn.
      paint(sd.leftOut, b.left.map((x) => x.name + x.reason + x.url).join("\u0001"), (el) => {
        el.append(h("span", { class: "left-head", text: "Left out" }));
        const list = h("ul", {});
        groupBy(b.left, (x) => x.reason).forEach((xs, reason) => {
          const x = xs[0];
          list.append(xs.length === 1
            ? h("li", {}, h("strong", { text: x.name }), " ", reason, x.url ? " " : null, x.url ? h("a", { href: x.url, target: "_blank", rel: "noopener noreferrer", text: "Open in LinkedIn" }) : null)
            : h("li", {}, whoButton(who(xs, plural(xs.length, "person", "people"), null, (y) => y.url)), " ", reason));
        });
        el.append(list);
      });
      // Macros: names filled in per person. The longest message anyone gets counts for the limit.
      const mc = macroCheck(b);
      renderMacroWarn(b, mc);
      renderPreview(sd.preview, dialogPreview(b, mc));
      sd.subjectMx.refresh();
      sd.mx.refresh();
      const len = b.text.trim().length;
      const longest = mc.longest;
      const over = longest > L.MAX_MESSAGE_LENGTH;
      sd.count.textContent = longest > L.MAX_MESSAGE_LENGTH - 500 ? longest.toLocaleString() + " / " + L.MAX_MESSAGE_LENGTH.toLocaleString() + (mc.used.length && n ? " with names" : "") : "";
      sd.count.classList.toggle("is-over", over);
      sd.cancel.textContent = "Cancel";
      sd.cancel.disabled = false;
      sd.go.hidden = false;
      sd.go.lastChild.textContent = b.pending.length ? "Looking up profiles" : !n ? "Send" : group ? "Start group conversation" : oneRequest ? "Send message request" : oneInmail ? "Send InMail" : n === 1 ? "Send to " + b.items[0].name : "Send to " + n + " conversations";
      sd.go.disabled = !n || extra > 0 || (!len && !files.length) || over || b.pending.length > 0 || (!group && (short || b.creditsBusy)) || blocked.length > 0 || mc.blocked;
      sd.go.title = "";
      syncWho();
      return;
    }
    // sending or done
    hideWho();
    const sum = SEND.summarize(b.items);
    const groupSend = b.items.length === 1 && b.items[0].isGroup;
    sd.title.textContent = b.running ? (groupSend ? "Starting the group conversation" : "Sending to " + n + (n === 1 ? " conversation" : " conversations")) : "Finished sending";
    const subj = b.items.some((it) => it.isInmail) ? L.cleanSubject(b.subject) : "";
    sd.sentSubject.hidden = !subj;
    sd.sentSubject.textContent = subj ? "InMail subject: " + subj : "";
    paint(sd.quote, b.text.trim(), (el) => M.parse(b.text.trim(), macroCtx()).tokens.forEach((t) => el.append(t.type === "macro" ? h("span", { class: "mx" + (t.diag ? " mx-error" : t.field ? " mx-tag" : ""), text: t.raw }) : t.raw)));
    sd.quote.hidden = !b.text.trim();
    sd.sentFiles.hidden = !b.files.length;
    sd.sentFiles.textContent = b.files.length ? "Attached: " + b.files.map((f) => f.name + " (" + L.formatBytes(f.size) + ")").join(", ") : "";
    clear(sd.list);
    const label = {
      waiting: () => "Waiting",
      sending: () => "Sending",
      sent: (it) => "Sent " + new Date(it.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
      failed: (it) => it.error || "Not sent",
      unknown: (it) => it.error || "Not confirmed",
      "not-sent": () => "Not sent",
    };
    for (const it of b.items) {
      sd.list.append(h("li", { class: "send-item is-" + it.state },
        h("span", { class: "send-name", text: it.name }),
        h("span", { class: "send-state", text: label[it.state](it) })));
    }
    const parts = [];
    if (sum.sent) parts.push(sum.sent + " sent");
    if (sum.unknown) parts.push(sum.unknown + " not confirmed");
    if (sum.failed) parts.push(sum.failed + " refused or failed");
    if (sum.notSent) parts.push(sum.notSent + " not sent");
    const left = b.running ? leftText(taskLeftMs(b)) : "";
    const line = [parts.join(", "), left ? left[0].toUpperCase() + left.slice(1) : ""].filter(Boolean).join(". ");
    sd.summary.textContent = b.running && (b.stop || b.haltNow) ? "Stopping after the message that is being sent." : line ? line + "." : "";
    const again = sum.failed + sum.notSent;
    if (b.running) {
      sd.cancel.textContent = b.stop ? "Stopping" : "Stop sending";
      sd.cancel.disabled = b.stop;
      sd.go.hidden = true;
    } else {
      sd.cancel.disabled = false;
      sd.cancel.textContent = "Close";
      sd.go.hidden = !again;
      sd.go.disabled = false;
      sd.go.title = "";
      sd.go.lastChild.textContent = "Send to the " + again + " not sent";
    }
  }

  // Who can't be in a new group conversation, and why.
  function groupBlocked(b) {
    return b.items.map((it) => ({ it, m: SEND.groupMember(it, it.urn ? D.conversations[it.urn] : null) })).filter((x) => !x.m.ok);
  }

  // How many entries the dialog can send at once. A new group conversation can't have more
  // people than LinkedIn allows, even when a batch takes more.
  function batchCap(b) {
    return b.mode === "group" && b.items.length > 1 ? Math.min(SEND.MAX_BATCH, L.MAX_GROUP) : SEND.MAX_BATCH;
  }

  // Starts sending batch `b` (the dialog's, unless another is given), or sends the rest of one that
  // has run before. The first start makes it a task: it keeps going when the dialog closes, and the
  // Tasks menu lists it once it has been in the background.
  async function startBatch(b) {
    b = b || S.batch;
    if (!b || b.running) return;
    const text = b.text.trim();
    const files = b.files.slice();
    const mc = macroCheck(b);
    if ((!text && !files.length) || mc.longest > L.MAX_MESSAGE_LENGTH || mc.blocked || !b.items.length || b.items.length > batchCap(b)) return;
    // One group conversation: the people in the list become one entry, sent as one message.
    if (b.phase === "compose" && b.mode === "group" && b.items.length > 1) {
      const members = b.items.map((it) => SEND.groupMember(it, it.urn ? D.conversations[it.urn] : null));
      if (members.some((m) => !m.ok)) return;
      const urns = [];
      const people = [];
      members.forEach((m, i) => {
        if (urns.includes(m.urn)) return;
        urns.push(m.urn);
        people.push(m.person || { urn: m.urn, first: b.items[i].name, last: "", name: b.items[i].name, headline: "", distance: null, profileUrl: null, photo: null });
      });
      if (urns.length < 2) { b.error = "A group conversation needs two or more different people."; renderSendDialog(); return; }
      b.recipients = b.items;
      b.items = SEND.createItems([{ group: true, recipientUrns: urns, people, covers: b.items.map((it) => it.urn), name: "Group with " + fewNames(people.map((p) => p.name)) }], L.newOriginToken);
    }
    if (!b.id) { b.id = ++S.taskSeq; b.startedAt = Date.now(); }
    // Which entries' conversations are stored here now. Some (found through a profile link) are
    // not, and are sent to all the same; one that was stored and is gone by its turn is not.
    for (const it of b.items) if (it.urn && it.stored === undefined) it.stored = !!D.conversations[it.urn];
    if (!S.tasks.includes(b)) S.tasks.push(b);
    b.running = true;
    b.stop = false;
    b.stopped = false;
    b.halt = null;
    b.haltNow = null;
    b.alert = false;
    b.error = "";
    b.phase = "sending";
    S.alertsHidden.delete(b.id);
    if (S.batch === b) renderSendDialog();
    tasksChanged();
    updateComposer();
    let res = null;
    try {
      // Confirms the LinkedIn tab is still signed in to the account these conversations belong to.
      await ensureReady({ verify: true });
      // InMail that needs credits: check the balance again, and send nothing if it is too low.
      // Other batches that are sending InMail will use theirs too.
      const others = S.tasks.filter((t) => t !== b && t.running).reduce((n, t) => n + SEND.creditsNeeded(t.items.filter((i) => i.state === "waiting")), 0);
      const need = SEND.creditsNeeded(b.items);
      if (need) {
        b.credits = await client.getInMailCredits();
        if (typeof b.credits === "number" && b.credits < need + others) {
          throw new L.LinkedInError("no-credits", "You have " + plural(b.credits, "InMail credit") + " left, and this message needs " + need + (others ? " besides the " + others + " your other messages being sent need" : "") + ". Nothing was sent.");
        }
      }
      res = await SEND.runBatch(b.items, text, {
        pacer,
        // A conversation can be archived, deleted or synced away while the batch waits its turn.
        skip: (it) => {
          if (!it.urn || it.isGroup) return null;
          const conv = D.conversations[it.urn];
          if (!conv && !it.stored) return null;
          const ok = SEND.eligibility(conv);
          return ok.ok ? null : new L.LinkedInError("gone", ok.reason + " Nothing was sent here.");
        },
        send: async (it, t, o) => {
          let sent;
          // Each conversation gets the text, and an InMail subject, with its own name and tags in
          // the macros. A new group gets the tags everyone in it shares.
          const person = macroPerson(it);
          const fields = macroFields(it, b);
          const tp = M.parse(t, mc.ctx);
          const sp = M.parse(it.isInmail ? b.subject : "", mc.ctx);
          if ((tp.used.length || sp.used.length) && !person) throw new L.LinkedInError("no-name", "There was no one name to fill in the macros with, so nothing was sent here.");
          const unfilled = tp.fields.concat(sp.fields).find((k) => !M.valueOf(fields, k));
          if (unfilled) throw new L.LinkedInError("no-tag", "This conversation has no single " + tagWord(unfilled, mc.ctx) + " tag for " + tagLabel(unfilled, mc.ctx) + ", so nothing was sent here.");
          const subject = it.isInmail ? M.fill(b.subject, person, fields, mc.ctx) : b.subject;
          t = M.fill(t, person, fields, mc.ctx);
          // Every message carries its own copy of the attached files.
          const so = files.length ? Object.assign({}, o, { files }) : o;
          try {
            sent = it.isGroup
              ? await client.sendToGroup(it.recipientUrns, t, so)
              : it.isInmail
                ? await client.sendToMember(it.recipientUrn, t, Object.assign({}, so, { inmail: true, subject }))
                : it.isNew
                  ? await client.sendToMember(it.recipientUrn, t, it.requestContextUrn ? Object.assign({}, so, { requestContextUrn: it.requestContextUrn }) : so)
                  : await client.sendMessage(it.urn, t, so);
          } catch (e) {
            if (it.isInmail && e.code === "refused") e.message = "LinkedIn refused this InMail. Check your InMail credits and this person's message settings in LinkedIn.";
            if (it.isGroup && e.code === "refused") e.message = "LinkedIn refused this group conversation. Everyone in it has to be one of your connections.";
            throw e;
          }
          if (it.isInmail && !it.free && typeof b.credits === "number") b.credits = Math.max(0, b.credits - 1);
          recordSent(it.urn || sent.conversationUrn, sent, it.person, it.isInmail, it.people);
          if (it.person || it.isGroup) b.createdNew = true;
          return sent;
        },
        shouldStop: () => b.stop || !!b.haltNow,
        onUpdate: () => {
          if (S.batch === b) renderSendDialog();
          renderTasks();
        },
      });
    } catch (e) {
      b.error = e.message || String(e);
      b.halt = { code: e.code || "error", message: b.error };
      for (const it of b.items) if (it.state === "waiting") it.state = "not-sent";
      if (e.code === "account-changed") showError(e);
    } finally {
      b.running = false;
      b.endedAt = Date.now();
      if (res && res.halted) {
        const failed = b.items.find((it) => it.code === res.halted && (it.state === "failed" || it.state === "unknown"));
        b.halt = { code: res.halted, message: (failed && failed.error) || "" };
      } else if (res && res.stopped && b.items.some((it) => it.state === "not-sent")) {
        // Stopped before the end. A stop that came after the last message changes nothing.
        if (b.haltNow) b.halt = b.haltNow; else b.stopped = true;
      }
      b.haltNow = null;
      const shown = S.batch === b;
      // Nothing went out (for example LinkedIn was signed out). In the dialog, back to the draft,
      // ready to try again. In the background, it stays a task with everything not sent.
      if (b.items.some((it) => it.attempts > 0) || !shown) {
        b.phase = "done";
      } else {
        b.phase = "compose";
        if (b.recipients) { b.items = b.recipients; b.recipients = null; }
        b.items.forEach((it) => { it.state = "waiting"; });
        S.tasks = S.tasks.filter((t) => t !== b);
      }
      if (b.phase === "done") {
        b.deselect = true;
        if (!shown) deselectSent(b);
      }
      // A problem that affects every message stops the other batches too, before they send into it.
      if (b.halt && SEND.STOPS_ALL.includes(b.halt.code)) haltAll(b.halt, b);
      if (b.halt && b.halt.code === "rate-limited") AUTO.retryAt = Math.max(AUTO.retryAt, Date.now() + RATE_PAUSE_MS);
      // Forgotten when you switched accounts: it ends quietly.
      if (b.forget) S.tasks = S.tasks.filter((t) => t !== b);
      else if (b.phase === "done") taskEnded(b, shown);
      if (shown) renderSendDialog();
      tasksChanged();
      refresh({ keepFocus: true });
      // Conversations started just now are read back from LinkedIn so they show with full details.
      // After any sync that is running now, and not straight after LinkedIn limited requests.
      if (b.createdNew) { b.createdNew = false; autoSync(); }
    }
  }

  // ---------- background tasks ----------
  //
  // A batch that has started is a task. Closing the sending screen (Move to background, the X or
  // Esc) leaves it sending, and the Tasks button in the top bar lists it: its progress, Open to see
  // the sending screen again, Stop, and Remove once it has ended. Tasks take turns through one
  // pacer, so one message leaves every GAP_MS however many run. When one stops early or ends with
  // people not sent, a banner, a count on the Tasks button and the tab's title say so, and so does
  // a Firefox notification if you turned them on. Tasks live in this tab: closing it stops them
  // (Firefox asks first), and an update of the extension waits until they are done.

  // Stops every other running task, with the problem that stopped this one.
  function haltAll(halt, except) {
    for (const t of S.tasks) if (t !== except && t.running && !t.haltNow) t.haltNow = { code: halt.code, message: halt.message };
  }

  // Something about the tasks changed: the Tasks button, banner and tab title follow, and an update
  // of the extension waits while any task is sending.
  function tasksChanged() {
    renderTasks();
    if (env.holdUpdates) env.holdUpdates(sending());
  }

  // A run has ended. It needs a look if a problem stopped it or some people did not get the message;
  // you hear of it unless the sending screen shows it now.
  function taskEnded(t, shown) {
    const st = SEND.taskStatus(t).state;
    if (!shown && (st === "halted" || st === "issues")) {
      t.alert = true;
      S.alertsHidden.delete(t.id);
    }
    // A Firefox notification, if you asked for them, when you are not looking at this tab.
    if (D.prefs.taskNotify && S.notifyAllowed && (document.hidden || !document.hasFocus()) && (t.background || !shown) && st !== "stopped" && env.notify) {
      env.notify("task-" + t.id, st === "done" ? "Message sent" : "A message needs a look", taskAlertText(t)).catch(() => {});
    }
  }

  // Milliseconds until a running task is done, counting the turns the other running tasks take.
  function taskLeftMs(t) {
    const running = S.tasks.filter((x) => x.running && !x.stop && !x.haltNow);
    const i = running.indexOf(t);
    if (i < 0) return 0;
    return SEND.timeLeft(running.map((x) => x.items.filter((it) => it.state === "waiting" || it.state === "sending").length), i);
  }

  // "less than a minute left", "about 14 min left", "about 1 h 25 min left".
  function leftText(ms) {
    if (!(ms > 0)) return "";
    if (ms < 60000) return "less than a minute left";
    const min = Math.ceil(ms / 60000);
    if (min < 60) return "about " + min + " min left";
    return "about " + Math.floor(min / 60) + " h" + (min % 60 ? " " + (min % 60) + " min" : "") + " left";
  }

  // Who a task writes to, for its title: never a list of names.
  function taskTitle(t) {
    const its = t.items;
    if (its.length === 1 && its[0].isGroup) return "Group conversation with " + plural(its[0].recipientUrns.length, "person", "people");
    if (its.length === 1) return (its[0].isRequest ? "Message request to " : its[0].isInmail ? "InMail to " : "Message to ") + its[0].name;
    return "Message to " + its.length + " conversations";
  }

  // The same, inside a sentence: "Sending to 42 conversations stopped".
  function taskWho(t) {
    const its = t.items;
    if (its.length === 1 && its[0].isGroup) return "the group conversation with " + plural(its[0].recipientUrns.length, "person", "people");
    if (its.length === 1) return its[0].name;
    return its.length + " conversations";
  }

  // The message's first line, or what it carries when it has no text.
  function taskQuote(t) {
    const line = t.text.trim().split("\n")[0];
    return line || (t.files.length === 1 ? "1 file" : t.files.length + " files");
  }

  function taskCounts(sum) {
    const parts = [];
    if (sum.sent) parts.push(sum.sent + " sent");
    if (sum.unknown) parts.push(sum.unknown + " not confirmed");
    if (sum.failed) parts.push(sum.failed + " refused or failed");
    if (sum.notSent || sum.waiting) parts.push(sum.notSent + sum.waiting + " not sent");
    return parts.join(", ");
  }

  // Why a task stopped by itself, in a few words.
  function haltReason(t) {
    const h = t.halt || {};
    return SEND.HALT_REASON[h.code] || (h.message || "a problem with LinkedIn").replace(/\.\s*$/, "").replace(/ Nothing was sent\.?$/, "");
  }

  function taskLine(t) {
    const { state, sum } = SEND.taskStatus(t);
    const counts = taskCounts(sum);
    const at = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    if (state === "sending") {
      const left = leftText(taskLeftMs(t));
      return t.items.length === 1 ? "Sending" + (left ? ", " + left : "") : "Sending: " + sum.sent + " of " + t.items.length + " sent" + (left ? ", " + left : "");
    }
    if (state === "stopping") return "Stopping after the message that is being sent";
    if (state === "halted") return "Stopped: " + haltReason(t) + ". " + counts;
    if (state === "stopped") return "Stopped by you. " + counts;
    return "Finished " + at(t.endedAt) + ". " + counts;
  }

  // What the banner and a notification say about a task that ended.
  function taskAlertText(t) {
    const { state, sum } = SEND.taskStatus(t);
    if (state === "halted") return "Sending to " + taskWho(t) + " stopped: " + haltReason(t) + ". " + taskCounts(sum) + ".";
    if (state === "issues") return "Sending to " + taskWho(t) + " finished: " + taskCounts(sum) + ".";
    const one = t.items.length === 1;
    if (one && t.items[0].isGroup) return "Started " + taskWho(t) + ".";
    return one ? "Sent to " + taskWho(t) + "." : "Sent to all " + taskWho(t) + ".";
  }

  // Shows a task on the sending screen. Returns false when the dialog holds a draft, which is
  // never thrown away for this.
  function openTask(t) {
    if (!t || !S.tasks.includes(t)) return false;
    if (els.sendDlg.open) {
      if (S.batch === t) return true;
      if (!S.batch || S.batch.phase === "compose") return false;
      closeSendDialog();
    }
    els.tasks.open = false;
    t.alert = false;
    S.batch = t;
    renderSendDialog();
    els.sendDlg.showModal();
    renderTasks();
    return true;
  }

  function removeTask(t) {
    if (t.running) return;
    S.tasks = S.tasks.filter((x) => x !== t);
    S.alertsHidden.delete(t.id);
    renderTasks();
  }

  function buildTasks() {
    // Styled like the More menu, under its own class names.
    const details = h("details", { class: "tasks-menu", hidden: true });
    els.tasksBtn = h("summary", { class: "btn tasks-btn" },
      h("span", { class: "tasks-spin", "aria-hidden": "true" }), h("span", { text: "Tasks" }), h("span", { class: "tasks-count", "aria-hidden": "true" }));
    els.tasksList = h("div", { class: "tasks-list" });
    els.tasksClear = h("button", { class: "linklike tasks-clear", type: "button", onclick: () => { S.tasks.filter((t) => t.background && !t.running).forEach((t) => S.tasks.splice(S.tasks.indexOf(t), 1)); S.alertsHidden.clear(); renderTasks(); } }, "Clear finished");
    els.notifyBox = h("input", { type: "checkbox" });
    // Firefox only asks for the permission from inside the click, so nothing is awaited before it.
    els.notifyBox.addEventListener("click", () => {
      const on = els.notifyBox.checked;
      S.notifyNote = "";
      if (!on) { D.prefs.taskNotify = false; store.save("prefs"); renderTasks(); return; }
      const asked = env.requestNotify ? env.requestNotify() : Promise.resolve(false);
      asked.catch(() => false).then((ok) => {
        S.notifyAllowed = !!ok;
        D.prefs.taskNotify = !!ok;
        if (!ok) S.notifyNote = "Firefox did not allow notifications.";
        store.save("prefs");
        renderTasks();
      });
    });
    els.notifyNote = h("p", { class: "menu-desc menu-note tasks-notify-note", role: "status" });
    const panel = h("div", { class: "tasks-panel" },
      h("div", { class: "menu-head", text: "Background tasks" }),
      els.tasksList,
      h("div", { class: "tasks-tools" }, els.tasksClear),
      h("div", { class: "menu-sep" }),
      h("label", { class: "menu-check" }, els.notifyBox, "Tell me with a Firefox notification when a task stops or finishes"),
      els.notifyNote,
      h("p", { class: "menu-desc menu-note", text: "Tasks take turns, so one message leaves every " + Math.round(SEND.GAP_MS / 1000) + " seconds however many are running. They stop if this tab is closed." }));
    details.append(els.tasksBtn, panel);
    // Closes on a click anywhere else, and on Esc (focus goes back to the button).
    // The event's path, not contains(): Remove takes its own row (and itself) out of the menu.
    document.addEventListener("click", (ev) => { if (details.open && !ev.composedPath().includes(details)) details.open = false; });
    details.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && details.open) { ev.preventDefault(); ev.stopPropagation(); details.open = false; els.tasksBtn.focus(); } });
    details.addEventListener("toggle", () => { if (details.open) renderTasks(); });
    els.taskRows = new Map();
    return details;
  }

  // One row for each task that has been in the background, newest first. Rows are kept and only
  // their text changes, so hover and focus stay put while messages go out.
  function taskRow(t) {
    let r = els.taskRows.get(t.id);
    if (r) return r;
    r = {
      root: h("div", { class: "task-row" }),
      title: h("span", { class: "task-title menu-label" }),
      quote: h("span", { class: "task-quote menu-desc" }),
      bar: h("div", { class: "task-bar", role: "progressbar", "aria-valuemin": "0" }),
      fill: h("div", { class: "task-fill" }),
      line: h("span", { class: "task-line" }),
      open: h("button", { class: "linklike", type: "button", onclick: () => openTask(t) }, "Open"),
      stop: h("button", { class: "linklike", type: "button", onclick: () => { t.stop = true; if (S.batch === t) renderSendDialog(); renderTasks(); } }, "Stop"),
      remove: h("button", { class: "linklike", type: "button", onclick: () => { removeTask(t); if (els.tasks.open) els.tasksBtn.focus(); } }, "Remove"),
    };
    r.bar.append(r.fill);
    r.root.append(h("div", { class: "task-head" }, r.title, h("span", { class: "task-actions" }, r.open, r.stop, r.remove)), r.quote, r.bar, r.line);
    els.taskRows.set(t.id, r);
    return r;
  }

  function renderTasks() {
    if (!els.tasks) return;
    const listed = S.tasks.filter((t) => t.background).sort((a, b) => b.id - a.id);
    const states = listed.map((t) => SEND.taskStatus(t));
    const running = states.filter((x) => x.state === "sending" || x.state === "stopping").length;
    const alerts = listed.filter((t) => t.alert);
    const ended = listed.length - running;
    els.tasks.hidden = !listed.length;
    if (!listed.length) els.tasks.open = false;
    els.tasks.classList.toggle("is-running", running > 0);
    const count = els.tasksBtn.lastChild;
    count.textContent = alerts.length ? String(alerts.length) : "";
    count.hidden = !alerts.length;
    const says = [running ? running + " sending" : "", alerts.length ? alerts.length + (alerts.length === 1 ? " needs" : " need") + " a look" : "", ended - alerts.length > 0 ? ended - alerts.length + " finished" : ""].filter(Boolean);
    const label = "Background tasks" + (says.length ? ": " + says.join(", ") : "");
    els.tasksBtn.setAttribute("aria-label", label);
    els.tasksBtn.title = label;
    // The rows.
    const keep = new Set(listed.map((t) => t.id));
    for (const [id, r] of els.taskRows) if (!keep.has(id)) { r.root.remove(); els.taskRows.delete(id); }
    listed.forEach((t, i) => {
      const r = taskRow(t);
      const { state, sum } = states[i];
      const multi = t.items.length > 1;
      r.root.className = "task-row is-" + state + (t.alert ? " is-alert" : "");
      r.title.textContent = taskTitle(t);
      r.quote.textContent = taskQuote(t);
      r.quote.title = t.text.trim().slice(0, 300);
      r.bar.hidden = !multi;
      r.bar.setAttribute("aria-valuemax", String(t.items.length));
      r.bar.setAttribute("aria-valuenow", String(sum.sent));
      r.bar.setAttribute("aria-label", sum.sent + " of " + t.items.length + " sent");
      r.fill.style.width = (t.items.length ? Math.round((100 * sum.sent) / t.items.length) : 0) + "%";
      r.line.textContent = taskLine(t);
      const live = state === "sending" || state === "stopping";
      r.stop.hidden = !live;
      r.stop.disabled = state === "stopping";
      r.stop.textContent = state === "stopping" ? "Stopping" : "Stop";
      r.remove.hidden = live;
      r.open.setAttribute("aria-label", "Open " + taskTitle(t));
      if (els.tasksList.children[i] !== r.root) els.tasksList.insertBefore(r.root, els.tasksList.children[i] || null);
    });
    els.tasksClear.hidden = ended < 2;
    els.notifyBox.checked = !!D.prefs.taskNotify && S.notifyAllowed;
    els.notifyNote.textContent = S.notifyNote;
    els.notifyNote.hidden = !S.notifyNote;
    renderTaskBanner(alerts);
    renderTitle();
  }

  // The banner for tasks that need a look. It is its own, so notices and other problems never
  // replace it; Dismiss hides it until another task needs a look.
  function renderTaskBanner(alerts) {
    const shown = alerts.filter((t) => !S.alertsHidden.has(t.id));
    const el = els.taskBanner;
    paint(el, shown.map((t) => t.id + ":" + taskAlertText(t)).join("|"), () => {
      if (!shown.length) return;
      const one = shown.length === 1 ? shown[0] : null;
      el.append(h("span", { class: "banner-text", text: one ? taskAlertText(one) : shown.length + " background tasks need a look." }));
      // The click must not reach the document, whose handler closes the menu it just opened.
      el.append(h("button", { class: "btn", type: "button", onclick: (ev) => { ev.stopPropagation(); if (one) openTask(one); else { els.tasks.open = true; els.tasksBtn.focus(); } } }, one ? "Open task" : "Open Tasks"));
      if (one && one.halt && one.halt.code === "no-tab") {
        el.append(h("button", { class: "btn", type: "button", onclick: async () => {
          setConn("unknown", "Opening LinkedIn");
          const tab = await env.openLinkedIn();
          if (tab) await checkConnection(); else setConn("no-tab", "LinkedIn did not finish loading");
        } }, "Open LinkedIn"));
      }
      el.append(h("button", { class: "btn btn-quiet", type: "button", "aria-label": "Dismiss", onclick: () => { shown.forEach((t) => S.alertsHidden.add(t.id)); renderTasks(); } }, icon("close")));
    });
    el.hidden = !shown.length;
  }

  // The tab's title: a mark while a task needs a look, otherwise how far the sending has got.
  function renderTitle() {
    const base = "Inbox Manager";
    let title = base;
    if (S.tasks.some((t) => t.alert)) title = "(!) " + base;
    else if (sending()) {
      const run = S.tasks.filter((t) => t.running);
      const sent = run.reduce((n, t) => n + t.items.filter((i) => i.state === "sent").length, 0);
      const all = run.reduce((n, t) => n + t.items.length, 0);
      title = "Sending " + sent + " of " + all + " · " + base;
    }
    if (document.title !== title) document.title = title;
  }

  // ---------- LinkedIn connection and sync ----------

  // opts.verify: also ask LinkedIn which account is signed in (done before a sync and before
  // anything is sent), so data from two accounts is never mixed.
  async function ensureReady(opts) {
    const link = await env.connect();
    if (!link) {
      setConn("no-tab", "No LinkedIn tab is open");
      throw new L.LinkedInError("no-tab", "Open LinkedIn in a Firefox tab so the Inbox Manager can reach it.");
    }
    if (!link.pong.signedIn) {
      setConn("signed-out", "Signed out of LinkedIn");
      throw new L.LinkedInError("signed-out", "Sign in to LinkedIn in Firefox, then try again.");
    }
    if (!D.me || (opts && opts.verify)) {
      const me = await client.getMe();
      if (D.me && D.me.urn !== me.urn) {
        const e = new L.LinkedInError("account-changed", "LinkedIn is signed in as " + fullName(me) + ", but the conversations stored here belong to " + fullName(D.me) + ".");
        e.me = me;
        throw e;
      }
      D.me = me;
      await store.save("me");
    }
    client.setMe(D.me.urn);
    await store.reloadKey("queryIds");
    client.setQueryIds(D.queryIds);
    setConn("ok", "Connected to LinkedIn" + (D.me.first ? " as " + fullName(D.me) : ""));
  }

  function setConn(state, text) {
    S.conn = { state, text };
    renderStatus();
  }

  // Looks for a LinkedIn tab, without asking LinkedIn anything. When one answers and a sync is
  // waiting for it (the one when the page opens, or one that could not reach LinkedIn), it starts.
  async function checkConnection() {
    try {
      const link = await env.connect();
      if (!link) return setConn("no-tab", "No LinkedIn tab is open");
      if (!link.pong.signedIn || link.pong.looksSignedIn === false) return setConn("signed-out", "Signed out of LinkedIn");
      setConn("ok", "Connected to LinkedIn" + (D.me && D.me.first ? " as " + fullName(D.me) : ""));
    } catch (e) {
      return setConn("no-tab", "No LinkedIn tab is open");
    }
    if (AUTO.resync) autoSync();
  }

  // opts.auto: nobody clicked for this sync. If it fails it is tried again later, waiting longer
  // each time.
  async function sync(mode, opts) {
    if (S.busy) return;
    const auto = !!(opts && opts.auto);
    S.busy = "sync";
    S.stopRequested = false;
    // A sync that started by itself leaves a note (such as Undo after archiving) and a problem
    // with storage in place; a problem with LinkedIn is shown again if it is still there.
    if (!auto || (S.error && S.error.code !== "storage")) hideError();
    // Everything that waits for the sync (Archive, Delete, Sync ...) turns off now, with the reason.
    refresh({ keepFocus: true });
    if (S.batch) renderSendDialog();
    const seen = new Set();
    const walked = {};
    try {
      await ensureReady({ verify: true });
      const folders = (D.prefs.syncFolders || []).filter((id) => L.FOLDER_BY_ID[id]);
      await catchUp(mode, folders, seen);
      for (const folderId of folders) {
        if (S.stopRequested) break;
        const prev = D.sync.folders[folderId] || {};
        // Sync (the button, and the sync when the page opens) reads new activity only: each folder
        // from the newest conversation back to a few hours before its last sync. A full resync,
        // and the first sync of a folder, read all of it. What changed further back (read,
        // archived or deleted on LinkedIn) comes from catchUp.
        const stopBefore = mode !== "full" && prev.lastSyncAt ? prev.lastSyncAt - OVERLAP_MS : 0;
        const startedAt = Date.now();
        const label = FOLDER_LABEL[folderId];
        let changed = 0;
        S.progress = "Syncing " + label;
        renderStatus();
        const res = await client.walkFolder(folderId, {
          stopBefore,
          shouldStop: () => S.stopRequested,
          onPage: (convs, info) => {
            for (const c of convs) {
              const old = D.conversations[c.urn];
              const kept = LIVE.keepRead(old, c);
              if (!old || LIVE.signature(old) !== LIVE.signature(kept)) changed++;
              D.conversations[c.urn] = kept;
              seen.add(c.urn);
              invalidate(c.urn);
            }
            S.progress = "Syncing " + label + ": " + (stopBefore ? (changed || "nothing") + " new or changed" : info.total + " conversations read");
            store.save("conversations", 5000);
            refresh({ keepFocus: true });
            readOpen();
          },
        });
        if (res.stopped || S.stopRequested) break;
        D.sync.folders[folderId] = { lastSyncAt: startedAt, read: res.total };
        walked[folderId] = res;
      }
      await reconcile(walked, seen);
      D.sync.lastSyncAt = Date.now();
      await store.save("conversations");
      await store.save("sync");
      if (!S.stopRequested) await syncConnections(mode);
      await resolveUnknownStatus();
      await store.flush();
      AUTO.resync = false;
      AUTO.fails = 0;
      AUTO.retryAt = 0;
    } catch (e) {
      showError(e);
      // Once LinkedIn can be reached again, sync then. A sync that started by itself waits longer
      // after each failure (2 minutes, 4, 8, up to 30), so a problem is not repeated every minute.
      if (auto || ["no-tab", "signed-out", "network"].includes(e.code)) AUTO.resync = true;
      // With no LinkedIn tab, the sync starts again as soon as one answers.
      if (auto && e.code !== "no-tab") {
        AUTO.fails++;
        AUTO.retryAt = Date.now() + (e.code === "rate-limited" ? RATE_PAUSE_MS : Math.min(30, 2 ** AUTO.fails) * 60000);
      } else if (e.code === "rate-limited") {
        AUTO.retryAt = Date.now() + RATE_PAUSE_MS;
      }
    } finally {
      S.busy = null;
      S.progress = "";
      invalidate();
      refresh({ keepFocus: true });
      if (S.batch) renderSendDialog();
    }
  }

  // Asks LinkedIn, in one request, what changed since the last sync: every conversation with
  // anything new, however old, including ones you read, marked unread, archived, moved or deleted
  // on LinkedIn. Reading the newest part of each folder does not see those. A full resync starts
  // over with a new token. If LinkedIn does not answer this, the sync goes on without it.
  async function catchUp(mode, folders, seen) {
    const token = mode !== "full" && typeof D.sync.token === "string" ? D.sync.token : "";
    S.progress = "Checking what changed on LinkedIn";
    renderStatus();
    let res;
    try {
      res = await client.changesSince(token);
    } catch (e) {
      // A refusal of this one query ("api-changed") only means the folders are read without it.
      if (STOPS_READING.includes(e.code) && e.code !== "api-changed") throw e;
      // Not answered, or the token is too old: the next sync starts over with a new one.
      if (D.sync.token) { delete D.sync.token; await store.save("sync"); }
      return;
    }
    const synced = new Set(folders);
    const now = Date.now();
    const recent = (c) => c && c.local && now - c.local < LIVE.LOCAL_GRACE_MS; // started, archived or moved here moments ago
    for (const c of res.conversations) {
      const box = LIVE.mailboxOf(c.urn);
      if (box && D.me && box !== D.me.urn) continue;
      const stored = D.conversations[c.urn];
      if (recent(stored) && !(c.lastActivityAt > stored.lastActivityAt)) continue;
      if (synced.has(c.folder)) {
        D.conversations[c.urn] = LIVE.keepRead(stored, c);
        seen.add(c.urn);
      } else if (stored && synced.has(stored.folder)) {
        delete D.conversations[c.urn]; // moved to a folder that is not synced
      } else continue; // a folder you unticked is left as it is
      invalidate(c.urn);
    }
    for (const urn of res.deleted) {
      if (!D.conversations[urn] || recent(D.conversations[urn])) continue;
      delete D.conversations[urn];
      invalidate(urn);
    }
    D.sync.token = res.token;
    // Kept together, so a token is never stored without the changes it stands for.
    await store.save("conversations");
    await store.save("sync");
    refresh({ keepFocus: true });
  }

  // Reads your connections, so the To box can suggest them. A sync reads the ones added since the
  // last sync; the first sync and a full resync read them all, and drop anyone no longer connected.
  // If LinkedIn cannot list them, the sync goes on and the To box says why.
  async function syncConnections(mode) {
    const prev = D.sync.connections || {};
    const all = mode === "full" || !prev.lastSyncAt;
    const startedAt = Date.now();
    const seen = new Set();
    S.connectionsError = "";
    S.progress = "Syncing connections";
    renderStatus();
    let res;
    try {
      res = await client.walkConnections({
        stopBefore: all ? 0 : prev.lastSyncAt - OVERLAP_MS,
        shouldStop: () => S.stopRequested,
        onPage: (list, info) => {
          for (const c of list) { D.connections[c.urn] = c; seen.add(c.urn); }
          S.progress = "Syncing connections: " + info.total + " read";
          renderStatus();
          store.save("connections", 5000);
        },
      });
    } catch (e) {
      if (STOPS_READING.includes(e.code)) throw e;
      S.connectionsError = e.code === "connections-changed" ? e.message : "LinkedIn did not list your connections at the last sync, so only conversations are suggested. Sync again to retry.";
      await store.save("connections");
      return;
    }
    if (res.stopped) { await store.save("connections"); return; }
    // An empty list where several connections were stored is more likely a hiccup than the truth.
    const stored = Object.keys(D.connections);
    if (all && res.ended && (res.total || stored.length < 3)) {
      for (const urn of stored) if (!seen.has(urn)) delete D.connections[urn];
    }
    D.sync.connections = { lastSyncAt: startedAt, count: Object.keys(D.connections).length };
    await store.save("connections");
    await store.save("sync");
  }

  // Removes stored conversations that LinkedIn no longer lists. Only looks at the part of each
  // folder this sync read from start to finish: a conversation stored there but missing from
  // LinkedIn's list was deleted, or moved to a folder that is not synced.
  async function reconcile(walked, seen) {
    const local = Object.values(D.conversations);
    const gone = [];
    for (const c of local) {
      if (seen.has(c.urn)) continue;
      if (c.local && Date.now() - c.local < 10 * 60000) continue; // started, archived or moved here moments ago; LinkedIn's list may lag
      const w = walked[c.folder];
      if (!w) continue;
      // An empty answer for a folder that had several conversations is more likely a hiccup than the truth.
      if (!w.total && local.filter((x) => x.folder === c.folder).length >= 3) continue;
      if (w.ended || c.lastActivityAt > w.oldest) gone.push(c);
    }
    if (!gone.length) return;
    // A conversation that got a new message during the sync jumps to the top of its folder and
    // can be missed. Read the newest page of each affected folder once more before removing anything.
    for (const folderId of Array.from(new Set(gone.map((c) => c.folder)))) {
      if (S.stopRequested) return;
      await sleep(600);
      const page = await client.listConversationsPage(folderId);
      for (const c of page.conversations) { D.conversations[c.urn] = LIVE.keepRead(D.conversations[c.urn], c); seen.add(c.urn); invalidate(c.urn); }
    }
    for (const c of gone) {
      if (seen.has(c.urn)) continue;
      delete D.conversations[c.urn];
      invalidate(c.urn);
    }
  }

  // When the newest message is a LinkedIn notice ("Message request accepted"), the thread shows
  // who wrote last. Fetches a few of those threads after each sync.
  async function resolveUnknownStatus() {
    const todo = Object.values(D.conversations)
      .filter((c) => c.last && c.last.system && (!D.threads[c.urn] || D.threads[c.urn].fetchedAt < c.lastActivityAt))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(0, 25);
    for (let i = 0; i < todo.length; i++) {
      if (S.stopRequested) break;
      S.progress = "Checking who wrote last: " + (i + 1) + " of " + todo.length;
      renderStatus();
      try { await loadThread(todo[i].urn, { quiet: true }); } catch (e) { if (STOPS_READING.includes(e.code)) throw e; }
      await sleep(1200);
    }
  }

  // ---------- keeping up with LinkedIn while the page is open ----------
  //
  // The page syncs when it opens (unless turned off under More), and as soon as LinkedIn can be
  // reached if it couldn't be then. While it stays open it looks at the newest page of Focused,
  // Other and Message requests every minute (or as chosen under More), keeps what changed there,
  // and syncs when a page is not enough. A look never runs next to a sync, a download, archiving or
  // deleting, and gives way to any of them that starts. Messages being sent don't hold it up.

  const otherWork = () => !!S.busy;

  // Starts a sync nobody clicked for, unless something else is running or an earlier one failed
  // moments ago (then it is tried again later).
  function autoSync() {
    AUTO.resync = true;
    if (otherWork() || Date.now() < AUTO.retryAt) return false;
    AUTO.resync = false;
    sync("new", { auto: true });
    return true;
  }

  // Runs every few seconds: is a sync or a look due?
  async function autoTick() {
    if (AUTO.running || otherWork()) return;
    const now = Date.now();
    const gap = LIVE.checkGap(D.prefs, document.hidden);
    if (S.conn.state !== "ok") {
      // Only worth asking the tabs when something is waiting for LinkedIn.
      if (!AUTO.resync && !gap) return;
      if (now - AUTO.lastPing < (document.hidden ? LIVE.HIDDEN_MIN * 60000 : PING_MS)) return;
      AUTO.lastPing = now;
      AUTO.running = true;
      try { await checkConnection(); } finally { AUTO.running = false; }
      return;
    }
    if (AUTO.resync) { autoSync(); return; }
    if (!gap || !D.sync.lastSyncAt || now < AUTO.retryAt) return;
    if (now - Math.max(AUTO.lastCheck, D.sync.lastSyncAt) < gap) return;
    await checkForNew();
  }

  // Looks at the newest conversations of the folders where new messages land, one request per
  // folder, and keeps the ones that changed. Syncs instead when that page may not show every change.
  async function checkForNew() {
    if (AUTO.running || otherWork()) return;
    AUTO.running = true;
    AUTO.lastCheck = Date.now();
    try {
      await ensureReady();
      const folders = (D.prefs.syncFolders || []).filter((id) => LIVE.CHECK_FOLDERS.includes(id));
      // A folder that was never synced is read from start to finish first.
      if (folders.some((id) => !(D.sync.folders[id] && D.sync.folders[id].lastSyncAt))) { autoSync(); return; }
      const changed = new Map();
      let more = false;
      for (let i = 0; i < folders.length; i++) {
        if (i) await sleep(CHECK_GAP_MS);
        if (otherWork()) return;
        const page = await client.listConversationsPage(folders[i]);
        // Whatever started meanwhile reads LinkedIn itself; this look leaves everything to it.
        if (otherWork()) return;
        const res = LIVE.compare(D.conversations, page.conversations, { hasMore: !!page.nextCursor && page.received > 0, me: D.me && D.me.urn });
        // Another account's conversations: a sync checks who is signed in before anything is kept.
        if (res.foreign) { autoSync(); return; }
        for (const c of res.changed) changed.set(c.urn, c);
        if (!res.complete) more = true;
      }
      AUTO.checkedAt = Date.now();
      if (changed.size) {
        for (const c of changed.values()) { D.conversations[c.urn] = c; invalidate(c.urn); }
        store.save("conversations");
        refresh({ keepFocus: true });
        readOpen();
      }
      if (more) { autoSync(); return; }
      renderStatus();
      await freshenThreads(Array.from(changed.values()));
    } catch (e) {
      if (e.code === "no-tab") { setConn("no-tab", "No LinkedIn tab is open"); AUTO.resync = true; }
      else if (e.code === "signed-out") { setConn("signed-out", "Signed out of LinkedIn"); AUTO.resync = true; }
      else if (e.code === "rate-limited") { AUTO.retryAt = Date.now() + RATE_PAUSE_MS; showError(e); }
      // A short network problem: the next look tries again. Anything else: a sync says what is wrong.
      else if (e.code !== "network") autoSync();
    } finally {
      AUTO.running = false;
    }
  }

  // After a look: the open conversation shows its new messages, and a conversation whose newest
  // message is a LinkedIn notice shows who wrote last.
  async function freshenThreads(changed) {
    const active = S.active && changed.find((c) => c.urn === S.active);
    const notices = changed.filter((c) => c !== active && c.last && c.last.system && (!D.threads[c.urn] || D.threads[c.urn].fetchedAt < c.lastActivityAt)).slice(0, 5);
    const todo = (active ? [active] : []).concat(notices);
    for (let i = 0; i < todo.length; i++) {
      if (i) await sleep(1200);
      if (otherWork()) return;
      const t = D.threads[todo[i].urn];
      if (t && t.fetchedAt >= todo[i].lastActivityAt) continue;
      try { await loadThread(todo[i].urn, { quiet: true }); } catch (e) { if (STOPS_READING.includes(e.code)) return; }
    }
  }

  // Downloads the threads of `list` (the conversations a message filter can't decide on yet), or
  // else of the conversations the filter shows or might show, or else of all of them.
  async function downloadThreads(list) {
    if (S.busy) return;
    S.busy = "threads";
    S.stopRequested = false;
    hideError();
    refresh({ keepFocus: true });
    if (S.batch) renderSendDialog();
    try {
      await ensureReady();
      const scope = S.filtered.concat(S.maybe);
      const todo = list || (scope.length ? scope : Object.values(D.conversations));
      const need = todo.filter((c) => D.conversations[c.urn] && (list || !D.threads[c.urn] || D.threads[c.urn].fetchedAt < c.lastActivityAt || !view(c).msg.complete));
      let failed = 0;
      for (let i = 0; i < need.length; i++) {
        if (S.stopRequested) break;
        if (i) await sleep(1500);
        if (S.stopRequested) break;
        S.progress = "Downloading message text: " + (i + 1) + " of " + need.length;
        renderStatus();
        // A problem with one conversation is noted and skipped; one that affects every request stops the download.
        try { await loadThread(need[i].urn, { quiet: true }); } catch (e) { if (STOPS_READING.includes(e.code)) throw e; failed++; }
        // Matches show up while the download goes on.
        if ((i + 1) % 10 === 0 && i + 1 < need.length) refresh({ keepFocus: true });
      }
      if (failed) showError(new L.LinkedInError("partial", plural(failed, "conversation") + " could not be read. Select Download message text again to retry " + (failed === 1 ? "it." : "them.")));
    } catch (e) {
      showError(e);
    } finally {
      store.flush();
      S.busy = null;
      S.progress = "";
      refresh({ keepFocus: true });
      if (S.batch) renderSendDialog();
    }
  }

  // Starts over with the account that is signed in to LinkedIn now. Tags and notes are kept.
  async function switchAccount(me) {
    hideError();
    // Messages of the other account stop, and their tasks go.
    haltAll({ code: "account-changed", message: "" }, null);
    if (S.batch && S.batch.phase !== "compose") closeSendDialog();
    S.tasks.forEach((t) => { t.forget = true; });
    S.tasks = S.tasks.filter((t) => t.running);
    S.alertsHidden.clear();
    renderTasks();
    D.me = me;
    D.conversations = {};
    D.connections = {};
    D.threads = {};
    D.drafts = {};
    D.sync = { lastSyncAt: 0, folders: {} };
    S.selected.clear();
    S.active = null;
    invalidate();
    await Promise.all(["me", "conversations", "connections", "threads", "drafts", "sync"].map((k) => store.save(k)));
    refresh();
    sync("new");
  }

  // A note that something went as asked, with an optional button (Undo).
  function showNotice(text, label, fn) {
    S.error = null;
    clear(els.banner);
    els.banner.hidden = false;
    els.banner.classList.add("is-notice");
    els.banner.setAttribute("role", "status");
    els.banner.append(h("span", { class: "banner-text", text }));
    if (label && fn) els.banner.append(h("button", { class: "btn", type: "button", onclick: () => { hideError(); fn(); } }, label));
    els.banner.append(h("button", { class: "btn btn-quiet", type: "button", "aria-label": "Dismiss", onclick: hideError }, icon("close")));
  }

  function showError(e) {
    S.error = e;
    // Nothing more goes out from the account these conversations belong to.
    if (e.code === "account-changed") haltAll({ code: "account-changed", message: e.message || "" }, null);
    clear(els.banner);
    els.banner.hidden = false;
    els.banner.classList.remove("is-notice");
    els.banner.setAttribute("role", "alert");
    const detail = typeof e.detail === "string" && e.detail && e.detail.length < 160 && ["network", "no-tab", "storage"].includes(e.code) ? " (" + e.detail + ")" : "";
    els.banner.append(h("span", { class: "banner-text", text: (e.message || String(e)) + detail }));
    if (e.code === "no-tab") {
      els.banner.append(h("button", { class: "btn", type: "button", onclick: async () => {
        hideError();
        setConn("unknown", "Opening LinkedIn");
        const tab = await env.openLinkedIn();
        if (tab) await checkConnection(); else setConn("no-tab", "LinkedIn did not finish loading");
      } }, "Open LinkedIn"));
    }
    if (e.code === "account-changed" && e.me) {
      els.banner.append(h("button", { class: "btn", type: "button", title: "Removes the stored conversations of the other account. Tags and notes are kept.", onclick: () => switchAccount(e.me) }, "Switch to " + fullName(e.me)));
    }
    els.banner.append(h("button", { class: "btn btn-quiet", type: "button", "aria-label": "Dismiss", onclick: hideError }, icon("close")));
    if (e.code === "signed-out") setConn("signed-out", "Signed out of LinkedIn");
    if (e.code === "no-tab") setConn("no-tab", "No LinkedIn tab is open");
  }

  function hideError() { S.error = null; els.banner.hidden = true; clear(els.banner); }

  // ---------- status bar ----------

  function renderStatus() {
    clear(els.status);
    const conn = h("span", { class: "st-conn st-" + S.conn.state }, h("span", { class: "st-dot", "aria-hidden": "true" }), S.conn.text);
    if (S.conn.state === "no-tab") {
      conn.append(h("button", { class: "linklike", type: "button", onclick: async () => {
        setConn("unknown", "Opening LinkedIn");
        const tab = await env.openLinkedIn();
        if (tab) await checkConnection(); else setConn("no-tab", "LinkedIn did not finish loading");
      } }, "Open LinkedIn"));
    }
    const prog = h("span", { class: "st-progress", "aria-live": "polite" });
    if (S.busy) {
      prog.append(h("span", { class: "spinner", "aria-hidden": "true" }), S.progress || "Working");
      prog.append(h("button", { class: "linklike", type: "button", onclick: () => {
        S.stopRequested = true;
        S.progress = "Stopping after the current request";
        renderStatus();
      } }, "Stop"));
    }
    // The last sync, or the last look for new messages when that came after it.
    const checked = AUTO.checkedAt > D.sync.lastSyncAt;
    const at = checked ? AUTO.checkedAt : D.sync.lastSyncAt;
    const rel = at ? relTime(at) : "";
    const verb = checked ? "Checked" : "Synced";
    const last = at ? (rel === "now" ? verb + " just now" : /^\d+m$/.test(rel) ? verb + " " + rel + " ago" : verb + " " + rel) : "Not synced yet";
    const every = LIVE.checkMinutes(D.prefs);
    const tip = !D.sync.lastSyncAt ? "" : "Last sync: " + fullTime(D.sync.lastSyncAt) + (checked ? ". Last looked for new messages: " + fullTime(AUTO.checkedAt) : "") +
      (every ? ". Looks for new messages " + (every === 1 ? "every minute" : "every " + every + " minutes") + " while this page is open." : ".");
    els.status.append(conn, prog, h("span", { class: "st-right", title: tip }, last));
    // What starts a task waits for the one running, and its tooltip says so.
    const wait = waitingFor();
    for (const b of [els.syncBtn, ...(els.taskItems || [])]) { b.disabled = !!wait; b.title = wait || b.dataset.tip || ""; }
  }

  // ---------- refresh ----------

  function refresh(opts) {
    applyFilter();
    renderSide();
    renderList();
    renderDetail();
    renderStatus();
    renderDiag();
    if (opts && opts.keepFocus && document.activeElement && document.activeElement.classList && document.activeElement.classList.contains("row")) focusRow();
  }

  // ---------- keyboard ----------

  function onKey(ev) {
    // Leave browser shortcuts (Ctrl+K, Ctrl+J, ...) and open dialogs alone.
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (els.help.open || els.sendDlg.open || els.delDlg.open || els.passDlg.open) return;
    const t = ev.target;
    const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
    if (ev.key === "/" && !typing) { ev.preventDefault(); els.qinput.focus(); els.qinput.select(); return; }
    if (ev.key === "?" && !typing) { ev.preventDefault(); els.help.showModal(); return; }
    if (ev.key === "n" && !typing) { ev.preventDefault(); openSendDialog(false); return; }
    if (typing) return;
    const n = S.filtered.length;
    if ((ev.key === "j" || ev.key === "ArrowDown") && n) { ev.preventDefault(); S.focus = Math.min(n - 1, S.focus + 1); updateRowFocus(); return; }
    if ((ev.key === "k" || ev.key === "ArrowUp") && n) {
      ev.preventDefault();
      if (S.focus <= 0) { els.qinput.focus(); return; }
      S.focus = S.focus - 1; updateRowFocus(); return;
    }
    if ((ev.key === "Enter" || ev.key === "o") && S.focus >= 0 && S.filtered[S.focus]) { ev.preventDefault(); openConversation(S.filtered[S.focus].urn); return; }
    // With Shift held, the key arrives as "X".
    if ((ev.key === "x" || ev.key === "X") && S.focus >= 0 && S.filtered[S.focus]) {
      ev.preventDefault();
      const urn = S.filtered[S.focus].urn;
      toggleSelect(urn, S.focus, ev.shiftKey, !S.selected.has(urn));
      return;
    }
    if (ev.key === "e") {
      ev.preventDefault();
      const urns = keyTargets();
      const convs = urns.map((u) => D.conversations[u]);
      if (convs.some(canArchive)) archive(urns, true);
      else if (convs.some(canUnarchive)) archive(urns, false);
      return;
    }
    if (ev.key === "#" || ev.key === "Delete") { ev.preventDefault(); confirmDelete(keyTargets()); return; }
    if (ev.key === "Escape") {
      if (S.selected.size) { S.selected.clear(); refresh(); return; }
      if (S.active) { S.active = null; refresh(); return; }
    }
  }

  function updateRowFocus() {
    els.listBody.querySelectorAll("tr.row").forEach((r) => r.setAttribute("tabindex", r.dataset.index === String(S.focus) ? "0" : "-1"));
    focusRow();
  }

  // ---------- start ----------

  async function start(root) {
    // Two open copies would overwrite each other's tags and notes.
    const other = env.otherAppTab ? await env.otherAppTab() : null;
    if (other) {
      root.appendChild(h("div", { class: "empty" },
        h("h2", { text: "The Inbox Manager is already open in another tab" }),
        h("p", { text: "Use that tab so your tags, notes and drafts stay in one place." }),
        h("button", { class: "btn btn-primary", type: "button", onclick: () => env.focusTab(other) }, "Go to that tab")));
      return;
    }
    // Shows the lock (or, the first time, sets up encryption) and loads what is stored.
    await lock.gate(root);
    client.setQueryIds(D.queryIds);
    if (D.me) client.setMe(D.me.urn);
    buildShell(root);
    els.qinput.value = D.prefs.query || "";
    els.qinput.addEventListener("input", onQueryInput);
    els.qinput.addEventListener("keydown", onQueryKey);
    els.qinput.addEventListener("scroll", syncScroll);
    els.qinput.addEventListener("keyup", (ev) => { if (ev.key === "ArrowLeft" || ev.key === "ArrowRight" || ev.key === "Home" || ev.key === "End") { renderDiag(); openSuggest(); } });
    els.qinput.addEventListener("click", () => { renderDiag(); openSuggest(); });
    els.qinput.addEventListener("focus", () => renderDiag());
    els.qinput.addEventListener("blur", () => { setTimeout(closeSuggest, 120); renderDiag(); });
    els.qclear.addEventListener("click", () => { setQuery(""); els.qinput.focus(); });
    els.syncBtn.addEventListener("click", () => sync("new"));
    els.helpBtn.addEventListener("click", () => els.help.showModal());
    els.sideToggle.addEventListener("click", () => document.body.classList.toggle("side-open"));
    document.addEventListener("keydown", onKey);
    if (env.onStorageChanged) env.onStorageChanged((changes) => { if (changes.queryIds) { D.queryIds = changes.queryIds.newValue || {}; client.setQueryIds(D.queryIds); } });
    // Write anything still waiting to be saved when the tab closes.
    window.addEventListener("pagehide", () => { store.flush(); });
    // Coming back to the tab looks for new messages right away when a look is due.
    document.addEventListener("visibilitychange", () => { if (document.hidden) store.flush(); else { autoTick(); readOpen(); } });
    // Coming back to the window reads what arrived in the open conversation meanwhile.
    window.addEventListener("focus", readOpen);
    // Closing the tab stops every task that is sending, so Firefox asks first.
    window.addEventListener("beforeunload", (ev) => { if (sending()) { ev.preventDefault(); ev.returnValue = ""; } });
    // Keeps "5m" and "Synced 5m ago" current.
    setInterval(() => {
      if (document.hidden) return;
      renderStatus();
      if (!S.busy && Date.now() - S.lastListRender > 5 * 60000) refresh({ keepFocus: true });
    }, 60000);
    // Locks after the time you chose without use, but never in the middle of a sync or a send.
    lock.watch(() => !!S.busy || sending());
    // Notifications about tasks: whether Firefox allows them, and a click on one opens its task.
    if (env.notifyAllowed) env.notifyAllowed().then((ok) => { S.notifyAllowed = !!ok; renderTasks(); }).catch(() => {});
    if (env.onNotifyClick) env.onNotifyClick((id) => {
      const m = /^task-(\d+)$/.exec(id || "");
      if (!m) return;
      if (env.focusSelf) env.focusSelf().catch(() => {});
      openTask(S.tasks.find((t) => t.id === Number(m[1])));
    });
    renderQueryHighlight();
    refresh();
    renderTasks();
    if (lock.created && !lock.hasPassphrase()) {
      showNotice("Your inbox is now stored encrypted on this computer. Set a passphrase so nobody who copies your Firefox profile can read it.", "Set a passphrase", () => openPassDialog("set"));
    }
    if (store.unreadable.length) {
      showError(new L.LinkedInError("storage", "Some stored data could not be decrypted and was left out: " + store.unreadable.join(", ") + "."));
    }
    // Syncs when the page opens (the first time always), as soon as a LinkedIn tab answers.
    AUTO.resync = D.prefs.syncOnOpen !== false || !D.sync.lastSyncAt;
    await checkConnection();
    if (!AUTO.stopped) AUTO.timer = setInterval(autoTick, AUTO_TICK_MS);
  }

  LIM.app = {
    start, sync, loadThread, _state: S, _data: D, _client: client, _store: store, _lock: lock,
    // Tests: run a step now, or stop the timer so nothing happens by itself.
    _auto: { state: AUTO, tick: autoTick, check: checkForNew, stop: () => { AUTO.stopped = true; clearInterval(AUTO.timer); AUTO.timer = null; } },
  };
})(window.LIM = window.LIM || {});
