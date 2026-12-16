// Keeping up with LinkedIn while the Inbox Manager is open: between syncs, the page looks at the
// newest conversations of the folders where new messages land, and keeps what changed.
(function (LIM) {
  "use strict";

  // How often to look, as the More menu offers it. 0 = never.
  const CHECK_CHOICES = [
    { min: 1, label: "Every minute" },
    { min: 2, label: "Every 2 minutes" },
    { min: 5, label: "Every 5 minutes" },
    { min: 15, label: "Every 15 minutes" },
    { min: 0, label: "Never" },
  ];
  const DEFAULT_CHECK_MIN = 1;
  // While the tab is in the background, look at most this often. Coming back to it looks at once.
  const HIDDEN_MIN = 5;
  // New messages land here; a reply to an archived conversation moves it back to the inbox.
  const CHECK_FOLDERS = ["focused", "other", "requests"];
  // A conversation archived or moved here moments ago: LinkedIn's lists can take a while to show it.
  const LOCAL_GRACE_MS = 10 * 60000;

  const MAILBOX = /^urn:li:msg_conversation:\((urn:li:fsd_profile:[A-Za-z0-9_-]+),/;
  // The account a conversation belongs to, from its ID, or null.
  function mailboxOf(urn) {
    const m = typeof urn === "string" ? urn.match(MAILBOX) : null;
    return m ? m[1] : null;
  }

  function checkMinutes(prefs) {
    const v = prefs ? prefs.checkMinutes : undefined;
    return CHECK_CHOICES.some((c) => c.min === v) ? v : DEFAULT_CHECK_MIN;
  }

  // How long after the last look the next one is due, in milliseconds; 0 = never.
  function checkGap(prefs, hidden) {
    const min = checkMinutes(prefs);
    if (!min) return 0;
    return (hidden ? Math.max(min, HIDDEN_MIN) : min) * 60000;
  }

  // What a quick look compares: new activity, read state and folder. Names and pictures change
  // rarely (and picture links change on every answer), so a sync picks those up.
  function signature(c) {
    return [c.lastActivityAt, c.unread, c.read !== false, (c.categories || []).join(","), (c.last && c.last.urn) || ""].join("|");
  }

  // A conversation marked read here moments ago (readHere: when): LinkedIn's lists can take a
  // while to show it, so a copy from LinkedIn that has no newer activity but still says unread is
  // kept read. Returns `fresh`, or a read copy of it.
  function keepRead(stored, fresh, now) {
    if (!stored || !fresh || !stored.readHere || (now || Date.now()) - stored.readHere >= LOCAL_GRACE_MS) return fresh;
    if (fresh.lastActivityAt > stored.lastActivityAt || !(fresh.unread > 0 || fresh.read === false)) return fresh;
    return Object.assign({}, fresh, { unread: 0, read: true, readHere: stored.readHere });
  }

  // Compares the newest page of a folder with what is stored here.
  //   stored: conversations by URN. page: the page's conversations, newest first.
  //   o.hasMore: LinkedIn has more after this page. o.me: your profile URN. o.now: the time.
  // Returns { changed: the page's conversations to store, complete: false when there can be more
  // changes than this page shows (then a sync reads the rest), foreign: true when a conversation
  // belongs to another account }.
  function compare(stored, page, o) {
    const opts = o || {};
    const now = opts.now || Date.now();
    const changed = [];
    let known = false;
    let foreign = false;
    for (const c of page || []) {
      if (!c || !c.urn) continue;
      const box = mailboxOf(c.urn);
      if (opts.me && box && box !== opts.me) { foreign = true; continue; }
      const s = stored[c.urn];
      if (!s) { changed.push(c); continue; }
      if (c.lastActivityAt > s.lastActivityAt) { changed.push(c); continue; }
      // The page reached a conversation with no new activity: everything after it is older still.
      known = true;
      if (s.local && now - s.local < LOCAL_GRACE_MS) continue;
      const f = keepRead(s, c, now);
      if (signature(f) !== signature(s)) changed.push(f);
    }
    return { changed, complete: known || !opts.hasMore, foreign };
  }

  LIM.live = { CHECK_CHOICES, DEFAULT_CHECK_MIN, HIDDEN_MIN, CHECK_FOLDERS, LOCAL_GRACE_MS, mailboxOf, checkMinutes, checkGap, signature, keepRead, compare };
})(window.LIM = window.LIM || {});
