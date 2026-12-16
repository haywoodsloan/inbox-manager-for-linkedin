// Sending one message to several conversations, one at a time, with a pause between sends.
// No DOM here: the Inbox Manager page supplies the send function and draws the progress.
(function (LIM) {
  "use strict";

  // Conversations per batch. Temporarily 500 so Sloan can test large batches by hand
  // (raised to 100 on 2026-12-14, to 500 on 2026-12-16); it goes back to 10 once that's done.
  const MAX_BATCH = 500;
  const GAP_MS = 10000;   // pause between two sends

  // Problems that affect every send. The batch stops instead of repeating the same failure.
  // file-refused: LinkedIn did not take the attached file, so it would refuse it for everyone.
  const STOPS_BATCH = ["rate-limited", "signed-out", "no-tab", "network", "unconfirmed", "no-me", "account-changed", "file-refused"];

  // Can the Inbox Manager send to this conversation? Returns { ok, reason }.
  function eligibility(conv) {
    if (!conv) return { ok: false, reason: "This conversation is no longer in your inbox." };
    if (conv.folder === "requests") return { ok: false, reason: "Message request. Accept it in LinkedIn before replying." };
    if (conv.folder === "spam") return { ok: false, reason: "In your Spam folder." };
    if (!conv.participants || !conv.participants.length) return { ok: false, reason: "No one else is in this conversation." };
    if (conv.noReply) return { ok: false, reason: "LinkedIn has turned off replies here." };
    return { ok: true, reason: "" };
  }

  // One entry per recipient: a conversation (urn), or a person with no conversation yet
  // (recipientUrn): a connection, someone else reached by a message request
  // (requestContextUrn), or someone reached by InMail (inmail; free when LinkedIn says it uses
  // no credit). Every entry is sent on its own, so message requests and InMail can share a batch
  // with anyone else. Each keeps its own message ID so a repeat can be recognized by LinkedIn.
  // A group entry (group: true, recipientUrns, people, covers) is one message that starts a
  // group conversation with all of them; covers lists the conversations it stands in for.
  function createItems(list, newToken) {
    return list.map((x) => {
      const isGroup = !x.urn && !!x.group && Array.isArray(x.recipientUrns) && x.recipientUrns.length > 1;
      const isRequest = !isGroup && !x.urn && !!x.recipientUrn && !!x.requestContextUrn;
      const isInmail = !isGroup && !x.urn && !!x.recipientUrn && !isRequest && !!x.inmail;
      return {
        urn: x.urn || null,
        recipientUrn: (!isGroup && x.recipientUrn) || null,
        recipientUrns: isGroup ? x.recipientUrns.slice() : null,
        requestContextUrn: (isRequest && x.requestContextUrn) || null,
        isNew: isGroup || (!x.urn && !!x.recipientUrn),
        isGroup,
        people: isGroup && Array.isArray(x.people) ? x.people.slice() : null,
        covers: isGroup && Array.isArray(x.covers) ? x.covers.filter(Boolean) : [],
        isRequest,
        isInmail,
        free: isInmail && x.free === true,
        person: x.person || null,
        name: x.name,
        state: "waiting",
        attempts: 0,
        originToken: newToken(),
        error: "",
        code: "",
        at: 0,
      };
    });
  }

  // Can this recipient be in a new group conversation? LinkedIn starts group conversations with
  // your 1st-degree connections only. `conv` is the stored conversation for an entry that has
  // one. Returns { ok, urn (the person's profile), person, reason }.
  function groupMember(item, conv) {
    const no = (reason) => ({ ok: false, urn: null, person: null, reason });
    const notConnected = "Not one of your connections. LinkedIn only starts group conversations with connections.";
    if (!item) return no("Not in the list.");
    if (item.isGroup) return no("Already a group message.");
    if (item.isRequest || item.isInmail) return no(notConnected);
    if (item.urn) {
      if (!conv) return no("This conversation is no longer in your inbox.");
      if (conv.group) return no("Already a group conversation. Send separately to write into it.");
      const ps = Array.isArray(conv.participants) ? conv.participants : [];
      const p = ps.length === 1 ? ps[0] : null;
      if (!p || !/^urn:li:fsd_profile:[A-Za-z0-9_-]+$/.test(p.urn || "")) return no("Not a person LinkedIn can add to a group conversation.");
      if (p.distance && p.distance !== "DISTANCE_1") return no(notConnected);
      return { ok: true, urn: p.urn, person: p, reason: "" };
    }
    if (item.isNew && item.recipientUrn) return { ok: true, urn: item.recipientUrn, person: item.person || null, reason: "" };
    return no("Not a person LinkedIn can add to a group conversation.");
  }

  // InMail credits the entries still to be sent would use. Free InMail uses none.
  function creditsNeeded(items) {
    return items.filter((i) => i.isInmail && !i.free && ["waiting", "failed", "not-sent"].includes(i.state)).length;
  }

  function summarize(items) {
    const count = (s) => items.filter((i) => i.state === s).length;
    return { sent: count("sent"), failed: count("failed"), unknown: count("unknown"), notSent: count("not-sent"), waiting: count("waiting") };
  }

  // Puts entries that were refused or never attempted back in line. Entries whose result is
  // unknown stay as they are: the message may already be in the conversation.
  function requeue(items) {
    let n = 0;
    for (const it of items) {
      if (it.state === "failed" || it.state === "not-sent") { it.state = "waiting"; it.error = ""; it.code = ""; n++; }
    }
    return n;
  }

  // opts: { send(item, text, { originToken, dedupe }), gapMs, sleep(ms), onUpdate(items), shouldStop() }
  async function runBatch(items, text, opts) {
    const o = opts || {};
    const gap = o.gapMs == null ? api.GAP_MS : o.gapMs;
    const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const stopNow = () => !!(o.shouldStop && o.shouldStop());
    const notify = () => { if (o.onUpdate) o.onUpdate(items); };
    const queue = items.filter((i) => i.state === "waiting");
    let halted = "";
    for (let k = 0; k < queue.length; k++) {
      const it = queue[k];
      if (halted || stopNow()) { it.state = "not-sent"; continue; }
      it.state = "sending";
      it.attempts++;
      notify();
      try {
        const r = await o.send(it, text, { originToken: it.originToken, dedupe: it.attempts > 1 });
        it.state = "sent";
        it.at = (r && r.at) || Date.now();
        it.error = "";
        it.code = "";
      } catch (e) {
        it.code = (e && e.code) || "error";
        it.error = (e && e.message) || String(e);
        it.state = it.code === "unconfirmed" ? "unknown" : "failed";
        if (STOPS_BATCH.includes(it.code)) halted = it.code;
      }
      notify();
      if (k < queue.length - 1 && !halted) {
        // Wait in short steps so Stop takes effect quickly.
        for (let waited = 0; waited < gap && !stopNow(); waited += 250) await sleep(Math.min(250, gap - waited));
      }
    }
    notify();
    return Object.assign(summarize(items), { halted, stopped: stopNow() });
  }

  const api = { MAX_BATCH, GAP_MS, STOPS_BATCH, eligibility, createItems, groupMember, creditsNeeded, summarize, requeue, runBatch };
  LIM.send = api;
})(window.LIM = window.LIM || {});
