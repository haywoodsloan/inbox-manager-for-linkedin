# Inbox Manager for LinkedIn

A Firefox extension that keeps a local copy of your LinkedIn conversations so you can search, sort, filter, tag and annotate them, reply, and send one message to several conversations or start a group conversation, with a file attached if you like, including message requests and InMail to people outside your connections. It talks only to LinkedIn, through a LinkedIn tab you are already signed in to.

How to install and use it: [src/README.md](src/README.md). That file ships inside the extension package.

## Layout

```
src/                The extension. Its contents are the package uploaded to Mozilla.
  manifest.json     Manifest V2, Firefox 142 or later
  background.js     Toolbar button: opens or focuses the Inbox Manager tab
  bridge.js         Content script on linkedin.com that relays API requests
  app/              The Inbox Manager page (app.js) and its modules (lib/)
docs/               Update feed for Firefox, served by GitHub Pages (see Release)
  updates.json      Every published version, with the link and hash of its signed .xpi
scripts/
  publish-update.js Adds a signed .xpi to docs/ and updates.json (npm run publish-update)
test/
  query.test.js     Filter-language tests
  unit.test.js      Client, sending, batch, storage, tab-finding, DOM-helper and bridge tests (Node, no browser)
  publish-update.test.js  Tests for scripts/publish-update.js
  ui.py             Browser tests: the real page and bridge against a fake LinkedIn
  fake-browser.js   Fake Firefox extension API and fake LinkedIn used by ui.py
  harness.html      Loads src/ with the fakes
  coverage.js       Runs both kinds of tests and reports how much of src/ they reach
```

## Develop

Requirements: Node.js 18 or later. For the browser tests, Python 3 with Playwright (`pip install playwright`, then `playwright install chromium`).

```
npm install          # web-ext, for linting, building and running
npm test             # Node tests (extension and publish-update script)
npm run test:ui      # browser tests; screenshots go to test/shots/
npm run coverage     # both, plus a coverage report in coverage/index.html (-- --node: Node tests only)
npm run lint         # Mozilla's add-on linter on src/, in self-hosted mode (allows update_url)
npm run build        # dist/inbox_manager_for_linkedin-<version>.zip
npm start            # opens a temporary Firefox profile with the extension loaded
```

`python3 test/ui.py base compose` runs only the named scenarios (`base`, `compose`, `batch`, `sync`, `problems`, `large`, `newmsg`, `requests`, `inmail`, `keyboard`, `download`, `resend`, `attach`). To use a Chromium other than Playwright's own, set `LIM_CHROMIUM` to its path.

## Release

Firefox installs new versions by itself. `src/manifest.json` has an `update_url` that points to `docs/updates.json`, published with GitHub Pages at https://haywoodsloan.github.io/inbox-manager-for-linkedin/updates.json. Firefox reads it about once a day and installs any newer version listed there (it asks first when a version adds permissions). To check right away: `about:addons`, gear menu, **Check for Updates**.

1. Raise `version` in `src/manifest.json` (and `package.json`).
2. `npm test && npm run test:ui && npm run lint && npm run build`.
3. Upload the zip from `dist/` to addons.mozilla.org as a new version of the same add-on, **On your own** (unlisted). Source code question: **No**; nothing in `src/` is generated or minified.
4. Download the signed `.xpi` from the version page.
5. `npm run publish-update -- path/to/the-signed.xpi`. It copies the file into `docs/` and adds it to `docs/updates.json` with its SHA-256 hash. It refuses unsigned files, another add-on's files, versions older than the newest one listed, and files whose `update_url` is missing or different (a version without it would stop all later updates).
6. Commit `docs/` and push to main. Pages publishes it within a minute or two, and Firefox picks it up at its next check.

Keep the add-on ID and `update_url` in `src/manifest.json` unchanged: Firefox matches new versions to the installed one by ID, and only ever asks the `update_url` of the version it has installed. Versions installed before 0.6.1 have no `update_url`; install 0.6.1 or later by hand once.

### One-time setup

GitHub Pages must serve `docs/` from main: repository **Settings**, **Pages**, **Build and deployment**: Source **Deploy from a branch**, branch **main**, folder **/docs**. On a free GitHub plan Pages needs the repository to be public. `docs/.nojekyll` makes Pages serve the files as they are.

To test updates without waiting a day, set `extensions.update.interval` to `120` in `about:config` (seconds), and set it back afterwards.

## How it reaches LinkedIn

The extension uses LinkedIn's internal web API, the same requests linkedin.com makes. Requests go out from a linkedin.com tab through `bridge.js`, so they carry your existing session and LinkedIn's CSRF token. Reads are limited to `/voyager/api/` paths; the only writes the bridge makes are sending a message and uploading a file for one (it registers the upload with LinkedIn, then puts the file only at the address LinkedIn returns, on LinkedIn's own hosts). LinkedIn changes the version IDs of its messaging queries from time to time; the extension reads the current ones from LinkedIn's own script when a query is rejected.
