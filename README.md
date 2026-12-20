# SAUNz Snack Shack POS — prototype

A free-installable, offline-capable **PWA prototype** for the SAUNz Snack Shack counter. It uses the consolidated menu and confirmed pricing rules collected from the client. Designed to be hosted on GitHub Pages; after first run it installs from Chrome/Edge **Install app**.

> **Status: Milestone 7 (live cloud login confirmed).** Supabase schema + RPCs are installed and reject anonymous calls with AUTH_REQUIRED. The first real Admin sign-in was confirmed in the owner's Chrome window: **Owner · Admin**, nav includes Menu manager + Settings, **Cloud connected**, and the cloud bootstrap is live (initial card counts are zero because real cards have not been imported yet). `cloudByDefault` is on. Still pending: two-terminal live verification with real cards, GitHub Pages deployment, real loyalty-data migration, and final tax/value confirmation. Do not use for live money yet.

## Run locally (zero npm dependencies)

```powershell
cd saunz-pos
node server.mjs
# open http://127.0.0.1:4173/
```

Or `npm run serve` / `pnpm serve`.

## Tests

```powershell
node --test tests/*.test.mjs     # 41 unit tests (pricing, CSV, seed data, loyalty, void + replacement, cloud client)
node scripts/smoke-browser.mjs   # 24 browser checks; needs Chrome + running server
```

The browser smoke test uses the Chrome DevTools Protocol and a throwaway Chrome profile. It exercises: add item → select Card → scan loyalty card → add $7 Lunch special → 15% tip → 10% discount → Chase reference checkout → mark paid → receipt + 1 punch → Orders/reconciliation → role guard → admin price edit → settings tax change → add category + item → full refund with punch reversal → reset seed → FREE meal at $0 with no Chase entry → register an Unissued card → search customer → replace lost card → 390px mobile layout overflow check.

## What works now

### New sale
- Menu categories from the consolidated master data; items show **Cash price** and **Zelle / Card / Cash App price**.
- Snow Conez sizes require a flavor. Z-Creams shows the two classic flavors. 23 Snow Conez flavors seeded.
- `$7 Specials` tab is driven by Florida meal windows (07:00–09:59, 11:00–16:59, 17:00–18:59). A special can only be added when its window is open and it is active. $7 is final for all payment methods — no tax, no service charge.
- Counter / Takeaway live; Dine-in and table number can be enabled by Admin in Settings.
- Payment method buttons: Cash, Card, Zelle, Cash App, Other. Cash uses the first price; all electronic methods use the second price which includes the non-cash service charge. Mapping is configurable in Settings.
- Cart with quantity controls, remove, clear.
- Optional tip: 10/15/20% presets + custom amount; added after tax.
- Manual discount: percent or fixed amount; Manager/Admin only by default; applied before tax.
- Missing electronic price blocks only electronic payment methods; Cash can still sell the item. Admin sees "pending" badges.

### Loyalty card scanning (local ledger)
- The order panel has a **Loyalty card** scan/type box (USB HID scanner + Enter works). Active cards attach to the order and show member's last name, phone ending, card ending, punch dots and the exact eligibility message.
- $7 specials now **require an active loyalty card**. No card → special buttons disabled. One $7 loyalty special maximum per order.
- Active card, punches below 10 and no completed sale in this meal window today → adding the current window's special earns **1 punch** when the order is paid. The next sale in the same window is blocked.
- Card with 10+ punches and an unused open window → current window's special is **FREE** ($0). Checkout skips Chase and shows **NO CHARGE**; no Chase reference is issued (free reference starts `F1001`). When recorded, the card becomes **Completed** and no punch is added.
- Completed and Lost cards are rejected. Outside meal windows / already-used window blocking messages mirror the verified Apps Script rules.
- **Register new card:** scanning an Unissued stock card (or clicking Register new card) opens a form for last name + last 4 phone digits. Duplicate Active customer triggers a confirmation; override creates a new customer record and is counted as duplicate override, matching the old rule.
- Seeded synthetic demo cards (prefix `9999`, not real customers): `99990000000012` Active 3 punches; `99990000000020` Active 9; `99990000000038` Active 10 (free ready); `99990000000046` Completed; `99990000000053` Lost; `99990000000061`, `...079`, `...087`, `...095`, `...103` Unissued. They exist only for local training/testing and must not be imported into production.
- All loyalty data is still in this browser's localStorage. It is **not** yet connected to the old Google Sheet ledger or any central database.
- **Loyalty cards tab (Manager/Admin):** search by customer last name + phone last 4 digits, see all their cards/status/punches. Active card → “Mark lost & replace” → scan an Unissued stock card → old card becomes Lost, new card becomes Active with the same customerId and exact punch balance. The meal-window limit follows the same customer. Completed/Lost cards cannot be replaced. A card attached to the current unpaid order must be completed/cleared first.

### Checkout + receipt
- Touch/click-friendly modal shows **Amount to enter in Chase** and a short daily **Reference Code** starting at 1001.
- Chase steps are explicit: New Sale → Quick Sale → amount → Cart → Reference Code → choose Cash/Card/Other → Approved.
- Sale cannot be marked paid until the cashier ticks the Chase-approved checkbox.
- Saves order snapshot in local state, clears cart, shows an 80mm-style customer receipt (printable) and advances reference counter.
- Receipt separates: items (cash menu value), non-cash service charge, manual discount, tax, tip, paid total, payment method, reference, cashier, order type.

### Orders & reconciliation (Manager/Admin)
- Today's paid orders, totals (all, cash, electronic, tips), reference, payment, cashier.
- Per-order **reconciled** checkbox; reminder to match Chase Activity and compare totals manually.
- **Full refunds (same day only, no partial):** Manager/Admin opens Refund on a today's order, confirms the full refund/void was completed in Chase (or no Chase for a $0 FREE meal), enters a 3–100-character reason and records it.
- Refund reverses loyalty: a paid special removes 1 punch and frees that meal slot; a free meal makes a Completed card Active again without changing punches. It refuses to remove a punch while the card is Completed (refund the free meal first) or Lost.
- Refunded orders remain visible in the ledger with a Refunded badge, reduced totals and their receipts stamped REFUNDED. Refunded sales are excluded from today's collected total.

### Menu manager (Admin only)
- Add/rename/reorder/hide categories.
- Add/edit/hide items: name, category, description, cash price, electronic price, notes, visible flag.
- Guard: electronic price cannot be lower than cash; a rejected save leaves the modal open and nothing persists.
- Flavor options: add/edit/hide; applies to an entire category (Snow Conez) or one item (Z-Creams); target/group editable.
- Loyalty specials: add/edit/hide name, window, price, components/description, active, earns punch, free-meal eligible. Components are deliberately editable placeholders until the client confirms quantities.

### Settings (Admin only)
- Business name/address/phone/receipt footer.
- Order types: Counter, Takeaway, Dine-in, Table number.
- Sales tax: enabled, name, standard rate %, tax base includes service charge?, apply to Cash?, per-category taxable checkboxes.
- Tips: enabled, presets, allow custom.
- Manual discounts: enabled, percent allowed, fixed allowed, Cashier may apply.
- Payment-method price tier mapping.
- Reset demo data.

## Confirmed pricing encoded

| Item | Cash | Zelle / Card / Cash App |
|---|---:|---:|
| Snow Conez Small | $3.00 | $3.18 |
| Snow Conez Medium | $5.00 | $5.23 |
| Snow Conez Large | $7.00 | $7.28 |
| Slushies | $1.00 | $1.13 |
| Cold Drinks | $3.00 | $3.15 |
| Ice-Cold Water | $2.00 | $2.13 |
| Z-Creams (Dirty Sodas) | $5.00 | $5.23 |
| Cheeseburger (example) | $6.00 | $6.26 |

- Second price = first price + **non-cash service charge**, not tax.
- Regular electronic items: tax is added **on top** of the second price. Whether the taxable base includes the service charge is a Settings toggle, pending accountant confirmation.
- The `$7 Breakfast Special` = Pancakes, Bacon & Eggs; `$7 Lunch Special` = Burger & Chips; `$7 Dinner Special` = Wings & Salad. Final $7 all payment methods; exact quantities are editable placeholders.
- Extra Bacon flyer price is $1.00/$1.05. New items Pancakes, Wings and Extra Bacon/Sausage have only Cash prices seeded; electronic prices are blank until Admin receives them.
- Chase catalog items are ignored; sources are the 31 Oct menu flyer, 16 Oct drinks card (flavors + confirmed two-tier prices), three-meal banner and client message.

## Deliberately unconfigured / pending confirmation
- Sales-tax rate is seeded at **0%**; tax is not live-ready until Admin enters the accountant-confirmed rate/base and section rules. Cash tax is off by default per earlier client statement but remains a toggle because Florida tax generally applies regardless of payment method.
- Tips presets 10/15/20 are prototype defaults; client hasn't chosen final presets.
- Manual discount policy (percent/fixed) and cashier permission are editable defaults, not final client decisions.
- Special quantities, bacon/sausage choice, drink inclusion, salad/dressing details are pending and editable in Admin.
- Cash/Other "also enter in Chase" vs "app only" and partial refunds remain business decisions from the earlier ChatGPT list. This prototype currently requires Chase record for every payment; full same-day refunds are implemented (partial refunds are not).

## Architecture / files
- `index.html`, `styles.css` — app shell + brand palette (#D4252C red, #FFC928 yellow, cream, ink).
- `app.js` — UI rendering, events, local state, settings, orders, receipt.
- `src/pricing.js` — pure money/pricing engine with integer cents; tests.
- `src/loyalty.js` — pure local loyalty rules: Luhn, snapshot/eligibility, registration, punch/free-meal application; tests.
- `src/cloud.js` — zero-dependency Supabase Auth (email/password) + PostgREST RPC client and state mapping; tests.
- `src/csv.js`, `src/seed.js` — seed CSV parser and normalized state builder.
- `data/menu-items.csv`, `data/flavors.csv`, `data/special-meals.csv` — seeded menu data.
- `server.mjs` — zero-dependency static dev server.
- `manifest.webmanifest`, `sw.js`, `icons/icon.svg` — PWA install + offline app shell.
- `docs/deployment.md` — GitHub Pages upload options and post-deploy acceptance checks. Chrome `Page.getInstallabilityErrors` returned an empty list for the local service-worker shell.
- `tests/pricing.test.mjs`, `tests/seed.test.mjs`, `tests/loyalty.test.mjs`, `tests/cloud.test.mjs` — Node unit tests.
- `scripts/smoke-browser.mjs` — Chrome CDP browser smoke test.
- `config.js` — Supabase Project URL + publishable key (safe for browsers). `cloudByDefault` is `true`; add `?local=1` for the local demo.
- `supabase/001_health_check.sql`, `002_base_schema.sql`, `003_operations.sql` — SQL to run in the project; `supabase/README.md` — setup guide and staff/security notes.

## Cloud mode

- `http://127.0.0.1:4173/` (or `?cloud=1`) → Supabase email/password staff sign-in, roles from `pos_profiles`, shared cards/orders/loyalty via RPCs.
- `http://127.0.0.1:4173/?local=1` → original localStorage demo (synthetic `9999…` cards, prototype role switch).
- The sign-in screen was tested live against the project: wrong credentials show Supabase's "Invalid login credentials". A valid staff Auth account is needed to test the rest.
- Local smoke test defaults to `?local=1` so it continues exercising the offline demo.
- A temporary PGlite-backed Supabase mock exercised the full cloud UI path: **12 cloud-mode browser checks passed** (Admin + Manager in two profiles, order/ref finalize, reconciliation, refund, registration, replacement, paid special +1 punch, FREE meal, admin config sync). Details: `docs/cloud-mode-test-evidence.md`.
- GitHub Pages sub-path compatibility checked: server can run with `PORT=4174`, `BASE_PATH=/saunz-pos`; all **24 local browser checks also pass at `/saunz-pos/?local=1`**.
- `scripts/live-check.mjs` — read-only live sign-in + `pos_whoami` + `pos_bootstrap` verification. Run it locally with `POS_EMAIL`/`POS_PASSWORD` environment variables for that command only; it never prints the password or tokens.

## Known limitations / next milestones
1. **Live Supabase verification** — SQL is installed. Now the owner needs to sign in with the first Auth admin; then verify seeding, order/loyalty, refund, menu edit and lost-card replacement on two browsers/devices.
2. **Cloud migration:** existing customers/cards/punches in Apps Script + Sheets must move to one authoritative cloud ledger; this prototype's synthetic demo cards must never be imported as real customers.
3. **Staff account management** — first staff accounts are created in Supabase Auth + `pos_profiles` SQL; an in-app Admin staff-management screen is still to build (create/deactivate/reset is not yet exposed in-app).
4. **Deployment** — GitHub Pages + install check on desktop/tablet; production must use the cloud backend (offline order queue not part of first version).
5. Multiple tax classes (engine supports a map; Settings UI currently edits one standard rate plus category on/off).
6. Print integration details (customer receipt browser print works; kitchen ticket not implemented).
7. Real Chase workflow test, final tax/value confirmation and staff training.

Last updated: live SQL confirmed installed; root URL is now cloud staff sign-in.
