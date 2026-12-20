-- SAUNz POS — Step 5: Admin sales & activity report for a date range (up to 92 days).
-- Mirrors the old Apps Script Reports.gs range limit and adds full POS sales/tips/payment breakdown.
-- Returns the raw orders/transactions/replacements in the range; the PWA computes summaries.
-- Run AFTER 004_card_batches.sql in Supabase SQL Editor.

create or replace function public.pos_get_report(p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_staff jsonb := pos_private.require_staff(array['admin']);
  v_days int;
begin
  if p_from is null or p_to is null then
    raise exception 'Please choose valid dates.' using errcode = '22023';
  end if;
  v_days := p_to - p_from + 1;
  if v_days < 1 then
    raise exception 'The start date must not be after the end date.' using errcode = '22023';
  end if;
  if v_days > 92 then
    raise exception 'Choose a range of up to 92 days.' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'ok', true,
    'from', p_from,
    'to', p_to,
    'days', v_days,
    'orders', coalesce((
      select jsonb_agg(o.payload
          || jsonb_build_object('status', o.status, 'reconciled', o.reconciled,
               'reconciledAt', o.reconciled_at, 'reconciledBy', o.reconciled_by)
          order by o.created_at desc)
      from public.pos_orders o
      where o.business_date between p_from and p_to
    ), '[]'::jsonb),
    'loyaltyTransactions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', t.id::text, 'timestamp', t.created_at, 'businessDate', t.business_date,
        'mealWindow', t.meal_window, 'cardNumber', t.card_number, 'customerId', t.customer_id,
        'type', t.type, 'amountCents', t.amount_cents, 'status', t.status,
        'orderId', t.order_id, 'orderRef', t.order_ref, 'cashier', t.cashier_name,
        'voidReason', t.void_reason, 'voidedBy', t.voided_by_name, 'voidedAt', t.voided_at
      ) order by t.created_at desc)
      from public.pos_loyalty_transactions t
      where t.business_date between p_from and p_to
    ), '[]'::jsonb),
    'replacements', coalesce((
      select jsonb_agg(jsonb_build_object(
        'newCard', c.card_number, 'oldCard', c.replaced_from_card_number,
        'issuedAt', c.issued_at, 'issuedBy', c.issued_by
      ) order by c.issued_at desc)
      from public.pos_cards c
      where c.replaced_from_card_number is not null
        and (c.issued_at at time zone 'America/New_York')::date between p_from and p_to
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.pos_get_report(date, date) from public;
grant execute on function public.pos_get_report(date, date) to authenticated;
