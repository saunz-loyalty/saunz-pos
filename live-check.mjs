/**
 * Read-only live Supabase verification helper. Never prints the password or tokens.
 * The owner runs this locally; do not paste credentials into chat.
 *
 * PowerShell:
 *   $env:POS_EMAIL='the-admin-email'; $env:POS_PASSWORD='the-password'
 *   node scripts/live-check.mjs
 *   Remove-Item Env:POS_EMAIL, Env:POS_PASSWORD
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CloudClient } from '../src/cloud.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const email = process.env.POS_EMAIL || '';
const password = process.env.POS_PASSWORD || '';
if (!email || !password) {
  console.error('Set POS_EMAIL and POS_PASSWORD environment variables for this command only (never commit them).');
  process.exit(2);
}
let cfg;
try {
  const code = fs.readFileSync(path.join(root, 'config.js'), 'utf8');
  const fakeWindow = {};
  new Function('window', code)(fakeWindow);
  cfg = fakeWindow.SAUNZ_SUPABASE_CONFIG;
} catch (err) {
  console.error('Could not read config.js:', err.message); process.exit(1);
}
const client = new CloudClient({ url: cfg.url, publishableKey: cfg.publishableKey });
try {
  console.log('1) Signing in with Supabase Auth...');
  const session = await client.signIn(email, password);
  console.log('   OK  signed in; access token expiry in', Math.round((session.expiresAt - Date.now()) / 1000), 'seconds');
  const who = await client.rpc('pos_whoami', {});
  console.log('2) pos_whoami:', JSON.stringify(who));
  if (!who?.ok) {
    console.error('   FAIL  account is signed in to Auth but not an active POS staff profile. Run the pos_profiles admin SQL.');
    process.exitCode = 1;
  } else {
    const boot = await client.bootstrap();
    const c = boot?.config || {};
    console.log('3) pos_bootstrap:', JSON.stringify({
      ok: boot?.ok, businessDate: boot?.businessDate, me: boot?.me,
      config: c.settings ? { items: c.items?.length, categories: c.categories?.length, specials: c.specials?.length, flavors: c.flavors?.length } : 'NOT SEEDED YET',
      cards: boot?.cards?.length, customers: boot?.customers?.length, ordersToday: boot?.orders?.length,
      cardsByStatus: (boot?.cards || []).reduce((a, x) => { a[x.status] = (a[x.status] || 0) + 1; return a; }, {})
    }));
    console.log('\nLIVE LOGIN + BOOTSTRAP OK');
  }
  await client.signOut();
} catch (err) {
  console.error('LIVE CHECK FAILED:', err.message || String(err));
  if (err.status) console.error('HTTP status:', err.status);
  process.exitCode = 1;
}
