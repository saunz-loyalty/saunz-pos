-- SAUNz POS — Step 4: Admin stock card batch generation (same rules as old Stock.gs).
-- 14-digit cards: 4000 + 9 random digits + Luhn check digit.
-- 1..500 cards per batch; unique label; cards stored Unissued and tagged in notes = 'batch:<label>'.
-- Run AFTER 003_operations.sql in Supabase SQL Editor.

create or replace function public.pos_generate_card_batch(p_label text, p_count integer)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_staff jsonb := pos_private.require_staff(array['admin']);
  v_label text := btrim(coalesce(p_label, ''));
  v_count int := coalesce(p_count, 0);
  v_tag text;
  v_numbers jsonb := '[]'::jsonb;
  v_payload text;
  v_num text;
  v_check int;
  v_tries int;
  v_i int;
  v_d int;
begin
  if v_label !~ '^[A-Za-z0-9_-]{2,20}$' then
    raise exception 'The batch name must be 2 to 20 letters, numbers, - or _ (no spaces).' using errcode = '22023';
  end if;
  if v_count < 1 or v_count > 500 then
    raise exception 'Choose a number of cards from 1 to 500.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('saunz-pos-card-batch'));
  v_tag := 'batch:' || v_label;
  if exists(select 1 from public.pos_cards where notes = v_tag) then
    raise exception 'A batch with this name already exists. Choose another name.' using errcode = '23505';
  end if;

  for v_i in 1..v_count loop
    v_tries := 0;
    loop
      v_tries := v_tries + 1;
      if v_tries > 100 then
        raise exception 'Could not generate a unique card number. Try again.' using errcode = 'P0001';
      end if;
      v_payload := '4000' || lpad((floor(random() * 1000000000))::bigint::text, 9, '0');
      v_check := null;
      for v_d in 0..9 loop
        if pos_private.luhn_valid(v_payload || v_d::text) then
          v_check := v_d;
          exit;
        end if;
      end loop;
      if v_check is null then
        raise exception 'Could not generate a Luhn check digit.' using errcode = 'P0001';
      end if;
      v_num := v_payload || v_check::text;
      exit when not exists(select 1 from public.pos_cards where card_number = v_num);
    end loop;

    insert into public.pos_cards(card_number, customer_id, status, punch_count, issued_by, notes)
    values (v_num, null, 'Unissued', 0, '', v_tag);

    v_numbers := v_numbers || jsonb_build_array(jsonb_build_object(
      'number', v_num,
      'formatted', substr(v_num, 1, 4) || ' ' || substr(v_num, 5, 4) || ' ' || substr(v_num, 9, 4) || ' ' || substr(v_num, 13, 2),
      'status', 'Unissued'
    ));
  end loop;

  return public.pos_bootstrap() || jsonb_build_object('batch', jsonb_build_object(
    'label', v_label, 'count', v_count, 'numbers', v_numbers
  ));
end;
$$;

revoke all on function public.pos_generate_card_batch(text, integer) from public;
grant execute on function public.pos_generate_card_batch(text, integer) to authenticated;
