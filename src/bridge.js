// Runs inside linkedin.com tabs. The Inbox Manager page sends LinkedIn API requests here so
// they go out from linkedin.com itself, with your normal session, exactly like the LinkedIn
// website's own requests. It also notes which version of LinkedIn's messaging API the
// website is using, so the Inbox Manager keeps working after LinkedIn updates.
// The only requests that change anything: sending a message, editing the text of a message,
// uploading a file that a message will carry, archiving conversations or moving them back to the
// inbox, marking conversations as read, and deleting one conversation. It also fetches the files that
// messages carry, so you can open or save them from the Inbox Manager.
(function () {
  "use strict";

  // Firefox can load this file twice in one tab (once from the manifest, once on demand).
  // A second copy would answer every request a second time, which would send messages twice.
  if (globalThis.__limBridgeLoaded) return;
  globalThis.__limBridgeLoaded = true;

  const API_PREFIX = "/voyager/api/";
  const METHODS = ["GET", "POST", "DELETE"];
  // Sending a message.
  const WRITE_PATH = "/voyager/api/voyagerMessagingDashMessengerMessages";
  const WRITE_ACTION = "createMessage";
  // Editing the text of one message (LinkedIn only lets you edit your own, for 60 minutes).
  const MESSAGE_URN = /^urn:li:msg_message:\(urn:li:fsd_profile:[A-Za-z0-9_-]+,[A-Za-z0-9_=+\/-]+\)$/;
  const MAX_TEXT = 8000; // LinkedIn's limit for a message
  // Archiving conversations (adding the ARCHIVE category) and moving them back to the inbox
  // (removing it), and deleting one conversation, the way the LinkedIn website does.
  const CONVERSATIONS_PATH = "/voyager/api/voyagerMessagingDashMessengerConversations";
  const CATEGORY_ACTIONS = ["addCategory", "removeCategory"];
  const MAX_CATEGORY_URNS = 25; // conversations in one archive or mark-read request
  const CONVERSATION_URN = /^urn:li:msg_conversation:\(urn:li:fsd_profile:[A-Za-z0-9_-]+,[A-Za-z0-9_=+\/-]+\)$/;
  // Uploading a file for a message: LinkedIn says where to put it, then takes it there.
  const UPLOAD_PATH = "/voyager/api/voyagerVideoDashMediaUploadMetadata?action=upload";
  const UPLOAD_TYPES = ["MESSAGING_FILE_ATTACHMENT", "MESSAGING_PHOTO_ATTACHMENT"];
  const MAX_UPLOAD = 20 * 1024 * 1024; // LinkedIn's limit for a file in a message
  const ASSET_URN = /^urn:li:digitalmediaAsset:[A-Za-z0-9_-]+$/;
  const NORMALIZED = "application/vnd.linkedin.normalized+json+2.1";
  // A message's files: LinkedIn keeps them under /dms/ on this site. Fetched, never changed.
  const FILE_SITE = "https://www.linkedin.com"; // where this script runs (see the manifest)
  const FILE_PREFIX = "/dms/";
  const MAX_FILE = 100 * 1024 * 1024; // larger files are opened in a tab of their own instead
  const hasBrowser = typeof browser !== "undefined" && browser && browser.runtime;

  function csrfToken() {
    const m = document.cookie.match(/(?:^|;\s*)JSESSIONID="?([^";]+)/);
    return m ? m[1] : null;
  }

  // LinkedIn sets this cookie while you are signed in. Only a hint: the API has the final say.
  function looksSignedIn() {
    return /(?:^|;\s*)liap=true/.test(document.cookie);
  }

  // Accepts only same-origin LinkedIn API paths. "/voyager/api/../x" and similar are rejected.
  function apiUrl(path) {
    if (typeof path !== "string" || !path.startsWith(API_PREFIX)) return null;
    let u;
    try { u = new URL(path, location.origin); } catch (e) { return null; }
    if (u.origin !== location.origin || !u.pathname.startsWith(API_PREFIX)) return null;
    return u.href;
  }

  // In Firefox, content.fetch sends the request as the page itself (same origin, same cookies).
  const hasContentFetch = () => typeof content !== "undefined" && content && typeof content.fetch === "function";

  function viaPage(url, init) {
    // cloneInto hands the page a copy of the options that it is allowed to read.
    const pageInit = typeof cloneInto === "function" ? cloneInto(init, window) : init;
    return content.fetch(url, pageInit);
  }

  // Reads fall back to the content script's own fetch if the page's fetch fails, and remember
  // when the page's fetch has never worked. Requests that change something are sent once only.
  let pageWorked = false;
  let pageBroken = false;
  async function apiFetch(url, init, isRead) {
    if (!hasContentFetch() || pageBroken) return fetch(url, init);
    if (!isRead) return viaPage(url, init);
    try {
      const res = await viaPage(url, init);
      pageWorked = true;
      return res;
    } catch (e) {
      const res = await fetch(url, init);
      if (!pageWorked) pageBroken = true;
      return res;
    }
  }

  async function staticFetch(url) {
    const init = { method: "GET", credentials: "omit", cache: "force-cache" };
    if (!hasContentFetch()) return fetch(url, init);
    try { return await viaPage(url, init); } catch (e) { return fetch(url, init); }
  }

  // The changes the bridge passes on, and nothing else: "send" (a message), "edit" (new text for
  // one message), "archive" (the ARCHIVE category added to or removed from up to 25 of your
  // conversations), "read" (up to 25 conversations marked as read), "delete" (one conversation).
  // null for anything else.
  function writeKind(target, method, body) {
    const path = target.pathname;
    const action = target.searchParams.get("action");
    if (method === "POST" && path === WRITE_PATH && action === WRITE_ACTION) return typeof body === "string" ? "send" : null;
    if (method === "POST" && !target.search && path.startsWith(WRITE_PATH + "/")) {
      const id = path.slice(WRITE_PATH.length + 1);
      let urn = "";
      try { urn = decodeURIComponent(id); } catch (e) { return null; }
      return MESSAGE_URN.test(urn) && encodeURIComponent(urn) === id && editBody(body) ? "edit" : null;
    }
    if (method === "POST" && path === CONVERSATIONS_PATH && CATEGORY_ACTIONS.includes(action) && target.search === "?action=" + action) return archiveBody(body) ? "archive" : null;
    if (method === "POST" && path === CONVERSATIONS_PATH && target.search.startsWith("?ids=")) return readBody(target.search, body) ? "read" : null;
    if (method === "DELETE" && !target.search && body == null && path.startsWith(CONVERSATIONS_PATH + "/")) {
      const id = path.slice(CONVERSATIONS_PATH.length + 1);
      let urn = "";
      try { urn = decodeURIComponent(id); } catch (e) { return null; }
      return CONVERSATION_URN.test(urn) && encodeURIComponent(urn) === id ? "delete" : null;
    }
    return null;
  }

  // Exactly what the LinkedIn website sends to edit a message: {"patch":{"$set":{"body":{"text":
  // "...","attributes":[]}}}}, with text that is not empty and not too long.
  function editBody(body) {
    if (typeof body !== "string") return false;
    let b;
    try { b = JSON.parse(body); } catch (e) { return false; }
    const keys = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).join(",") : null);
    if (keys(b) !== "patch" || keys(b.patch) !== "$set" || keys(b.patch.$set) !== "body" || keys(b.patch.$set.body) !== "text,attributes") return false;
    const t = b.patch.$set.body;
    return typeof t.text === "string" && !!t.text.trim() && t.text.length <= MAX_TEXT && Array.isArray(t.attributes) && t.attributes.length === 0;
  }

  function archiveBody(body) {
    if (typeof body !== "string") return false;
    let b;
    try { b = JSON.parse(body); } catch (e) { return false; }
    if (!b || typeof b !== "object" || Object.keys(b).join(",") !== "conversationUrns,category" || b.category !== "ARCHIVE") return false;
    const urns = b.conversationUrns;
    return Array.isArray(urns) && urns.length >= 1 && urns.length <= MAX_CATEGORY_URNS && urns.every((u) => typeof u === "string" && CONVERSATION_URN.test(u));
  }

  // Exactly what the LinkedIn website sends to mark conversations as read:
  // ?ids=List(<each conversation, percent-encoded>) and {"entities":{"<conversation>":{"patch":
  // {"$set":{"read":true}}}, ...}} for the same conversations, in the same order.
  const encUrn = (s) => encodeURIComponent(s).replace(/\(/g, "%28").replace(/\)/g, "%29");
  function readBody(search, body) {
    if (typeof body !== "string") return false;
    let b;
    try { b = JSON.parse(body); } catch (e) { return false; }
    const keys = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).join(",") : null);
    if (keys(b) !== "entities" || !keys(b.entities)) return false;
    const urns = Object.keys(b.entities);
    if (urns.length > MAX_CATEGORY_URNS) return false;
    for (const urn of urns) {
      const e = b.entities[urn];
      if (!CONVERSATION_URN.test(urn) || keys(e) !== "patch" || keys(e.patch) !== "$set" || keys(e.patch.$set) !== "read" || e.patch.$set.read !== true) return false;
    }
    return search === "?ids=List(" + urns.map(encUrn).join(",") + ")";
  }

  async function handleApi(msg) {
    const url = apiUrl(msg && msg.path);
    if (!url) return { status: 0, sent: false, error: "Only LinkedIn API paths are allowed." };
    const method = String(msg.method || "GET").toUpperCase();
    if (!METHODS.includes(method)) return { status: 0, sent: false, error: "This kind of request is not allowed." };
    const token = csrfToken();
    if (!token) return { status: 401, sent: false, error: "Not signed in to LinkedIn in this tab." };
    const headers = {
      "csrf-token": token,
      "accept": typeof msg.accept === "string" ? msg.accept : "application/graphql",
      "x-restli-protocol-version": "2.0.0",
    };
    const init = { method, credentials: "include", headers };
    const isRead = method === "GET";
    if (!isRead) {
      const kind = writeKind(new URL(url), method, msg.body);
      if (!kind) return { status: 0, sent: false, error: "This kind of request is not allowed." };
      if (kind !== "delete") {
        headers["content-type"] = typeof msg.contentType === "string" ? msg.contentType : "text/plain;charset=UTF-8";
        init.body = msg.body;
      }
    }
    let res;
    try {
      res = await apiFetch(url, init, isRead);
    } catch (e) {
      // A request that changes something may have reached LinkedIn before the connection failed.
      return { status: 0, sent: isRead ? false : "unknown", error: String((e && e.message) || e) };
    }
    let finalPath = "";
    try { finalPath = new URL(res.url || url).pathname; } catch (e) {}
    let text = "";
    try { text = await res.text(); } catch (e) {}
    return {
      status: res.status,
      text,
      // LinkedIn answers signed-out API calls by redirecting to a sign-in page.
      redirected: !!res.redirected && !finalPath.startsWith(API_PREFIX),
      contentType: (res.headers && res.headers.get && res.headers.get("content-type")) || "",
    };
  }

  // ---------- uploading a file for a message ----------

  // Where LinkedIn may ask for the file to go: this site (www.linkedin.com), or another https
  // host of LinkedIn's own.
  function uploadTarget(u) {
    if (typeof u !== "string") return null;
    let p;
    try { p = new URL(u); } catch (e) { return null; }
    if (p.username || p.password) return null;
    if (p.origin === location.origin) return p;
    if (p.protocol !== "https:") return null;
    const host = p.hostname.toLowerCase();
    return ["linkedin.com", "licdn.com"].some((d) => host === d || host.endsWith("." + d)) ? p : null;
  }

  const isBuffer = (x) => Object.prototype.toString.call(x) === "[object ArrayBuffer]";

  // msg: { data (ArrayBuffer), name, mediaType, size, uploadType }. Registers the upload with
  // LinkedIn, then puts the file at the address LinkedIn gives, never anywhere else. Returns
  // { status, urn } (urn names the uploaded file for the message), or { status, stage, ... }
  // when LinkedIn turns it down. invalid: true when the request was refused here.
  async function handleUpload(msg) {
    const m = msg || {};
    const refuse = (error) => ({ status: 0, invalid: true, error });
    if (!isBuffer(m.data)) return refuse("the file is missing.");
    const size = m.data.byteLength;
    if (!UPLOAD_TYPES.includes(m.uploadType)) return refuse("this kind of upload is not allowed.");
    if (typeof m.name !== "string" || !m.name.trim() || m.name.length > 255 || /[\u0000-\u001f\u007f]/.test(m.name)) return refuse("the file name is not allowed.");
    if (typeof m.mediaType !== "string" || !/^[a-z]+\/[a-z0-9.+-]+$/i.test(m.mediaType)) return refuse("the file type is not allowed.");
    if (!size || size > MAX_UPLOAD || m.size !== size) return refuse("the file is empty or larger than 20 MB.");
    const token = csrfToken();
    if (!token) return { status: 401, error: "Not signed in to LinkedIn in this tab." };
    const reg = {
      method: "POST",
      credentials: "include",
      headers: { "csrf-token": token, accept: NORMALIZED, "content-type": "application/json; charset=UTF-8", "x-restli-protocol-version": "2.0.0" },
      body: JSON.stringify({ mediaUploadType: m.uploadType, fileSize: size, filename: m.name }),
    };
    let res;
    try {
      res = await apiFetch(location.origin + UPLOAD_PATH, reg, false);
    } catch (e) {
      return { status: 0, stage: "register", error: String((e && e.message) || e) };
    }
    let finalPath = "";
    try { finalPath = new URL(res.url || location.origin + UPLOAD_PATH).pathname; } catch (e) {}
    if (res.redirected && !finalPath.startsWith(API_PREFIX)) return { status: res.status, stage: "register", redirected: true };
    if (!res.ok) return { status: res.status, stage: "register" };
    let j = null;
    try { j = JSON.parse(await res.text()); } catch (e) {}
    const v = (j && j.data && j.data.value) || (j && j.value) || {};
    const urn = typeof v.urn === "string" && ASSET_URN.test(v.urn) ? v.urn : null;
    const target = uploadTarget(v.singleUploadUrl);
    if (!urn || !target) return { status: 0, invalid: true, stage: "register", error: "LinkedIn did not say where to put the file." };
    const same = target.origin === location.origin;
    const headers = { "content-type": m.mediaType };
    const extra = v.singleUploadHeaders;
    if (extra && typeof extra === "object") {
      for (const k of Object.keys(extra).slice(0, 20)) if (/^[A-Za-z0-9-]+$/.test(k) && typeof extra[k] === "string") headers[k.toLowerCase()] = extra[k];
    }
    // The session token only goes to LinkedIn's own site.
    if (same) headers["csrf-token"] = token;
    const put = { method: "PUT", credentials: same || /(^|\.)linkedin\.com$/.test(target.hostname) ? "include" : "omit", headers, body: m.data };
    try {
      res = await apiFetch(target.href, put, false);
    } catch (e) {
      return { status: 0, stage: "upload", error: String((e && e.message) || e) };
    }
    if (!res.ok) return { status: res.status, stage: "upload", redirected: !!res.redirected };
    return { status: res.status, urn };
  }

  // ---------- getting a file that a message carries ----------

  // Where a message's file, picture, video or voice message may be fetched from: LinkedIn's own
  // file store on this site (/dms/, with your session, as the LinkedIn website does), or another
  // https host of LinkedIn's (without your session). Reads only.
  function fileSource(u) {
    if (typeof u !== "string") return null;
    let p;
    try { p = new URL(u); } catch (e) { return null; }
    if (p.username || p.password || p.protocol !== "https:") return null;
    if (p.origin === FILE_SITE) return p.pathname.startsWith(FILE_PREFIX) ? { url: p.href, same: true } : null;
    const host = p.hostname.toLowerCase();
    return host.endsWith(".licdn.com") ? { url: p.href, same: false } : null;
  }

  // msg: { url }. Returns { status, data (ArrayBuffer), contentType }, or { status } when
  // LinkedIn turns it down; redirected: true when LinkedIn sent a sign-in page instead. Files
  // over MAX_FILE come back as { tooLarge: true, size } without their bytes.
  async function handleFile(msg) {
    const src = fileSource(msg && msg.url);
    if (!src) return { status: 0, invalid: true, error: "only LinkedIn's own files can be fetched." };
    const init = { method: "GET", credentials: src.same ? "include" : "omit" };
    let res;
    try {
      res = await apiFetch(src.url, init, true);
    } catch (e) {
      return { status: 0, error: String((e && e.message) || e) };
    }
    let finalPath = "";
    try { finalPath = new URL(res.url || src.url).pathname; } catch (e) {}
    if (src.same && res.redirected && !finalPath.startsWith(FILE_PREFIX)) return { status: res.status, redirected: true };
    if (!res.ok) return { status: res.status };
    const size = Number((res.headers && res.headers.get && res.headers.get("content-length")) || 0);
    if (size > MAX_FILE) return { status: res.status, tooLarge: true, size };
    let buf;
    try { buf = await res.arrayBuffer(); } catch (e) { return { status: 0, error: String((e && e.message) || e) }; }
    if (buf.byteLength > MAX_FILE) return { status: res.status, tooLarge: true, size: buf.byteLength };
    // A copy that belongs to this script, so Firefox can hand it to the Inbox Manager page.
    const data = new ArrayBuffer(buf.byteLength);
    new Uint8Array(data).set(new Uint8Array(buf));
    return { status: res.status, data, contentType: (res.headers && res.headers.get && res.headers.get("content-type")) || "" };
  }

  // ---------- which query versions is LinkedIn using? ----------

  // 1. From requests the LinkedIn page has already made.
  function fromRequests(entries) {
    const found = {};
    for (const e of entries || []) {
      const url = (e && e.name) || "";
      if (url.indexOf("voyagerMessagingGraphQL") < 0) continue;
      const q = (url.match(/queryId=([A-Za-z]+\.[0-9a-f]+)/) || [])[1];
      if (!q) continue;
      let vars = "";
      try { vars = decodeURIComponent((url.match(/variables=([^&]*)/) || [])[1] || ""); } catch (err) {}
      // The names of the variables, such as "mailboxUrn,syncToken".
      const names = /^\(.*\)$/.test(vars) ? vars.slice(1, -1).split(",").map((p) => p.split(":")[0]).sort().join(",") : "";
      if (q.startsWith("messengerConversations.") && vars.startsWith("(query:")) found.conversationsByCategory = q;
      else if (q.startsWith("messengerConversations.") && names === "mailboxUrn") found.conversationsSync = q;
      else if (q.startsWith("messengerConversations.") && names === "mailboxUrn,syncToken") found.conversationsSinceToken = q;
      else if (q.startsWith("messengerMessages.") && vars.startsWith("(conversationUrn:")) found.messages = q;
    }
    return found;
  }

  // 2. From LinkedIn's own script, which lists every query by name next to its current ID.
  const QUERY_NAMES = {
    conversationsByCategory: ["find-conversations-by-category-v2"],
    messages: ["sync-messages"],
  };

  function fromScriptText(text, found) {
    for (const key of Object.keys(QUERY_NAMES)) {
      if (found[key]) continue;
      for (const name of QUERY_NAMES[key]) {
        const needle = 'name:"' + name + '"';
        for (let at = text.indexOf(needle); at >= 0 && !found[key]; at = text.indexOf(needle, at + needle.length)) {
          const m = text.slice(Math.max(0, at - 220), at).match(/id:"(messenger[A-Za-z]+\.[0-9a-f]{32})",typeName:"[^"]*",$/);
          if (m) found[key] = m[1];
        }
        if (found[key]) break;
      }
    }
    return found;
  }

  function resourceEntries() {
    try { return performance.getEntriesByType("resource"); } catch (e) { return []; }
  }

  async function fromScripts() {
    const found = {};
    const want = Object.keys(QUERY_NAMES).length;
    const seen = new Set();
    const urls = [];
    for (const e of resourceEntries()) {
      const u = (e && e.name) || "";
      if (!/^https:\/\/static\.licdn\.com\//.test(u) || /\.(png|jpe?g|gif|svg|webp|avif|woff2?|ttf|css|ico)(\?|$)/i.test(u)) continue;
      if (!seen.has(u)) { seen.add(u); urls.push(u); }
    }
    const deadline = Date.now() + 25000;
    const large = [];
    const scan = async (url, sizeLimit) => {
      let res;
      try { res = await staticFetch(url); } catch (e) { return; }
      if (!res || !res.ok) return;
      const size = Number(res.headers.get("content-length") || 0);
      if (sizeLimit && size > sizeLimit) { large.push(url); return; }
      let text = "";
      try { text = await res.text(); } catch (e) { return; }
      if (text.indexOf("messengerConversations.") >= 0) fromScriptText(text, found);
    };
    for (const url of urls.slice(0, 200)) {
      if (Object.keys(found).length >= want || Date.now() > deadline) break;
      await scan(url, 6000000);
    }
    for (const url of large) {
      if (Object.keys(found).length >= want || Date.now() > deadline) break;
      await scan(url, 0);
    }
    return found;
  }

  async function saveQueryIds(found) {
    if (!hasBrowser || !found || !Object.keys(found).length) return;
    const { queryIds = {} } = await browser.storage.local.get("queryIds");
    let changed = false;
    for (const k of Object.keys(found)) {
      if (queryIds[k] !== found[k]) { queryIds[k] = found[k]; changed = true; }
    }
    if (changed) await browser.storage.local.set({ queryIds });
  }

  async function discover(deep) {
    const found = fromRequests(resourceEntries());
    if (deep && Object.keys(found).length < Object.keys(QUERY_NAMES).length) {
      const more = await fromScripts();
      for (const k of Object.keys(more)) if (!found[k]) found[k] = more[k];
    }
    try { await saveQueryIds(found); } catch (e) {}
    return found;
  }

  function ping() {
    return { ok: true, signedIn: !!csrfToken(), looksSignedIn: looksSignedIn(), href: location.href };
  }

  const api = { handleApi, handleUpload, handleFile, fileSource, uploadTarget, writeKind, discover, fromRequests, fromScriptText, apiUrl, csrfToken, ping };

  if (!hasBrowser) {
    // Loaded outside the extension (tests): expose the handlers only.
    globalThis.__LIM_bridge = api;
    return;
  }

  browser.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || typeof msg !== "object") return undefined;
    if (sender && sender.id && sender.id !== browser.runtime.id) return undefined;
    if (msg.kind === "li-api") return handleApi(msg);
    if (msg.kind === "li-upload") return handleUpload(msg);
    if (msg.kind === "li-file") return handleFile(msg);
    if (msg.kind === "li-ping") return Promise.resolve(ping());
    if (msg.kind === "li-discover") return discover(true);
    return undefined;
  });

  // Note the query versions as the LinkedIn page uses them.
  setTimeout(() => { discover(false); }, 5000);
  try {
    let timer = null;
    const obs = new PerformanceObserver((list) => {
      const found = fromRequests(list.getEntries());
      if (!Object.keys(found).length) return;
      clearTimeout(timer);
      timer = setTimeout(() => { saveQueryIds(found).catch(() => {}); }, 500);
    });
    obs.observe({ type: "resource", buffered: false });
  } catch (e) {}
})();
