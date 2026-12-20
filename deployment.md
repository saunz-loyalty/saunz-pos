# Deploy the SAUNz POS PWA with GitHub Pages

The app is a static, dependency-free folder. GitHub Pages serves it over HTTPS for free; the business data still lives in Supabase and is shared by every signed-in terminal.

## Before you start

- Supabase SQL (002 + 003) is installed in the live project — already confirmed: `pos_whoami` returns AUTH_REQUIRED for anonymous calls, and all POS RPCs reject anonymous calls the same way.
- The first Auth Admin exists, has `role='admin', active=true` in `pos_profiles`, and can sign in from `http://127.0.0.1:4173/` (still to confirm).
- Local preview tests are green; do not change `config.js` during deployment. It already has the project URL, publishable key and `cloudByDefault: true`.

## Option A — GitHub website upload (easiest, no git command needed)

1. Sign in to github.com with the account that should own the business app.
2. **New repository** → name `saunz-pos` → Public (GitHub Pages on free accounts needs public) → do not add README/.gitignore → Create.
3. On the empty repo click **uploading an existing file**.
4. Open the local folder `C:\Users\mdoni\Documents\deepseek-harness\default-workspace\saunz-pos`.
5. Select all files and folders inside it (index.html, app.js, config.js, src, data, icons, manifest.webmanifest, sw.js, styles.css, package.json, server.mjs, README.md, docs, tests, scripts, supabase) and drag them into the GitHub upload area. Drag the **contents**, not the `saunz-pos` folder itself, so `index.html` sits at the repository root.
6. Commit message: `Initial SAUNz POS`. Click **Commit changes**.
7. Repository **Settings → Pages** → Source: **Deploy from a branch** → Branch: **main**, folder **/ (root)** → Save.
8. Wait until Pages says the site is live. URL is usually `https://<github-username>.github.io/saunz-pos/` (exact URL shown on that settings page).
9. Open that HTTPS URL. The staff sign-in screen should appear. Sign in with the Admin account and check that the menu loads. If the cloud config is empty, the first Admin sign-in seeds it automatically.

## Option B — give the developer deployment access

Create the empty repo as above, then either:
- add the developer as a collaborator (Settings → Collaborators), or
- issue a fine-grained personal access token limited to this one repo with Contents: Read and write, and place it in a local file / environment variable — do not paste secrets into chat.

The developer can then push the folder and enable Pages.

## After deployment — acceptance checks

Run these on the GitHub Pages URL, not localhost:

1. **Install:** Chrome/Edge address bar → Install app (desktop); on Android Chrome use ⋮ → Install app/Add to Home screen. It is installable only from HTTPS/localhost. PWA installability was checked locally in Chrome (`Page.getInstallabilityErrors` returned none).
2. **Admin:** sign in; menu loads 35 items, 3 specials, 8 categories. Open Menu manager and Settings. Tax starts at 0% until the accountant confirms the real rate; electronic prices that are still unknown show as pending and are editable.
3. **Second terminal:** on another browser/device open the same URL and sign in as a Manager or Cashier account. It must see the same cards, orders and loyalty transactions.
4. **Order + loyalty:** first prepare an approved training/real Active card. Scan/type it, add the current-window $7 special, checkout → Chase Quick Sale with the displayed reference → tick after Approved → record paid. The other terminal should see the order after refresh and the card must gain exactly 1 punch.
5. **FREE:** a 10-punch Active card → add $7 special → $0 total → `NO CHARGE`, no Chase entry, card Completed.
6. **Refund:** Manager/Admin same-day full refund; punch reversed / free card reopened according to the on-screen message.
7. **Lost replacement:** Loyalty cards tab → search by last name + phone last 4 → replace Active card with an Unissued card → old Lost, new Active with same customer + same punches.
8. **Admin edit sync:** change an item visibility/price or a setting; reload the other terminal and confirm it sees the change.
9. **Sign out** at shift end. The Supabase session is local to that browser profile. Do not use the demo role switch in cloud mode (`?local=1` is training-only and uses synthetic cards).

## Data migration warning

The live cloud currently starts with an **empty customer/card table** unless cards were imported. The local `9999…` demo customers/cards are synthetic training data and must never be imported as real customers. The old Apps Script/Google Sheet ledger still needs the planned migration/cutover after a backup and dry run. Until that is done, do not go live with real loyalty balances.
