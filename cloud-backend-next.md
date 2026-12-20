# Cloud backend & deployment — next steps

## Where we are

All Phase 1 local features work and are tested in `saunz-pos`:

- exact menu, two price tiers, service charge, editable tax/tips/discounts/settings
- cart, cash/card/Zelle/Cash App/Other selection, multiple order types
- Chase Quick Sale total + short reference workflow, paid confirmation, receipt
- reconciliation list and same-day full refunds with punch/free-meal reversal
- local loyalty: scan, punches, free meal, register Unissued card, lost-card replacement

**Limitation:** every computer has its own `localStorage`. Two terminals cannot see each other's orders, punches or edits. The synthetic `9999…` demo cards are training data and must never be imported to production.

## Recommended free stack

| Need | Proposed service |
|---|---|
| Static PWA hosting, HTTPS, installable | GitHub Pages (free) |
| Shared transactional database + Auth/RLS | Supabase free tier (PostgreSQL) |
| Source control | New private or public GitHub repo for `saunz-pos` |
| Payments | Keep Chase POS manual Quick Sale in Phase 1; chase integration later, separate scope |

## What is needed from the owner to continue

1. A Supabase account owned by the business, with a new free project.
2. **Project URL** and **anon/publishable key** only.
   - Do **not** send the database password, `service_role` key, JWT secret, SMTP secret or GitHub password.
   - Those values (if ever needed) should be placed in the owner's deployment secrets, not chat.
3. Choice of staff sign-in:
   - **Recommended easiest:** Supabase email + password for Owner/Admin/Manager/Cashier, managed by Supabase Auth; Admin account created first, then staff accounts created from Admin.
   - **Alternative:** username + PIN on a custom server-side function. This is more work and 6-digit PIN is weaker.
   Please pick one before auth implementation.
4. New GitHub repository name and whether the developer has push/deploy permission. The owner can also upload a release artifact manually.
5. Optional: a target domain (default free `*.github.io` is fine).

## Database design (once the project exists)

Use normalized tables, integer cents for all money, UUID keys for new records:

- `profiles` / staff roles (Owner/Admin, Manager, Cashier) linked to auth users; RLS enabled.
- `settings` — business details, order types, tax rates, tip presets, discount policy, payment-tier mapping, loyalty rules; JSONB or a key/value table; readable by staff, writable by Admin.
- `categories` — id, name, sort, active.
- `items` — id, category_id, name, description, cash_price_cents, electronic_price_cents nullable, active, price_status, notes.
- `flavors` — id, name, option_group, target_type (`category`/`item`), target_id, active.
- `specials` — id, meal_window, name, description, price_cents, active, earns_punch, free_meal_eligible, components/notes.
- `customers` — id, last_name, phone_last4, created_at, created_by.
- `cards` — card_number (14 digits), customer_id, status, punch_count, issued_at/by, completed_at, replaced_from/to, notes.
- `orders` — id, ref_code, business_date (America/New_York date), created_at, cashier_id, payment_method, tier, order_type, table_number, money fields, tax_lines, status (`paid`/`refunded`), refund fields, reconciled, chase_entry_required, loyalty summary; order lines stored as immutable JSONB snapshot (name, option, cash/electronic snapshot, quantity, loyalty link).
- `loyalty_transactions` — id, business_date, meal_window, card_number, customer_id, type (`special`/`free`), amount_cents, status (`completed`/`voided`), order_id, order_ref, cashier_id, void fields.
- `daily_counters` — business_date, next_chase_ref, next_free_ref; increment only in an atomic transaction after validation.

### Server-side invariants that must live in the database, not only the browser

- Luhn-valid 14-digit card; unissued → active; active → completed/lost; Lost/Completed cannot sell.
- One completed qualifying loyalty transaction per `(customer_id, business_date, meal_window)`; a partial unique index on completed transactions is the final guard.
- Punch increment and free-meal completion occur in the **same DB transaction** as the order being marked paid; total attempts on one order are idempotent by order_id.
- Chases ref code unique per business date; order + counter atomic.
- Cashier cannot edit menu/settings; Manager/Admin role checks enforced with RLS or security-definer RPCs, not just hidden buttons.
- Amounts computed server-side from database menu data; client-calculated total is checked against recalculated total before insert.
- Tax rate 0 is a configuration placeholder; do not deploy live until the accountant confirms rate, base and scope.
- Refund: same-day only, full order only; change order status and reverse loyalty txn/punch in one transaction.
- Lost-card replacement: old Active → Lost; new Unissued → Active with same customer_id + punch_count; cannot use same card twice; daily limit follows customer_id.
- Audit log for logins, price/settings changes, discounts/overrides, refunds, card issue/replacement, voids.

## Migration from the existing Google Sheet / Apps Script backend

The old backend is verified and documented in `../saunz-backend-review.md`.

1. Take a fresh backup of the Google Sheet; never edit sheet tabs by hand.
2. Export `Customers`, `Cards`, `Transactions`, `Settings`; **exclude** synthetic demo rows/cards and any test users.
3. Map old customer IDs/cards/punches into the new schema; keep all active cards and their 14-digit numbers (no reprint).
4. Rebuild completed/voided ledger if needed; daily-limit check uses completed transactions. For launch day, start new orders after cutover; avoid double-entry of old transactions.
5. Keep the old Apps Script API read-only / retired after cutover. One authoritative ledger only. Never dual-write orders.
6. Run reconciliation checks: card count/status/punches totals, active unique customers, duplicate overrides.
7. Staff get new logins; old PINs are not migrated as plaintext.

## Multi-terminal & realtime

- Each terminal signs in separately; staff roles follow their account.
- After any write, refresh affected data (orders, cards, menu/settings). Options: Supabase Realtime subscriptions, or polling every 10–20 seconds with a "Refresh" button.
- Two cashiers selling to the same loyalty card in the same meal window: the partial unique index + transaction guarantee only one succeeds; second sees the official "already used" message.
- Two cashiers editing the same menu/settings item: use a version column (`updated_at`/revision) and reject stale saves with a reload prompt.
- Chase payment is still manual; each terminal should show its own reference codes and reconciliation list. Daily close can be done by Manager/Admin.
- Offline queue is **not** part of the first cloud version; the app should clearly show offline status and block new orders when backend is unreachable (client-side online-only recommendation).

## Implementation order after credentials arrive

1. Apply SQL schema + RLS/RPCs to the Supabase project; seed the confirmed menu.
2. Create first Owner/Admin login; confirm sign-in works from the deployed origin.
3. Replace localStorage writes in the PWA with a cloud data adapter: load catalog/settings, create order RPC, refund RPC, loyalty transactions, update menu/settings.
4. Verify with two separate browser profiles/terminals simultaneously (orders, punches, lost card, refund, menu edit).
5. Deploy to GitHub Pages under the chosen repo; test install on Chrome/Edge desktop, tablet and phone viewport.
6. Import real cards/customers after dry-run; keep 9999 demo data out.
7. Train staff, run a trial service, then go live.

## Existing local demo accounts/cards (do not import)

- `99990000000012` Active, 3 punches
- `99990000000020` Active, 9
- `99990000000038` Active, 10 → free meal ready
- `99990000000046` Completed
- `99990000000053` Lost
- `99990000000061` … `99990000000103` Unissued

Current preview: `http://127.0.0.1:4173/` (local Node server). To open on another device later, the cloud-hosted PWA URL will replace the local preview.
