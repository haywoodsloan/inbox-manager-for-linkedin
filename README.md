# Inbox Manager for LinkedIn

A Firefox extension that keeps a local copy of your LinkedIn conversations so you can search, sort, filter, tag and annotate them, reply, edit a message you sent in the last 60 minutes, send one message to several conversations or start a group conversation, with files attached if you like, including message requests and InMail to people outside your connections, open or download the files people send you, and archive or delete conversations. It talks only to LinkedIn, through a LinkedIn tab you are already signed in to.

How to install and use it: [src/README.md](src/README.md). That file ships inside the extension package.

## Layout

```
src/                The extension. Its contents are the package uploaded to Mozilla.
  manifest.json     Manifest V2, Firefox 142 or later
  background.js     Toolbar button: opens or focuses the Inbox Manager tab
  writer.js         Background page: finishes encrypted saves, forgets an idle key
  bridge.js         Content script on linkedin.com that relays API requests
  app/              The Inbox Manager page (app.js) and its modules (lib/); stored data is
                    encrypted (lib/vault.js, lib/lock.js; Argon2id from hash-wasm in lib/vendor/)
docs/               Update feed for Firefox, served by GitHub Pages (see Release)
  updates.json      Every published version, with the link and hash of its signed .xpi
scripts/
  amo-sign.js       Signs a version on addons.mozilla.org through its API and downloads the .xpi
  publish-update.js Adds a signed .xpi to docs/ and updates.json (npm run publish-update)
.github/workflows/
  release.yml       On each push to main: sign a new version, publish it, deploy docs/ to Pages
test/
  query.test.js     Filter-language tests, message filters included
  unit.test.js      Client, sending, batch, storage, encryption, tab-finding, DOM-helper and bridge tests (Node, no browser)
  publish-update.test.js  Tests for scripts/publish-update.js
  amo-sign.test.js  Tests for scripts/amo-sign.js against a fake addons.mozilla.org
  zip.js            Small zip writer used by those two
  ui.py             Browser tests: the real page and bridge against a fake LinkedIn
  fake-browser.js   Fake Firefox extension API and fake LinkedIn used by ui.py
  harness.html      Loads src/ with the fakes
  coverage.js       Runs both kinds of tests and reports how much of src/ they reach
```

## Develop

Requirements: Node.js 18 or later. For the browser tests, Python 3 with Playwright (`pip install playwright`, then `playwright install chromium`).

```
npm install          # web-ext, for linting, building and running
npm test             # Node tests (extension and release scripts)
npm run test:ui      # browser tests; screenshots go to test/shots/
npm run coverage     # both, plus a coverage report in coverage/index.html (-- --node: Node tests only)
npm run lint         # Mozilla's add-on linter on src/, in self-hosted mode (allows update_url)
npm run build        # dist/inbox_manager_for_linkedin-<version>.zip
npm start            # opens a temporary Firefox profile with the extension loaded
```

`python3 test/ui.py base compose` runs only the named scenarios (`base`, `compose`, `batch`, `sync`, `problems`, `large`, `newmsg`, `requests`, `inmail`, `keyboard`, `archive`, `download`, `msgsearch`, `resend`, `attach`, `connections`, `macros`, `tagmacros`, `replymacros`, `preview`, `live`, `encryption`, `edit`, `andor`, `longlists`, `readopen`, `attachments`, `tasks`). To use a Chromium other than Playwright's own, set `LIM_CHROMIUM` to its path.

## Release

Raise `version` in `src/manifest.json` (and `package.json`) and push to main. That's all: the **Release** workflow (`.github/workflows/release.yml`) sees that the version is not in `docs/updates.json` yet and then:

1. runs the Node tests, lint and the browser tests;
2. builds the zip and signs it on addons.mozilla.org as an unlisted (**On your own**) version of the add-on, through AMO's API (`scripts/amo-sign.js`), and waits for the signed `.xpi`, usually a few minutes;
3. adds the `.xpi` to `docs/` and `docs/updates.json` with its SHA-256 hash (`scripts/publish-update.js`) and commits that to main;
4. deploys `docs/` to GitHub Pages: https://haywoodsloan.github.io/inbox-manager-for-linkedin/updates.json.

Firefox reads that file about once a day and installs any newer version listed there (it asks first when a version adds permissions). To check right away: `about:addons`, gear menu, **Check for Updates**. Pushes that don't change the version only redeploy `docs/`. If a run fails, fix the cause and use **Re-run jobs** or **Run workflow** on the Actions tab. A version already on addons.mozilla.org, uploaded by hand or by an earlier run, is downloaded instead of uploaded again.

`publish-update.js` refuses unsigned files, another add-on's files, versions older than the newest one listed, and files whose `update_url` is missing or different (a version without it would stop all later updates). To publish a file signed some other way: `npm run publish-update -- path/to/the-signed.xpi`, then commit `docs/` and push.

Keep the add-on ID and `update_url` in `src/manifest.json` unchanged: Firefox matches new versions to the installed one by ID, and only ever asks the `update_url` of the version it has installed. Versions installed before 0.6.1 have no `update_url`; install 0.6.1 or later by hand once.

### One-time setup

- **AMO API key:** at https://addons.mozilla.org/developers/addon/api/key/ select **Generate new credentials**. In the repository, **Settings**, **Secrets and variables**, **Actions**, add two repository secrets: `AMO_JWT_ISSUER` (the JWT issuer) and `AMO_JWT_SECRET` (the JWT secret). The key must belong to an account that is an author of the add-on.
- **Pages:** **Settings**, **Pages**, **Build and deployment**, Source **GitHub Actions**. On a free GitHub plan Pages needs the repository to be public.

To test updates without waiting a day, set `extensions.update.interval` to `120` in `about:config` (seconds), and set it back afterwards.

## How it reaches LinkedIn

The extension uses LinkedIn's internal web API, the same requests linkedin.com makes. Requests go out from a linkedin.com tab through `bridge.js`, so they carry your existing session and LinkedIn's CSRF token. Reads are limited to `/voyager/api/` paths, plus the files messages carry (GET only, from `/dms/` on www.linkedin.com with your session, or from `*.licdn.com` without it); the only writes the bridge makes are sending a message, editing the text of one (`{"patch":{"$set":{"body":…}}}` to that message, as linkedin.com's Edit does), uploading a file for one (it registers the upload with LinkedIn, then puts the file only at the address LinkedIn returns, on LinkedIn's own hosts), archiving or unarchiving up to 25 of your conversations at a time, and deleting one conversation. LinkedIn changes the version IDs of its messaging queries from time to time; the extension reads the current ones from LinkedIn's own script when a query is rejected.
