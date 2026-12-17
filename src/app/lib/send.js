// Sending one message to several conversations, one at a time, with a pause between sends.
// No DOM here: the Inbox Manager page supplies the send function and draws the progress.
(function (LIM) {
  "use strict";

  // Conversations per batch. Temporarily 500 so Sloan can test large batches by hand
  // (raised to 100 on 2026-12-14, to 500 on 2026-12-16); it goes back to 10 once that's done.
  const MAX_BATCH = 500;
  // Pause between two sends: GAP_MS plus a random part of WOBBLE_MS, picked afresh for every
  // message, so messages leave 5 to 8 seconds apart (10 s flat until 0.23.0, 5 s flat in 0.23.1).
  const GAP_MS = 5000;
  const WOBBLE_MS = 3000;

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

  // One pause between two sends, in ms: gapMs plus a random part of wobbleMs. Both are read when
  // the pause is picked, so a change to GAP_MS or WOBBLE_MS applies to the next pause.
  function pickGap(o, r) {
    const opts = o || {};
    const gap = opts.gapMs == null ? api.GAP_MS : opts.gapMs;
    const wobble = opts.wobbleMs == null ? api.WOBBLE_MS : opts.wobbleMs;
    const rand = r == null ? (opts.random || Math.random)() : r;
    return gap + Math.round(Math.min(Math.max(rand, 0), 1) * wobble);
  }

  // The pause between sends in words: "5 to 8 seconds", or "5 seconds" when it does not vary.
  function gapText() {
    const lo = Math.round(api.GAP_MS / 1000), hi = Math.round((api.GAP_MS + api.WOBBLE_MS) / 1000);
    return hi > lo ? lo + " to " + hi + " seconds" : lo + (lo === 1 ? " second" : " seconds");
  }

  // The average pause, for estimates of how long sending will take.
  function averageGap() {
    return api.GAP_MS + api.WOBBLE_MS / 2;
  }

  // opts: { send(item, text, { originToken, dedupe }), gapMs, wobbleMs, random(), sleep(ms),
  // onUpdate(items), shouldStop(), pacer, skip(item) }.
  // pacer (see createPacer): every batch that shares it takes turns, so messages leave one gap apart
  // however many batches are running. Without one, the batch pauses between its own sends: gapMs
  // plus a random part of wobbleMs (GAP_MS and WOBBLE_MS by default), picked for each pause.
  // skip(item): checked right before an entry is sent; returning an error marks the entry failed
  // without sending it (its conversation was deleted meanwhile, say). It takes no time off the pace.
  async function runBatch(items, text, opts) {
    const o = opts || {};
    const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const stopNow = () => !!(o.shouldStop && o.shouldStop());
    const notify = () => { if (o.onUpdate) o.onUpdate(items); };
    const pacer = o.pacer || null;
    const queue = items.filter((i) => i.state === "waiting");
    let halted = "";
    for (let k = 0; k < queue.length; k++) {
      const it = queue[k];
      if (halted || stopNow()) { it.state = "not-sent"; continue; }
      // With a pacer, an entry stays waiting until it is this batch's turn.
      if (pacer && !(await pacer.turn(stopNow))) { it.state = "not-sent"; continue; }
      let went = true;
      try {
        const skip = o.skip ? o.skip(it) : null;
        if (skip) {
          went = false;
          it.code = skip.code || "error";
          it.error = skip.message || String(skip);
          it.state = "failed";
          notify();
          continue;
        }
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
      } finally {
        if (pacer) pacer.done(went);
      }
      notify();
      if (!pacer && k < queue.length - 1 && !halted) {
        const gap = pickGap(o);
        // Wait in short steps so Stop takes effect quickly.
        for (let waited = 0; waited < gap && !stopNow(); waited += 250) await sleep(Math.min(250, gap - waited));
      }
    }
    notify();
    return Object.assign(summarize(items), { halted, stopped: stopNow() });
  }

  // One line for every batch that is sending: a batch waits for its turn, sends one message, and
  // gives the turn back. The next turn starts a gap after the last message went out, so several
  // batches together still send one message per gap. First come, first served, so running batches
  // take turns one message each. o: { gapMs, wobbleMs, random(), sleep(ms), now(), step }. Each
  // gap is gapMs plus a random part of wobbleMs (GAP_MS and WOBBLE_MS by default); the random part
  // is picked when a message goes out, and gapMs and wobbleMs are read each time they are needed,
  // so a change to GAP_MS or WOBBLE_MS applies at once. step: how often a waiting caller looks
  // again (250 ms).
  function createPacer(o) {
    const opts = o || {};
    const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const now = opts.now || (() => Date.now());
    const step = opts.step || 250;
    const line = [];
    let held = false;
    let last = -Infinity; // when the last message went out
    let rand = 0;         // the random part of the gap after it
    let seq = 0;
    // Resolves true once it is this caller's turn, or false (and leaves the line) when
    // shouldStop() turns true first. Looks at shouldStop at least every `step`.
    async function turn(shouldStop) {
      const stop = () => !!(shouldStop && shouldStop());
      const me = ++seq;
      line.push(me);
      try {
        for (;;) {
          if (stop()) return false;
          if (!held && line[0] === me) {
            const wait = last + pickGap(opts, rand) - now();
            if (wait <= 0) { held = true; return true; }
            await sleep(Math.min(step, wait));
          } else {
            await sleep(step);
          }
        }
      } finally {
        const i = line.indexOf(me);
        if (i >= 0) line.splice(i, 1);
      }
    }
    // Gives the turn back. went: false when nothing was sent, so the next turn need not wait.
    function done(went) {
      held = false;
      if (went !== false) { last = now(); rand = (opts.random || Math.random)(); }
    }
    return { turn, done, get waiting() { return line.length; }, get held() { return held; } };
  }

  // Where a started batch stands: sending, stopping, halted (stopped by a problem that affects
  // every message), stopped (by you), issues (finished with some not sent), or done (all sent).
  // task: { items, running, stop, haltNow, halt, stopped }.
  function taskStatus(task) {
    const sum = summarize(task.items);
    let state;
    if (task.running) state = task.stop || task.haltNow ? "stopping" : "sending";
    else if (task.halt) state = "halted";
    else if (task.stopped) state = "stopped";
    else if (sum.failed || sum.unknown || sum.notSent || sum.waiting) state = "issues";
    else state = "done";
    return { state, sum };
  }

  // Milliseconds until batch `index` is done, when the running batches have `left[i]` messages
  // still to send each and take turns: every other batch sends as many as this one has left (or
  // all of its own, if fewer) in between. gapMs: the time per message, the average pause by default.
  function timeLeft(left, index, gapMs) {
    const gap = gapMs == null ? averageGap() : gapMs;
    const mine = left[index] || 0;
    if (!mine) return 0;
    let turns = mine;
    left.forEach((n, i) => { if (i !== index) turns += Math.min(n || 0, mine); });
    return turns * gap;
  }

  // Why a batch stopped by itself, in a few words, for a problem that affects every message.
  const HALT_REASON = {
    "rate-limited": "LinkedIn is limiting how fast you can send",
    "signed-out": "LinkedIn is signed out",
    "no-tab": "no LinkedIn tab is open",
    network: "LinkedIn could not be reached",
    unconfirmed: "LinkedIn did not confirm a message",
    "account-changed": "LinkedIn is signed in to another account",
    "file-refused": "LinkedIn did not take a file",
    "no-credits": "there are not enough InMail credits",
    "no-me": "your LinkedIn profile is not loaded",
  };

  // Problems that stop every running batch, not only the one that met it: sending more into the
  // same wall would only repeat it.
  const STOPS_ALL = ["rate-limited", "signed-out", "no-tab", "network", "account-changed", "no-me"];

  const api = { MAX_BATCH, GAP_MS, WOBBLE_MS, pickGap, gapText, averageGap, STOPS_BATCH, STOPS_ALL, HALT_REASON, eligibility, createItems, groupMember, creditsNeeded, summarize, requeue, runBatch, createPacer, taskStatus, timeLeft };
  LIM.send = api;
})(window.LIM = window.LIM || {});
