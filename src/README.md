# Inbox Manager for LinkedIn (Firefox extension)

A local inbox for your LinkedIn messages: sort, filter and search conversations, tag them, keep private notes, reply, edit a message you just sent, send one message to several conversations, and archive or delete them. Your conversations, tags and notes stay in Firefox's extension storage on your computer. The only site the extension talks to is LinkedIn.

Version 0.14.0. Not affiliated with LinkedIn.

## Install

Release Firefox only installs extensions that Mozilla has signed. Signing an unlisted ("on your own") extension is free and automatic, and the extension is not published anywhere.

### Sign it with Mozilla (keeps it installed)

1. Sign in at https://addons.mozilla.org/developers/ with a Mozilla account.
2. Choose **Submit a New Add-on**, then **On your own**.
3. Upload `inbox_manager_for_linkedin-0.14.0.zip`. Wait for the validation result.
4. Platform: leave only **Firefox** selected.
5. Source code question: **No**. The package is the source: nothing is minified, bundled or generated.
6. Mozilla emails you when the extension is signed. Open the version page from that email and save the signed `.xpi` file.
7. In Firefox, open `about:addons`, select the gear menu, then **Install Add-on From File…**, and pick the `.xpi`.

From a terminal instead, in the unzipped folder: `npx web-ext sign --channel=unlisted --api-key=… --api-secret=…` (create the key and secret at https://addons.mozilla.org/developers/addon/api/key/).

### Updates

From version 0.6.1 on, Firefox updates the extension by itself. About once a day it checks the update file named by `update_url` in `manifest.json` and installs any newer signed version listed there. Your data is kept. If a new version needs more permissions, Firefox asks you first. To check right away, open `about:addons`, select the gear menu, then **Check for Updates**. Versions before 0.6.1 do not update: install 0.6.1 or later by hand once, over the old one.

Do not change the add-on ID or `update_url` in `manifest.json`: Firefox uses the ID to recognize the extension and the `update_url` of the installed version to find new ones.

### Quick test without signing (removed when Firefox restarts)

1. Unzip the package to a folder.
2. In Firefox, go to `about:debugging#/runtime/this-firefox`.
3. Select **Load Temporary Add-on…** and pick `manifest.json` in that folder.

## Use

1. Sign in to LinkedIn in Firefox and keep one LinkedIn tab open. The extension reaches LinkedIn through that tab, with the session you are already signed in to. It never sees your password. If no tab is open, it offers to open one.
2. Select the toolbar button (teal braces) to open the Inbox Manager in its own tab.
3. The Inbox Manager syncs by itself each time it opens, and keeps up with new messages while it stays open (see below). **Sync** syncs at any other time. The first sync reads Focused, Other, Archived and Message requests (change this under **More**).

Message previews come with the sync. A full thread loads when you open a conversation, or all at once with **More → Download message text** (one thread every 1.5 seconds, for the conversations that match the filter). If LinkedIn cannot return one thread, the download goes on with the rest and says how many it skipped; run it again to retry them.

### Read and unread

- Opening an unread conversation marks it read, here and on LinkedIn, the same as opening it on LinkedIn. Only your own inbox changes: nobody is sent a read receipt.
- While it is open, it keeps its place in the list, even in the **Unread** view or sorted **Unread first**. It moves when you open another conversation or close it.
- A message that arrives in the open conversation is marked read too, while the Inbox Manager's window is in front. One that arrives while you are in another tab or window is marked read when you come back. If you mark the open conversation unread on LinkedIn, it stays unread until something new arrives.
- If LinkedIn can't be reached or refuses, the conversation shows as unread again and the problem is shown at the top of the list.

### What a sync picks up

- **Sync** (and the sync when the page opens) reads new activity only. First it asks LinkedIn what changed since the previous sync, in one request: that catches conversations of any age that you read, marked unread, archived, moved or deleted on LinkedIn. Then it reads each folder from the newest conversation back to a few hours before the previous sync, which brings in new messages. While it runs, the status bar says how many conversations are new or changed. **More → Sync new activity** does the same.
- If LinkedIn doesn't answer what changed, the sync goes on without it. Then an older conversation you read, archived or deleted on LinkedIn stays as it was here until a **Full resync**, or until something new arrives in it.
- Each sync also reads the connections you made since the previous one, so the **To** box can suggest them. The first sync reads all of them (40 per request, about a second apart).
- **More → Full resync** reads every conversation, and your whole list of connections, again. Use it if something looks out of date, and now and then to drop people you are no longer connected with.
- Tags and notes are never removed by a sync.
- While a sync runs, the buttons that have to wait for it (**Sync**, **Archive**, **Delete**, and **Sync new activity**, **Full resync** and **Download message text** under **More**) are greyed out. Hover over one to see what it is waiting for. The same goes while a download, archiving, deleting or sending runs. **Stop** in the status bar ends it early.

### Keeping up while it is open

- **When it opens**, the Inbox Manager syncs new activity. If no LinkedIn tab answers then, the status bar says so, and the sync starts as soon as one does. Turn this off under **More → Sync when this page opens** (the very first sync always runs).
- **While it stays open**, it looks for new messages every minute: one request each for the newest conversations in Focused, Other and Message requests (the ones of those you sync). Messages you receive, and ones you send from LinkedIn itself or your phone, show up by themselves; so do conversations you read on LinkedIn. An open conversation shows its new messages too, and what you are typing stays put. When there are more changes than those newest conversations show, it syncs. The status bar says **Checked just now** after each look.
- In a background tab it looks at most every 5 minutes, and right away when you come back to the tab. Change how often (every 1, 2, 5 or 15 minutes, or never) under **More → New messages**.
- A reply to an archived conversation moves it back to your inbox on LinkedIn, so the look finds it there. Conversations you archive or delete on LinkedIn, and changes to older ones, still need a sync.
- Nothing starts by itself while a sync, a download, archiving or deleting is running, and a look gives way to any of them. Messages being sent don't hold these up. If a sync that started by itself fails, it is tried again after 2 minutes, then 4, 8, up to 30. After LinkedIn limits requests, nothing starts by itself for an hour.

## Encryption

Everything the Inbox Manager stores (conversations, connections, downloaded messages, tags, notes, drafts, the log of sent messages and your settings) is encrypted on disk. Nothing it keeps can be read as plain text from your Firefox profile.

- **Without a passphrase (the default).** The key is stored on this computer next to the data, so the Inbox Manager opens without asking. This keeps your data from being read as plain text, but someone who copies your whole Firefox profile also gets the key. What older versions stored is encrypted the first time you open 0.12.0 or later, in one step: if anything goes wrong, nothing is changed.
- **With a passphrase.** Select **More → Set a passphrase** and choose one of at least 12 characters (a few random words work well). You then get a recovery key such as `ABCD-EFGH-…`: keep it somewhere safe away from this computer, such as a password manager or on paper. It is the only other way in if you forget your passphrase. Turning a passphrase on encrypts everything again under a new key, so the key that was stored on disk no longer opens anything.
- **Unlocking.** With a passphrase, you enter it once after Firefox starts. The Inbox Manager locks again after 30 minutes without use (never in the middle of a sync or a send). Change that under **More → Lock**: 5 minutes to 4 hours, when Firefox closes, or when the tab closes. **More → Lock now** locks right away.
- **Changing or turning off the passphrase.** **More → Change passphrase** and **More → Turn off passphrase** ask for the current one first. Changing it keeps the same recovery key. Turning it off keeps your data encrypted, with its key stored on this computer again.
- **Forgot the passphrase?** On the lock screen, select **Forgot your passphrase?**, enter your recovery key and choose a new passphrase.
- **Lost both?** The same screen can erase what the Inbox Manager stored and start over. Conversations and connections come back with the next sync. Tags, notes, drafts and the log of sent messages can't be recovered.

How it works: a random 256-bit key encrypts each stored value with AES-GCM (Firefox's own Web Crypto). With a passphrase, that key is saved only in encrypted form: once under a key made from your passphrase with Argon2id (64 MiB of memory, 3 passes, 4 lanes, the settings RFC 9106 recommends), and once under your recovery key. While the Inbox Manager is unlocked, the key is held in memory only (`storage.session`, which Firefox never writes to disk and clears when it closes). Firefox has no built-in way for an extension to keep a key secret, which is why only a passphrase protects against someone with a copy of your profile.

What it doesn't protect against: someone using your computer while the Inbox Manager is open or unlocked, or software that can read Firefox's memory. When an older version's unencrypted data is first encrypted, Firefox's storage log can hold the old copy until Firefox tidies it up (at the latest when Firefox closes), and like any deleted file, its old contents can stay on the disk until they are overwritten.

## Filter syntax

Type words to search names, headlines, message text, tags and notes. Accents and case are ignored. Add filters anywhere in the box:

| Filter | Values | Example |
| --- | --- | --- |
| `from:` | `me`, `them` | `from:them` (waiting on you) |
| `is:` | `unread`, `read`, `group`, `direct`, `inmail` | `is:unread` |
| `folder:` | `focused`, `other`, `archived`, `requests`, `spam` | `folder:other` |
| `tag:` | any tag you created | `tag:weekly` |
| `has:` | `tags`, `notes`, `messages`, `attachment` | `has:notes` |
| `since:` / `before:` | `7d`, `2w`, `3m`, `1y`, `today`, `yesterday`, `2026-11-01` | `since:2w` |
| `degree:` | `1`, `2`, `3` | `degree:1` |
| `name:` | text in the person's name | `name:"de quadros"` |
| `message:` | text in any message | `message:"budget review"` |
| `message:mine:` / `message:theirs:` | text in a message you sent / they sent | `message:theirs:"call me"` |
| `message:last:` | text in the latest message, whoever sent it | `message:last:thanks` |
| `message:last:mine:` / `message:last:theirs:` | text in your latest message / their latest message | `message:last:theirs:"next week"` |
| `has:attachment` | a file, picture, video or voice message in any message | `has:attachment` |
| `has:mine:attachment` / `has:theirs:attachment` | one in a message you sent / they sent | `has:theirs:attachment` |
| `has:last:mine:attachment` / `has:last:theirs:attachment` | one in your latest message / their latest message | `has:last:mine:attachment` |

- Put `-` in front of any word or filter to exclude it: `-folder:archived`.
- Use quotes for phrases: `"style guide"`.
- Every part has to match: `folder:focused is:unread` shows only unread conversations in Focused. Writing `and` between parts means the same.
- Put `or` between parts when either one is enough: `tag:vip or from:them`.
- Use parentheses to group parts: `folder:focused (is:unread or tag:vip)`. Put `-` in front of a group to exclude everything it matches: `-(tag:done or tag:later)`.
- Parts next to each other group before `or` does, so `a b or c` means `(a b) or c`.
- `and` and `or` work in any case. To search for the word itself, put it in quotes: `"or"`.
- Unknown filters are underlined in red with a suggestion, and are ignored until fixed. So are an `and` or `or` with nothing on one side and a parenthesis without its partner; the rest of the filter still applies.
- **Shift-click** a view, folder or tag in the sidebar to add it to the current filter instead of replacing it. A filter that uses `or` is put in parentheses first, so the new part applies to all of it.

### Searching message text and attachments

Plain words search everything: names, headlines, tags, notes and messages. `message:` looks only at what people wrote, and `has:attachment` at what they attached. Both use the same words, put between the filter and the value, to say which messages count:

- `last:` looks only at the latest message: `message:last:thanks`, `has:last:attachment`.
- `mine:` or `theirs:` says who wrote it: `message:mine:resume` is a message you sent, `has:theirs:attachment` one they sent with an attachment.
- `last:` can be followed by `mine:` or `theirs:` for your latest or their latest message, even when someone wrote after it. `message:last:theirs:"next week"` finds the conversations where the last thing they said mentions next week, whether or not you have replied since; `has:last:mine:attachment` the ones where the last thing you sent had a file.
- An attachment is a file, picture, video or voice message. A GIF from LinkedIn's picker, a shared post and a quoted or forwarded message don't count. Messages synced with 0.21 or earlier may count those until the conversation's messages are downloaded again, or until a full resync for its latest message.
- Type `message:` or `has:` to pick `last:`, `mine:` or `theirs:` from the list. A misspelled one, such as `message:thiers:`, is underlined in red with what it probably should be. To look for text that has a colon in it, such as `"time:30"`, put it in quotes.
- In a group conversation, "they" is anyone but you.
- Messages are matched on their text, InMail subject and the names of attached files. Accents and case are ignored, and line breaks count as spaces, so `"follow up"` also finds "follow" at the end of one line and "up" at the start of the next.
- They combine with everything else, and `-` turns them around: `from:them message:last:theirs:"?"` is everyone who asked you something and is waiting for an answer; `message:mine:resume -message:theirs:thanks` is everyone you sent your resume to who has never written "thanks"; `-message:last:mine:"following up"` leaves out the ones you already nudged; `has:theirs:attachment -has:mine:attachment` is everyone who sent you a file and never got one back.
- `message:last:7d` looks for the text "7d". The line under the filter says so, and that `since:7d` filters by date.
- Versions 0.14 to 0.21 wrote `message:last:` as `last:` (`last:theirs:"next week"`), and 0.13 had `mine:`, `theirs:`, `mylast:` and `theirlast:`. Those names now show which filter to use instead.

Each sync brings only the latest message of each conversation. The rest of a conversation's messages are downloaded when you open it, or with **More → Download message text**. Until then, `message:` and `has:attachment` can't always tell: `message:last:theirs:` can't, for example, when your message came after theirs. Those conversations are not shown. Instead a note right under the search bar says how many more might match, whether or not some already do, with a button that downloads their messages (one conversation every 1.5 seconds), after which the list shows the ones that do. **More → Download message text** with a message filter also downloads the conversations that might match.

## Archive and delete conversations

- **Archive** moves a conversation to LinkedIn's Archived folder, the same as **Archive** on LinkedIn. It stays here, marked **Archived** in the list, and `folder:archived` finds it. **Move to inbox** puts it back.
- **Delete** removes a conversation from your LinkedIn inbox, the same as **Delete conversation** on LinkedIn. The other people in it keep their copy. LinkedIn can't bring a deleted conversation back, so the Inbox Manager asks first and offers to archive instead. What is kept here for it (downloaded messages, draft, tags and notes) is deleted too.
- Where to find them: in a conversation's details, in the toolbar when conversations are selected, or with the keys `e` (archive, or move back to the inbox) and `#` or `Delete` (delete). The keys act on the selected conversations, or on the current row when nothing is selected.
- Conversations in Focused and Other can be archived. Message requests and Spam can be deleted, not archived.
- After archiving or moving back to the inbox, a note at the top of the list offers **Undo**.
- Several at once: up to 25 conversations are archived per request, a second apart. Deleting takes one request per conversation, a second apart. **Stop** in the status bar stops before the next one. If LinkedIn refuses one conversation, the others go ahead and the refused one stays selected. If LinkedIn limits your account or signs you out, the rest are left as they are.
- Nothing is archived or deleted while a sync or a download is running. Messages being sent don't hold this up: a conversation you delete before its turn in a batch is skipped, and says so.

## Sending messages

### Reply to one conversation

Open a conversation, write in the box under the thread, and select **Send** or press `Ctrl+Enter`. What you have typed is kept as a draft for that conversation until you send it. The box grows upward as your message needs more lines, and shrinks again as you take them out. It stops growing at 40% of the window, or sooner so that the **Send** button and a strip of the messages above stay in view; past that, the text scrolls inside the box. You can also drag the grip in its top right corner: up for a taller box, down for a shorter one. Where you leave it is the smallest the box gets until you open another conversation.

### Edit a message you sent

Your messages have an **Edit** button next to their time for 60 minutes after you send them, the same as on LinkedIn (whether you sent them from here or from LinkedIn). Change the text and select **Save** or press `Ctrl+Enter`; `Esc` or **Cancel** leaves it as it was. LinkedIn changes the message for everyone in the conversation and marks it **(edited)**.

- The limits are LinkedIn's own: only the text can be edited (a file attached to the message stays as it is, and a message that is only a file can't be edited), the text can't be emptied, and after 60 minutes the button goes. LinkedIn can also turn edits off for a whole conversation; its messages then have no button.
- Macros work in the edit box as in the reply box, filled in for that conversation.
- A message sent from LinkedIn shows up here after a sync or **Reload messages**.

### Attach files

Select **Attach files** under the message box (in a reply, or in the message dialog), drop files on it, or paste a picture. The file picker takes several files at once (Ctrl or Shift as you click), and you can keep adding more. A message can carry up to 10 files of up to 20 MB each, with or without text; they go out together in one message, as on linkedin.com. A file that is already attached is not added twice, and once 10 are attached the button is greyed out until you remove one.

- File kinds LinkedIn takes in messages: PDF, Word (DOC, DOCX), Excel (XLS, XLSX), PowerPoint (PPT, PPTX), text (TXT), pictures (JPEG, PNG, GIF, BMP) and videos (MP4, MOV). Other kinds are refused before anything is sent.
- Files work with every kind of message: replies, new conversations, message requests, InMail and group conversations.
- When one message goes to several conversations, each one gets its own copy of the files: they are uploaded to LinkedIn again before each message, the same as sending it by hand.
- The files are uploaded first, one after another (a reply says which one is going up), and the message is sent only once LinkedIn has taken all of them. If LinkedIn does not take one, nothing is sent and the batch stops.
- Attached files are not saved with drafts. They stay attached until you send, remove them, or close the Inbox Manager tab.
- Messages with files list each one in the thread, with **Open** and **Download** (see below).

### Open or download a file someone sent

Files, pictures, videos, voice messages and GIFs in a conversation are listed under their message, with their name (or what they are) and size.

- **Open** shows it in a new Firefox tab: PDFs, pictures, MP4 videos, voice messages and text files. Word, Excel and PowerPoint files have no **Open**: Firefox can't show them in a tab.
- **Download** saves it to your Firefox downloads under its own name. Pictures, videos and voice messages have no name on LinkedIn, so they are saved as, for example, "LinkedIn picture 2026-12-16.jpg", after the day they were sent.
- The file comes from LinkedIn through your LinkedIn tab, with your session, the way the LinkedIn website gets it. Nothing changes on LinkedIn, and nothing is stored here.
- LinkedIn's links to files stop working after a while. When LinkedIn turns one down, the Inbox Manager downloads the conversation's messages again for a new link and tries once more. Files in messages downloaded by an earlier version get their link the same way the first time.
- Files over 100 MB, and any file the LinkedIn tab can't fetch, open in a new tab straight from LinkedIn instead, where Firefox shows or saves it.
- Word, Excel and PowerPoint files open from Firefox's downloads list once saved.

### New message, or one message to several conversations

1. Start either way:
   - Select **New message** (or press `n`). Nothing needs to be selected.
   - Or select conversations in the list (checkboxes, Shift-click for a range, or filter by a tag and use the checkbox in the table header), then select **Message**.
2. Add or remove people in the **To** box:
   - Type a name to pick from your stored conversations and your connections. Names that start with what you typed come first, conversations before connections. A connection you already have a conversation with is offered as that conversation. Picking a connection asks LinkedIn how the message would go (into an earlier conversation LinkedIn still has, or as the first message), the same as for a pasted link.
   - Paste one or more LinkedIn profile links (`https://www.linkedin.com/in/…`). Each link is looked up on LinkedIn, one per second.
3. With two or more people in the list, choose how to send under **Send as**:
   - **Separate messages** (the default): each person gets the message in their own conversation.
   - **One group conversation**: everyone gets one message in a new group conversation and can see who else is in it. See [Group conversations](#group-conversations).
4. Write the text, attach a file if you like, and select **Send**. With separate messages, each conversation gets the text as its own message. The dialog shows the result for each one. When someone in the list gets InMail, a **Subject** box appears above the message (optional, up to 200 characters). Only InMail has a subject; everyone else gets the message without it.

Who can be added from a profile link:

- Someone you already have a conversation with: the message goes into that conversation, even if it is not stored here yet.
- A 1st-degree connection you have never messaged: marked **new**, and sending starts the conversation.
- Someone you are not connected to but share a company or group with: marked **request**. LinkedIn delivers the message to each of them as a separate message request, which they can accept or decline. Several of them can go in one batch, alongside your conversations and connections.
- Someone else LinkedIn offers InMail for: marked **InMail**. Each of them gets the message as a separate InMail, which uses one of your InMail credits. The dialog shows how many credits you have, checks again just before sending, and sends nothing if there are not enough. LinkedIn gives the credit back when the person responds within 90 days. Someone with an Open Profile is marked **free InMail** and uses no credit. InMail can go in the same batch as anyone else.
- Anyone else is left out, with the reason and a link to their profile, for example when LinkedIn only lets you reach them with InMail and your account does not include it. Send those from LinkedIn.

No note or warning in the dialog grows with the number of people, even with 100 in the list. Wherever people would be listed (who gets a message request or InMail, who is left out, who can't be in a group conversation, who a macro can't be filled in for), one person is named and two or more are counted, as in **12 people**. Point at the count, focus it or click it for a list of everyone it covers; in **Left out** each name links to LinkedIn. Esc closes the list. Left out and the group conversation warning have one line for each reason, however many people share it.

### Macros: each person's own name

Put a macro in the message and each person gets it with their own name in its place:

| Macro | Becomes | For Ana Ruiz |
| --- | --- | --- |
| `{firstName}` | their first name | Ana |
| `{lastName}` | their last name | Ruiz |
| `{fullName}` | their first and last name | Ana Ruiz |

For example, `Hi {firstName}, ...` reaches Ana Ruiz as `Hi Ana, ...` and Bo Chen as `Hi Bo, ...`.

Macros work the same in every box you write a message in: the message and the InMail subject of the **New message** dialog, and the reply box under a conversation, where they are filled in for that conversation. A draft keeps its macros as you typed them.

- Type `{` in a message box to pick a macro from a list (arrows and `Tab` or `Enter`; `Esc` closes the list). Other ways of writing them work too: `{first}`, `{first_name}`, `{last}`, `{name}`, `{{firstName}}`, in any case.
- Macros are colored in the box. Hover over one, or put the cursor in it, to see what it becomes. The line under the box says what the macro at the cursor does, or what is wrong with it; in the dialog it speaks for the subject while the cursor is in the subject.
- While a message has macros, a **Preview** under the box shows the whole message, and the InMail subject, as it will be sent, with the filled-in parts marked. A long message scrolls inside the preview.
- With several people in the **To** box, pick whose message the preview shows from the dropdown next to **Preview**. Each name in it says what is missing for them, such as "no “event: …” tag". Hovering over a macro in the box then also says what it becomes for that person. In the preview, a macro with nothing to put in for them stays as typed, in red, and a name LinkedIn doesn't have shows as "no last name".
- Macros work for everyone you can send separate messages to: your conversations, connections, message requests and InMail, in any mix. InMail subjects can have macros too.
- A misspelled or unfinished macro, such as `{frstName}` or `{first`, is underlined in red with what it probably should be, and nothing is sent until it is fixed. Braces that don't look like a macro name, like `{ }` or `:-{)`, are sent as typed.
- Name macros can't go in a new group conversation, where everyone sees the same message, or into a group conversation you already have, which has no one name to use, whether you reply to it or pick it in the dialog. The dialog says so and offers to send separate messages or to take those conversations out. Tag macros (below) work there.
- A reply that would be empty once its macros are filled in (just `{lastName}` for a company page, say) isn't sent.
- When LinkedIn has no name for someone (a company page has no last name, for example), the dialog names them and their macro is left blank. The message can still be sent.
- The 8,000-character limit counts the longest message anyone gets, with the macros filled in.

### Tag macros: values from your tags

A tag written as `name: value`, such as `event: DevDays` or `company: Contoso`, can be put in a message as `{tag:name}`. Each conversation gets its own tag's value: with `event: DevDays` on one conversation and `event: Build` on another, `See you at {tag:event}` reaches them as `See you at DevDays` and `See you at Build`.

- Spaces around the colon and the value don't count: `event:DevDays`, `event: DevDays` and `event: DevDays ` all put in `DevDays`.
- The `tag:` in front keeps tag macros apart from the name macros, so a tag such as `name: Ana from Docs` is `{tag:name}` and never changes what `{name}` means.
- Tag macros work in group conversations you already have, since a group conversation has its own tags. In a new group conversation, everyone sees the same message, so the people in it must all have the same value (from the tags on your conversations with them).
- Type `{` to see the tag macros your tags make, after the name macros. Tag macros are colored apart from names, and hovering over one shows the value it takes.
- Nothing is sent while a conversation in the **To** box has no tag for a tag macro the message uses, has two values for it (such as `event: Build` and `event: DevDays`), or, in a new group, while people have different values. People you have no conversation with yet have no tags. The dialog says who needs fixing, and offers to take out the ones with no tag.
- A tag macro no tag makes, such as `{tag:team}` when nothing is tagged `team: ...`, is marked in red with the closest one there is. So is `{event}` without `tag:`.
- InMail subjects can have tag macros too.

### Group conversations

Choose **One group conversation** to start a new group conversation with everyone in the **To** box, in one message, as when you add several names in LinkedIn.

- LinkedIn starts group conversations with your 1st-degree connections only. People marked **request** or **InMail**, stored conversations with someone who is not a connection, and existing group conversations can't be in a new group. The dialog names them, and offers to take them out or to send separate messages instead.
- A group started here can have up to 49 people besides you (LinkedIn allows 50 members).
- To write into a group conversation you already have, select it like any other conversation and send separate messages (or reply to it).
- A group conversation with more than three people and no name of its own is shown by its first two names and a count, as in "Ana Ruiz, Bo Chen and 38 others". Point at the count in the details for the rest, each linked to their LinkedIn profile.
- When the group is started from selected conversations, those conversations leave the selection.

Limits and safeguards:

- Up to 500 conversations per batch for now (normally 10, raised for testing), sent one at a time with a random pause of 5 to 8 seconds between them, so a full batch takes about 55 minutes. You can move it to the background and keep working (see below). Keep the Inbox Manager tab open until the batch finishes: closing the tab stops it, and Firefox asks first.
- Message requests you have received, Spam, and conversations with no one else in them are left out. Reply to those in LinkedIn.
- A message is never sent twice automatically. If LinkedIn does not confirm a message (for example the connection drops mid-send), it is marked **not confirmed** and the batch stops: check that conversation in LinkedIn before sending again.
- If LinkedIn limits your account or signs you out, the batch stops and the rest are marked **not sent**. **Send to the N not sent** continues later.
- Conversations that got the message leave the selection. The rest stay selected for the next batch.

### Background tasks

While a batch is sending, **Move to background** (or the X, or `Esc`) closes the sending screen and the messages keep going out while you read, reply, sync, archive or start another message.

- A **Tasks** button appears in the top bar, with a spinner while something is sending. Its menu lists every background task, newest first: who it goes to, the first line of the message, how many are sent, and about how long the rest will take. **Open** shows the sending screen again, **Stop** ends it after the message that is going out, and **Remove** takes an ended task off the list (**Clear finished** removes them all).
- Several tasks take turns, one message each, so together they still send one message every 5 to 8 seconds.
- When a task stops early (LinkedIn limits your account, you are signed out, no LinkedIn tab is open, a message is not confirmed) or finishes with some people not sent, a banner at the top of the list says so with **Open task**, the Tasks button shows a red count, and the tab's title starts with "(!)". A problem that affects every message (a limit, a sign-out, no LinkedIn tab, another account) stops the other running tasks too. **Send to the N not sent** on the sending screen continues later.
- **Tell me with a Firefox notification** in the Tasks menu also shows a Firefox notification when a task ends while you are not looking at the tab. Firefox asks you to allow notifications the first time. Clicking one opens that task.
- While a task is sending the tab's title shows the progress ("Sending 37 of 120"), the page does not lock itself, and an update of the extension waits until the sending is done.
- Tasks live in the Inbox Manager tab: closing or reloading it stops them and forgets the list.

LinkedIn's User Agreement does not allow third-party tools that automate activity on its site, and LinkedIn can restrict accounts that send many similar messages in a short time. The batch size and the pause are there to keep use of this tool close to what you would do by hand.

## Keyboard

| Key | Action |
| --- | --- |
| `/` | Focus the filter |
| `?` | Filter help |
| `j` / `k` or arrows | Move through the list |
| `Enter` or `o` | Open the conversation |
| `x` | Select or clear the current row |
| `Shift+x` | Select every row from the one you picked last |
| `n` | New message |
| `e` | Archive the selected conversations, or the current one; on archived ones, move them back to the inbox |
| `#` or `Delete` | Delete the selected conversations, or the current one (asks first) |
| `Ctrl+Enter` | Send the message you are writing, or save the message you are editing |
| `Esc` | Close suggestions, leave the filter or stop editing a message; in the list, clear the selection, then close the details |

In the filter box, `Tab` or `Enter` accepts a suggestion.

## If something stops working

- **"LinkedIn updated its inbox…"**: LinkedIn changes the internal version numbers of its messaging requests from time to time. The extension looks up the current ones by itself. If it cannot, open `linkedin.com/messaging` in a tab, wait for it to load, then try again.
- **"LinkedIn is limiting requests"**: wait an hour. Full resyncs of large inboxes are the most likely cause. Nothing syncs or looks for new messages by itself in that hour; to make fewer requests afterwards, choose a longer time under **More → New messages**.
- **Signed out**: sign in to LinkedIn in Firefox, then try again.
- **"LinkedIn is signed in as…"**: the LinkedIn tab uses a different account than the conversations stored here. Sign in to the original account, or select **Switch to …** to start over with the new one (tags and notes are kept).
- **Containers**: if you use Firefox containers, keep the LinkedIn tab that is signed in open. The extension uses a signed-in LinkedIn tab when it finds one.

## Privacy

- Permissions: `storage`, `unlimitedStorage`, `tabs`, and access to `www.linkedin.com` only. `notifications` is optional: Firefox asks for it only if you turn on notifications for background tasks.
- Data collection declared to Firefox: **personal communications**, because messages you write here, and files you attach to them, are sent to LinkedIn. Nothing is sent to anyone else, and there is no analytics.
- Attached files are read only when a message is sent, and are uploaded only to the place LinkedIn gives for them, on LinkedIn's own site. They are not stored by the extension.
- Conversations, your list of connections (name, headline and profile link), downloaded message text, tags, notes, drafts and a log of when you sent messages from here are kept in `browser.storage.local`, encrypted (see [Encryption](#encryption)). Removing the extension deletes them. The only values stored unencrypted are the encryption settings (which hold the key itself only when no passphrase is set) and the version numbers of LinkedIn's internal queries.
- The extension uses LinkedIn's internal web API, the same one linkedin.com uses. It is not an official API, and LinkedIn can change it at any time.
- Text and links from LinkedIn are always inserted as plain text. Only `https` links and pictures on LinkedIn's own hosts are used.

## Files

```
manifest.json      Extension manifest (Manifest V2, Firefox 142 or later)
background.js      Opens the Inbox Manager tab from the toolbar button; holds back an update of the
                   extension while messages are being sent
writer.js          In the background page: finishes encrypted saves when the tab closes, and forgets
                   the unlocked key after the time you chose
bridge.js          Content script on linkedin.com; relays API requests with your session.
                   Reads are allowed for LinkedIn API paths only; the only writes are sending a message,
                   editing the text of a message, uploading a file that a message carries, archiving
                   or unarchiving conversations, and deleting a conversation.
app/               The Inbox Manager page
  app.js           Interface: list, details, reply box, send dialog, background tasks, sync, automatic
                   syncs and looks
  lib/linkedin.js  LinkedIn messaging client and data clean-up
  lib/send.js      Batch sending: order, taking turns between batches, stop, results
  lib/live.js      Keeping up while the page is open: what a look at the newest conversations found
  lib/query.js     Filter language: tokenizer, parser, matching (message filters too), suggestions
  lib/macros.js    Macros in messages ({firstName}, {tag:event}, ...): tokenizer, filling in, suggestions
  lib/store.js     Local storage; encrypts every value it writes
  lib/vault.js     Encryption: the key (stored, or under a passphrase and recovery key), AES-GCM for stored values
  lib/lock.js      Encryption in the page: first-time setup, the lock screen, turning a passphrase on and off
  lib/vendor/      Argon2id from hash-wasm 4.13.0 (MIT), unmodified
  lib/env.js       Finds the LinkedIn tab and talks to bridge.js; notifications
  lib/dom.js       DOM helpers
  fonts/           Recursive variable font (SIL Open Font License)
icons/icon.svg
```
