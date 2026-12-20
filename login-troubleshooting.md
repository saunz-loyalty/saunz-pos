# Staff sign-in troubleshooting (live Supabase)

Open `http://127.0.0.1:4173/` (hard reload Ctrl+Shift+R) or the deployed GitHub Pages URL. You should see **Staff sign in**.

## First-time setup check

Every Supabase Auth user needs an active `pos_profiles` row with a role. Creating a user in **Authentication → Users → Add user** makes a trigger insert only an **inactive cashier** profile. To make the first owner an Admin, run this in SQL Editor with your own email:

```sql
update public.pos_profiles p
   set role = 'admin', active = true, display_name = 'Owner'
  from auth.users u
 where u.id = p.user_id
   and lower(u.email) = lower('YOUR_ADMIN_EMAIL');
```

To inspect profiles (never passwords):

```sql
select u.email, p.role, p.active, p.display_name
  from auth.users u
  left join public.pos_profiles p on p.user_id = u.id;
```

## Common login errors

| What you see | What it means | Fix |
|---|---|---|
| **Invalid login credentials** | Wrong email/password, or the user isn't a confirmed email/password account | Check the email and password. In Authentication → Users open the user and confirm its email. Try a password reset if needed. |
| **Email not confirmed** | User created without confirmation | Authentication → Users → open user → confirm email (or recreate with Auto Confirm User enabled). |
| **This account is inactive. Ask an Admin to activate your staff profile.** | Auth succeeded, but `pos_profiles.active` is false or the row is missing | Run the Admin SQL above (replace with the user's email), or set role/active for that user. |
| **FORBIDDEN: role cashier cannot do this** | A Cashier tried an Admin/Manager-only action | Sign in with the right role. Admin/Manager can change an item, refund, or replace a lost card. |
| **Could not find the function public.pos_whoami** | SQL 002/003 were not applied in the live project | Run `supabase/002_base_schema.sql`, then `supabase/003_operations.sql`, in SQL Editor. |
| **Could not find the table ...** | Wrong project URL in `config.js` | Project URL must be `https://dsuvycmxnpetqvbngins.supabase.co`. |
| Blank/white page with old behavior | Service worker/browser cache still serving an old shell | Hard reload Ctrl+Shift+R or close/reopen; service worker cache is `saunz-pos-shell-v4`. |

## Role meanings in this build

- **Admin:** everything — menu, categories, prices, flavors, specials, settings, reports/reconciliation, refunds, card replacement, and can also operate the register.
- **Manager:** sale workflow, reconcile, same-day full refunds, lost-card replacement; no Menu manager or Settings.
- **Cashier:** sale workflow + loyalty lookup/registration; no Orders, Loyalty cards, Menu manager or Settings.

Staff accounts are still created from the Supabase dashboard for now. Do not share passwords in chat; the app never stores your Supabase password in plain text, only the normal session token returned by Supabase Auth.
