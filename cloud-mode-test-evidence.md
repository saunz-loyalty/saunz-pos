# Cloud-mode test evidence (local PGlite Supabase mock)

**Purpose:** verify the full PWA cloud path before the live Supabase project has its SQL applied. This does **not** replace the live two-terminal test after the owner runs the SQL and creates the first Auth Admin.

**Test setup (temporary, not shipped runtime):**
- PostgreSQL engine: `@electric-sql/pglite 0.6.3` in a temporary folder.
- Applied the real `supabase/002_base_schema.sql` and `supabase/003_operations.sql` unchanged.
- A tiny local HTTP mock emulated Supabase Auth `token` + PostgREST `/rest/v1/rpc/*`, checked the Bearer token, set `request.jwt.claim.sub`, and called the real SQL functions.
- Seeded two Auth staff accounts: Admin (Owner) and Manager, plus the same 5 customers / 10 cards as the approved seed (synthetic 9999 cards).
- Browser: real Chrome, real `app.js`/`src/cloud.js`, `http://127.0.0.1:4173/?cloud=1`, fetch redirected in the test tab from the Supabase project URL to the local mock.

## All 12 browser checks passed

1. Cloud login screen renders at `?cloud=1`.
2. Admin signs in; role is read from `pos_profiles`.
3. First Admin login auto-seeds menu/settings config via `pos_replace_config`; cards visible.
4. Checkout reserves ref `1001`; `pos_finalize_order` saves the order atomically.
5. Reconciliation tick persists via `pos_set_reconciled`.
6. Full refund persists via `pos_refund_order` and updates the ledger.
7. Card registration via `pos_register_card` creates customer C000006 and attaches a 0/10 Active card.
8. Lost-card replacement via `pos_replace_card` makes old card Lost and new card Active with same customer + 3 punches.
9. Cloud $7 special order adds exactly 1 punch to the replacement card; order snapshot gets `loyalty.type=special`.
10. Cloud FREE meal is $0, ref `F1001`, `chaseEntryRequired=false`, card Completed, punches unchanged at 10.
11. Admin menu visibility edit debounces to `pos_replace_config` and reloads authoritative config.
12. Second separate Chrome profile signs in as Manager: sees the shared refunded order `1001`; Admin-only menu/settings tabs are hidden.

Also separately checked:
- Live Supabase Auth endpoint from a browser: wrong credentials display `Invalid login credentials` (fetch/CORS/auth path works).
- Local prototype regression: 41 unit tests pass, 24 local browser smoke checks pass.
- SQL direct PGlite tests: wrong-slot second special blocked, free refund reopens card, duplicate registration prompt path works.

## Not yet verified live

- The actual Supabase project still returned `404 PGRST202` for `pos_whoami` when checked; 002/003 have not been applied.
- No valid live Auth Admin exists yet, so live sign-in/bootstrap/RPCs could not be exercised.
- Two real devices/PWA installs, realtime refresh, and offline behaviour remain to be tested after deployment.
