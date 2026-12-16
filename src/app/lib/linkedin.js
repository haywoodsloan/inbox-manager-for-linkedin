// LinkedIn messaging API client. Every request is handed to a transport function, which in the
// extension sends it to bridge.js inside an open linkedin.com tab.
(function (LIM) {
  "use strict";

  const DEFAULT_QUERY_IDS = {
    conversationsByCategory: "messengerConversations.cee0648f17e09c88a360194008a806c5",
    messages: "messengerMessages.b88ffdf26effae7a346a4df9ee0e764c",
    // "What changed since last time", as Beeper's mautrix-linkedin bridge (v0.2611.0) asks for it:
    // the first without a token, the second with the token from the last answer. Both answered
    // on LinkedIn on 2026-12-16.
    conversationsSync: "messengerConversations.0d5e6781bbee71c3e51c8843c6519f48",
    conversationsSinceToken: "messengerConversations.74c17e85611b60b7ba2700481151a316",
  };

  const FOLDERS = [
    { id: "focused", category: "PRIMARY_INBOX", label: "Focused" },
    { id: "other", category: "SECONDARY_INBOX", label: "Other" },
    { id: "archived", category: "ARCHIVE", label: "Archived" },
    { id: "requests", category: "MESSAGE_REQUEST_PENDING", label: "Message requests" },
    { id: "spam", category: "SPAM", label: "Spam" },
  ];
  const FOLDER_BY_ID = Object.fromEntries(FOLDERS.map((f) => [f.id, f]));

  const GRAPHQL_PATH = "/voyager/api/voyagerMessagingGraphQL/graphql";
  const SEND_PATH = "/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage";
  const CREDITS_PATH = "/voyager/api/voyagerMessagingDashCredits";
  // Archiving, moving back to the inbox and deleting conversations.
  const CONVERSATIONS_PATH = "/voyager/api/voyagerMessagingDashMessengerConversations";
  const MAX_ARCHIVE_BATCH = 25; // conversations per archive request (the bridge takes no more)
  const MAX_MESSAGE_LENGTH = 8000; // LinkedIn's limit for messages and for InMail
  const MAX_SUBJECT_LENGTH = 200;  // InMail subject
  const MAX_FILE_BYTES = 20 * 1024 * 1024; // LinkedIn's limit for a file in a message (20 MB)
  // Files per message. The LinkedIn website's message box keeps a list of attached files and
  // sends them all with the message, one renderContentUnions entry each, and names no limit
  // (msg-ui, 2026-12-16). Ten keeps a message, and its uploads, to a sensible size.
  const MAX_ATTACHMENTS = 10;
  const MAX_GROUP = 49; // people in a group conversation besides you (LinkedIn allows 50 members)
  // Editing a message you sent. LinkedIn allows it for 60 minutes after sending, and only the
  // text changes (LinkedIn Help a550661).
  const MESSAGES_PATH = "/voyager/api/voyagerMessagingDashMessengerMessages";
  const EDIT_WINDOW_MS = 60 * 60 * 1000;
  // A message in full: (the mailbox it is in, its ID).
  const MESSAGE_URN = /^urn:li:msg_message:\((urn:li:fsd_profile:[A-Za-z0-9_-]+),[A-Za-z0-9_=+\/-]+\)$/;
  // The kinds of file LinkedIn's help lists for messages, and how each is sent.
  const FILE_TYPES = {
    pdf: "application/pdf",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    txt: "text/plain",
    gif: "image/gif",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    bmp: "image/bmp",
    mp4: "video/mp4",
    mov: "video/quicktime",
  };
  const FILE_KINDS = "PDF, Word, Excel, PowerPoint and text files, pictures (JPEG, PNG, GIF, BMP) and videos (MP4, MOV)";
  const ASSET_URN = /^urn:li:digitalmediaAsset:[A-Za-z0-9_-]+$/;
  const NORMALIZED = "application/vnd.linkedin.normalized+json+2.1";
  const PROFILE_DECORATION = "com.linkedin.voyager.dash.deco.identity.profile.FullProfileWithEntities-93";
  const PROFILE_URN = /^urn:li:fsd_profile:[A-Za-z0-9_-]+$/;
  const CONVERSATION_URN = /^urn:li:msg_conversation:\(/;
  // A conversation in full: (the mailbox it is in, its ID).
  const FULL_CONVERSATION_URN = /^urn:li:msg_conversation:\((urn:li:fsd_profile:[A-Za-z0-9_-]+),[A-Za-z0-9_=+\/-]+\)$/;
  // What a message request is allowed by: a company or group you share with the person.
  const CONTEXT_URN = /^urn:li:fsd_[A-Za-z]+:[A-Za-z0-9_-]+$/;
  const MAX_PAGES = 600; // 12,000 conversations per folder; stops a paging loop that never ends
  // Your connections, newest first, as linkedin.com lists them on My Network.
  const CONNECTIONS_PATH = "/voyager/api/relationships/dash/connections";
  const CONNECTIONS_DECORATION = "com.linkedin.voyager.dash.deco.web.mynetwork.ConnectionListWithProfile-16";
  const CONNECTIONS_PAGE = 40;
  const MAX_CONNECTION_PAGES = 800; // 32,000 connections; LinkedIn allows up to 30,000

  // LinkedIn wants parentheses inside URNs percent-encoded as well.
  const enc = (s) => encodeURIComponent(s).replace(/\(/g, "%28").replace(/\)/g, "%29");

  class LinkedInError extends Error {
    constructor(code, message, detail) {
      super(message);
      this.code = code;
      this.detail = detail || null;
    }
  }

  const MSG = {
    noTab: "Open LinkedIn in a Firefox tab so the Inbox Manager can reach it.",
    signedOut: "LinkedIn says you are signed out. Sign in to LinkedIn in Firefox, then try again.",
    rateLimited: "LinkedIn is limiting requests from your account. Wait an hour before trying again.",
    apiChanged: "LinkedIn updated its inbox and the Inbox Manager could not adjust. Open linkedin.com/messaging in a tab, wait for it to load, then try again.",
    unconfirmed: "LinkedIn did not confirm this message. Open the conversation in LinkedIn to see whether it arrived before sending it again.",
    notFound: "No LinkedIn profile was found for this link.",
  };

  // ---------- normalization (pure functions) ----------

  const txt = (t) => (t && typeof t === "object" ? (typeof t.text === "string" ? t.text : "") : typeof t === "string" ? t : "");

  // Links and pictures from LinkedIn are only used when they are https and on LinkedIn's own hosts.
  function safeUrl(u, hosts) {
    if (typeof u !== "string" || !u) return null;
    let p;
    try { p = new URL(u); } catch (e) { return null; }
    if (p.protocol !== "https:" || p.username || p.password) return null;
    const host = p.hostname.toLowerCase();
    return hosts.some((d) => host === d || host.endsWith("." + d)) ? p.href : null;
  }
  const linkUrl = (u) => safeUrl(u, ["linkedin.com"]);
  const mediaUrl = (u) => safeUrl(u, ["licdn.com", "linkedin.com"]);

  function photoUrl(pic) {
    if (!pic || typeof pic.rootUrl !== "string" || !Array.isArray(pic.artifacts) || !pic.artifacts.length) return null;
    const arts = pic.artifacts.filter(Boolean).slice().sort((a, b) => (a.width || 0) - (b.width || 0));
    const pick = arts.find((a) => (a.width || 0) >= 96) || arts[arts.length - 1];
    return pick && typeof pick.fileIdentifyingUrlPathSegment === "string" ? mediaUrl(pic.rootUrl + pick.fileIdentifyingUrlPathSegment) : null;
  }

  // ---------- files, pictures and videos in messages (pure functions) ----------

  // What each kind of attachment is called when LinkedIn gives it no name.
  const MEDIA_LABEL = { file: "File", image: "Picture", video: "Video", audio: "Voice message", gif: "GIF" };
  // Kinds of file Firefox shows in a tab itself. Nothing that can run a script (HTML, SVG, XML)
  // is ever opened from the Inbox Manager: everything else is only saved.
  const VIEWABLE = ["application/pdf", "image/jpeg", "image/png", "image/gif", "image/bmp", "image/webp", "video/mp4", "video/webm", "audio/mpeg", "audio/mp4", "audio/aac", "audio/ogg", "audio/wav", "audio/webm", "text/plain"];
  const TYPE_EXT = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/bmp": "bmp", "image/webp": "webp", "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/ogg": "ogg", "audio/wav": "wav", "audio/webm": "weba", "application/pdf": "pdf", "text/plain": "txt" };
  const MAX_MEDIA = 10; // attachments kept for one message
  const kindLabel = (kind) => (Object.prototype.hasOwnProperty.call(MEDIA_LABEL, kind) ? MEDIA_LABEL[kind] : "");

  // A media type without its parameters, in lower case, or "" when it is not one.
  function cleanType(t) {
    const s = typeof t === "string" ? t.split(";")[0].trim().toLowerCase() : "";
    return /^[a-z]+\/[a-z0-9.+-]+$/.test(s) ? s : "";
  }
  const cleanName = (n) => (typeof n === "string" ? n.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) : "");
  const count = (n) => (Number.isFinite(Number(n)) && Number(n) > 0 ? Math.floor(Number(n)) : 0);
  // The media type a file name stands for, from its extension ("" when unknown).
  function typeFromName(name) {
    const m = String(name || "").match(/\.([A-Za-z0-9]+)$/);
    const ext = m ? m[1].toLowerCase() : "";
    return Object.prototype.hasOwnProperty.call(FILE_TYPES, ext) ? FILE_TYPES[ext] : "";
  }

  // Can Firefox show this kind of file in a tab? `type` from LinkedIn, or else from the name.
  function viewable(type, name) {
    const t = cleanType(type);
    return VIEWABLE.includes(t && t !== "application/octet-stream" ? t : typeFromName(name));
  }

  // The files, pictures, videos, GIFs and voice messages a message carries, from LinkedIn's
  // renderContent: [{ kind, name, size, type, url, expires? }]. url is null when LinkedIn sent no
  // link on its own https hosts. Shared posts and other content are not attachments.
  function mediaOf(list) {
    const out = [];
    for (const r of Array.isArray(list) ? list : []) {
      if (!r || typeof r !== "object") continue;
      let a = null;
      if (r.file && typeof r.file === "object") {
        const f = r.file;
        a = { kind: "file", name: cleanName(f.name), size: count(f.byteSize), type: cleanType(f.mediaType), url: mediaUrl(f.url) };
      } else if (r.vectorImage && typeof r.vectorImage === "object") {
        const v = r.vectorImage;
        const arts = (Array.isArray(v.artifacts) ? v.artifacts : []).filter((x) => x && typeof x.fileIdentifyingUrlPathSegment === "string");
        const big = arts.slice().sort((x, y) => (count(y.width) * count(y.height)) - (count(x.width) * count(x.height)))[0];
        a = { kind: "image", name: "", size: 0, type: "", url: big && typeof v.rootUrl === "string" ? mediaUrl(v.rootUrl + big.fileIdentifyingUrlPathSegment) : null, expires: big ? count(big.expiresAt) : 0 };
      } else if (r.video && typeof r.video === "object") {
        const streams = (Array.isArray(r.video.progressiveStreams) ? r.video.progressiveStreams : [])
          .filter((s) => s && Array.isArray(s.streamingLocations) && s.streamingLocations.some((l) => l && mediaUrl(l.url)));
        const best = streams.slice().sort((x, y) => (count(y.width) * count(y.height)) - (count(x.width) * count(x.height)))[0];
        a = { kind: "video", name: "", size: best ? count(best.size) : 0, type: best ? cleanType(best.mediaType) : "", url: best ? mediaUrl(best.streamingLocations.find((l) => l && mediaUrl(l.url)).url) : null };
      } else if (r.audio && typeof r.audio === "object") {
        a = { kind: "audio", name: "", size: 0, type: "", url: mediaUrl(r.audio.url) };
      } else if (r.externalMedia && typeof r.externalMedia === "object") {
        const m = r.externalMedia.media;
        a = { kind: "gif", name: cleanName(txt(r.externalMedia.title)), size: 0, type: "image/gif", url: m && typeof m === "object" ? mediaUrl(m.url) : null };
      }
      if (!a) continue;
      if (!a.expires) delete a.expires;
      out.push(a);
      if (out.length >= MAX_MEDIA) break;
    }
    return out;
  }

  // What to call an attachment in the conversation: its name, or what kind it is.
  const mediaLabel = (a) => (a && a.name) || kindLabel(a && a.kind) || "Attachment";

  // The name an attachment is saved under: its own name, or what kind it is and the day it was
  // sent, with the extension its media type calls for. Never a path.
  function mediaFileName(a, type, at) {
    let name = (a && a.name ? a.name : "").replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, "_").replace(/^[.\s]+|[.\s]+$/g, "");
    const t = cleanType(type) || (a && cleanType(a.type)) || "";
    const ext = Object.prototype.hasOwnProperty.call(TYPE_EXT, t) ? TYPE_EXT[t] : "";
    if (!name) {
      const d = new Date(Number(at) || Date.now());
      const day = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
      name = "LinkedIn " + (kindLabel(a && a.kind) || "attachment").toLowerCase() + " " + day;
    }
    if (ext && !/\.[A-Za-z0-9]{1,5}$/.test(name)) name += "." + ext;
    return name.slice(0, 200);
  }

  function normParticipant(p) {
    const urn = (p && p.hostIdentityUrn) || "";
    const pt = (p && p.participantType) || {};
    if (pt.member) {
      const m = pt.member;
      const first = txt(m.firstName);
      const last = txt(m.lastName);
      return {
        urn,
        first,
        last,
        name: (first + " " + last).trim() || "LinkedIn member",
        headline: txt(m.headline),
        distance: typeof m.distance === "string" ? m.distance : null,
        profileUrl: linkUrl(m.profileUrl),
        photo: photoUrl(m.profilePicture),
      };
    }
    if (pt.organization) {
      const o = pt.organization;
      const name = txt(o.name) || "Organization";
      return { urn, first: name, last: "", name, headline: txt(o.tagline), distance: null, profileUrl: linkUrl(o.pageUrl), photo: photoUrl(o.logo) };
    }
    return { urn, first: "", last: "", name: "LinkedIn member", headline: "", distance: null, profileUrl: null, photo: null };
  }

  // The name of a message's sender or actor, when LinkedIn sent who they are.
  function nameOf(p) {
    const pt = p && p.participantType;
    return pt && (pt.member || pt.organization) ? normParticipant(p).name : "";
  }

  // What LinkedIn lists with a message (renderContent) that counts as an attachment: a file, a
  // picture, a video or a voice message. A GIF from LinkedIn's picker, a shared post and a quoted
  // or forwarded message are listed there too, but are not attachments.
  const ATTACHMENT_KINDS = ["file", "vectorImage", "video", "audio"];

  function normMessage(e, meUrn) {
    const m = e || {};
    const rc = Array.isArray(m.renderContent) ? m.renderContent : [];
    const senderUrn = (m.sender && m.sender.hostIdentityUrn) || (m.actor && m.actor.hostIdentityUrn) || "";
    const format = typeof m.messageBodyRenderFormat === "string" ? m.messageBodyRenderFormat : "DEFAULT";
    const out = {
      urn: m.entityUrn || m.backendUrn || "",
      at: Number(m.deliveredAt) || 0,
      text: txt(m.body) || txt(m.renderContentFallbackText) || "",
      subject: txt(m.subject),
      system: format === "SYSTEM",
      fromMe: !!meUrn && senderUrn === meUrn,
      senderUrn,
      // LinkedIn shows a message under its sender. The actor, who may have sent it for them,
      // is left out of some messages, such as the first one of a message request.
      senderName: nameOf(m.sender) || nameOf(m.actor),
      // Everything LinkedIn lists with the message, and of that the attachments.
      attachments: rc.length,
      attached: rc.filter((r) => r && typeof r === "object" && ATTACHMENT_KINDS.some((k) => r[k])).length,
    };
    const files = rc.map((r) => (r && r.file && typeof r.file.name === "string" ? r.file.name.trim().slice(0, 200) : "")).filter(Boolean);
    if (files.length) out.files = files.slice(0, 10);
    // What each attachment is and where LinkedIn keeps it, so it can be opened or saved here.
    const media = mediaOf(m.renderContent);
    if (media.length) out.media = media;
    if (format === "RECALLED") out.recalled = true;
    if (format === "EDITED") out.edited = true;
    return out;
  }

  function folderFromCategories(cats) {
    if (cats.includes("ARCHIVE")) return "archived";
    if (cats.includes("SPAM")) return "spam";
    if (cats.includes("MESSAGE_REQUEST_PENDING")) return "requests";
    if (cats.includes("SECONDARY_INBOX")) return "other";
    return "focused";
  }

  const INBOX_CATEGORIES = ["INBOX", "PRIMARY_INBOX", "SECONDARY_INBOX"];

  // A conversation's categories after it is archived (archived: true) or moved back to the
  // inbox, as LinkedIn changes them: archiving drops the inbox categories and adds ARCHIVE;
  // moving it back gives the inbox categories back. `from` is the folder it was archived from
  // ("other" puts it back in Other); LinkedIn puts it in Focused otherwise.
  function archivedCategories(cats, archived, from) {
    const list = (Array.isArray(cats) ? cats : []).filter((c) => typeof c === "string" && c !== "ARCHIVE" && !INBOX_CATEGORIES.includes(c));
    if (archived) return ["ARCHIVE"].concat(list);
    return ["INBOX", from === "other" ? "SECONDARY_INBOX" : "PRIMARY_INBOX"].concat(list);
  }

  // Returns null for an element without an ID, so one odd entry cannot break a sync.
  function normConversation(el, meUrn) {
    if (!el || typeof el.entityUrn !== "string" || !el.entityUrn) return null;
    const cats = Array.isArray(el.categories) ? el.categories.filter((c) => typeof c === "string") : [];
    const participants = (Array.isArray(el.conversationParticipants) ? el.conversationParticipants : []).map(normParticipant).filter((p) => p.urn !== meUrn);
    const rawMsgs = el.messages && Array.isArray(el.messages.elements) ? el.messages.elements : [];
    const msgs = rawMsgs.map((m) => normMessage(m, meUrn)).sort((a, b) => b.at - a.at);
    const disabled = (Array.isArray(el.disabledFeatures) ? el.disabledFeatures : []).map((f) => (f && f.disabledFeature) || "");
    const out = {
      urn: el.entityUrn,
      url: linkUrl(el.conversationUrl),
      title: txt(el.title),
      group: !!el.groupChat,
      participants,
      categories: cats,
      folder: folderFromCategories(cats),
      inmail: cats.includes("INMAIL"),
      unread: Number(el.unreadCount) || 0,
      read: el.read !== false,
      lastActivityAt: Number(el.lastActivityAt) || 0,
      createdAt: Number(el.createdAt) || 0,
      last: msgs[0] || null,
    };
    if (disabled.some((f) => /REPLY|SEND_MESSAGE|COMPOSE/.test(f))) out.noReply = true;
    if (disabled.includes("EDIT_MESSAGE")) out.noEdit = true;
    return out;
  }

  // Whether a message can be edited now, as the LinkedIn website allows it: one you sent, that has
  // text, less than 60 minutes after it was sent, in a conversation where LinkedIn has not turned
  // editing off. Returns { ok, reason, until }: until is when the 60 minutes end (0 when unknown).
  function editable(m, conv, now) {
    const at = (m && Number(m.at)) || 0;
    const until = at ? at + EDIT_WINDOW_MS : 0;
    const no = (reason) => ({ ok: false, reason, until });
    if (!m || !m.fromMe || m.system || m.recalled) return no("Only messages you sent can be edited.");
    if (typeof m.text !== "string" || !m.text.trim()) return no("Only the text of a message can be edited, and this one has none.");
    if (typeof m.urn !== "string" || !MESSAGE_URN.test(m.urn)) return no("Reload the messages to edit this one.");
    if (conv && conv.noEdit) return no("LinkedIn does not allow editing messages in this conversation.");
    if (!at || (now == null ? Date.now() : now) >= until) return no("LinkedIn only allows editing a message in the first 60 minutes after it is sent.");
    return { ok: true, reason: "", until };
  }

  // ---------- people (pure functions) ----------

  // One of your connections as the Inbox Manager keeps it, from a Connection and the Profile it
  // names in LinkedIn's answer. Returns null for an entry without a member ID, and for a
  // memorialized profile, which cannot be messaged.
  function normConnection(conn, prof) {
    const urn = conn && typeof conn.connectedMember === "string" ? conn.connectedMember : "";
    if (!PROFILE_URN.test(urn)) return null;
    const p = prof && typeof prof === "object" ? prof : {};
    if (p.memorialized === true) return null;
    const first = txt(p.firstName);
    const last = txt(p.lastName);
    const publicId = typeof p.publicIdentifier === "string" && p.publicIdentifier && p.publicIdentifier.length <= 200 ? p.publicIdentifier : "";
    return {
      urn,
      first,
      last,
      name: (first + " " + last).trim() || "LinkedIn member",
      headline: txt(p.headline),
      profileUrl: publicId ? linkUrl("https://www.linkedin.com/in/" + encodeURIComponent(publicId)) : null,
      connectedAt: Number(conn.createdAt) || 0,
    };
  }

  // Picks LinkedIn profile links out of pasted text. Returns { ids, other }: the profile names
  // or IDs from the links, in order and without repeats, and the text that was not a link.
  function parseProfileLinks(text) {
    const s = typeof text === "string" ? text : "";
    const re = /(^|[^a-z0-9.-])(?:https?:\/\/)?(?:[a-z0-9-]+\.)*linkedin\.com\/(?:mwlite\/)?in\/([^\s\/?#<>()"',;]+)[^\s<>()"',;]*/gi;
    const ids = [];
    const other = s.replace(re, (all, before, raw) => {
      let id = "";
      try { id = decodeURIComponent(raw.replace(/[.!:]+$/, "")).normalize("NFC"); } catch (e) { return before; }
      if (id && id.length <= 200 && !/[\s\/?#]/.test(id) && !ids.includes(id)) ids.push(id);
      return before;
    });
    return { ids, other: other.trim() };
  }

  // What LinkedIn's own "message this person" option allows from here. Returns
  // { kind: "conversation" | "new" | "request" | "inmail" | "blocked", conversationUrn, reason }
  // (+ contextUrn for a request, + free for InMail).
  //   conversation: there is a conversation with this person; write into it.
  //   new: a 1st-degree connection with no conversation yet.
  //   request: not a connection, but you share a company or group, so LinkedIn takes a free
  //     message request. contextUrn names what you share. Each request goes to that one person.
  //   inmail: not a connection; LinkedIn offers InMail. free: LinkedIn says this one uses no
  //     InMail credit (the person has an Open Profile). Otherwise it uses one credit.
  //   blocked: anyone else, for example when your account cannot send InMail.
  function composeKind(option, meUrn) {
    const o = option || {};
    const type = typeof o.composeOptionType === "string" ? o.composeOptionType : "";
    const nav = o.composeNavigationContext || {};
    const m = typeof nav.existingConversationUrn === "string" ? nav.existingConversationUrn.match(/^urn:li:fsd_conversation:([A-Za-z0-9_=+\/-]+)$/) : null;
    if ((type === "REPLY" || type === "CONNECTION_MESSAGE" || type === "MESSAGE_REQUEST") && m) return { kind: "conversation", conversationUrn: "urn:li:msg_conversation:(" + meUrn + "," + m[1] + ")", reason: "" };
    if (type === "CONNECTION_MESSAGE") return { kind: "new", conversationUrn: null, reason: "" };
    if (type === "MESSAGE_REQUEST") {
      const raw = nav.messageRequestContextUrn || nav.contextEntityUrn;
      const ctx = typeof raw === "string" ? raw.replace(/^urn:li:fs_/, "urn:li:fsd_") : "";
      if (CONTEXT_URN.test(ctx)) return { kind: "request", conversationUrn: null, contextUrn: ctx, reason: "" };
      return { kind: "blocked", conversationUrn: null, reason: "Not one of your connections, and LinkedIn did not say what you share with them. Send it from LinkedIn." };
    }
    // The LinkedIn website's own InMail form. paidInMail is false only when the InMail is free.
    if (type === "PREMIUM_INMAIL") return { kind: "inmail", conversationUrn: null, free: nav.paidInMail === false, reason: "" };
    let reason = "Not one of your connections. Message this person from LinkedIn.";
    if (type === "REPLY") reason = "LinkedIn did not say which conversation to use. Message this person from LinkedIn.";
    else if (type === "UPSELL") reason = "Not one of your connections. LinkedIn only lets you message them with InMail, which your account does not include. Send it from LinkedIn.";
    else if (/INMAIL/.test(type)) reason = "Not one of your connections, and LinkedIn offers a kind of InMail the Inbox Manager does not send. Send it from LinkedIn.";
    return { kind: "blocked", conversationUrn: null, reason };
  }

  // ---------- sending (pure functions) ----------

  function newOriginToken() {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
    const b = new Uint8Array(16);
    crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
  }

  // LinkedIn's website derives the tracking ID from the message's client ID: the same 16 bytes as text.
  function trackingIdFor(originToken) {
    const hex = String(originToken).replace(/-/g, "");
    let out = "";
    for (let i = 0; i + 1 < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
    return out;
  }

  // "820 bytes", "48 KB", "3.4 MB".
  function formatBytes(n) {
    const b = Number(n) || 0;
    if (b < 1024) return b + (b === 1 ? " byte" : " bytes");
    if (b < 1024 * 1024) return Math.max(1, Math.round(b / 1024)) + " KB";
    const mb = b / (1024 * 1024);
    return (mb < 10 ? Math.round(mb * 10) / 10 : Math.round(mb)) + " MB";
  }

  // Can this file go with a message? Takes a File (or anything with name and size). Returns
  // { ok, reason, problem, name, size, mediaType, uploadType }: pictures are uploaded as photos,
  // every other file as a document, the same way the LinkedIn website does. `problem` says what
  // is wrong in one word (name, long-name, kind, empty, size), so several files can share a note.
  function checkFile(f) {
    const name = f && typeof f.name === "string" ? f.name.trim() : "";
    const size = f && typeof f.size === "number" && isFinite(f.size) ? f.size : -1;
    const ext = (name.match(/\.([A-Za-z0-9]+)$/) || [])[1];
    const mediaType = ext ? FILE_TYPES[ext.toLowerCase()] || "" : "";
    const out = { ok: false, reason: "", problem: "", name, size, mediaType, uploadType: /^image\//.test(mediaType) ? "MESSAGING_PHOTO_ATTACHMENT" : "MESSAGING_FILE_ATTACHMENT" };
    const label = name || "This file";
    if (!name || /[\u0000-\u001f\u007f]/.test(name)) { out.problem = "name"; out.reason = "This file has no usable name."; }
    else if (name.length > 255) { out.problem = "long-name"; out.reason = "The file name is too long for LinkedIn. Rename the file to under 255 characters."; }
    else if (!mediaType) { out.problem = "kind"; out.reason = label + ": LinkedIn does not take this kind of file in messages. It takes " + FILE_KINDS + "."; }
    else if (size <= 0) { out.problem = "empty"; out.reason = label + " is empty."; }
    else if (size > MAX_FILE_BYTES) { out.problem = "size"; out.reason = label + " is " + formatBytes(size) + ". LinkedIn takes files up to " + formatBytes(MAX_FILE_BYTES) + "."; }
    else out.ok = true;
    return out;
  }

  // An uploaded file as a message carries it.
  const fileContent = (a) => ({ file: { assetUrn: a.assetUrn, byteSize: a.byteSize, mediaType: a.mediaType, name: a.name } });

  // What the LinkedIn website adds to a first message to make it an InMail.
  const PREMIUM_INMAIL_CONTENT = { "com.linkedin.voyager.dash.messaging.MessageCreateContent": { messageCreateContentUnion: { premiumInMail: {} } } };

  // An InMail subject as LinkedIn takes it: one line, trimmed. Empty means no subject.
  function cleanSubject(s) {
    return typeof s === "string" ? s.replace(/\s*[\r\n\t]+\s*/g, " ").trim() : "";
  }

  // The same request body the LinkedIn website sends for a message: into an existing
  // conversation (o.conversationUrn), as the first message to a connection (o.recipientUrn),
  // as a message request to someone else (o.recipientUrn + o.requestContextUrn), as InMail
  // (o.recipientUrn + o.inmail, with an optional o.subject), or to start a group conversation
  // with several connections (o.recipientUrns). o.attachments: files already uploaded.
  function buildSendBody(o) {
    const files = (Array.isArray(o.attachments) ? o.attachments : []).map(fileContent);
    if (o.recipientUrn || o.recipientUrns) {
      const subject = o.inmail ? cleanSubject(o.subject) : "";
      const body = {
        message: { body: { text: o.text, attributes: [] }, subject: subject || undefined, originToken: o.originToken, renderContentUnions: files },
        mailboxUrn: o.mailboxUrn,
        trackingId: trackingIdFor(o.originToken),
        dedupeByClientGeneratedToken: !!o.dedupe,
        hostRecipientUrns: o.recipientUrns ? o.recipientUrns.slice() : [o.recipientUrn],
      };
      if (o.requestContextUrn) body.messageRequestContextByRecipient = [{ contextEntityUrn: o.requestContextUrn, hostRecipientUrn: o.recipientUrn }];
      else if (o.inmail) body.hostMessageCreateContent = PREMIUM_INMAIL_CONTENT;
      return JSON.stringify(body);
    }
    return JSON.stringify({
      message: {
        body: { text: o.text, attributes: [] },
        renderContentUnions: files,
        conversationUrn: o.conversationUrn,
        originToken: o.originToken,
      },
      mailboxUrn: o.mailboxUrn,
      trackingId: trackingIdFor(o.originToken),
      dedupeByClientGeneratedToken: !!o.dedupe,
    });
  }

  // Keeps only well-formed query IDs for the queries this client uses.
  function cleanIds(ids) {
    const clean = {};
    for (const k of Object.keys(DEFAULT_QUERY_IDS)) {
      if (ids && typeof ids[k] === "string" && /^[A-Za-z]+\.[0-9a-f]{16,64}$/.test(ids[k])) clean[k] = ids[k];
    }
    return clean;
  }

  // ---------- client ----------

  // options.refreshQueryIds: async () => ({ conversationsByCategory, messages }) with LinkedIn's
  // current query versions, used once when a request is rejected as out of date.
  function createClient(transport, options) {
    const opts = options || {};
    let meUrn = null;
    let queryIds = Object.assign({}, DEFAULT_QUERY_IDS);

    async function request(req) {
      const isSend = req.method === "POST";
      const isGraphql = req.path.indexOf(GRAPHQL_PATH) === 0;
      let res;
      try {
        res = await transport(req);
      } catch (e) {
        const detail = String((e && e.message) || e);
        if (isSend && !(e && e.notDelivered)) throw new LinkedInError("unconfirmed", MSG.unconfirmed, detail);
        throw new LinkedInError("no-tab", MSG.noTab, detail);
      }
      if (!res || typeof res.status !== "number") {
        if (isSend) throw new LinkedInError("unconfirmed", MSG.unconfirmed, "No answer from the LinkedIn tab.");
        throw new LinkedInError("no-tab", MSG.noTab, "No answer from the LinkedIn tab.");
      }
      if (res.status === 0) {
        if (isSend && res.sent === "unknown") throw new LinkedInError("unconfirmed", MSG.unconfirmed, res.error || null);
        throw new LinkedInError("network", "The request to LinkedIn did not go through. Check your connection, then try again.", res.error || null);
      }
      if (res.redirected || res.status === 401) throw new LinkedInError("signed-out", MSG.signedOut);
      if (res.status === 429 || res.status === 999) throw new LinkedInError("rate-limited", MSG.rateLimited, { status: res.status });
      if (isSend) {
        if (res.status === 403) throw new LinkedInError("refused", "LinkedIn refused this message. You may not be able to message this conversation.", { status: 403 });
        // A server error can arrive after LinkedIn has already stored the message.
        if (res.status >= 500) throw new LinkedInError("unconfirmed", MSG.unconfirmed, { status: res.status });
        if (res.status >= 400) throw new LinkedInError("rejected", "LinkedIn did not accept this message (error " + res.status + ").", { status: res.status });
        try { return JSON.parse(res.text); } catch (e) { return null; } // accepted; the reply is optional
      }
      if (res.status === 403) throw new LinkedInError("signed-out", "LinkedIn refused the request. Make sure you are signed in to LinkedIn in Firefox, then try again.", { status: 403 });
      if (res.status >= 400) {
        if (isGraphql && res.status < 500) throw new LinkedInError("api-changed", MSG.apiChanged, { status: res.status });
        const err = new LinkedInError("http", "LinkedIn returned an error (" + res.status + "). Try again in a few minutes.", { status: res.status });
        err.graphql = isGraphql;
        throw err;
      }
      try {
        return JSON.parse(res.text);
      } catch (e) {
        if (/html/i.test(res.contentType || "") || /^\s*</.test(res.text || "")) throw new LinkedInError("signed-out", MSG.signedOut);
        throw new LinkedInError("parse", "LinkedIn sent a response the Inbox Manager could not read.");
      }
    }

    // Runs a messaging query. If LinkedIn rejects it, looks up LinkedIn's current query version
    // and tries once more when that version is different from the one just used.
    // o.refresh false: fail at once instead (for a query that has a fallback).
    async function graphql(kind, variables, o) {
      const run = () => request({ path: GRAPHQL_PATH + "?queryId=" + queryIds[kind] + "&variables=" + variables });
      try {
        return await run();
      } catch (e) {
        const outdated = e.code === "api-changed" || (e.code === "http" && e.graphql);
        if (!outdated || !opts.refreshQueryIds || (o && o.refresh === false)) throw e;
        const used = queryIds[kind];
        let fresh = null;
        try { fresh = await opts.refreshQueryIds(); } catch (e2) {}
        queryIds = Object.assign({}, queryIds, cleanIds(fresh));
        if (!queryIds[kind] || queryIds[kind] === used) { queryIds[kind] = used; throw e; }
        return run();
      }
    }

    async function getMe() {
      const j = await request({ path: "/voyager/api/me", accept: NORMALIZED });
      const mini = (Array.isArray(j && j.included) ? j.included : []).find((x) => x && /MiniProfile$/.test(x.$type || ""));
      let urn = mini && mini.dashEntityUrn;
      if (!urn && j && j.data && typeof j.data["*miniProfile"] === "string") urn = j.data["*miniProfile"].replace("fs_miniProfile", "fsd_profile");
      if (typeof urn !== "string" || !urn) throw new LinkedInError("parse", "Could not read your LinkedIn profile ID.");
      return {
        urn,
        first: mini ? mini.firstName || "" : "",
        last: mini ? mini.lastName || "" : "",
        publicId: mini ? mini.publicIdentifier || "" : "",
      };
    }

    function setMe(urn) { meUrn = urn; }
    function setQueryIds(ids) { queryIds = Object.assign({}, DEFAULT_QUERY_IDS, cleanIds(ids)); }

    function pickCollection(j) {
      const d = (j && j.data) || {};
      const key = Object.keys(d).find((k) => !k.startsWith("_") && d[k] && typeof d[k] === "object");
      if (!key) {
        const msg = j && Array.isArray(j.errors) && j.errors[0] && j.errors[0].message;
        throw new LinkedInError("api-changed", MSG.apiChanged, { message: msg || null });
      }
      return d[key];
    }

    // One page of a folder. Pass { cursor } from the previous page, or nothing for the newest page.
    async function listConversationsPage(folderId, o) {
      if (!meUrn) throw new LinkedInError("no-me", "Your LinkedIn profile is not loaded yet.");
      const folder = FOLDER_BY_ID[folderId];
      if (!folder) throw new LinkedInError("bad-folder", "Unknown folder: " + folderId);
      const p = o || {};
      const count = p.count || 20;
      let v = "(query:(predicateUnions:List((conversationCategoryPredicate:(category:" + folder.category + ")))),count:" + count + ",mailboxUrn:" + enc(meUrn);
      v += p.cursor ? ",nextCursor:" + enc(p.cursor) + ")" : ",lastUpdatedBefore:" + (p.before || Date.now()) + ")";
      const c = pickCollection(await graphql("conversationsByCategory", v));
      const elements = Array.isArray(c.elements) ? c.elements : [];
      return {
        conversations: elements.map((el) => normConversation(el, meUrn)).filter(Boolean),
        received: elements.length,
        nextCursor: (c.metadata && typeof c.metadata.nextCursor === "string" && c.metadata.nextCursor) || null,
      };
    }

    // What changed in your inbox since `token` (from the last answer): every conversation with
    // anything new, in any folder, including one you read, marked unread, archived or moved, and
    // the ones deleted. Without a token, or with one LinkedIn no longer knows (it then sets
    // shouldClearCache): the newest conversations and a new token.
    // Returns { conversations, deleted: [conversation URNs], token: the token for next time }.
    // A rejected query fails at once: the caller reads the folders instead.
    async function changesSince(token) {
      if (!meUrn) throw new LinkedInError("no-me", "Your LinkedIn profile is not loaded yet.");
      const v = "(mailboxUrn:" + enc(meUrn) + (token ? ",syncToken:" + enc(token) : "") + ")";
      const c = pickCollection(await graphql(token ? "conversationsSinceToken" : "conversationsSync", v, { refresh: false }));
      const meta = (c && c.metadata) || {};
      const next = typeof meta.newSyncToken === "string" && meta.newSyncToken.length <= 4000 ? meta.newSyncToken : "";
      if (!next || !Array.isArray(c.elements)) throw new LinkedInError("api-changed", MSG.apiChanged, { message: "No sync token in the answer." });
      const deleted = [];
      for (const d of Array.isArray(meta.deletedUrns) ? meta.deletedUrns : []) {
        const urn = typeof d === "string" ? d : d && d.conversation && d.conversation.entityUrn;
        if (typeof urn === "string" && urn.startsWith("urn:li:msg_conversation:")) deleted.push(urn);
      }
      return { conversations: c.elements.map((el) => normConversation(el, meUrn)).filter(Boolean), deleted, token: next };
    }

    // Walks a folder from newest to oldest. Stops at `stopBefore` (a timestamp), at `maxPages`,
    // when the folder ends, or when `shouldStop()` returns true. `ended` tells whether the walk
    // reached the end of the folder; `oldest` is the oldest activity time it read.
    async function walkFolder(folderId, o) {
      const p = o || {};
      const delay = p.delayMs == null ? 900 : p.delayMs;
      const limit = Math.min(p.maxPages || MAX_PAGES, MAX_PAGES);
      const seenCursors = new Set();
      let cursor = null;
      let pages = 0;
      let total = 0;
      let oldest = Infinity;
      let ended = false;
      let stopped = false;
      for (;;) {
        if (p.shouldStop && p.shouldStop()) { stopped = true; break; }
        const page = await listConversationsPage(folderId, { cursor });
        pages++;
        total += page.conversations.length;
        for (const c of page.conversations) if (c.lastActivityAt && c.lastActivityAt < oldest) oldest = c.lastActivityAt;
        const reachedOld = !!p.stopBefore && page.conversations.some((c) => c.lastActivityAt < p.stopBefore);
        if (p.onPage) await p.onPage(page.conversations, { pages, total, folderId });
        if (!page.nextCursor || !page.received || seenCursors.has(page.nextCursor)) { ended = true; break; }
        if (reachedOld || pages >= limit) break;
        seenCursors.add(page.nextCursor);
        cursor = page.nextCursor;
        await new Promise((r) => setTimeout(r, delay));
      }
      return { pages, total, oldest, ended, stopped };
    }

    async function getMessages(conversationUrn) {
      if (!meUrn) throw new LinkedInError("no-me", "Your LinkedIn profile is not loaded yet.");
      const c = pickCollection(await graphql("messages", "(conversationUrn:" + enc(conversationUrn) + ")"));
      return (Array.isArray(c.elements) ? c.elements : []).map((m) => normMessage(m, meUrn)).sort((a, b) => a.at - b.at);
    }

    // Gets a file, picture, video or voice message that a message carries, from its link in
    // mediaOf(). LinkedIn only hands these to your own session, so the LinkedIn tab fetches it.
    // Nothing changes on LinkedIn. Returns { data (ArrayBuffer), type }. Error codes of note:
    // "link-expired" (LinkedIn no longer takes this link: get the messages again for a new one)
    // and "fetch-here-failed" (the tab could not fetch it: open the link in a tab instead).
    async function getMedia(url) {
      const target = mediaUrl(url);
      if (!target) throw new LinkedInError("no-link", "LinkedIn did not send a link for this file.");
      let res;
      try {
        res = await transport({ kind: "li-file", url: target });
      } catch (e) {
        throw new LinkedInError("no-tab", MSG.noTab, String((e && e.message) || e));
      }
      if (!res || typeof res.status !== "number") throw new LinkedInError("no-tab", MSG.noTab, "No answer from the LinkedIn tab.");
      if (res.tooLarge) throw new LinkedInError("fetch-here-failed", "The file is too large to fetch here.", { size: res.size || 0 });
      if (res.invalid) throw new LinkedInError("fetch-here-failed", "The LinkedIn tab did not fetch the file: " + (res.error || "it was refused."));
      if (res.status === 0) {
        // A file on LinkedIn's picture servers that the tab may not read (they don't allow it).
        if (!/^https:\/\/www\.linkedin\.com\//.test(target)) throw new LinkedInError("fetch-here-failed", "The LinkedIn tab could not fetch the file.", res.error || null);
        throw new LinkedInError("network", "The request to LinkedIn did not go through. Check your connection, then try again.", res.error || null);
      }
      if (res.redirected) throw new LinkedInError("signed-out", MSG.signedOut);
      if (res.status === 429 || res.status === 999) throw new LinkedInError("rate-limited", MSG.rateLimited, { status: res.status });
      if ([401, 403, 404, 410].includes(res.status)) throw new LinkedInError("link-expired", "LinkedIn did not hand over the file (error " + res.status + "). Open the conversation in LinkedIn to get it.", { status: res.status });
      if (res.status >= 400) throw new LinkedInError("http", "LinkedIn returned an error (" + res.status + "). Try again in a few minutes.", { status: res.status });
      const type = cleanType(res.contentType);
      // LinkedIn never serves a message's file as a web page: that is a sign-in page instead.
      if (type === "text/html") throw new LinkedInError("signed-out", MSG.signedOut);
      if (Object.prototype.toString.call(res.data) !== "[object ArrayBuffer]") throw new LinkedInError("parse", "The LinkedIn tab sent the file back in a form the Inbox Manager could not read.");
      return { data: res.data, type };
    }

    // Uploads one file for a message, the way the LinkedIn website does: LinkedIn says where
    // to put it, then takes the file there. Both steps happen inside the LinkedIn tab. Nothing is
    // sent to anyone; the file only reaches a person with the message that carries it.
    async function uploadFile(f) {
      const chk = checkFile(f);
      if (!chk.ok) throw new LinkedInError("file-refused", chk.reason);
      const label = "The file " + chk.name;
      let data;
      try {
        data = typeof f.arrayBuffer === "function" ? await f.arrayBuffer() : f.data;
      } catch (e) {
        throw new LinkedInError("file-refused", label + " could not be read. Attach it again.", String((e && e.message) || e));
      }
      if (!data || data.byteLength !== chk.size) throw new LinkedInError("file-refused", label + " changed or could not be read. Attach it again.");
      let res;
      try {
        res = await transport({ kind: "li-upload", method: "POST", data, name: chk.name, mediaType: chk.mediaType, size: chk.size, uploadType: chk.uploadType });
      } catch (e) {
        if (e && e.notDelivered) throw new LinkedInError("no-tab", MSG.noTab, String(e.message || e));
        throw new LinkedInError("network", label + " did not reach LinkedIn. Nothing was sent. Check your connection, then try again.", String((e && e.message) || e));
      }
      if (!res || typeof res.status !== "number") throw new LinkedInError("no-tab", MSG.noTab, "No answer from the LinkedIn tab.");
      if (res.status === 0) {
        if (res.invalid) throw new LinkedInError("file-refused", label + " could not be uploaded: " + (res.error || "the LinkedIn tab refused it") + " Nothing was sent.");
        throw new LinkedInError("network", label + " did not reach LinkedIn. Nothing was sent. Check your connection, then try again.", res.error || null);
      }
      if (res.redirected || res.status === 401) throw new LinkedInError("signed-out", MSG.signedOut);
      if (res.status === 429 || res.status === 999) throw new LinkedInError("rate-limited", MSG.rateLimited, { status: res.status });
      if (res.status < 200 || res.status >= 300) throw new LinkedInError("file-refused", "LinkedIn did not take the file " + chk.name + " (error " + res.status + "). Nothing was sent.", { status: res.status, stage: res.stage || "" });
      if (typeof res.urn !== "string" || !ASSET_URN.test(res.urn)) throw new LinkedInError("file-refused", "LinkedIn did not confirm the upload of " + chk.name + ". Nothing was sent.");
      return { assetUrn: res.urn, byteSize: chk.size, mediaType: chk.mediaType, name: chk.name };
    }

    // Sends one message, with any files in p.files (uploaded first, one after another, each time:
    // every message gets its own copy; p.onUpload(index, count, name) hears of each one before it
    // starts). Never repeats the send by itself. To repeat a send whose result is
    // unknown, pass the same originToken with dedupe: true, which is how the LinkedIn website
    // asks LinkedIn to drop a duplicate.
    async function post(target, text, o) {
      if (!meUrn) throw new LinkedInError("no-me", "Your LinkedIn profile is not loaded yet.");
      const p = o || {};
      const body = typeof text === "string" ? text.trim() : "";
      const files = p.files == null ? [] : p.files;
      if (!Array.isArray(files)) throw new LinkedInError("rejected", "The attachment could not be read.");
      if (!body && !files.length) throw new LinkedInError("rejected", "Write a message first.");
      if (body.length > MAX_MESSAGE_LENGTH) throw new LinkedInError("rejected", "LinkedIn messages can be up to " + MAX_MESSAGE_LENGTH.toLocaleString("en-US") + " characters.");
      if (files.length > MAX_ATTACHMENTS) throw new LinkedInError("rejected", MAX_ATTACHMENTS === 1 ? "A message can carry one file." : "A message can carry up to " + MAX_ATTACHMENTS + " files.");
      for (const f of files) { const chk = checkFile(f); if (!chk.ok) throw new LinkedInError("rejected", chk.reason); }
      if (target.inmail && cleanSubject(target.subject).length > MAX_SUBJECT_LENGTH) throw new LinkedInError("rejected", "An InMail subject can be up to " + MAX_SUBJECT_LENGTH + " characters.");
      const originToken = p.originToken || newOriginToken();
      const attachments = [];
      for (const f of files) {
        if (typeof p.onUpload === "function") p.onUpload(attachments.length, files.length, f.name);
        attachments.push(await uploadFile(f));
      }
      const j = await request({
        method: "POST",
        path: SEND_PATH,
        accept: "application/json",
        contentType: "text/plain;charset=UTF-8",
        body: buildSendBody(Object.assign({ text: body, originToken, mailboxUrn: meUrn, dedupe: !!p.dedupe, attachments }, target)),
      });
      const v = (j && j.value && typeof j.value === "object" ? j.value : j) || {};
      const conv = typeof v.conversationUrn === "string" && CONVERSATION_URN.test(v.conversationUrn) ? v.conversationUrn : target.conversationUrn || null;
      return {
        originToken, text: body, subject: target.inmail ? cleanSubject(target.subject) : "", urn: v.entityUrn || v.backendUrn || "", at: Number(v.deliveredAt) || Date.now(), conversationUrn: conv,
        files: attachments.map((a) => a.name),
      };
    }

    // Into an existing conversation.
    function sendMessage(conversationUrn, text, o) {
      if (typeof conversationUrn !== "string" || !CONVERSATION_URN.test(conversationUrn) || /\s/.test(conversationUrn)) return Promise.reject(new LinkedInError("rejected", "This conversation cannot take messages from the Inbox Manager."));
      return post({ conversationUrn }, text, o);
    }

    // The first message to someone you have no conversation with yet: a connection; with
    // o.requestContextUrn from resolveRecipient, a message request to someone who is not; or
    // with o.inmail, an InMail (o.subject is optional).
    function sendToMember(profileUrn, text, o) {
      const bad = () => Promise.reject(new LinkedInError("rejected", "This person cannot be messaged from the Inbox Manager."));
      if (typeof profileUrn !== "string" || !PROFILE_URN.test(profileUrn) || profileUrn === meUrn) return bad();
      const p = o || {};
      const ctx = p.requestContextUrn;
      if (ctx != null && (typeof ctx !== "string" || !CONTEXT_URN.test(ctx))) return bad();
      if (p.inmail) {
        if (ctx != null || (p.subject != null && typeof p.subject !== "string")) return bad();
        return post({ recipientUrn: profileUrn, inmail: true, subject: p.subject || "" }, text, o);
      }
      return post(ctx ? { recipientUrn: profileUrn, requestContextUrn: ctx } : { recipientUrn: profileUrn }, text, o);
    }

    // Starts a group conversation with two or more of your connections: one message that
    // everyone in the group sees, as when you add several names on the LinkedIn website.
    function sendToGroup(profileUrns, text, o) {
      const urns = Array.isArray(profileUrns) ? profileUrns : [];
      const ok = urns.length >= 2 && urns.length <= MAX_GROUP && new Set(urns).size === urns.length
        && urns.every((u) => typeof u === "string" && PROFILE_URN.test(u) && u !== meUrn);
      if (!ok) return Promise.reject(new LinkedInError("rejected", "A group conversation needs two or more different people, up to " + MAX_GROUP + "."));
      return post({ recipientUrns: urns.slice() }, text, o);
    }

    // ---------- archiving and deleting ----------

    // Asks LinkedIn for a change other than a message (archiving, deleting) and turns its answer
    // into a result or a LinkedInError. `words` says what is being changed, for the messages.
    // `answer` (optional) reads an accepted answer and returns the result.
    async function change(req, words, answer) {
      let res;
      try {
        res = await transport(req);
      } catch (e) {
        const detail = String((e && e.message) || e);
        if (e && e.notDelivered) throw new LinkedInError("no-tab", MSG.noTab, detail);
        throw new LinkedInError("unconfirmed", words.unknown, detail);
      }
      if (!res || typeof res.status !== "number") throw new LinkedInError("unconfirmed", words.unknown, "No answer from the LinkedIn tab.");
      if (res.status === 0) {
        if (res.sent === "unknown") throw new LinkedInError("unconfirmed", words.unknown, res.error || null);
        throw new LinkedInError("network", "The request to LinkedIn did not go through. Check your connection, then try again.", res.error || null);
      }
      if (res.redirected || res.status === 401) throw new LinkedInError("signed-out", MSG.signedOut);
      if (res.status === 429 || res.status === 999) throw new LinkedInError("rate-limited", MSG.rateLimited, { status: res.status });
      if (res.status === 403) throw new LinkedInError("refused", words.refused, { status: 403 });
      if (res.status === 404) throw new LinkedInError("not-found", words.notFound, { status: 404 });
      if (res.status >= 500) throw new LinkedInError("http", "LinkedIn returned an error (" + res.status + "). Try again in a few minutes.", { status: res.status });
      if (res.status >= 400) throw new LinkedInError("rejected", words.failed + " (error " + res.status + ").", { status: res.status });
      return answer ? answer(res) : true;
    }

    // One of your own conversations, written out in full.
    const ownConversation = (urn) => {
      const m = typeof urn === "string" ? urn.match(FULL_CONVERSATION_URN) : null;
      return !!m && m[1] === meUrn;
    };

    // Moves conversations to the Archived folder (archived: true) or back to the inbox (false),
    // the way the LinkedIn website's Archive and Move to inbox do. Up to MAX_ARCHIVE_BATCH of
    // your conversations in one request.
    function setArchived(urns, archived) {
      if (!meUrn) return Promise.reject(new LinkedInError("no-me", "Your LinkedIn profile is not loaded yet."));
      const list = Array.isArray(urns) ? urns : [];
      if (!list.length || list.length > MAX_ARCHIVE_BATCH || new Set(list).size !== list.length || !list.every(ownConversation)) {
        return Promise.reject(new LinkedInError("rejected", "These conversations cannot be " + (archived ? "archived" : "moved to the inbox") + " from the Inbox Manager."));
      }
      const one = list.length === 1;
      const them = one ? "this conversation" : "these conversations";
      const words = archived
        ? { refused: "LinkedIn refused to archive " + them + ".", notFound: "LinkedIn could not find " + them + ". Sync to bring the list up to date.", failed: "LinkedIn did not archive " + them, unknown: "LinkedIn did not confirm the archiving. Sync to see whether it went through." }
        : { refused: "LinkedIn refused to move " + them + " to your inbox.", notFound: "LinkedIn could not find " + them + ". Sync to bring the list up to date.", failed: "LinkedIn did not move " + them + " to your inbox", unknown: "LinkedIn did not confirm the move to your inbox. Sync to see whether it went through." };
      return change({
        method: "POST",
        path: CONVERSATIONS_PATH + "?action=" + (archived ? "addCategory" : "removeCategory"),
        accept: "application/json",
        contentType: "text/plain;charset=UTF-8",
        body: JSON.stringify({ conversationUrns: list.slice(), category: "ARCHIVE" }),
      }, words);
    }

    // Deletes one conversation from your inbox, the way the LinkedIn website's Delete
    // conversation does. The other people keep their copy; LinkedIn cannot bring it back.
    function deleteConversation(urn) {
      if (!meUrn) return Promise.reject(new LinkedInError("no-me", "Your LinkedIn profile is not loaded yet."));
      if (!ownConversation(urn)) return Promise.reject(new LinkedInError("rejected", "This conversation cannot be deleted from the Inbox Manager."));
      return change({ method: "DELETE", path: CONVERSATIONS_PATH + "/" + encodeURIComponent(urn), accept: "application/graphql" }, {
        refused: "LinkedIn refused to delete this conversation.",
        notFound: "LinkedIn could not find this conversation. It may already be deleted: sync to check.",
        failed: "LinkedIn did not delete this conversation",
        unknown: "LinkedIn did not confirm the delete. Sync to see whether the conversation is gone.",
      });
    }

    // ---------- marking conversations read ----------

    // Marks conversations as read, the way the LinkedIn website does when you open one. Only the
    // read state of your own inbox changes: nobody is sent a "Seen" receipt. Up to
    // MAX_ARCHIVE_BATCH of your conversations in one request. LinkedIn answers with a result for
    // each conversation; one it could not mark is reported like a refused request.
    function markRead(urns) {
      if (!meUrn) return Promise.reject(new LinkedInError("no-me", "Your LinkedIn profile is not loaded yet."));
      const list = Array.isArray(urns) ? urns : [];
      if (!list.length || list.length > MAX_ARCHIVE_BATCH || new Set(list).size !== list.length || !list.every(ownConversation)) {
        return Promise.reject(new LinkedInError("rejected", "These conversations cannot be marked as read from the Inbox Manager."));
      }
      const them = list.length === 1 ? "this conversation" : "these conversations";
      const words = {
        refused: "LinkedIn refused to mark " + them + " as read.",
        notFound: "LinkedIn could not find " + them + ". Sync to bring the list up to date.",
        failed: "LinkedIn did not mark " + them + " as read",
        unknown: "LinkedIn did not confirm that " + them + " " + (list.length === 1 ? "is" : "are") + " read. Sync to see whether it went through.",
      };
      const entities = {};
      for (const urn of list) entities[urn] = { patch: { $set: { read: true } } };
      return change({
        method: "POST",
        path: CONVERSATIONS_PATH + "?ids=List(" + list.map(enc).join(",") + ")",
        accept: "application/json",
        contentType: "text/plain;charset=UTF-8",
        body: JSON.stringify({ entities }),
      }, words, (res) => {
        let j = null;
        try { j = JSON.parse(res.text || "null"); } catch (e) {}
        const errs = j && j.errors && typeof j.errors === "object" ? j.errors : {};
        const bad = list.find((urn) => Object.prototype.hasOwnProperty.call(errs, urn));
        if (!bad) return true;
        const status = Number(errs[bad] && errs[bad].status) || 0;
        if (status === 403) throw new LinkedInError("refused", words.refused, { status });
        if (status === 404) throw new LinkedInError("not-found", words.notFound, { status });
        throw new LinkedInError("rejected", words.failed + (status ? " (error " + status + ")." : "."), { status });
      });
    }

    // ---------- editing a message ----------

    // Changes the text of a message you sent, the way the LinkedIn website's Edit does. LinkedIn
    // allows it for 60 minutes after sending (see editable) and marks the message as edited. A
    // file the message carries, and an InMail subject, stay as they are.
    function editMessage(messageUrn, text) {
      if (!meUrn) return Promise.reject(new LinkedInError("no-me", "Your LinkedIn profile is not loaded yet."));
      const m = typeof messageUrn === "string" ? messageUrn.match(MESSAGE_URN) : null;
      if (!m || m[1] !== meUrn) return Promise.reject(new LinkedInError("rejected", "This message cannot be edited from the Inbox Manager."));
      const body = typeof text === "string" ? text.trim() : "";
      if (!body) return Promise.reject(new LinkedInError("rejected", "The message can't be empty."));
      if (body.length > MAX_MESSAGE_LENGTH) return Promise.reject(new LinkedInError("rejected", "LinkedIn messages can be up to " + MAX_MESSAGE_LENGTH.toLocaleString("en-US") + " characters."));
      return change({
        method: "POST",
        path: MESSAGES_PATH + "/" + encodeURIComponent(messageUrn),
        accept: "application/json",
        contentType: "text/plain;charset=UTF-8",
        body: JSON.stringify({ patch: { $set: { body: { text: body, attributes: [] } } } }),
      }, {
        refused: "LinkedIn refused to edit this message. LinkedIn only allows edits in the first 60 minutes after a message is sent.",
        notFound: "LinkedIn could not find this message. It may have been deleted: reload the messages to check.",
        failed: "LinkedIn did not save the edit",
        unknown: "LinkedIn did not confirm the edit. Reload the messages to see whether it went through.",
      });
    }

    // How many InMail credits the account has, as the LinkedIn website shows it next to its
    // InMail form. null when LinkedIn does not say.
    async function getInMailCredits() {
      let j;
      try {
        j = await request({ path: CREDITS_PATH, accept: NORMALIZED });
      } catch (e) {
        if (["rate-limited", "no-tab", "network"].includes(e.code)) throw e;
        return null;
      }
      const d = (j && j.data && typeof j.data === "object" ? j.data : j) || {};
      const n = d.inMail;
      return typeof n === "number" && isFinite(n) && n >= 0 ? Math.floor(n) : null;
    }

    // Looks up the person behind a profile link (its /in/ name or ID) and asks LinkedIn how a
    // message to them would be sent. Two read requests; nothing is sent to the person.
    async function resolveRecipient(id) {
      if (!meUrn) throw new LinkedInError("no-me", "Your LinkedIn profile is not loaded yet.");
      const key = typeof id === "string" ? id.trim() : "";
      if (!key || key.length > 200 || /[\s\/?#]/.test(key)) throw new LinkedInError("not-found", MSG.notFound);
      let j;
      try {
        j = await request({ path: "/voyager/api/identity/dash/profiles?q=memberIdentity&memberIdentity=" + encodeURIComponent(key) + "&decorationId=" + PROFILE_DECORATION, accept: NORMALIZED });
      } catch (e) {
        if (e.code === "http" && e.detail && [400, 404, 410].includes(e.detail.status)) throw new LinkedInError("not-found", MSG.notFound);
        throw e;
      }
      const elements = j && j.data && Array.isArray(j.data["*elements"]) ? j.data["*elements"] : [];
      const urn = elements[0];
      if (typeof urn !== "string" || !PROFILE_URN.test(urn)) throw new LinkedInError("not-found", MSG.notFound);
      const prof = (Array.isArray(j.included) ? j.included : []).find((x) => x && x.entityUrn === urn) || {};
      const first = txt(prof.firstName);
      const last = txt(prof.lastName);
      const publicId = typeof prof.publicIdentifier === "string" && prof.publicIdentifier ? prof.publicIdentifier : key;
      return messageOption({
        urn,
        first,
        last,
        name: (first + " " + last).trim() || "LinkedIn member",
        headline: txt(prof.headline),
        distance: null,
        profileUrl: linkUrl("https://www.linkedin.com/in/" + encodeURIComponent(publicId)),
        photo: null,
      });
    }

    // Asks LinkedIn how a message to someone already known (one of your connections) would be
    // sent, the same way as for a pasted link. One read request; nothing is sent to the person.
    async function resolveMember(known) {
      if (!meUrn) throw new LinkedInError("no-me", "Your LinkedIn profile is not loaded yet.");
      const k = known && typeof known === "object" ? known : {};
      if (typeof k.urn !== "string" || !PROFILE_URN.test(k.urn)) throw new LinkedInError("not-found", MSG.notFound);
      const first = typeof k.first === "string" ? k.first : "";
      const last = typeof k.last === "string" ? k.last : "";
      return messageOption({
        urn: k.urn,
        first,
        last,
        name: (typeof k.name === "string" && k.name) || (first + " " + last).trim() || "LinkedIn member",
        headline: typeof k.headline === "string" ? k.headline : "",
        distance: null,
        profileUrl: linkUrl(k.profileUrl),
        photo: null,
      });
    }

    // Adds what LinkedIn's own "message this person" option allows (see composeKind) to a person.
    async function messageOption(person) {
      if (person.urn === meUrn) return Object.assign(person, { kind: "blocked", conversationUrn: null, reason: "This is your own profile." });
      const c = await request({ path: "/voyager/api/voyagerMessagingDashComposeOptions/urn%3Ali%3Afsd_composeOption%3A(" + person.urn.split(":").pop() + "%2CNON_SELF_PROFILE_VIEW%2CEMPTY_CONTEXT_ENTITY_URN)", accept: NORMALIZED });
      return Object.assign(person, composeKind((c && c.data) || c, meUrn));
    }

    // One page of your connections, most recently added first. Pass { start } to skip that many.
    // `received` counts what LinkedIn listed, including entries that were left out.
    async function listConnectionsPage(o) {
      if (!meUrn) throw new LinkedInError("no-me", "Your LinkedIn profile is not loaded yet.");
      const p = o || {};
      const start = Math.max(0, Math.floor(Number(p.start) || 0));
      const count = Math.max(1, Math.min(100, Math.floor(Number(p.count) || CONNECTIONS_PAGE)));
      const j = await request({ path: CONNECTIONS_PATH + "?decorationId=" + CONNECTIONS_DECORATION + "&count=" + count + "&q=search&sortType=RECENTLY_ADDED&start=" + start, accept: NORMALIZED });
      const list = j && j.data && Array.isArray(j.data["*elements"]) ? j.data["*elements"] : null;
      if (!list) throw new LinkedInError("connections-changed", "LinkedIn changed how it lists your connections, so the To box can only suggest your conversations for now.");
      const byUrn = new Map();
      for (const x of Array.isArray(j.included) ? j.included : []) if (x && typeof x.entityUrn === "string") byUrn.set(x.entityUrn, x);
      const connections = [];
      for (const u of list) {
        const conn = byUrn.get(u);
        if (!conn) continue;
        const c = normConnection(conn, byUrn.get(conn.connectedMember));
        if (c && c.urn !== meUrn) connections.push(c);
      }
      return { connections, received: list.length };
    }

    // Walks your connections from the most recently added. Stops at a connection made before
    // `stopBefore` (a timestamp), when the list ends, or when `shouldStop()` returns true.
    // `ended` tells whether the walk read the whole list.
    async function walkConnections(o) {
      const p = o || {};
      const delay = p.delayMs == null ? 900 : p.delayMs;
      const seen = new Set();
      let start = 0;
      let pages = 0;
      let total = 0;
      let ended = false;
      let stopped = false;
      for (;;) {
        if (p.shouldStop && p.shouldStop()) { stopped = true; break; }
        const page = await listConnectionsPage({ start });
        pages++;
        // A page of people already read means LinkedIn is not moving on: stop without calling it the end.
        const fresh = page.connections.filter((c) => !seen.has(c.urn));
        fresh.forEach((c) => seen.add(c.urn));
        total += fresh.length;
        if (p.onPage) await p.onPage(fresh, { pages, total });
        if (!page.received) { ended = true; break; }
        if (page.connections.length && !fresh.length) break;
        if (p.stopBefore && page.connections.some((c) => c.connectedAt && c.connectedAt < p.stopBefore)) break;
        if (pages >= MAX_CONNECTION_PAGES) break;
        start += page.received;
        await new Promise((r) => setTimeout(r, delay));
      }
      return { pages, total, ended, stopped };
    }

    return { getMe, setMe, setQueryIds, listConversationsPage, walkFolder, changesSince, getMessages, getMedia, sendMessage, sendToMember, sendToGroup, uploadFile, resolveRecipient, resolveMember, listConnectionsPage, walkConnections, getInMailCredits, setArchived, deleteConversation, markRead, editMessage, get meUrn() { return meUrn; }, get queryIds() { return Object.assign({}, queryIds); } };
  }

  LIM.linkedin = {
    createClient, normConversation, normMessage, normParticipant, normConnection, safeUrl, newOriginToken, trackingIdFor, buildSendBody, parseProfileLinks, composeKind, cleanSubject,
    checkFile, formatBytes, folderFromCategories, archivedCategories, editable,
    mediaOf, mediaLabel, mediaFileName, viewable, cleanType, typeFromName, MEDIA_LABEL, VIEWABLE,
    FOLDERS, FOLDER_BY_ID, DEFAULT_QUERY_IDS, MAX_MESSAGE_LENGTH, MAX_SUBJECT_LENGTH, MAX_FILE_BYTES, MAX_ATTACHMENTS, MAX_GROUP, FILE_TYPES, FILE_KINDS, SEND_PATH, CREDITS_PATH, CONNECTIONS_PATH, CONNECTIONS_PAGE, CONVERSATIONS_PATH, MAX_ARCHIVE_BATCH, MESSAGES_PATH, EDIT_WINDOW_MS, PROFILE_URN, LinkedInError,
  };
})(window.LIM = window.LIM || {});
