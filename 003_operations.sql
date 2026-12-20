-- SAUNz POS — Step 3: transactional order, loyalty, refund, registration and replacement RPCs.
-- Run after 002_base_schema.sql. All functions validate the Supabase Auth staff profile.

-- ------------------------------------------------------------------
-- Helpers
-- ------------------------------------------------------------------
create or replace function pos_private.luhn_valid(p_digits text)
returns boolean
language plpgsql
immutable
set search_path = public
as $$
declare
  v_len int := length(coalesce(p_digits, ''));
  v_sum int := 0;
  v_i int;
  v_digit int;
begin
  if p_digits is null or p_digits !~ '^[0-9]+$' then return false; end if;
  for v_i in 1..v_len loop
    v_digit := substr(p_digits, v_len - v_i + 1, 1)::int;
    if (v_i - 1) % 2 = 1 then
      v_digit := v_digit * 2;
      if v_digit > 9 then v_digit := v_digit - 9; end if;
    end if;
    v_sum := v_sum + v_digit;
  end loop;
  return v_sum % 10 = 0;
end;
$$;
revoke all on function pos_private.luhn_valid(text) from public;

-- ------------------------------------------------------------------
-- Reserve the next short reference for a Chase Quick Sale / free order.
-- This is called when the checkout modal opens. Cancelled reservations are
-- allowed to leave a gap in the numeric sequence.
-- ------------------------------------------------------------------
create or replace function public.pos_reserve_reference(p_free boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_staff jsonb := pos_private.require_staff(null);
  v_today date := (now() at time zone 'America/New_York')::date;
  v_ref int;
begin
  insert into public.pos_counters(business_date) values (v_today) on conflict (business_date) do nothing;
  if coalesce(p_free, false) then
    update public.pos_counters
       set next_free_ref = next_free_ref + 1
     where business_date = v_today
     returning next_free_ref - 1 into v_ref;
    return jsonb_build_object('ok', true, 'refCode', 'F' || v_ref, 'free', true);
  else
    update public.pos_counters
       set next_chase_ref = next_chase_ref + 1
     where business_date = v_today
     returning next_chase_ref - 1 into v_ref;
    return jsonb_build_object('ok', true, 'refCode', v_ref::text, 'free', false);
  end if;
end;
$$;

-- ------------------------------------------------------------------
-- Finalize an order after Chase approval. Atomically:
--  * inserts the immutable order snapshot
--  * applies the loyalty transaction (paid special +1 punch, or free meal completes card)
--  * enforces the one-completed-special-per-customer/date/window rule
-- Returns the refreshed bootstrap payload.
-- ------------------------------------------------------------------
create or replace function public.pos_finalize_order(p_order jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_staff jsonb := pos_private.require_staff(null);
  v_today date := (now() at time zone 'America/New_York')::date;
  v_id uuid;
  v_ref text := p_order->>'refCode';
  v_total int := coalesce((p_order->>'totalCents')::int, -1);
  v_subtotal int := coalesce((p_order->>'subtotalCents')::int, 0);
  v_discount int := coalesce((p_order->>'manualDiscountCents')::int, 0);
  v_tax int := coalesce((p_order->>'taxCents')::int, 0);
  v_tip int := coalesce((p_order->>'tipCents')::int, 0);
  v_lines jsonb := coalesce(p_order->'lines', '[]'::jsonb);
  v_cfg jsonb;
  v_loyalty_line jsonb;
  v_loyalty_count int;
  v_mode text;
  v_card public.pos_cards%rowtype;
  v_required int;
  v_window text;
  v_minutes int;
  v_txn_id uuid := gen_random_uuid();
  v_new_punch int;
  v_payload jsonb;
  v_card_number text;
begin
  if jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then
    raise exception 'Order must contain at least one line.';
  end if;
  if v_total < 0 or v_subtotal < 0 or v_discount < 0 or v_tax < 0 or v_tip < 0 then
    raise exception 'Invalid negative money value.';
  end if;
  if v_total <> v_subtotal - v_discount + v_tax + v_tip then
    raise exception 'Order total does not equal subtotal - discount + tax + tip.';
  end if;
  select doc into v_cfg from public.pos_config where id = 1;

  begin
    v_id := coalesce(nullif(p_order->>'id', '')::uuid, gen_random_uuid());
  exception when others then
    raise exception 'Order id must be a UUID.';
  end;
  if exists(select 1 from public.pos_orders where id = v_id) then
    raise exception 'This order id was already recorded.';
  end if;

  insert into public.pos_counters(business_date) values (v_today) on conflict (business_date) do nothing;

  -- Free ($0) orders get their own F-reference; paid orders use the reference the cashier showed in Chase.
  if v_total = 0 then
    update public.pos_counters set next_free_ref = next_free_ref + 1
     where business_date = v_today returning next_free_ref - 1 into v_minutes;
    v_ref := 'F' || v_minutes;
  else
    if v_ref is null or v_ref !~ '^[0-9]+$' then
      raise exception 'A numeric reserved reference code is required for a paid order.';
    end if;
    if exists(select 1 from public.pos_orders where ref_code = v_ref) then
      raise exception 'This reference code was already used.';
    end if;
  end if;

  select count(*) into v_loyalty_count
    from jsonb_array_elements(v_lines) l
   where jsonb_typeof(l->'loyalty') = 'object';
  if v_loyalty_count > 1 then
    raise exception 'Only one $7 loyalty special is allowed per order.';
  end if;

  v_payload := p_order
    || jsonb_build_object(
         'id', v_id, 'refCode', v_ref, 'createdAt', now(), 'businessDate', v_today,
         'status', 'paid', 'reconciled', false, 'chaseEntryRequired', (v_total > 0),
         'cashier', v_staff->>'displayName', 'cashierRole', v_staff->>'role'
       );
  insert into public.pos_orders(id, ref_code, business_date, created_at, status, reconciled, payload)
  values (v_id, v_ref, v_today, now(), 'paid', false, v_payload);

  if v_loyalty_count = 1 then
    select l into v_loyalty_line from jsonb_array_elements(v_lines) l
      where jsonb_typeof(l->'loyalty') = 'object' limit 1;
    v_mode := v_loyalty_line->'loyalty'->>'mode';
    v_card_number := regexp_replace(coalesce(v_loyalty_line->'loyalty'->>'cardNumber', ''), '[^0-9]', '', 'g');
    if v_mode not in ('earn', 'free') then raise exception 'Invalid loyalty mode.'; end if;

    v_minutes := extract(hour from (now() at time zone 'America/New_York'))::int * 60
               + extract(minute from (now() at time zone 'America/New_York'))::int;
    select w->>'key' into v_window
      from jsonb_array_elements(coalesce(v_cfg->'mealWindows', '[]'::jsonb)) w
     where v_minutes between (w->>'startMinute')::int and (w->>'endMinute')::int
     limit 1;
    if v_window is null then raise exception 'No $7 special is available right now.'; end if;

    v_required := coalesce((v_cfg->'settings'->'loyalty'->>'punchesRequired')::int, 10);

    select * into v_card from public.pos_cards where card_number = v_card_number for update;
    if not found then raise exception 'Loyalty card not found.'; end if;
    if v_card.status <> 'Active' then raise exception 'This loyalty card is % and cannot be used.', v_card.status; end if;

    if exists(select 1 from public.pos_loyalty_transactions
               where customer_id = v_card.customer_id and business_date = v_today
                 and meal_window = v_window and status = 'completed') then
      raise exception 'This customer already used the % special today.', v_window;
    end if;

    if v_mode = 'earn' then
      if v_card.punch_count >= v_required then
        raise exception 'A free meal is ready on this card. The next $7 special is free.';
      end if;
      update public.pos_cards set punch_count = punch_count + 1
       where card_number = v_card_number returning punch_count into v_new_punch;
      insert into public.pos_loyalty_transactions
        (id, business_date, meal_window, card_number, customer_id, type, amount_cents, status, order_id, order_ref, cashier_name)
      values
        (v_txn_id, v_today, v_window, v_card_number, v_card.customer_id, 'special',
         coalesce((v_loyalty_line->>'unitPriceCents')::int, 0), 'completed', v_id, v_ref, v_staff->>'displayName');
      update public.pos_orders
         set payload = payload || jsonb_build_object('loyalty', jsonb_build_object(
               'transactionId', v_txn_id, 'type', 'special', 'cardEnding', right(v_card_number, 4),
               'punches', v_new_punch, 'cardStatus', 'Active'))
       where id = v_id;
    else
      if v_card.punch_count < v_required then
        raise exception 'This card has no free meal yet (% of % punches).', v_card.punch_count, v_required;
      end if;
      update public.pos_cards set status = 'Completed', completed_at = now()
       where card_number = v_card_number;
      insert into public.pos_loyalty_transactions
        (id, business_date, meal_window, card_number, customer_id, type, amount_cents, status, order_id, order_ref, cashier_name)
      values
        (v_txn_id, v_today, v_window, v_card_number, v_card.customer_id, 'free', 0, 'completed', v_id, v_ref, v_staff->>'displayName');
      update public.pos_orders
         set payload = payload || jsonb_build_object('loyalty', jsonb_build_object(
               'transactionId', v_txn_id, 'type', 'free', 'cardEnding', right(v_card_number, 4),
               'punches', v_card.punch_count, 'cardStatus', 'Completed'))
       where id = v_id;
    end if;
  end if;

  return public.pos_bootstrap();
end;
$$;

-- ------------------------------------------------------------------
-- Mark one order as reconciled with Chase (or undo the tick).
-- ------------------------------------------------------------------
create or replace function public.pos_set_reconciled(p_order_id uuid, p_value boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_staff jsonb := pos_private.require_staff(array['admin', 'manager']);
  v_today date := (now() at time zone 'America/New_York')::date;
begin
  update public.pos_orders
     set reconciled = coalesce(p_value, false),
         reconciled_at = case when coalesce(p_value, false) then now() else null end,
         reconciled_by = case when coalesce(p_value, false) then (v_staff->>'id')::uuid else null end,
         payload = payload || jsonb_build_object('reconciled', coalesce(p_value, false))
   where id = p_order_id and business_date = v_today;
  if not found then raise exception 'Order not found for today.'; end if;
  return public.pos_bootstrap();
end;
$$;

-- ------------------------------------------------------------------
-- Same-day FULL refund. Chase refund is a manual step by the cashier/manager.
-- Reverses the linked loyalty transaction as per old rules.
-- ------------------------------------------------------------------
create or replace function public.pos_refund_order(p_order_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_staff jsonb := pos_private.require_staff(array['admin', 'manager']);
  v_today date := (now() at time zone 'America/New_York')::date;
  v_order public.pos_orders%rowtype;
  v_txn public.pos_loyalty_transactions%rowtype;
  v_card public.pos_cards%rowtype;
  v_reason text := btrim(regexp_replace(coalesce(p_reason, ''), '\s+', ' ', 'g'));
  v_has_txn boolean := false;
  v_new_punches int := 0;
  v_new_status text := '';
begin
  if length(v_reason) < 3 or length(v_reason) > 100 then
    raise exception 'Enter a reason of 3 to 100 characters.';
  end if;
  select * into v_order from public.pos_orders where id = p_order_id for update;
  if not found then raise exception 'Order not found.'; end if;
  if v_order.business_date <> v_today then raise exception 'Only today''s orders can be refunded here.'; end if;
  if v_order.status = 'refunded' then raise exception 'This order is already refunded.'; end if;

  select * into v_txn from public.pos_loyalty_transactions
   where order_id = p_order_id and status = 'completed' for update;
  if found then
    v_has_txn := true;
    select * into v_card from public.pos_cards where card_number = v_txn.card_number for update;
    if not found then raise exception 'The loyalty card for this order was not found.'; end if;
    if v_txn.type = 'special' then
      if v_card.status = 'Completed' then
        raise exception 'This card is Completed. Refund the free meal on this card first.';
      end if;
      if v_card.status <> 'Active' then
        raise exception 'This card is %. Its punches cannot be reversed automatically here.', v_card.status;
      end if;
      if v_card.punch_count < 1 then raise exception 'This card has no punches to remove.'; end if;
      update public.pos_cards set punch_count = punch_count - 1
       where card_number = v_card.card_number returning punch_count into v_new_punches;
      v_new_status := 'Active';
    elsif v_txn.type = 'free' then
      if v_card.status <> 'Completed' then
        raise exception 'This card is %; this free meal cannot be undone here.', v_card.status;
      end if;
      update public.pos_cards set status = 'Active', completed_at = null
       where card_number = v_card.card_number returning punch_count into v_new_punches;
      v_new_status := 'Active';
    end if;
    update public.pos_loyalty_transactions
       set status = 'voided', void_reason = v_reason,
           voided_by_name = v_staff->>'displayName', voided_at = now()
     where id = v_txn.id;
  end if;

  update public.pos_orders
     set status = 'refunded', reconciled = false, reconciled_at = null, reconciled_by = null,
         payload = payload || jsonb_build_object(
           'status', 'refunded', 'refundedAt', now(),
           'refundedBy', v_staff->>'displayName', 'refundReason', v_reason,
           'reconciled', false
         )
   where id = p_order_id;

  if v_has_txn then
    update public.pos_orders
       set payload = jsonb_set(payload, '{loyalty,reversed}', 'true'::jsonb, true)
                   || jsonb_build_object('loyalty', (payload->'loyalty') || jsonb_build_object(
                        'reversed', true, 'punches', v_new_punches, 'cardStatus', v_new_status))
     where id = p_order_id;
  end if;

  return public.pos_bootstrap();
end;
$$;

-- ------------------------------------------------------------------
-- Register an Unissued stock card to a new customer.
-- Returns ok:false for user-correctable errors (invalid, duplicate) and
-- the refreshed bootstrap payload on success.
-- ------------------------------------------------------------------
create or replace function public.pos_register_card(p_card_number text, p_last_name text, p_phone_last4 text, p_confirm_duplicate boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_staff jsonb := pos_private.require_staff(null);
  v_num text := regexp_replace(coalesce(p_card_number, ''), '[^0-9]', '', 'g');
  v_name text := btrim(regexp_replace(coalesce(p_last_name, ''), '\s+', ' ', 'g'));
  v_phone text := btrim(coalesce(p_phone_last4, ''));
  v_card public.pos_cards%rowtype;
  v_active_card text;
  v_dup_customer text;
  v_next int;
  v_id text;
begin
  if length(v_num) <> 14 or not pos_private.luhn_valid(v_num) then
    return jsonb_build_object('ok', false, 'error', 'Invalid card number. Scan the card again.');
  end if;
  if length(v_name) < 1 or length(v_name) > 40 or v_name !~ '^[[:alpha:]]' or v_name ~ '[0-9]' then
    return jsonb_build_object('ok', false, 'error', 'Enter a valid last name (letters only, up to 40 characters).');
  end if;
  if v_phone !~ '^[0-9]{4}$' then
    return jsonb_build_object('ok', false, 'error', 'Enter exactly 4 digits for the phone number.');
  end if;
  select * into v_card from public.pos_cards where card_number = v_num for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found', 'error', 'This card number is not in the system.'); end if;
  if v_card.status <> 'Unissued' then
    return jsonb_build_object('ok', false, 'code', 'not_unissued', 'error',
      case when v_card.status = 'Active' then 'This card is already registered to a customer.' else 'This card is ' || v_card.status || ' and cannot be registered.' end);
  end if;

  select c.id into v_dup_customer from public.pos_customers c
   where lower(c.last_name) = lower(v_name) and c.phone_last4 = v_phone limit 1;
  if v_dup_customer is not null then
    select c.card_number into v_active_card from public.pos_cards c
     where c.customer_id = v_dup_customer and c.status = 'Active' limit 1;
    if v_active_card is not null and not coalesce(p_confirm_duplicate, false) then
      return jsonb_build_object('ok', false, 'code', 'duplicate', 'canOverride', true,
        'error', 'This person already has an Active card (ending ' || right(v_active_card, 4) || ').');
    end if;
  end if;

  perform pg_advisory_xact_lock(hashtext('saunz-pos-customer-id'));
  select coalesce(max(substring(id from 2)::int), 0) + 1 into v_next from public.pos_customers where id ~ '^C[0-9]+$';
  v_id := 'C' || lpad(v_next::text, 6, '0');
  insert into public.pos_customers(id, last_name, phone_last4, created_at, created_by)
  values (v_id, v_name, v_phone, now(), v_staff->>'displayName');

  update public.pos_cards
     set customer_id = v_id, status = 'Active', punch_count = 0, issued_at = now(),
         issued_by = v_staff->>'displayName', completed_at = null,
         replaced_from_card_number = null, replaced_by_card_number = null
   where card_number = v_num;

  return public.pos_bootstrap()
      || jsonb_build_object('customer', jsonb_build_object('id', v_id, 'lastName', v_name, 'phoneLast4', v_phone),
                             'card', jsonb_build_object('number', v_num, 'status', 'Active', 'punches', 0),
                             'duplicateOverride', (v_active_card is not null));
end;
$$;

-- ------------------------------------------------------------------
-- Lost card replacement: old Active -> Lost; new Unissued -> Active with
-- the same customer and exactly the same punch count. Admin/Manager only.
-- ------------------------------------------------------------------
create or replace function public.pos_replace_card(p_old_card_number text, p_new_card_number text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_staff jsonb := pos_private.require_staff(array['admin', 'manager']);
  v_old text := regexp_replace(coalesce(p_old_card_number, ''), '[^0-9]', '', 'g');
  v_new text := regexp_replace(coalesce(p_new_card_number, ''), '[^0-9]', '', 'g');
  v_old_card public.pos_cards%rowtype;
  v_new_card public.pos_cards%rowtype;
begin
  if length(v_old) <> 14 or not pos_private.luhn_valid(v_old) then return jsonb_build_object('ok', false, 'error', 'Invalid number for the lost card.'); end if;
  if length(v_new) <> 14 or not pos_private.luhn_valid(v_new) then return jsonb_build_object('ok', false, 'error', 'Invalid number for the replacement card. Scan it again or check the digits.'); end if;
  if v_old = v_new then return jsonb_build_object('ok', false, 'error', 'The replacement must be a different card.'); end if;

  select * into v_old_card from public.pos_cards where card_number = v_old for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found', 'error', 'The lost card was not found.'); end if;
  if v_old_card.status <> 'Active' then return jsonb_build_object('ok', false, 'code', 'not_active', 'error', 'Only an Active card can be replaced (this card is ' || v_old_card.status || ').'); end if;

  select * into v_new_card from public.pos_cards where card_number = v_new for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'new_not_found', 'error', 'The replacement card number is not in the system.'); end if;
  if v_new_card.status <> 'Unissued' then return jsonb_build_object('ok', false, 'code', 'new_not_unissued', 'error', 'The replacement card is ' || v_new_card.status || '. Take a new Unissued card from the stock.'); end if;

  update public.pos_cards
     set customer_id = v_old_card.customer_id, status = 'Active', punch_count = v_old_card.punch_count,
         issued_at = now(), issued_by = v_staff->>'displayName', completed_at = null,
         replaced_from_card_number = v_old, replaced_by_card_number = null
   where card_number = v_new;
  update public.pos_cards
     set status = 'Lost', replaced_by_card_number = v_new
   where card_number = v_old;

  return public.pos_bootstrap()
      || jsonb_build_object('oldCardEnding', right(v_old, 4),
                             'newCard', jsonb_build_object('number', v_new, 'punches', v_old_card.punch_count, 'status', 'Active'));
end;
$$;

-- ------------------------------------------------------------------
-- Grants: only authenticated staff can call operational RPCs.
-- ------------------------------------------------------------------
revoke all on function public.pos_reserve_reference(boolean) from public;
revoke all on function public.pos_finalize_order(jsonb) from public;
revoke all on function public.pos_set_reconciled(uuid, boolean) from public;
revoke all on function public.pos_refund_order(uuid, text) from public;
revoke all on function public.pos_register_card(text, text, text, boolean) from public;
revoke all on function public.pos_replace_card(text, text) from public;

grant execute on function public.pos_reserve_reference(boolean) to authenticated;
grant execute on function public.pos_finalize_order(jsonb) to authenticated;
grant execute on function public.pos_set_reconciled(uuid, boolean) to authenticated;
grant execute on function public.pos_refund_order(uuid, text) to authenticated;
grant execute on function public.pos_register_card(text, text, text, boolean) to authenticated;
grant execute on function public.pos_replace_card(text, text) to authenticated;
