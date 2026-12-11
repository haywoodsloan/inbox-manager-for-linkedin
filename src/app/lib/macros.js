// Macros in a message, such as {firstName}: each person gets the text with their own name filled in.
// Tokenizing keeps character positions so the message box can color each macro and point at
// mistakes, the same way the search bar does with filters. No DOM here.
(function (LIM) {
  "use strict";

  // In the order suggestions list them.
  const MACROS = {
    firstName: { help: "Their first name" },
    lastName: { help: "Their last name" },
    fullName: { help: "Their first and last name" },
  };
  const IDS = Object.keys(MACROS);

  // Other ways of writing the same macro, compared without case, spaces, _ or -.
  const ALIASES = {
    firstname: "firstName", first: "firstName",
    lastname: "lastName", last: "lastName", surname: "lastName",
    fullname: "fullName", full: "fullName", name: "fullName",
  };
  const ALIAS_KEYS = Object.keys(ALIASES);

  const MAX_INNER = 40;
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const keyOf = (s) => String(s).toLowerCase().replace(/[\s_-]+/g, "");
  const idOf = (inner) => { const k = keyOf(inner); return k && has(ALIASES, k) ? ALIASES[k] : null; };
  const label = (id) => "{" + id + "}";
  // Text in braces that reads like a macro name, one or two words ({firstNme}, {company name}),
  // is taken as a macro, so a typo can't go out to everyone. Anything else in braces, like { },
  // {:-)} or { return x }, stays plain text.
  const NAMEISH = /^(?=.{1,24}$)[A-Za-z][A-Za-z0-9_.-]*( [A-Za-z0-9_.-]+)?$/;

  function levenshtein(a, b) {
    const m = a.length, n = b.length;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[n];
  }

  // The macro a misspelled name most likely meant, or null.
  function closest(inner) {
    const k = keyOf(inner);
    if (!k) return null;
    let best = null, bestD = Infinity;
    for (const a of ALIAS_KEYS) {
      const d = levenshtein(k, a);
      if (d < bestD) { bestD = d; best = ALIASES[a]; }
    }
    return bestD <= Math.max(2, Math.floor(k.length / 3)) ? best : null;
  }

  // The macros a word typed after { could still become, in the order they are listed.
  function startsOf(word) {
    const k = keyOf(word);
    return k ? IDS.filter((id) => ALIAS_KEYS.some((a) => ALIASES[a] === id && a.startsWith(k))) : [];
  }
  const either = (ids) => ids.length < 2 ? ids.map(label).join("") : ids.slice(0, -1).map(label).join(", ") + " or " + label(ids[ids.length - 1]);

  // Splits a message into text and macro tokens that cover every character exactly once.
  // Returns { tokens, macros, errors, used }: used lists each macro id that appears, in order.
  function parse(text) {
    const s = typeof text === "string" ? text : "";
    const tokens = [];
    let last = 0;
    const pushText = (end) => { if (end > last) tokens.push({ type: "text", start: last, end, raw: s.slice(last, end) }); };
    const pushMacro = (start, end, id, diag) => {
      pushText(start);
      const tk = { type: "macro", start, end, raw: s.slice(start, end), id };
      if (diag) tk.diag = diag;
      tokens.push(tk);
      last = end;
    };
    let i = s.indexOf("{");
    while (i !== -1) {
      const ahead = s.slice(i, i + MAX_INNER + 4);
      // {{firstName}}, as other tools write it, means the same.
      const double = /^\{\{([^{}\r\n]*)\}\}/.exec(ahead);
      if (double && idOf(double[1])) {
        pushMacro(i, i + double[0].length, idOf(double[1]), null);
        i = s.indexOf("{", last);
        continue;
      }
      const closed = /^\{([^{}\r\n]*)\}/.exec(ahead);
      if (closed && (idOf(closed[1]) || NAMEISH.test(closed[1]))) {
        const id = idOf(closed[1]);
        let diag = null;
        if (!id) {
          const guess = closest(closed[1]);
          diag = { level: "error", message: "Unknown macro " + closed[0] + ". " + (guess ? "Did you mean " + label(guess) + "?" : "Use " + either(IDS) + ".") };
        }
        pushMacro(i, i + closed[0].length, id, diag);
        i = s.indexOf("{", last);
        continue;
      }
      // { followed by a macro's name, or the start of one, but never closed.
      const open = /^\{([A-Za-z][A-Za-z0-9_-]*)/.exec(ahead);
      const meant = !closed && open ? startsOf(open[1]) : [];
      if (meant.length) {
        const id = idOf(open[1]);
        pushMacro(i, i + open[0].length, null, {
          level: "error",
          message: id ? "Close the macro with }: " + label(id) : "Finish the macro: " + either(meant),
        });
        i = s.indexOf("{", last);
        continue;
      }
      i = s.indexOf("{", i + 1);
    }
    pushText(s.length);
    const macros = tokens.filter((t) => t.type === "macro");
    const used = [];
    for (const t of macros) if (t.id && !used.includes(t.id)) used.push(t.id);
    return { tokens, macros, errors: macros.filter((t) => t.diag), used };
  }

  // A person's name parts. Takes the people stored for conversations and the ones looked up
  // from profile links ({ first, last, name }). "LinkedIn member" is LinkedIn's stand-in for a
  // missing name, so it fills in nothing.
  function namesOf(person) {
    const p = person || {};
    const clean = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
    let first = clean(p.first);
    let last = clean(p.last);
    let full = clean(p.name);
    if (full === "LinkedIn member" && !first && !last) full = "";
    if (!first && !last && full) {
      const parts = full.split(" ");
      first = parts[0];
      last = parts.slice(1).join(" ");
    }
    if (!full) full = (first + " " + last).trim();
    return { firstName: first, lastName: last, fullName: full };
  }

  // The message as this person gets it. Unknown or unfinished macros are left as typed;
  // the dialog does not send while there are any.
  function fill(text, person) {
    const names = namesOf(person);
    return parse(text).tokens.map((t) => (t.type === "macro" && t.id ? names[t.id] : t.raw)).join("");
  }

  // The macros in `text` that would be empty for this person.
  function missing(text, person) {
    const names = namesOf(person);
    return parse(text).used.filter((id) => !names[id]);
  }

  // Suggestions for the word being typed after {. Returns { from, to, items } or null.
  // from..to is the part to replace, including a } that is already there.
  function suggest(text, caret) {
    const s = typeof text === "string" ? text : "";
    const c = Math.max(0, Math.min(caret == null ? s.length : caret, s.length));
    const m = /\{([A-Za-z0-9_-]{0,40})$/.exec(s.slice(Math.max(0, c - MAX_INNER - 1), c));
    if (!m) return null;
    const after = /^[A-Za-z0-9_-]*\}?/.exec(s.slice(c))[0];
    const word = m[1] + after.replace(/\}$/, "");
    if (after.endsWith("}") && idOf(word)) return null; // already a finished macro
    const typed = keyOf(word);
    const items = IDS.filter((id) => !typed || ALIAS_KEYS.some((a) => ALIASES[a] === id && a.startsWith(typed)))
      .map((id) => ({ id, label: label(id), insert: label(id), detail: MACROS[id].help }));
    return items.length ? { from: c - m[0].length, to: c + after.length, items } : null;
  }

  // What the macro at the caret does, or what is wrong with it: { level, text } or null.
  // `sample` is a person to show the value for, such as the first one in the To box.
  function describe(text, caret, sample) {
    const t = parse(text).macros.find((x) => caret > x.start && caret <= x.end);
    if (!t) return null;
    if (t.diag) return { level: t.diag.level, text: t.diag.message };
    let s = label(t.id) + ": " + MACROS[t.id].help.toLowerCase() + ".";
    if (sample) {
      const v = namesOf(sample)[t.id];
      const who = namesOf(sample).fullName || "This person";
      s += v ? " For " + who + ": " + v : " " + who + " has none on LinkedIn.";
    }
    return { level: "info", text: s };
  }

  LIM.macros = { MACROS, IDS, ALIASES, parse, fill, missing, namesOf, suggest, describe, label };
})(window.LIM = window.LIM || {});
