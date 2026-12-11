// Macros in a message. Name macros ({firstName}, {lastName}, {fullName}) become each person's
// own name. Tag macros come from tags written as "name: value": in a conversation tagged
// "event: DevDays", {tag:event} becomes DevDays, group conversations included. The tag: in front
// keeps a tag from ever meaning the same as a name macro, even a tag called "name: ...".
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
  const has = (obj, key) => !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  const keyOf = (s) => String(s).toLowerCase().replace(/[\s_-]+/g, "");
  const idOf = (inner) => { const k = keyOf(inner); return k && has(ALIASES, k) ? ALIASES[k] : null; };
  const label = (id) => "{" + id + "}";
  // Text in braces that reads like a macro name, one or two words ({firstNme}, {company name}),
  // is taken as a macro, so a typo can't go out to everyone. Anything else in braces, like { },
  // {:-)} or { return x }, stays plain text.
  const NAMEISH = /^(?=.{1,24}$)[A-Za-z][A-Za-z0-9_.-]*( [A-Za-z0-9_.-]+)?$/;
  // A tag that makes a tag macro: "event: DevDays", "Company name: Contoso".
  const FIELD_TAG = /^([A-Za-z][A-Za-z0-9_.-]*(?: [A-Za-z0-9_.-]+)?)\s*:\s*(\S.*)$/;

  // ---- tag macros ----

  // Spaces nobody sees, which a pasted tag can bring along.
  const INVISIBLE = /[\u200b-\u200d\u2060\ufeff]/g;

  // The tag macros in a list of tags: { key: { name, values } }, key compared like macro names.
  // Spaces around the colon and the value don't count, so "event:DevDays", "event: DevDays" and
  // "event: DevDays " all give DevDays (and runs of spaces inside a value count as one).
  // A key with two values ("event: A" and "event: B") is unclear; the dialog says so.
  function fieldsOf(tags) {
    const out = Object.create(null);
    for (const t of Array.isArray(tags) ? tags : []) {
      const m = typeof t === "string" ? FIELD_TAG.exec(t.replace(INVISIBLE, "").trim()) : null;
      if (!m || m[1].length > 24) continue;
      const key = keyOf(m[1]);
      const value = m[2].replace(/\s+/g, " ").trim();
      const f = out[key] || (out[key] = { name: m[1], values: [] });
      if (!f.values.includes(value)) f.values.push(value);
    }
    return out;
  }

  // The value a tag macro has for one conversation, or "" when it has none or more than one.
  const valueOf = (fields, key) => (has(fields, key) && fields[key].values.length === 1 ? fields[key].values[0] : "");

  // The tag macros everyone in a list shares: a key stays only when every one of them has it,
  // with the same single value.
  function sharedFields(list) {
    const out = Object.create(null);
    if (!Array.isArray(list) || !list.length) return out;
    for (const key of Object.keys(list[0] || {})) {
      const v = valueOf(list[0], key);
      if (v && list.every((f) => valueOf(f, key) === v)) out[key] = { name: list[0][key].name, values: [v] };
    }
    return out;
  }

  // ---- reading a message ----

  const known = (ctx) => (ctx && ctx.fields) || Object.create(null);
  // "tag:event" (any case, spaces allowed around the colon) names the tag macro "event".
  const TAG_REF = /^\s*tag\s*:\s*(.*?)\s*$/i;
  const tagRef = (inner) => { const m = TAG_REF.exec(inner); return m ? m[1] : null; };
  const fieldKey = (inner, ctx) => { const r = tagRef(inner); const k = r != null && NAMEISH.test(r) ? keyOf(r) : ""; return k && has(known(ctx), k) ? k : null; };
  const fieldLabel = (key, ctx) => label("tag:" + (has(known(ctx), key) ? known(ctx)[key].name : key));
  // Typing "ev", "tag:ev" or "tag:" can lead to {tag:event}.
  const fieldStarts = (key, typed) => !typed || key.startsWith(typed) || ("tag:" + key).startsWith(typed);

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

  // The macro a misspelled name most likely meant, as its label, or null.
  function closest(inner, ctx) {
    const k = keyOf(inner);
    if (!k) return null;
    let best = null, bestD = Infinity;
    for (const a of ALIAS_KEYS) { const d = levenshtein(k, a); if (d < bestD) { bestD = d; best = label(ALIASES[a]); } }
    // {event} or {tag:evnt} when there is an "event: ..." tag: {tag:event}.
    const r = tagRef(inner);
    const fk = r != null ? keyOf(r) : k;
    if (r != null) bestD = Infinity;
    for (const f of Object.keys(known(ctx))) { const d = levenshtein(fk, f); if (d < bestD) { bestD = d; best = fieldLabel(f, ctx); } }
    return bestD <= Math.max(2, Math.floor(k.length / 3)) ? best : null;
  }

  // The macros a word typed after { could still become, as labels, in the order they are listed.
  function startsOf(word, ctx) {
    const k = keyOf(word);
    if (!k) return [];
    return IDS.filter((id) => ALIAS_KEYS.some((a) => ALIASES[a] === id && a.startsWith(k))).map(label)
      .concat(Object.keys(known(ctx)).filter((f) => fieldStarts(f, k)).sort().map((f) => fieldLabel(f, ctx)));
  }
  const either = (labels) => (labels.length < 2 ? labels.join("") : labels.slice(0, -1).join(", ") + " or " + labels[labels.length - 1]);

  // Splits a message into text and macro tokens that cover every character exactly once.
  // ctx.fields: the tag macros that exist (fieldsOf all tags). A macro token has id (a name
  // macro) or field (a tag macro's key), or diag when it is a mistake.
  // Returns { tokens, macros, errors, used, fields }: used lists the name macros that appear and
  // fields the tag macros, each once, in order.
  function parse(text, ctx) {
    const s = typeof text === "string" ? text : "";
    const tokens = [];
    let last = 0;
    const pushText = (end) => { if (end > last) tokens.push({ type: "text", start: last, end, raw: s.slice(last, end) }); };
    const pushMacro = (start, end, id, field, diag) => {
      pushText(start);
      const tk = { type: "macro", start, end, raw: s.slice(start, end), id, field };
      if (diag) tk.diag = diag;
      tokens.push(tk);
      last = end;
    };
    let i = s.indexOf("{");
    while (i !== -1) {
      const ahead = s.slice(i, i + MAX_INNER + 4);
      // {{firstName}}, as other tools write it, means the same.
      const double = /^\{\{([^{}\r\n]*)\}\}/.exec(ahead);
      if (double && (idOf(double[1]) || fieldKey(double[1], ctx))) {
        pushMacro(i, i + double[0].length, idOf(double[1]), idOf(double[1]) ? null : fieldKey(double[1], ctx), null);
        i = s.indexOf("{", last);
        continue;
      }
      const closed = /^\{([^{}\r\n]*)\}/.exec(ahead);
      if (closed) {
        const ref = tagRef(closed[1]);
        const id = ref == null ? idOf(closed[1]) : null;
        const field = ref == null ? null : fieldKey(closed[1], ctx);
        if (id || field || ref != null || NAMEISH.test(closed[1])) {
          let diag = null;
          if (ref != null && !field) {
            const guess = NAMEISH.test(ref) ? closest(closed[1], ctx) : null;
            diag = {
              level: "error",
              message: !NAMEISH.test(ref) ? "Put a tag name after tag:, like {tag:event} for tags such as “event: DevDays”."
                : guess ? "No conversation is tagged “" + ref + ": …”. Did you mean " + guess + "?"
                  : "No conversation is tagged “" + ref + ": …” yet. Tag the conversations that way to use " + closed[0] + ".",
            };
          } else if (!id && !field) {
            const guess = closest(closed[1], ctx);
            diag = {
              level: "error",
              message: "Unknown macro " + closed[0] + ". " + (guess ? "Did you mean " + guess + "?"
                : "Use " + either(IDS.map(label)) + ", or {tag:" + closed[1].trim() + "} for tags such as “" + closed[1].trim() + ": …”."),
            };
          }
          pushMacro(i, i + closed[0].length, id, field, diag);
          i = s.indexOf("{", last);
          continue;
        }
      }
      // {tag: never closed.
      const openTag = !closed && /^\{tag\s*:\s*([A-Za-z][A-Za-z0-9_.-]*)?/i.exec(ahead);
      if (openTag) {
        const k = openTag[1] ? keyOf(openTag[1]) : "";
        const could = Object.keys(known(ctx)).filter((f) => !k || f.startsWith(k)).sort().map((f) => fieldLabel(f, ctx));
        const message = k && has(known(ctx), k) ? "Close the macro with }: " + fieldLabel(k, ctx)
          : could.length ? "Finish the macro: " + either(could) : "Finish the macro with a tag name and }, like {tag:event}.";
        pushMacro(i, i + openTag[0].length, null, null, { level: "error", message });
        i = s.indexOf("{", last);
        continue;
      }
      // { followed by a macro's name, or the start of one, but never closed.
      const open = /^\{([A-Za-z][A-Za-z0-9_-]*)/.exec(ahead);
      const meant = !closed && open ? startsOf(open[1], ctx) : [];
      if (meant.length) {
        const whole = idOf(open[1]) ? label(idOf(open[1])) : null;
        pushMacro(i, i + open[0].length, null, null, { level: "error", message: whole ? "Close the macro with }: " + whole : "Finish the macro: " + either(meant) });
        i = s.indexOf("{", last);
        continue;
      }
      i = s.indexOf("{", i + 1);
    }
    pushText(s.length);
    const macros = tokens.filter((t) => t.type === "macro");
    const used = [];
    const fields = [];
    for (const t of macros) {
      if (t.id && !used.includes(t.id)) used.push(t.id);
      if (t.field && !fields.includes(t.field)) fields.push(t.field);
    }
    return { tokens, macros, errors: macros.filter((t) => t.diag), used, fields };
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

  // The message as one conversation gets it: `person` for the name macros, `fields`
  // (fieldsOf its tags) for the tag macros. Unknown or unfinished macros are left as typed; the
  // dialog does not send while there are any.
  function fill(text, person, fields, ctx) {
    return fillParts(text, person, fields, ctx).map((x) => x.text).join("");
  }

  // The filled-in text in parts, for a preview: { text } as typed, { text, error: true } for a
  // mistake (left as typed), or { text, raw, id | field, missing } for a macro, where text is
  // what it becomes and missing says it has nothing to put in for this conversation.
  function fillParts(text, person, fields, ctx) {
    const names = namesOf(person);
    return parse(text, ctx || { fields: fields || Object.create(null) }).tokens.map((t) => {
      if (t.type !== "macro") return { text: t.raw };
      if (t.diag) return { text: t.raw, error: true };
      const value = t.id ? names[t.id] : valueOf(fields, t.field);
      const out = { text: value || "", raw: t.raw, missing: !value };
      if (t.id) out.id = t.id; else out.field = t.field;
      return out;
    });
  }

  // The macros in `text` that would be empty for this conversation, as labels.
  function missing(text, person, fields, ctx) {
    const names = namesOf(person);
    const p = parse(text, ctx || { fields: fields || Object.create(null) });
    return p.used.filter((id) => !names[id]).map(label).concat(p.fields.filter((k) => !valueOf(fields, k)).map((k) => fieldLabel(k, ctx || { fields })));
  }

  // Suggestions for the word being typed after {. Returns { from, to, items } or null.
  // from..to is the part to replace, including a } that is already there.
  function suggest(text, caret, ctx) {
    const s = typeof text === "string" ? text : "";
    const c = Math.max(0, Math.min(caret == null ? s.length : caret, s.length));
    const m = /\{([A-Za-z0-9_:-]{0,40})$/.exec(s.slice(Math.max(0, c - MAX_INNER - 1), c));
    if (!m) return null;
    const after = /^[A-Za-z0-9_:-]*\}?/.exec(s.slice(c))[0];
    const word = m[1] + after.replace(/\}$/, "");
    if (after.endsWith("}") && (idOf(word) || fieldKey(word, ctx))) return null; // already a finished macro
    const typed = keyOf(word);
    const fields = known(ctx);
    const items = IDS.filter((id) => !typed || ALIAS_KEYS.some((a) => ALIASES[a] === id && a.startsWith(typed)))
      .map((id) => ({ id, label: label(id), insert: label(id), detail: MACROS[id].help }))
      .concat(Object.keys(fields).filter((k) => fieldStarts(k, typed)).sort().map((k) => ({
        field: k, label: fieldLabel(k, ctx), insert: fieldLabel(k, ctx), detail: "From tags like “" + fields[k].name + ": " + fields[k].values[0] + "”",
      })));
    return items.length ? { from: c - m[0].length, to: c + after.length, items } : null;
  }

  // What the macro at the caret does, or what is wrong with it: { level, text } or null.
  // `sample` shows the value for one conversation: { who, person, fields }, such as the first
  // one in the To box.
  function describe(text, caret, sample, ctx) {
    const t = parse(text, ctx).macros.find((x) => caret > x.start && caret <= x.end);
    if (!t) return null;
    if (t.diag) return { level: t.diag.level, text: t.diag.message };
    const who = sample ? sample.who || namesOf(sample.person).fullName || "This person" : "";
    if (t.id) {
      let s = label(t.id) + ": " + MACROS[t.id].help.toLowerCase() + ".";
      if (sample && !sample.person) s += " " + who + " has no one name to use.";
      else if (sample) { const v = namesOf(sample.person)[t.id]; s += v ? " For " + who + ": " + v : " " + who + " has none on LinkedIn."; }
      return { level: "info", text: s };
    }
    const name = has(known(ctx), t.field) ? known(ctx)[t.field].name : t.field;
    let s = fieldLabel(t.field, ctx) + (sample && sample.shared ? ": from the “" + name + ": …” tag that everyone shares." : ": from the conversation's “" + name + ": …” tag.");
    if (sample) {
      const f = has(sample.fields, t.field) ? sample.fields[t.field] : null;
      s += !f ? " " + who + " has no " + name + " tag." : f.values.length > 1 ? " " + who + " has more than one: " + f.values.join(", ") + "." : " For " + who + ": " + f.values[0];
    }
    return { level: "info", text: s };
  }

  LIM.macros = { MACROS, IDS, ALIASES, parse, fill, fillParts, missing, namesOf, fieldsOf, sharedFields, valueOf, suggest, describe, label, keyOf };
})(window.LIM = window.LIM || {});
