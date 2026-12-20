-- SAUNz POS — Step 6: Admin-only reset of test/business transaction data before handover/go-live.
-- Keeps menu/settings (pos_config), staff profiles/Auth users, and all schema objects.
-- Clears orders, loyalty_transactions, customers, ALL cards (including batches), and daily counters.
-- Requires the exact typed confirmation from the old app: DELETE TEST DATA
-- Run AFTER 005_reports.sql in Supabase SQL Editor.

create or replace function public.pos_reset_test_data(p_confirm text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_orders bigint := 0;
  v_tx bigint := 0;
  v_cards bigint := 0;
  v_customers bigint := 0;
  v_counters bigint := 0;
begin
  perform pos_private.require_staff(array['admin']);
  if coalesce(p_confirm, '') <> 'DELETE TEST DATA' then
    raise exception 'Type exactly DELETE TEST DATA to confirm.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('saunz-pos-reset-test-data'));
  -- Clear dependent rows first (loyalty ledger references orders/cards).
  delete from public.pos_loyalty_transactions;
  get diagnostics v_tx = row_count;
  delete from public.pos_orders;
  get diagnostics v_orders = row_count;
  delete from public.pos_cards;
  get diagnostics v_cards = row_count;
  delete from public.pos_customers;
  get diagnostics v_customers = row_count;
  delete from public.pos_counters;
  get diagnostics v_counters = row_count;

  return public.pos_bootstrap() || jsonb_build_object('resetCounts', jsonb_build_object(
    'orders', v_orders, 'loyaltyTransactions', v_tx, 'cards', v_cards,
    'customers', v_customers, 'counters', v_counters
  ));
end;
$$;

revoke all on function public.pos_reset_test_data(text) from public;
grant execute on function public.pos_reset_test_data(text) to authenticated;
