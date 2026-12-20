# Supabase setup — SAUNz POS

The project is already created: **saunz-POS Project** (`dsuvycmxnpetqvbngins.supabase.co`).

Use the Supabase Dashboard → left sidebar **SQL Editor** (`>_`) → **New query**. Run files in order. Each file is safe to run once.

1. `001_health_check.sql` — optional tiny diagnostic.
2. `002_base_schema.sql` — profiles, config, customers, cards, orders, loyalty ledger, counters, `pos_whoami`, `pos_bootstrap`, `pos_replace_config`.
3. `003_operations.sql` — reserve reference, finalize order + loyalty in one transaction, reconcile tick, same-day full refund reversal, register card, replace lost card.

All have been syntax/logic-tested locally with PGlite (PostgreSQL WASM) using the same seed data and a stubbed Supabase `auth.uid()`.

## Create the first Admin (after running 002)

1. Supabase Dashboard → **Authentication → Users → Add user**.
   - Enter the owner's email and a strong password.
   - If there is an “Auto Confirm User” option, enable it (otherwise the user must confirm by email first).
   - User metadata is optional: `{"display_name":"Owner"}`.
2. A trigger automatically creates an **inactive cashier** profile for every new Auth user.
3. In **SQL Editor**, replace `OWNER_EMAIL_HERE` and run:

```sql
update public.pos_profiles p
   set role = 'admin', active = true, display_name = 'Owner'
  from auth.users u
 where u.id = p.user_id
   and u.email = 'OWNER_EMAIL_HERE';
```

Only active profiles can call POS RPCs. New users remain inactive until an Admin activates them (the in-app staff-admin screen is not built yet; for now use SQL/dashboard).

## Security model

- Client uses only the **publishable key**. It is safe for browser code.
- Never put a `service_role` / secret key in the PWA or chat.
- All public tables have RLS enabled with no direct policies; table privileges are revoked from anon/authenticated.
- Only `SECURITY DEFINER` RPC functions validate the signed-in Supabase Auth user against `pos_profiles` and enforce roles.
- `pos_bootstrap` returns today's orders, today's loyalty transactions, all cards and customers to any active staff member. This is an initial Phase-1 convenience; tighter per-role reads can be added later.

## RPC surface

- `pos_reserve_reference(p_free boolean)` → `{ok, refCode}`; numeric refs for paid Chase orders; `F####` for free orders (free finalization also assigns its own F-ref).
- `pos_finalize_order(p_order jsonb)` → refreshed bootstrap; strictly inserts new order and applies loyalty.
- `pos_set_reconciled(p_order_id uuid, p_value boolean)` → refreshed bootstrap (Admin/Manager only).
- `pos_refund_order(p_order_id uuid, p_reason text)` → full refund only, today only, Admin/Manager only; reverses loyalty.
- `pos_register_card(...)` → register Unissued card; duplicate needs confirmation.
- `pos_replace_card(old,new)` → old Active → Lost; new Unissued → Active same customer/punches (Admin/Manager only).
- `pos_replace_config(p_doc jsonb)` → Admin only; saves editable settings + menu document.

## Still needed after SQL is applied

1. Create first Auth admin and tell me the email only (never password).
2. I connect the PWA to Supabase: sign-in screen, cloud bootstrap, every local mutation -> RPC, refresh from returned bootstrap.
3. Test two separate browsers/terminals simultaneously: order → loyalty punch, simultaneous same-card sale, refund, menu edit, lost-card replacement.
4. Seed production config/menu (from approved master data) via `pos_replace_config`.
5. Import real customers/cards from the Google Sheet after a backup and a dry run. **Do not import synthetic `9999…` demo cards.**
6. Deploy to GitHub Pages + install check on desktop/tablet.
