// Test doubles: Firefox's `browser` API, and a fake LinkedIn that answers at the network level
// (window.fetch) with responses shaped like the real ones. People and messages are made up.
// The real bridge.js, env.js and app run unchanged on top of this.
(function () {
  const params = new URLSearchParams(location.search);
  const NOW = Date.now();
  const H = 3600000, D = 86400000;
  const TOKEN = "ajax:1234567890";
  document.cookie = 'JSESSIONID="' + TOKEN + '"; path=/';
  document.cookie = "liap=true; path=/";

  const li = (window.__li = {
    me: { urn: "urn:li:fsd_profile:ME000", first: "Sloan", last: "Haywood" },
    ids: { conv: "messengerConversations.cee0648f17e09c88a360194008a806c5", msgs: "messengerMessages.b88ffdf26effae7a346a4df9ee0e764c" },
    // "What changed since last time": the first token, then changes since a token.
    syncIds: { start: "messengerConversations.0d5e6781bbee71c3e51c8843c6519f48", since: "messengerConversations.74c17e85611b60b7ba2700481151a316" },
    log: [],          // every request: { method, path, body, headers, at }
    delay: 25,
    signedOut: false, // true: 401; "redirect": sign-in page
    hook: null,       // (entry) => { status, json, body } | { throw: true } | null
    sendProblems: [], // anything about a send request that the real LinkedIn website would not have sent
    duplicates: 0,
    convs: [],
    credits: 3,       // InMail credits
    inmailsSent: 0,
    uploads: {},      // files uploaded for messages, by asset URN: { type, size, name, mediaType, received, used }
    groupsStarted: 0,
    changes: [],      // conversations archived, moved back to the inbox or deleted: { action, ids }
    edits: [],        // messages edited: { id (conversation), urn, text }
    reads: [],        // conversations marked read: their IDs, one list per request
    // Files that messages carry, by ID: { bytes (Uint8Array), type, name }. LinkedIn serves them
    // under /dms/ on www.linkedin.com, to your own session only. Links carry fileToken: those
    // from before li.renewLinks() are turned down, as LinkedIn's old links are.
    files: {},
    fileToken: "t1",
    fileGets: [],     // requests for files: { path, host, credentials, status }
    licdnCors: true,  // false: media.licdn.com does not let the LinkedIn tab read its files
  });

  const people = [
    ["Ana", "Ruiz", "Senior Content Developer at Microsoft", "DISTANCE_1"],
    ["Bo", "Chen", "Technical Writer II, Azure", "DISTANCE_1"],
    ["Priya", "Natarajan", "Content Designer at Microsoft", "DISTANCE_2"],
    ["Marcus", "Okafor", "Programmer Writer, Windows", "DISTANCE_1"],
    ["Lena", "Vogel", "Knowledge Engineer", "DISTANCE_2"],
    ["Tomás", "Ibáñez", "UX Writer", "DISTANCE_3"],
    ["Grace", "Kim", "Senior Technical Editor", "DISTANCE_1"],
    ["Owen", "Brennan", "Recruiter at Contoso Staffing", "OUT_OF_NETWORK"],
    ["Fatima", "Haddad", "Principal Content Developer", "DISTANCE_1"],
    ["Jonas", "Lindqvist", "Content Strategist", "DISTANCE_2"],
    ["Mei", "Takahashi", "Documentation Engineer", "DISTANCE_1"],
    ["Rafael", "Costa", "Senior Content Designer, Copilot", "DISTANCE_2"],
    ["Hannah", "Weiss", "Technical Writer (contract)", "DISTANCE_1"],
    ["Kwame", "Mensah", "Developer Advocate", "DISTANCE_2"],
    ["Sofia", "Rossi", "Content Developer, Fabric", "DISTANCE_1"],
    ["Daniel", "Park", "Program Manager, Docs", "DISTANCE_1"],
    ["Aisha", "Bello", "Technical Writer", "DISTANCE_2"],
    ["Liam", "Murphy", "Editor, Microsoft Learn", "DISTANCE_1"],
    ["Yuki", "Sato", "Content Designer II", "DISTANCE_2"],
    ["Elena", "Petrova", "Senior Programmer Writer", "DISTANCE_1"],
    ["Noah", "Fischer", "Knowledge Manager", "DISTANCE_3"],
    ["Chloé", "Martin", "Technical Writer, Dynamics", "DISTANCE_1"],
    ["Ravi", "Iyer", "Content Developer", "DISTANCE_2"],
    ["Zoe", "Adams", "Senior Technical Writer", "DISTANCE_1"],
    ["Mateo", "Silva", "Docs PM", "DISTANCE_2"],
    ["Ingrid", "Nilsen", "Content Designer", "DISTANCE_1"],
    ["Samuel", "Osei", "Technical Editor", "DISTANCE_2"],
    ["Clara", "Dubois", "UX Content Strategist", "DISTANCE_1"],
    ["Ethan", "Wright", "Writer, Xbox", "DISTANCE_3"],
    ["Nadia", "Rahman", "Senior Content Developer", "DISTANCE_1"],
  ];
  const texts = [
    "Thanks for reaching out! Happy to compare notes on the docs migration next week.",
    "Could you send me the style guide link you mentioned?",
    "Sounds good, let's sync Thursday.",
    "I left a few comments on the PR, mostly terminology.",
    "Are you going to the writers' meetup this month?",
    "Here's the budget review draft for the content plan.",
    "Appreciate it. I'll get back to you after the release.",
    "Weekly check-in: anything blocking the API reference work?",
  ];

  function member(p, urn, extra) {
    return {
      hostIdentityUrn: urn,
      participantType: { member: Object.assign({
        firstName: { text: p[0] }, lastName: { text: p[1] }, headline: { text: p[2] }, distance: p[3],
        profileUrl: "https://www.linkedin.com/in/" + p[0].toLowerCase() + "-" + p[1].toLowerCase(), profilePicture: null,
      }, extra || {}) },
    };
  }
  const meP = () => member([li.me.first, li.me.last, "Technical Writer", "SELF"], li.me.urn);

  let msgSeq = 0;
  function msg(conv, fromMe, text, at, o) {
    const x = o || {};
    return {
      entityUrn: "urn:li:msg_message:(" + li.me.urn + ",m" + msgSeq++ + ")",
      deliveredAt: at,
      body: { text },
      subject: x.subject || null,
      messageBodyRenderFormat: x.format || "DEFAULT",
      sender: { hostIdentityUrn: fromMe ? li.me.urn : conv.other },
      actor: fromMe ? meP() : conv.otherP,
      renderContent: x.renderContent || [],
      originToken: x.originToken || null,
    };
  }

  function addConv(o) {
    const c = Object.assign({ cat: "PRIMARY_INBOX", unread: 0, messages: [], extraCats: [], owner: li.me.urn }, o);
    li.convs.push(c);
    return c;
  }

  people.forEach((p, i) => {
    const urnOther = "urn:li:fsd_profile:P" + i;
    const cat = i % 9 === 4 ? "SECONDARY_INBOX" : i % 11 === 6 ? "ARCHIVE" : i === 7 ? "MESSAGE_REQUEST_PENDING" : "PRIMARY_INBOX";
    const last = NOW - (i * 7 + (i % 3)) * H - i * i * 0.4 * D;
    const c = addConv({ id: "2-T" + i, other: urnOther, otherP: member(p, urnOther), cat, created: last - (2 + (i % 5)) * D, extraCats: i === 8 ? ["INMAIL"] : [] });
    const n = 2 + (i % 4);
    for (let k = 0; k < n; k++) {
      const fromMe = (k + n + Math.floor(i / 2)) % 2 === 1;
      c.messages.push(msg(c, fromMe, texts[(i + k) % texts.length], c.created + (k * (last - c.created)) / Math.max(1, n - 1)));
    }
    if (i === 3) c.messages.push(msg(c, false, "Message request accepted", last + 1000, { format: "SYSTEM" }));
    // As on LinkedIn, the message that opens a request names its sender and has no actor.
    if (i === 7) Object.assign(c.messages[0], { sender: c.otherP, actor: null });
    c.unread = i % 6 === 1 ? 1 : 0;
  });
  // Attachments, for the attachment filters (last:mine:has:attachment ...): pictures, files, a video
  // and a voice message, early and late, from you and from them. A GIF from the picker, a shared
  // post and a quoted message come in renderContent too, but are not attachments.
  const attachTo = (i, fromMe, nth, rc) => {
    const ms = li.convs[i].messages.filter((x) => x.messageBodyRenderFormat !== "SYSTEM" && (x.sender.hostIdentityUrn === li.me.urn) === fromMe);
    ms[nth < 0 ? ms.length + nth : nth].renderContent.push(rc);
  };
  const fileRc = (name, mediaType) => ({ file: { name, mediaType, byteSize: 18000, url: "https://www.linkedin.com/dms/" + name.length + "/messaging-attachmentFile/0" } });
  attachTo(10, false, 0, { vectorImage: { rootUrl: "https://media.licdn.com/dms/image/v2/x/" } });
  attachTo(11, true, 0, fileRc("Onboarding checklist.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"));
  attachTo(14, true, -1, { video: { duration: 12 } });
  attachTo(15, false, -1, fileRc("Writers meetup agenda.pdf", "application/pdf"));
  attachTo(18, false, -1, { externalMedia: { title: "thumbs up" } });
  attachTo(18, true, 0, { hostUrnData: { type: "FEED_UPDATE", hostUrn: "urn:li:activity:7000000000000000001" } });
  attachTo(19, true, -1, { audio: { duration: 7 } });
  attachTo(19, false, 0, { repliedMessageContent: { originalMessage: {} } });
  attachTo(21, true, -1, { vectorImage: { rootUrl: "https://media.licdn.com/dms/image/v2/y/" } });
  // a group conversation
  const g = addConv({ id: "2-G1", other: "urn:li:fsd_profile:P0", otherP: member(people[0], "urn:li:fsd_profile:P0"), created: NOW - 9 * D, group: true });
  g.messages = [msg(g, true, "Kicking off the weekly docs sync thread.", NOW - 9 * D), msg(g, false, "Weekly check-in: release notes are in review.", NOW - 26 * H)];
  // hostile data: markup in names, script links, pictures from elsewhere
  const evil = member(['<img src=x onerror="window.__xss=1">', "<script>window.__xss=2</script>", '"><svg onload=window.__xss=3>', "DISTANCE_2"], "urn:li:fsd_profile:EVIL", {
    profileUrl: "javascript:window.__xss=4",
    profilePicture: { rootUrl: "http://evil.example/track/", artifacts: [{ width: 100, fileIdentifyingUrlPathSegment: "pixel.png" }] },
  });
  const x1 = addConv({ id: "2-X1", other: "urn:li:fsd_profile:EVIL", otherP: evil, created: NOW - 200 * D, url: "javascript:window.__xss=5" });
  x1.messages = [msg(x1, false, '<b onmouseover="window.__xss=6">hello</b> <script>window.__xss=7</script>', NOW - 199 * D)];
  // a company page (sponsored InMail)
  const org = { hostIdentityUrn: "urn:li:fsd_company:1", participantType: { organization: { name: { text: "Contoso Careers" }, tagline: { text: "Hiring writers" }, pageUrl: "https://www.linkedin.com/company/contoso/", logo: null } } };
  const x2 = addConv({ id: "2-X2", other: "urn:li:fsd_company:1", otherP: org, cat: "SECONDARY_INBOX", created: NOW - 40 * D, extraCats: ["INMAIL"] });
  x2.messages = [msg(x2, false, "We have an opening you may like.", NOW - 40 * D)];
  // nobody else left in the conversation
  const x3 = addConv({ id: "2-X3", other: null, otherP: null, cat: "ARCHIVE", created: NOW - 300 * D, alone: true });
  x3.messages = [msg(x3, true, "Old note to a closed account.", NOW - 300 * D)];
  // newest message was deleted; newest message is a file only
  const x4 = addConv({ id: "2-X4", other: "urn:li:fsd_profile:P5", otherP: member(people[5], "urn:li:fsd_profile:P5"), created: NOW - 90 * D });
  x4.messages = [msg(x4, false, "First", NOW - 90 * D), msg(x4, false, "", NOW - 89 * D, { format: "RECALLED" })];
  // Files, as LinkedIn describes them in a message (fileLinks() puts in the current links).
  const bytesOf = (text, n) => { const b = new Uint8Array(n || text.length); for (let i = 0; i < b.length; i++) b[i] = i < text.length ? text.charCodeAt(i) : 120; return b; };
  const addFile = (id, name, type, bytes) => { li.files[id] = { bytes, type, name }; return id; };
  const storedFile = (id) => ({ file: { assetUrn: "urn:li:digitalmediaAsset:" + id, byteSize: li.files[id].bytes.length, name: li.files[id].name, mediaType: li.files[id].type, _type: "com.linkedin.messenger.FileAttachment", __id: id } });
  addFile("PLAN1", "plan.pdf", "application/pdf", bytesOf("%PDF-1.4 plan", 2100));
  addFile("NOTES1", "notes.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", bytesOf("PK\u0003\u0004notes", 1500));
  addFile("PIC1", "", "image/png", bytesOf("\u0089PNG\r\n\u001a\n", 600));
  addFile("VID1", "", "video/mp4", bytesOf("\u0000\u0000\u0000\u0018ftypmp42", 3000));
  addFile("VOICE1", "", "audio/mp4", bytesOf("\u0000\u0000\u0000\u0018ftypM4A ", 900));
  addFile("GIF1", "", "image/gif", bytesOf("GIF89a", 400));
  li.fileUrl = (id) => "https://www.linkedin.com/dms/prv/vid/v2/" + id + "/messaging-attachmentFile/0?m=AQ" + id + "&ne=1&v=beta&t=" + li.fileToken;
  li.renewLinks = () => { li.fileToken = "t" + (Number(li.fileToken.slice(1)) + 1); };
  // A message as LinkedIn sends it now: its files with links that work today.
  function fileLinks(m) {
    const out = JSON.parse(JSON.stringify(m));
    for (const r of out.renderContent || []) {
      if (r.file && r.file.__id) { r.file.url = li.fileUrl(r.file.__id); delete r.file.__id; }
      if (r.vectorImage && r.vectorImage.__id) {
        r.vectorImage.rootUrl = "https://www.linkedin.com/dms/prv/image/v2/" + r.vectorImage.__id + "/messaging-image-720/";
        r.vectorImage.artifacts = [{ width: 200, height: 150, fileIdentifyingUrlPathSegment: "B4EZ/0/small?t=" + li.fileToken }, { width: 720, height: 540, fileIdentifyingUrlPathSegment: "B4EZ/0/large?t=" + li.fileToken, expiresAt: Date.now() + 86400000 }];
        delete r.vectorImage.__id;
      }
      if (r.video && r.video.__id) { r.video.progressiveStreams = [{ width: 640, height: 360, size: li.files[r.video.__id].bytes.length, mediaType: "video/mp4", streamingLocations: [{ url: li.fileUrl(r.video.__id) }] }]; delete r.video.__id; }
      if (r.audio && r.audio.__id) { r.audio.url = li.fileUrl(r.audio.__id); r.audio.duration = 4000; delete r.audio.__id; }
      if (r.externalMedia && r.externalMedia.__id) { r.externalMedia.media = { url: "https://media.licdn.com/dms/gif/" + r.externalMedia.__id + "?t=" + li.fileToken, originalWidth: 200, originalHeight: 200 }; delete r.externalMedia.__id; }
    }
    return out;
  }
  // a conversation whose messages carry files, a picture, a video, a voice message and a GIF
  const x5 = addConv({ id: "2-X5", other: "urn:li:fsd_profile:P6", otherP: member(people[6], "urn:li:fsd_profile:P6"), created: NOW - 95 * D });
  x5.messages = [
    msg(x5, false, "The notes and a photo from the offsite", NOW - 94.9 * D, { renderContent: [storedFile("NOTES1"), { vectorImage: { __id: "PIC1" } }] }),
    msg(x5, false, "", NOW - 94.8 * D, { renderContent: [{ video: { __id: "VID1" } }] }),
    msg(x5, false, "", NOW - 94.7 * D, { renderContent: [{ audio: { __id: "VOICE1" } }] }),
    msg(x5, false, "", NOW - 94.6 * D, { renderContent: [{ externalMedia: { title: "Thumbs up", __id: "GIF1" } }] }),
    msg(x5, false, "A role you may like", NOW - 94.5 * D, { renderContent: [{ hostUrnData: { type: "RECRUITER_INMAIL", hostUrn: "urn:li:fsd_profile:P6" } }] }),
    msg(x5, true, "", NOW - 94 * D, { renderContent: [storedFile("PLAN1")] }),
  ];

  // extra recent conversations, so folders span several pages (?extra=N)
  for (let k = 0; k < Number(params.get("extra") || 0); k++) {
    const p = people[(k * 7) % people.length];
    const r = addConv({ id: "2-R" + k, other: "urn:li:fsd_profile:R" + k, otherP: member([p[0], p[1] + " R" + k, p[2], p[3]], "urn:li:fsd_profile:R" + k), created: NOW - 40 * D });
    r.messages = [msg(r, k % 2 === 0, texts[k % texts.length], NOW - (k + 1) * 20 * H)];
    r.unread = k === 25 ? 1 : 0;
  }

  // People who have no conversation with you yet.
  const strangers = [
    { slug: "dana-whitfield", urn: "urn:li:fsd_profile:ACoAADANA01", p: ["Dana", "Whitfield", "Technical Writer, Surface", "DISTANCE_1"] },
    { slug: "imani-okoye-42", urn: "urn:li:fsd_profile:ACoAAIMANI2", p: ["Imani", "Okoye", "Content Developer", "DISTANCE_1"] },
    { slug: "quinn-avery", urn: "urn:li:fsd_profile:ACoAAQUINN3", p: ["Quinn", "Avery", "Editor", "DISTANCE_1"] },
    { slug: "victor-hale", urn: "urn:li:fsd_profile:ACoAAVICT_4", p: ["Victor", "Hale", "Staff Writer at Fabrikam", "DISTANCE_2"] },
    { slug: "rosa-lind", urn: "urn:li:fsd_profile:ACoAAROSA-5", p: ["Rosa", "Lind", "Technical Writer", "DISTANCE_3"], option: "MESSAGE_REQUEST", ctx: "urn:li:fsd_company:1035" },
    { slug: "tess-moreno", urn: "urn:li:fsd_profile:ACoAATESS-6", p: ["Tess", "Moreno", "Content Designer", "DISTANCE_2"], option: "MESSAGE_REQUEST", ctx: "urn:li:fs_group:9806731" },
    { slug: "uma-patel", urn: "urn:li:fsd_profile:ACoAAUMA_7", p: ["Uma", "Patel", "Writer", "DISTANCE_3"], option: "MESSAGE_REQUEST" },
    // LinkedIn offers InMail for everyone else who is not a connection (Victor above too).
    { slug: "wen-li", urn: "urn:li:fsd_profile:ACoAAWEN_8", p: ["Wen", "Li", "Documentation Lead", "DISTANCE_3"], option: "PREMIUM_INMAIL" },
    { slug: "xavier-ng", urn: "urn:li:fsd_profile:ACoAAXAVI9", p: ["Xavier", "Ng", "Editor in Chief", "DISTANCE_3"], option: "PREMIUM_INMAIL", openProfile: true },
    { slug: "yara-said", urn: "urn:li:fsd_profile:ACoAAYARA10", p: ["Yara", "Said", "Developer Advocate", "DISTANCE_3"], option: "UPSELL" },
    // Connections you have never messaged, found by name in the To box.
    { slug: "anais-moreau", urn: "urn:li:fsd_profile:ACoAAANAIS11", p: ["Anaïs", "Moreau", "Localization Lead", "DISTANCE_1"] },
    { slug: "felix-brandt", urn: "urn:li:fsd_profile:ACoAAFELIX12", p: ["Felix", "Brandt", "Information Architect", "DISTANCE_1"] },
    { slug: "gita-rao", urn: "urn:li:fsd_profile:ACoAAGITA13", p: ["Gita", "Rao", "Docs Engineering Manager", "DISTANCE_1"] },
  ];
  function directory() {
    const list = people.map((p, i) => ({ slug: (p[0] + "-" + p[1]).toLowerCase(), urn: "urn:li:fsd_profile:P" + i, p }));
    return list.concat(strangers, [{ slug: "sloan", urn: li.me.urn, p: [li.me.first, li.me.last, "Technical Writer", "SELF"] }]);
  }
  const personBy = (key) => directory().find((d) => d.slug === String(key).toLowerCase() || d.urn.split(":").pop() === key || d.urn === key) || null;
  const directWith = (urn) => li.convs.find((c) => !c.group && !c.alone && c.other === urn && c.owner === li.me.urn) || null;
  li.startConversation = (slug, text) => {
    const d = personBy(slug);
    const c = addConv({ id: "2-N" + li.convs.length, other: d.urn, otherP: member(d.p, d.urn), created: Date.now() });
    c.messages = [msg(c, false, text || "Hello", Date.now())];
    return urnOf(c);
  };

  // Your connections: everyone at DISTANCE_1, connected on different days (newest first in the
  // list). ?connections=N adds N more, for a list that spans several pages.
  li.connections = directory().filter((d) => d.p[3] === "DISTANCE_1").map((d, i) => ({ urn: d.urn, at: NOW - (i * 13 + 2) * D }));
  for (let k = 0; k < Number(params.get("connections") || 0); k++) {
    const urn = "urn:li:fsd_profile:ACoAACONN" + k;
    strangers.push({ slug: "contact-" + k, urn, p: ["Contact", "Number " + k, "Writer", "DISTANCE_1"] });
    li.connections.push({ urn, at: NOW - (400 + k) * D });
  }
  li.connect = (slug) => { const d = personBy(slug); d.p[3] = "DISTANCE_1"; li.connections.push({ urn: d.urn, at: Date.now() }); };
  li.disconnect = (slug) => { const d = personBy(slug); d.p[3] = "DISTANCE_2"; li.connections = li.connections.filter((c) => c.urn !== d.urn); };
  function connectionsResponse(u) {
    const start = Number(u.searchParams.get("start")) || 0;
    const count = Number(u.searchParams.get("count")) || 10;
    const list = li.connections.slice().sort((a, b) => b.at - a.at).slice(start, start + count);
    const id = (c) => "urn:li:fsd_connection:" + c.urn.split(":").pop();
    return {
      data: { entityUrn: "urn:li:collectionResponse:conn" + start, paging: { count, start, links: [] }, "*elements": list.map(id), $type: "com.linkedin.restli.common.CollectionResponse" },
      included: list.flatMap((c) => {
        const d = personBy(c.urn);
        return [
          { $type: "com.linkedin.voyager.dash.relationships.Connection", entityUrn: id(c), connectedMember: c.urn, "*connectedMemberResolutionResult": c.urn, createdAt: c.at },
          { $type: "com.linkedin.voyager.dash.identity.profile.Profile", entityUrn: c.urn, firstName: d.p[0], lastName: d.p[1], headline: d.p[2], publicIdentifier: d.slug, memorialized: false, profilePicture: null },
        ];
      }),
    };
  }

  const lastOf = (c) => c.messages.slice().sort((a, b) => b.deliveredAt - a.deliveredAt)[0];
  const urnOf = (c) => "urn:li:msg_conversation:(" + c.owner + "," + c.id + ")";

  function element(c) {
    const parts = c.group ? [meP()].concat(c.members || [member(people[0], "urn:li:fsd_profile:P0"), member(people[1], "urn:li:fsd_profile:P1"), member(people[2], "urn:li:fsd_profile:P2")])
      : c.alone ? [meP()] : [c.otherP, meP()];
    const lastMsg = lastOf(c);
    return {
      entityUrn: urnOf(c),
      conversationUrl: c.url || "https://www.linkedin.com/messaging/thread/" + c.id + "/",
      title: c.group && !c.members ? { text: "Docs writers weekly" } : null,
      groupChat: !!c.group,
      conversationParticipants: parts,
      // LinkedIn drops the inbox categories from an archived conversation.
      categories: (c.cat === "ARCHIVE" ? ["ARCHIVE"] : ["INBOX", c.cat]).concat(c.extraCats),
      unreadCount: c.unread,
      read: !c.unread,
      lastActivityAt: lastMsg.deliveredAt,
      createdAt: c.created,
      disabledFeatures: [{ disabledFeature: "ADD_PARTICIPANT" }, { disabledFeature: "RENAMED_CONVERSATION" }].concat(c.noReply ? [{ disabledFeature: "REPLY" }] : [], c.noEdit ? [{ disabledFeature: "EDIT_MESSAGE" }] : []),
      messages: { elements: [fileLinks(lastMsg)] },
    };
  }

  // ---- helpers for tests to change what "LinkedIn" has ----
  const find = (id) => li.convs.find((c) => c.id === id);
  li.find = find;
  li.urnOf = (id) => urnOf(find(id));
  li.archive = (id) => { const c = find(id); if (c.cat !== "ARCHIVE") c.inboxCat = c.cat; c.cat = "ARCHIVE"; };
  li.remove = (id) => { li.convs = li.convs.filter((c) => c.id !== id); };
  li.markRead = (id) => { find(id).unread = 0; };
  // As on LinkedIn, a reply moves an archived conversation back to the inbox.
  li.incoming = (id, text) => { const c = find(id); c.messages.push(msg(c, false, text, Date.now())); c.unread = 1; if (c.cat === "ARCHIVE") c.cat = c.inboxCat || "PRIMARY_INBOX"; };
  // A message you sent from LinkedIn itself (the website or the phone app), `ago` ms ago. Returns its URN.
  li.outgoing = (id, text, ago, o) => { const c = find(id); const m = msg(c, true, text, Date.now() - (ago || 0), o); c.messages.push(m); c.unread = 0; return m.entityUrn; };
  li.rotateIds = () => { li.ids = { conv: "messengerConversations." + "1f".repeat(16), msgs: "messengerMessages." + "2e".repeat(16) }; };
  li.switchAccount = () => {
    li.me = { urn: "urn:li:fsd_profile:OTHER9", first: "Jordan", last: "Blake" };
    li.convs = [];
    const c = addConv({ id: "2-J1", other: "urn:li:fsd_profile:P2", otherP: member(people[2], "urn:li:fsd_profile:P2"), created: NOW - 2 * D });
    c.messages = [msg(c, false, "Hello Jordan", NOW - D)];
  };
  // Messages sent (createMessage requests); file uploads are in li.uploads.
  li.posts = () => li.log.filter((e) => e.method === "POST" && /action=createMessage/.test(e.path));

  // ---- the fake API ----
  const reply = (r) => {
    const status = r.status || 200;
    const body = r.json !== undefined ? JSON.stringify(r.json) : r.body || "";
    return { status, ok: status >= 200 && status < 300, redirected: !!r.redirected, url: r.url || "", headers: new Headers(r.headers || { "content-type": r.json !== undefined ? "application/json" : "text/plain" }), text: async () => body };
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const cursors = {};

  function conversationsResponse(vars) {
    const cat = (vars.match(/category:([A-Z_]+)/) || [])[1];
    const cursor = (vars.match(/nextCursor:([^,)]+)/) || [])[1];
    const list = li.convs.filter((c) => c.cat === cat && c.owner === li.me.urn).map(element).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    const start = cursor ? cursors[decodeURIComponent(cursor)] || 0 : 0;
    const slice = list.slice(start, start + 20);
    let next = null;
    if (start + 20 < list.length) { next = "CUR(" + cat + ")," + (start + 20) + "=="; cursors[next] = start + 20; }
    return { data: { messengerConversationsByCategoryQuery: { elements: slice, metadata: { nextCursor: next } } } };
  }

  // A sync token stands for what "LinkedIn" had when it was handed out; asking with it lists
  // every conversation that differs now, and the ones gone since. As on LinkedIn (checked
  // 2026-12-16), a token it does not know gets shouldClearCache and the newest conversations.
  const syncSnaps = {};
  let syncSeq = 0;
  function snapshot() {
    const m = {};
    for (const c of li.convs) if (c.owner === li.me.urn) m[urnOf(c)] = JSON.stringify(element(c));
    return m;
  }
  function syncResponse(rawVars, withToken) {
    const tok = (rawVars.match(/syncToken:([^,)]+)/) || [])[1];
    if (withToken !== !!tok) return null;
    const now = snapshot();
    const mine = li.convs.filter((c) => c.owner === li.me.urn);
    let elements, deleted = [];
    const was = tok ? syncSnaps[decodeURIComponent(tok)] : null;
    if (was) {
      elements = mine.filter((c) => was[urnOf(c)] !== now[urnOf(c)]).map(element);
      deleted = Object.keys(was).filter((u) => !(u in now)).map((u) => ({ conversation: { entityUrn: u } }));
    } else {
      elements = mine.map(element).sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, 20);
    }
    const next = "SYNC(" + ++syncSeq + "),==";
    syncSnaps[next] = now;
    return { data: { messengerConversationsBySyncToken: { elements, metadata: { newSyncToken: next, deletedUrns: deleted, shouldClearCache: !!tok && !was } } } };
  }

  function createMessage(entry) {
    const bad = (why) => { li.sendProblems.push(why); return reply({ status: 400, json: { message: why } }); };
    const hd = entry.headers;
    if (hd["content-type"] !== "text/plain;charset=UTF-8") li.sendProblems.push("content-type " + hd["content-type"]);
    if (hd.accept !== "application/json") li.sendProblems.push("accept " + hd.accept);
    let b;
    try { b = JSON.parse(entry.body); } catch (e) { return bad("body is not JSON"); }
    const keys = (o) => Object.keys(o || {}).join(",");
    const toPerson = Array.isArray(b.hostRecipientUrns);
    const toGroup = toPerson && b.hostRecipientUrns.length > 1;
    // The LinkedIn website's InMail form adds exactly this, and may add a subject.
    const INMAIL = JSON.stringify({ "com.linkedin.voyager.dash.messaging.MessageCreateContent": { messageCreateContentUnion: { premiumInMail: {} } } });
    const inmail = "hostMessageCreateContent" in b;
    if (toPerson) {
      const wantKeys = "message,mailboxUrn,trackingId,dedupeByClientGeneratedToken,hostRecipientUrns" + (b.messageRequestContextByRecipient ? ",messageRequestContextByRecipient" : inmail ? ",hostMessageCreateContent" : "");
      if (keys(b) !== wantKeys) return bad("top-level keys: " + keys(b));
      if (inmail && JSON.stringify(b.hostMessageCreateContent) !== INMAIL) return bad("InMail content: " + JSON.stringify(b.hostMessageCreateContent));
      if (keys(b.message) !== (inmail && "subject" in b.message ? "body,subject,originToken,renderContentUnions" : "body,originToken,renderContentUnions")) return bad("message keys: " + keys(b.message));
      if ("subject" in b.message && (typeof b.message.subject !== "string" || !b.message.subject || b.message.subject.length > 200 || /[\r\n]/.test(b.message.subject) || b.message.subject !== b.message.subject.trim())) return bad("subject");
      if (!b.hostRecipientUrns.length || b.hostRecipientUrns.some((u) => !/^urn:li:fsd_profile:[A-Za-z0-9_-]+$/.test(u)) || new Set(b.hostRecipientUrns).size !== b.hostRecipientUrns.length) return bad("recipients");
      if (toGroup && (inmail || b.messageRequestContextByRecipient || "subject" in b.message)) return bad("group with InMail, subject or message request");
    } else {
      if (keys(b) !== "message,mailboxUrn,trackingId,dedupeByClientGeneratedToken") return bad("top-level keys: " + keys(b));
      if (keys(b.message) !== "body,renderContentUnions,conversationUrn,originToken") return bad("message keys: " + keys(b.message));
    }
    if (!Array.isArray(b.message.body.attributes) || !Array.isArray(b.message.renderContentUnions)) return bad("arrays");
    // Files: each one uploaded here first, received in full, and used by one message only.
    const files = [];
    for (const rc of b.message.renderContentUnions) {
      if (keys(rc) !== "file" || keys(rc.file) !== "assetUrn,byteSize,mediaType,name") return bad("render content: " + JSON.stringify(rc));
      const up = li.uploads[rc.file.assetUrn];
      if (!up || !up.received) return bad("file was not uploaded: " + rc.file.assetUrn);
      if (up.used) return bad("one uploaded file used by two messages");
      if (up.size !== rc.file.byteSize || up.name !== rc.file.name || up.mediaType !== rc.file.mediaType) return bad("file details do not match the upload");
      files.push(rc.file);
    }
    if (files.length > 10) return bad("more than ten files in a message");
    // A message needs text, unless it carries a file.
    if (keys(b.message.body) !== "text,attributes" || typeof b.message.body.text !== "string" || (!b.message.body.text && !files.length)) return bad("message body");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(b.message.originToken)) return bad("originToken");
    const hex = b.message.originToken.replace(/-/g, "");
    let tracking = "";
    for (let i = 0; i < 32; i += 2) tracking += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
    if (b.trackingId !== tracking) return bad("trackingId does not match originToken");
    if (typeof b.dedupeByClientGeneratedToken !== "boolean") return bad("dedupe flag");
    if (b.mailboxUrn !== li.me.urn) return reply({ status: 403, json: { message: "mailbox does not belong to the signed-in member" } });
    let c;
    if (toGroup) {
      // LinkedIn starts group conversations with connections only.
      const ds = b.hostRecipientUrns.map(personBy);
      if (ds.some((d) => !d)) return reply({ status: 404, json: {} });
      if (ds.some((d) => d.p[3] !== "DISTANCE_1")) { li.nonConnectionAttempts = (li.nonConnectionAttempts || 0) + 1; return reply({ status: 403, json: { message: "group members must be connections" } }); }
      li.groupsStarted++;
      c = addConv({ id: "2-GN" + li.convs.length, group: true, members: ds.map((d) => member(d.p, d.urn)), other: ds[0].urn, otherP: member(ds[0].p, ds[0].urn), created: Date.now() });
    } else if (toPerson) {
      const d = personBy(b.hostRecipientUrns[0]);
      if (!d) return reply({ status: 404, json: {} });
      const mr = b.messageRequestContextByRecipient;
      if (d.p[3] === "DISTANCE_1") {
        if (mr) li.sendProblems.push("message request context sent for a connection");
        if (inmail) li.sendProblems.push("InMail sent to a connection");
      } else if (inmail) {
        // InMail: only where LinkedIn offered it, and only with a credit unless it is free.
        const offered = (d.option || "PREMIUM_INMAIL") === "PREMIUM_INMAIL";
        if (!offered) { li.nonConnectionAttempts = (li.nonConnectionAttempts || 0) + 1; return reply({ status: 403, json: { message: "InMail not available" } }); }
        if (!d.openProfile) {
          if (li.credits < 1) return reply({ status: 403, json: { message: "no InMail credits" } });
          li.credits--;
        }
        li.inmailsSent++;
      } else {
        // Someone else: only a message request with what you share, as LinkedIn offered it.
        const want = d.ctx && d.ctx.replace("urn:li:fs_", "urn:li:fsd_");
        const okRequest = d.option === "MESSAGE_REQUEST" && want && Array.isArray(mr) && mr.length === 1 && keys(mr[0]) === "contextEntityUrn,hostRecipientUrn" && mr[0].contextEntityUrn === want && mr[0].hostRecipientUrn === d.urn;
        if (!okRequest) { li.nonConnectionAttempts = (li.nonConnectionAttempts || 0) + 1; return reply({ status: 403, json: { message: "not a connection" } }); }
        li.requestsSent = (li.requestsSent || 0) + 1;
      }
      c = directWith(d.urn) || addConv({ id: "2-N" + li.convs.length, other: d.urn, otherP: member(d.p, d.urn), created: Date.now(), extraCats: inmail ? ["INMAIL"] : [] });
    } else {
      c = li.convs.find((x) => urnOf(x) === b.message.conversationUrn);
    }
    if (!c) return reply({ status: 404, json: {} });
    if (c.refuse) return reply({ status: 403, json: {} });
    const existing = c.messages.find((m) => m.originToken === b.message.originToken);
    if (existing && b.dedupeByClientGeneratedToken) return reply({ json: { value: { entityUrn: existing.entityUrn, deliveredAt: existing.deliveredAt, originToken: existing.originToken } } });
    if (existing) li.duplicates++;
    const m = msg(c, true, b.message.body.text, Date.now(), { originToken: b.message.originToken, subject: b.message.subject, renderContent: files.map((f) => { const id = f.assetUrn.split(":").pop(); addFile(id, f.name, f.mediaType, bytesOf("sent " + f.name, f.byteSize)); return { file: Object.assign({ __id: id }, f) }; }) });
    c.messages.push(m);
    files.forEach((f) => { li.uploads[f.assetUrn].used = true; });
    return reply({ json: { value: { entityUrn: m.entityUrn, deliveredAt: m.deliveredAt, originToken: m.originToken, conversationUrn: urnOf(c) } } });
  }

  // Archiving (adding the ARCHIVE category) and moving back to the inbox (removing it), as the
  // LinkedIn website asks for it. LinkedIn answers 204 with nothing in it.
  function changeCategory(entry, action) {
    const bad = (why) => { li.sendProblems.push(action + ": " + why); return reply({ status: 400, json: { message: why } }); };
    const hd = entry.headers;
    if (hd["content-type"] !== "text/plain;charset=UTF-8") li.sendProblems.push(action + ": content-type " + hd["content-type"]);
    if (hd.accept !== "application/json") li.sendProblems.push(action + ": accept " + hd.accept);
    let b;
    try { b = JSON.parse(entry.body); } catch (e) { return bad("body is not JSON"); }
    if (Object.keys(b || {}).join(",") !== "conversationUrns,category" || b.category !== "ARCHIVE" || !Array.isArray(b.conversationUrns) || !b.conversationUrns.length) return bad("body " + entry.body);
    const convs = b.conversationUrns.map((u) => li.convs.find((c) => urnOf(c) === u && c.owner === li.me.urn));
    if (convs.some((c) => !c)) return reply({ status: 404, json: {} });
    for (const c of convs) {
      if (action === "addCategory" && c.cat !== "ARCHIVE") { c.inboxCat = c.cat; c.cat = "ARCHIVE"; }
      // Back where it was archived from; Focused when that is not known (seen on LinkedIn: Focused stays Focused).
      if (action === "removeCategory" && c.cat === "ARCHIVE") c.cat = c.inboxCat || "PRIMARY_INBOX";
    }
    li.changes.push({ action, ids: convs.map((c) => c.id) });
    return reply({ status: 204, body: "" });
  }
  // Deleting one conversation from your inbox. LinkedIn answers 204.
  function deleteConversation(u, entry) {
    if (entry.body != null) li.sendProblems.push("delete with a body");
    if (entry.headers["content-type"]) li.sendProblems.push("delete with a content type");
    if (entry.headers["x-restli-protocol-version"] !== "2.0.0") li.sendProblems.push("delete without the restli header");
    const urn = decodeURIComponent(u.pathname.slice("/voyager/api/voyagerMessagingDashMessengerConversations/".length));
    const c = li.convs.find((x) => urnOf(x) === urn && x.owner === li.me.urn);
    if (!c || u.search) return reply({ status: 404, json: {} });
    li.convs = li.convs.filter((x) => x !== c);
    li.changes.push({ action: "delete", ids: [c.id] });
    return reply({ status: 204, body: "" });
  }

  // Marking conversations as read, as the LinkedIn website asks for it: ?ids=List(<each URN,
  // percent-encoded>) and a patch for each. LinkedIn answers with a result for each conversation.
  const encUrn = (x) => encodeURIComponent(x).replace(/\(/g, "%28").replace(/\)/g, "%29");
  function markReadRequest(u, entry) {
    const bad = (why) => { li.sendProblems.push("read: " + why); return reply({ status: 400, json: { message: why } }); };
    const hd = entry.headers;
    if (hd["content-type"] !== "text/plain;charset=UTF-8") li.sendProblems.push("read: content-type " + hd["content-type"]);
    if (hd.accept !== "application/json") li.sendProblems.push("read: accept " + hd.accept);
    let b;
    try { b = JSON.parse(entry.body); } catch (e) { return bad("body is not JSON"); }
    const urns = Object.keys((b && b.entities) || {});
    if (Object.keys(b || {}).join(",") !== "entities" || !urns.length) return bad("body " + entry.body);
    if (u.search !== "?ids=List(" + urns.map(encUrn).join(",") + ")") return bad("query " + u.search);
    const results = {}, errors = {};
    for (const urn of urns) {
      const set = b.entities[urn] && b.entities[urn].patch && b.entities[urn].patch.$set;
      if (!set || Object.keys(set).join(",") !== "read" || set.read !== true) return bad("patch " + JSON.stringify(b.entities[urn]));
      const c = li.convs.find((x) => urnOf(x) === urn && x.owner === li.me.urn);
      if (!c) { errors[urn] = { status: 404 }; continue; }
      c.unread = 0;
      results[urn] = { status: 204 };
    }
    li.reads.push(urns.filter((x) => results[x]).map((x) => li.convs.find((c) => urnOf(c) === x).id));
    return reply({ status: 200, json: { results, errors } });
  }

  // Editing the text of a message you sent, as the LinkedIn website asks for it. LinkedIn allows it
  // for 60 minutes after sending, and marks the message as edited.
  const MSGS_PATH = "/voyager/api/voyagerMessagingDashMessengerMessages";
  function editMessage(u, entry) {
    const bad = (why) => { li.sendProblems.push("edit: " + why); return reply({ status: 400, json: { message: why } }); };
    const hd = entry.headers;
    if (hd["content-type"] !== "text/plain;charset=UTF-8") li.sendProblems.push("edit: content-type " + hd["content-type"]);
    if (hd.accept !== "application/json") li.sendProblems.push("edit: accept " + hd.accept);
    if (u.search) return bad("query " + u.search);
    let b;
    try { b = JSON.parse(entry.body); } catch (e) { return bad("body is not JSON"); }
    const keys = (o) => Object.keys(o || {}).join(",");
    if (keys(b) !== "patch" || keys(b.patch) !== "$set" || keys(b.patch.$set) !== "body" || keys(b.patch.$set.body) !== "text,attributes") return bad("body " + entry.body);
    const t = b.patch.$set.body;
    if (typeof t.text !== "string" || !t.text.trim() || !Array.isArray(t.attributes) || t.attributes.length) return bad("text " + entry.body);
    const urn = decodeURIComponent(u.pathname.slice(MSGS_PATH.length + 1));
    const c = li.convs.find((x) => x.owner === li.me.urn && x.messages.some((m) => m.entityUrn === urn));
    const m = c && c.messages.find((x) => x.entityUrn === urn);
    if (!m) return reply({ status: 404, json: {} });
    if (m.sender.hostIdentityUrn !== li.me.urn || ["RECALLED", "SYSTEM"].includes(m.messageBodyRenderFormat) || c.noEdit) return reply({ status: 403, json: {} });
    if (Date.now() - m.deliveredAt >= H) { li.lateEdits = (li.lateEdits || 0) + 1; return reply({ status: 400, json: { message: "too late to edit" } }); }
    m.body = { text: t.text };
    m.messageBodyRenderFormat = "EDITED";
    li.edits.push({ id: c.id, urn, text: t.text });
    return reply({ status: 200, body: "" });
  }

  // Uploading a file for a message: LinkedIn hands out an asset and a place to put the file.
  let assetSeq = 0;
  function registerUpload(entry) {
    const bad = (why) => { li.sendProblems.push("upload: " + why); return reply({ status: 400, json: { message: why } }); };
    if (entry.headers["content-type"] !== "application/json; charset=UTF-8") return bad("content-type " + entry.headers["content-type"]);
    let b;
    try { b = JSON.parse(entry.body); } catch (e) { return bad("body is not JSON"); }
    if (Object.keys(b).join(",") !== "mediaUploadType,fileSize,filename") return bad("keys " + Object.keys(b).join(","));
    if (!["MESSAGING_FILE_ATTACHMENT", "MESSAGING_PHOTO_ATTACHMENT"].includes(b.mediaUploadType)) return bad("type " + b.mediaUploadType);
    if (!(b.fileSize > 0 && b.fileSize <= 20 * 1024 * 1024) || typeof b.filename !== "string" || !b.filename) return bad("size or name");
    const id = "D4E06AQ" + "F".repeat(3) + assetSeq++;
    const urn = "urn:li:digitalmediaAsset:" + id;
    li.uploads[urn] = { type: b.mediaUploadType, size: b.fileSize, name: b.filename, mediaType: null, received: false, used: false };
    return reply({ json: { data: { value: { urn, singleUploadUrl: (li.uploadOrigin || location.origin) + "/dms-uploads/sp/v2/" + id + "/messaging-attachmentFile/0?ca=vector_feedshare&cn=uploads&sync=0&v=beta", type: "SINGLE", singleUploadHeaders: {} }, $type: "com.linkedin.mediauploader.MediaUploadMetadata" }, included: [] } });
  }
  function receiveUpload(u, entry) {
    const id = (u.pathname.match(/^\/dms-uploads\/sp\/v2\/([A-Za-z0-9]+)\//) || [])[1];
    const up = id && li.uploads["urn:li:digitalmediaAsset:" + id];
    if (!up || up.received) { li.sendProblems.push("upload to an unknown or used place"); return reply({ status: 404, body: "" }); }
    const body = entry.body;
    const isBuf = Object.prototype.toString.call(body) === "[object ArrayBuffer]";
    if (!isBuf || body.byteLength !== up.size) { li.sendProblems.push("upload body is not the whole file"); return reply({ status: 400, body: "" }); }
    const ct = entry.headers["content-type"] || "";
    if (!ct) li.sendProblems.push("upload without a content type");
    if (up.type === "MESSAGING_PHOTO_ATTACHMENT" && !/^image\//.test(ct)) li.sendProblems.push("photo upload with type " + ct);
    up.mediaType = ct;
    up.received = true;
    up.firstBytes = Array.from(new Uint8Array(body.slice(0, 8)));
    return reply({ status: 201, body: "" });
  }

  async function linkedIn(u, init) {
    const headers = {};
    Object.keys(init.headers || {}).forEach((k) => { headers[k.toLowerCase()] = init.headers[k]; });
    const entry = { method: (init.method || "GET").toUpperCase(), path: u.pathname + u.search, body: init.body == null ? null : init.body, headers, at: Date.now(), credentials: init.credentials, host: u.host };
    li.log.push(entry);
    await wait(li.delay);
    if (li.hook) {
      const r = li.hook(entry);
      if (r && r.throw) throw new TypeError("NetworkError when attempting to fetch resource.");
      if (r) return reply(r);
    }
    if (li.signedOut === "redirect") return reply({ status: 200, redirected: true, url: location.origin + "/uas/login", body: "<!DOCTYPE html><html><body>Sign in</body></html>", headers: { "content-type": "text/html" } });
    if (li.signedOut) return reply({ status: 401, json: {} });
    if (headers["csrf-token"] !== TOKEN || entry.credentials !== "include") return reply({ status: 403, body: "CSRF check failed" });
    if (u.pathname === "/voyager/api/me") {
      return reply({ json: { data: { "*miniProfile": li.me.urn.replace("fsd_profile", "fs_miniProfile") }, included: [{ $type: "com.linkedin.voyager.identity.shared.MiniProfile", dashEntityUrn: li.me.urn, firstName: li.me.first, lastName: li.me.last, publicIdentifier: "sloan" }] } });
    }
    if (u.pathname === "/voyager/api/identity/dash/profiles" && u.searchParams.get("q") === "memberIdentity") {
      const d = personBy(u.searchParams.get("memberIdentity") || "");
      if (!d) return reply({ json: { data: { "*elements": [] }, included: [] } });
      return reply({ json: { data: { "*elements": [d.urn] }, included: [{ $type: "com.linkedin.voyager.dash.identity.profile.Position", entityUrn: "urn:li:fsd_profilePosition:1" }, { $type: "com.linkedin.voyager.dash.identity.profile.Profile", entityUrn: d.urn, firstName: d.p[0], lastName: d.p[1], headline: d.p[2], publicIdentifier: d.slug }] } });
    }
    if (u.pathname.indexOf("/voyager/api/voyagerMessagingDashComposeOptions/") === 0) {
      const m = decodeURIComponent(u.pathname).match(/fsd_composeOption:\(([^,]+),NON_SELF_PROFILE_VIEW,EMPTY_CONTEXT_ENTITY_URN\)$/);
      const d = m && personBy(m[1]);
      if (!d) return reply({ status: 404, json: {} });
      const existing = directWith(d.urn);
      const type = existing ? "REPLY" : d.option || (d.p[3] === "DISTANCE_1" ? "CONNECTION_MESSAGE" : "PREMIUM_INMAIL");
      const nav = { existingConversationUrn: existing ? "urn:li:fsd_conversation:" + existing.id : null, paidInMail: type === "PREMIUM_INMAIL" && !d.openProfile, recipientUrns: [d.urn] };
      if (type === "MESSAGE_REQUEST" && d.ctx) nav.messageRequestContextUrn = d.ctx;
      return reply({ json: { data: { composeOptionType: type, composeNavigationContext: nav }, included: [] } });
    }
    if (u.pathname === "/voyager/api/relationships/dash/connections" && u.searchParams.get("q") === "search") {
      if (headers.accept !== "application/vnd.linkedin.normalized+json+2.1") return reply({ status: 406, json: {} });
      return reply({ json: connectionsResponse(u) });
    }
    if (u.pathname === "/voyager/api/voyagerMessagingDashCredits") {
      return reply({ json: { data: { entityUrn: "urn:li:fsd_credits:singleton", inMail: li.credits, $type: "com.linkedin.voyager.dash.messaging.Credits" }, included: [] } });
    }
    if (u.pathname === "/voyager/api/voyagerMessagingGraphQL/graphql") {
      const qid = u.searchParams.get("queryId") || "";
      const rawVars = entry.path.split("variables=")[1] || "";
      const vars = decodeURIComponent(rawVars);
      if (qid === li.ids.conv) {
        if (vars.indexOf("mailboxUrn:" + li.me.urn) < 0) return reply({ status: 403, json: {} });
        return reply({ json: conversationsResponse(rawVars) });
      }
      if (qid === li.syncIds.start || qid === li.syncIds.since) {
        if (vars.indexOf("mailboxUrn:" + li.me.urn) < 0) return reply({ status: 403, json: {} });
        const r = syncResponse(rawVars, qid === li.syncIds.since);
        return r ? reply({ json: r }) : reply({ status: 400, json: { message: "Bad sync token" } });
      }
      if (qid === li.ids.msgs) {
        const c = li.convs.find((x) => vars === "(conversationUrn:" + urnOf(x) + ")");
        return reply({ json: { data: { messengerMessagesBySyncToken: { elements: c ? c.messages.slice().reverse().map(fileLinks) : [] } } } });
      }
      return reply({ status: 400, json: { message: "Unknown queryId" } });
    }
    if (u.pathname === "/voyager/api/voyagerMessagingDashMessengerMessages" && u.searchParams.get("action") === "createMessage" && entry.method === "POST") return createMessage(entry);
    if (u.pathname.startsWith(MSGS_PATH + "/") && entry.method === "POST") return editMessage(u, entry);
    if (u.pathname === "/voyager/api/voyagerVideoDashMediaUploadMetadata" && u.searchParams.get("action") === "upload" && entry.method === "POST") return registerUpload(entry);
    if (u.pathname.startsWith("/dms-uploads/") && entry.method === "PUT") return receiveUpload(u, entry);
    if (u.pathname === "/voyager/api/voyagerMessagingDashMessengerConversations" && entry.method === "POST" && ["addCategory", "removeCategory"].includes(u.searchParams.get("action"))) return changeCategory(entry, u.searchParams.get("action"));
    if (u.pathname.startsWith("/voyager/api/voyagerMessagingDashMessengerConversations/") && entry.method === "DELETE") return deleteConversation(u, entry);
    if (u.pathname === "/voyager/api/voyagerMessagingDashMessengerConversations" && entry.method === "POST" && u.searchParams.has("ids")) return markReadRequest(u, entry);
    return reply({ status: 404, json: {} });
  }

  // LinkedIn's script, which names each query next to its current ID.
  const SDK = "https://static.licdn.com/aero-v1/sc/h/fakesdk0000000000000000";
  const sdkText = () => 'var a=1;os=Fa(!0,{kind:"query",id:"' + li.ids.conv + '",typeName:"com.linkedin.d1fb",name:"find-conversations-by-category-v2"}),ws=Fa(!0,{kind:"query",id:"' + li.ids.msgs + '",typeName:"com.linkedin.c38c",name:"sync-messages"})';
  const realEntries = performance.getEntriesByType.bind(performance);
  performance.getEntriesByType = (type) => (type === "resource" ? realEntries(type).concat([{ name: SDK }]) : realEntries(type));

  // A file of a message: www.linkedin.com/dms/ with your session, or media.licdn.com without one.
  async function serveFile(u, init) {
    const o = init || {};
    const entry = { method: (o.method || "GET").toUpperCase(), path: u.pathname + u.search, host: u.host, credentials: o.credentials, file: true, at: Date.now(), headers: {} };
    li.log.push(entry);
    li.fileGets.push(entry);
    await wait(li.delay);
    const done = (status, body, headers) => {
      entry.status = status;
      const buf = body ? body.slice().buffer : new ArrayBuffer(0);
      const hd = new Headers(Object.assign({ "content-length": String(buf.byteLength) }, headers || {}));
      return { status, ok: status >= 200 && status < 300, redirected: false, url: u.href, headers: hd, arrayBuffer: async () => buf, text: async () => new TextDecoder().decode(buf) };
    };
    if (li.fileHook) {
      const r = li.fileHook(entry);
      if (r && r.throw) throw new TypeError("NetworkError when attempting to fetch resource.");
      if (r && r.redirect) { entry.status = 200; return { status: 200, ok: true, redirected: true, url: location.origin + "/uas/login", headers: new Headers({ "content-type": "text/html" }), arrayBuffer: async () => new ArrayBuffer(0), text: async () => "<html>Sign in</html>" }; }
      if (r) return done(r.status || 200, r.bytes || null, r.headers);
    }
    if (u.hostname === "media.licdn.com") {
      if (!li.licdnCors) { entry.status = 0; throw new TypeError("NetworkError when attempting to fetch resource."); }
      const id = (u.pathname.match(/^\/dms\/gif\/([A-Za-z0-9]+)$/) || [])[1];
      if (o.credentials !== "omit" || !id || !li.files[id]) return done(404);
      return done(200, li.files[id].bytes, { "content-type": li.files[id].type });
    }
    if (li.signedOut || o.credentials !== "include" || entry.method !== "GET") return done(401);
    const id = (u.pathname.match(/^\/dms\/prv\/(?:vid|image)\/v2\/([A-Za-z0-9]+)\//) || [])[1];
    const f = id && li.files[id];
    if (!f) return done(404);
    if (u.searchParams.get("t") !== li.fileToken) return done(403);
    return done(200, f.bytes, { "content-type": f.type, "content-disposition": "attachment; filename=\"" + (f.name || id) + "\"", "cache-control": "no-cache, no-store, no-transform" });
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, init) => {
    const u = new URL(url, location.origin);
    if ((u.hostname === "www.linkedin.com" && u.pathname.startsWith("/dms/")) || u.hostname === "media.licdn.com") return serveFile(u, init);
    if (u.origin === location.origin && (u.pathname.startsWith("/voyager/api/") || u.pathname.startsWith("/dms-uploads/"))) return linkedIn(u, init || {});
    if (u.hostname === "static.licdn.com") { li.log.push({ method: "GET", path: u.href, static: true, at: Date.now(), headers: {} }); return reply({ body: u.href === SDK ? sdkText() : "" }); }
    return realFetch(url, init);
  };

  // ---- Firefox's extension API ----
  const APP_URL = "moz-extension://fake-id/app/app.html";
  const store = {};
  const storageListeners = [];
  const fake = (window.__fake = {
    tabs: params.has("notab") ? [] : [{ id: 7, url: "https://www.linkedin.com/messaging/", status: "complete", active: false, windowId: 1 }],
    otherApp: params.has("other"),
    bridgeListeners: [],
    store,
    injected: 0,
    focused: null,
    // Notifications (an optional permission): whether it is granted, whether Firefox grants it when
    // asked (?nonotify: refused), what was shown, and the click listeners.
    notifyGranted: false,
    notifyAnswer: !params.has("nonotify"),
    notifyAsked: 0,
    notes: [],
    noteClicks: [],
    // Ports the page opened to the background page ("sending" holds back updates).
    ports: [],
  });

  // A large inbox already in storage, so drawing and filtering can be timed without a long sync.
  const seed = Number(params.get("seed") || 0);
  if (seed) {
    const conversations = {};
    for (let i = 0; i < seed; i++) {
      const p = people[i % people.length];
      const urn = "urn:li:msg_conversation:(" + li.me.urn + ",2-S" + i + ")";
      const at = NOW - i * 37 * 60000;
      conversations[urn] = {
        urn, url: "https://www.linkedin.com/messaging/thread/2-S" + i + "/", title: "", group: false,
        participants: [{ urn: "urn:li:fsd_profile:S" + i, first: p[0], last: p[1] + " " + i, name: p[0] + " " + p[1] + " " + i, headline: p[2], distance: p[3], profileUrl: null, photo: null }],
        categories: ["INBOX", "PRIMARY_INBOX"], folder: i % 7 === 3 ? "other" : "focused", inmail: false, unread: i % 9 === 0 ? 1 : 0, read: i % 9 !== 0,
        lastActivityAt: at, createdAt: at - D,
        last: { urn: "m" + i, at, text: texts[i % texts.length], subject: "", system: false, fromMe: i % 2 === 0, senderUrn: "", senderName: p[0], attachments: 0 },
      };
    }
    store.conversations = conversations;
    store.me = { urn: li.me.urn, first: li.me.first, last: li.me.last, publicId: "sloan" };
    store.sync = { lastSyncAt: NOW - 60000, folders: {} };
    // These conversations are not on the fake LinkedIn, so a sync would remove them: none when the page opens.
    store.prefs = { syncOnOpen: false };
  }

  // Encryption (src/app/lib/vault.js). By default the stored data is encrypted with no passphrase
  // (the key is stored with it). The passphrase vault uses cheap Argon2 settings so tests stay fast.
  //   vault=none      encryption was never set up (what an update from 0.11.0 or older finds)
  //   vault=locked    a passphrase is set, and Firefox was restarted, so it asks for it
  //   vault=unlocked  a passphrase is set, and it was entered earlier in this Firefox session
  //   persist         storage survives a reload of the page (kept in this tab's sessionStorage)
  const TEST_VAULT = {
    v: 1,
    mode: "passphrase",
    kdf: { name: "argon2id", t: 1, p: 1, m: 64, salt: "VXjW8BX0fK+d0kOiaRxR4Q==" },
    recSalt: "QOAZ2Ll3J85RSJ3Qnj73Eg==",
    createdAt: 1797024529581,
    lockAfterMin: 30,
    pass: "LLyuR9X+sp2v7FQyEmSHUhkuSGt6iMyXfObozXqzeTSPcgzPNQkNpKsDd9cYgeTcNrpARh9CjGOkQTta",
    rec: "TONBUhzHrKUNH6W+wx/iYWEVEbDTOu1FQHzq9bTJ6Rq7lMl3HQ3FgpgeedL+1LWECOrNATpcVmq1lam/",
    check: "IpbR8K5HX5a5fradjpm+KmjbAmD9vXTmuMhL2uiP2sB4Lpdjrg==",
  };
  fake.vault = { passphrase: "harness passphrase 1", recovery: "IMHC-VWTK-26UI-XXUG-SGEQ-DPYH-FVL7-X7RV", key: "iWmmNSqMvQuwzMoE/+HGPOqdP74VCMMS7U1yXv64/h4=" };
  const session = (fake.session = {});
  const vaultMode = params.get("vault") || "device";
  if (vaultMode === "device") store.vault = { v: 1, mode: "device", key: fake.vault.key, check: TEST_VAULT.check, createdAt: TEST_VAULT.createdAt };
  if (vaultMode === "locked" || vaultMode === "unlocked") store.vault = JSON.parse(JSON.stringify(TEST_VAULT));
  if (vaultMode === "unlocked") { session.vaultKey = fake.vault.key; session.vaultSeen = NOW; }
  const persist = params.has("persist");
  if (persist && sessionStorage.getItem("__fake_store")) {
    for (const k of Object.keys(store)) delete store[k];
    Object.assign(store, JSON.parse(sessionStorage.getItem("__fake_store")));
    for (const k of Object.keys(session)) delete session[k];
    Object.assign(session, JSON.parse(sessionStorage.getItem("__fake_session")));
  }
  // The last data key the page kept in session storage, so tests can read what is stored after it locks.
  fake.lastKey = (persist && sessionStorage.getItem("__fake_lastKey")) || null;
  const keep = () => {
    if (!persist) return;
    sessionStorage.setItem("__fake_store", JSON.stringify(store));
    sessionStorage.setItem("__fake_session", JSON.stringify(session));
    if (fake.lastKey) sessionStorage.setItem("__fake_lastKey", fake.lastKey);
  };
  // A decrypted copy of what is stored, read with the test vault's key.
  fake.open = async () => {
    const V = window.LIM.vault;
    const device = store.vault && store.vault.mode === "device" ? store.vault.key : null;
    const c = await V.cipher(V.fromB64(device || session.vaultKey || fake.lastKey || fake.vault.key));
    const out = {};
    for (const k of Object.keys(store)) out[k] = V.isSealed(store[k]) ? await c.decrypt(k, store[k]) : JSON.parse(JSON.stringify(store[k]));
    return out;
  };
  // Whether any stored value outside the vault record and LinkedIn's query versions is unencrypted.
  fake.plainKeys = () => Object.keys(store).filter((k) => k !== "vault" && k !== "queryIds" && !window.LIM.vault.isSealed(store[k]));
  // An area of extension storage: `local` or `session`.
  function area(mem, name) {
    return {
      get: async (keys) => { const out = {}; (keys == null ? Object.keys(mem) : Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in mem) out[k] = JSON.parse(JSON.stringify(mem[k])); }); return out; },
      set: async (obj) => {
        if (name === "local" && fake.storageFull) throw new Error("QuotaExceededError");
        const changes = {};
        for (const k of Object.keys(obj)) { changes[k] = { oldValue: mem[k], newValue: obj[k] }; mem[k] = JSON.parse(JSON.stringify(obj[k])); }
        if (name === "session" && obj.vaultKey) fake.lastKey = obj.vaultKey;
        keep();
        storageListeners.forEach((fn) => fn(changes, name));
      },
      remove: async (keys) => {
        const changes = {};
        for (const k of Array.isArray(keys) ? keys : [keys]) if (k in mem) { changes[k] = { oldValue: mem[k] }; delete mem[k]; }
        keep();
        if (Object.keys(changes).length) storageListeners.forEach((fn) => fn(changes, name));
      },
    };
  }

  window.browser = {
    runtime: {
      id: "linkedin-inbox-manager@local",
      getURL: (p) => "moz-extension://fake-id/" + p,
      // The background page; here the writer (src/writer.js) is loaded into this page instead.
      getBackgroundPage: async () => (params.has("nobg") ? null : window),
      onMessage: { addListener: (fn) => fake.bridgeListeners.push(fn) },
      connect: (o) => {
        const port = { name: (o && o.name) || "", open: true, disconnect() { port.open = false; } };
        fake.ports.push(port);
        return port;
      },
    },
    permissions: {
      contains: async (p) => !!(p && p.permissions && p.permissions.includes("notifications") && fake.notifyGranted),
      request: async (p) => {
        fake.notifyAsked++;
        if (p && p.permissions && p.permissions.includes("notifications") && fake.notifyAnswer) fake.notifyGranted = true;
        return fake.notifyGranted;
      },
    },
    notifications: {
      create: async (id, o) => { if (!fake.notifyGranted) throw new Error("Missing notifications permission"); fake.notes.push(Object.assign({ id }, o)); return id; },
      clear: async () => true,
      onClicked: { addListener: (fn) => fake.noteClicks.push(fn) },
    },
    tabs: {
      query: async (q) => {
        let list = fake.tabs.concat(fake.otherApp ? [{ id: 99, url: APP_URL + "#x", windowId: 2 }] : []).concat([{ id: 1, url: APP_URL, windowId: 1 }]);
        if (q && q.url) list = list.filter((t) => /^https:\/\/www\.linkedin\.com\//.test(t.url));
        return JSON.parse(JSON.stringify(list));
      },
      getCurrent: async () => ({ id: 1, url: APP_URL, windowId: 1 }),
      sendMessage: async (id, msg) => {
        const tab = fake.tabs.find((t) => t.id === id);
        if (!tab || tab.noBridge) throw new Error("Could not establish connection. Receiving end does not exist.");
        // Firefox copies extension messages with the structured clone algorithm, so a file's
        // bytes (an ArrayBuffer) arrive whole.
        const copy = structuredClone(msg);
        let answer;
        for (const fn of fake.bridgeListeners) {
          const r = fn(copy, { id: "linkedin-inbox-manager@local" });
          if (r !== undefined && answer === undefined) answer = r;
        }
        const out = await answer;
        return out === undefined ? undefined : out && out.data instanceof ArrayBuffer ? structuredClone(out) : JSON.parse(JSON.stringify(out));
      },
      executeScript: async (id) => { fake.injected++; const tab = fake.tabs.find((t) => t.id === id); if (!tab) throw new Error("No tab with id " + id); tab.noBridge = false; return []; },
      create: async (o) => { const t = { id: 8, url: o.url, status: "complete", windowId: 1 }; fake.tabs.push(t); return t; },
      get: async (id) => { const t = fake.tabs.find((x) => x.id === id); if (!t) throw new Error("No tab"); return t; },
      update: async (id) => { fake.focused = id; return {}; },
    },
    windows: { update: async () => ({}) },
    storage: {
      local: area(store, "local"),
      session: area(session, "session"),
      onChanged: { addListener: (fn) => storageListeners.push(fn) },
    },
  };
})();
