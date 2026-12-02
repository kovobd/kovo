-- Orders: the database works out every amount and does all the follow-up work
-- (stock, coupon use, customer record) in the same transaction as the order.
--
--  1. Shop orders: prices, gifts, discount, coupon and delivery charge are
--     recomputed here; an order that pays less than that is refused, and so
--     is one for more than is in stock.
--  2. Stock follows the order. inventory_transactions records what each order
--     really took, so cancelling returns exactly that and reopening takes it
--     again. Works the same for the shop, POS and every admin screen.
--  3. The separate stock/coupon/customer functions the browser used to call
--     one by one are gone.

-- ── Helpers ────────────────────────────────────────────────────────────────
create or replace function public._safe_uuid(_v text)
returns uuid language sql immutable set search_path to 'public' as $$
  select case when _v ~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' then _v::uuid end
$$;

-- What an order's items need from stock, one row per product/variant.
create or replace function public._order_lines(_items jsonb)
returns table (pid uuid, vid uuid, qty integer)
language sql stable set search_path to 'public' as $$
  select coalesce(_safe_uuid(i->>'product_id'), _safe_uuid(i->>'id')),
         _safe_uuid(i->>'variant_id'),
         sum(case when i->>'quantity' ~ '^\d{1,6}$' then (i->>'quantity')::integer
                  when i->>'quantity' is null then 1 else 0 end)::integer
    from jsonb_array_elements(case when jsonb_typeof(_items) = 'array' then _items else '[]'::jsonb end) i
   where coalesce(_safe_uuid(i->>'product_id'), _safe_uuid(i->>'id')) is not null
   group by 1, 2
$$;

-- Makes stock match the order: takes what it needs and has not taken yet,
-- returns what it took and no longer needs. _strict: refuse when there is not
-- enough (shop orders); otherwise take what there is (admin/staff orders).
create or replace function public._order_sync_stock(_order_id uuid, _items jsonb, _active boolean, _strict boolean)
returns void
language plpgsql security definer set search_path to 'public' as $function$
declare
  r record;
  have integer;
  pname text;
  move integer;
  zero constant uuid := '00000000-0000-0000-0000-000000000000';
begin
  for r in
    select coalesce(w.pid, t.pid) as pid,
           nullif(coalesce(w.k, t.k), zero) as vid,
           coalesce(w.qty, 0) - coalesce(t.taken, 0) as delta
      from (select l.pid, coalesce(l.vid, zero) as k, l.qty from _order_lines(_items) l where _active) w
      full join (
        select product_id as pid, coalesce(variant_id, zero) as k, (-sum(quantity_delta))::integer as taken
          from inventory_transactions
         where order_id = _order_id and product_id is not null
         group by 1, 2
      ) t on t.pid = w.pid and t.k = w.k
     order by 1, 2
  loop
    if r.delta = 0 then continue; end if;
    if r.vid is not null then
      select coalesce(v.stock, 0), p.name into have, pname
        from product_variants v join products p on p.id = v.product_id
       where v.id = r.vid and v.product_id = r.pid for update of v;
    else
      select coalesce(stock, 0), name into have, pname from products where id = r.pid for update;
    end if;
    if not found then
      if _strict then
        raise exception 'A product in your cart is no longer available' using errcode = 'check_violation';
      end if;
      continue;
    end if;
    move := r.delta;
    if move > 0 then
      if have < move and _strict then
        raise exception '%', case when have <= 0 then format('"%s" is out of stock', pname)
                                  else format('Only %s of "%s" left in stock', have, pname) end
          using errcode = 'check_violation';
      end if;
      move := least(move, greatest(have, 0));
      if move = 0 then continue; end if;
    end if;
    insert into inventory_transactions (order_id, product_id, variant_id, quantity_delta, reason)
    values (_order_id, r.pid, r.vid, -move, 'order_sync');
    if r.vid is not null then
      update product_variants set stock = coalesce(stock, 0) - move where id = r.vid;
    else
      update products set stock = coalesce(stock, 0) - move where id = r.pid;
    end if;
  end loop;
end
$function$;
revoke all on function public._order_sync_stock(uuid, jsonb, boolean, boolean) from public, anon, authenticated;
revoke all on function public._order_lines(jsonb) from public, anon, authenticated;

-- ── 1. Checks on orders placed from the shop ──────────────────────────────
-- Mirrors src/lib/productOffers.ts, src/lib/offers.ts and src/lib/checkoutTotals.ts.
create or replace function public.orders_check_storefront_order()
returns trigger
language plpgsql security definer set search_path to 'public' as $function$
declare
  it jsonb;
  pid uuid;
  vid uuid;
  qty integer;
  price numeric;
  lines numeric := 0;
  base numeric;
  lowest numeric;
  p record;
  o record;
  c public.coupons%rowtype;
  m_qty integer;
  m_total numeric;
  offer_discount numeric := 0;
  coupon_discount numeric := 0;
  after_offers numeric;
  free_shipping boolean := false;
  gifts jsonb := '{}'::jsonb;   -- product id -> free items earned
  claimed jsonb := '{}'::jsonb; -- product id -> free items in the order
  gift_pid uuid;
  k text;
  ship numeric;
begin
  -- Stock, coupon and customer are applied by trg_orders_zz_apply.
  new.finalized_at := now();

  -- Admin/staff orders (POS, order editor, recovery) are entered by hand.
  if auth.uid() is not null and public.is_admin_or_staff(auth.uid()) then
    return new;
  end if;

  -- A new shop order always starts unpaid, unshipped and unprocessed.
  new.order_status := 'pending';
  new.payment_status := 'pending';
  new.paid_at := null;
  new.restocked_at := null;
  new.deleted_at := null;
  new.is_pos := false;
  new.tracking_number := null;
  new.delivery_partner := null;
  new.steadfast_consignment_id := null;
  new.ecomdrive_status := 'not_pushed';
  new.created_at := now();
  if coalesce(new.payment_method, '') = '' then new.payment_method := 'cod'; end if;

  for it in select * from jsonb_array_elements(new.items) loop
    pid := _safe_uuid(it->>'product_id');
    vid := _safe_uuid(it->>'variant_id');
    begin
      qty := (it->>'quantity')::integer;
      price := (it->>'price')::numeric;
    exception when others then
      raise exception 'Invalid order item' using errcode = 'check_violation';
    end;
    if qty is null or qty < 1 or qty > 100 then
      raise exception 'Invalid quantity' using errcode = 'check_violation';
    end if;
    -- Written so that NaN (which compares above every number) is refused too.
    if price is null or not (price >= 0 and price < 100000000) or pid is null
       or (it->>'variant_id' <> '' and vid is null) then
      raise exception 'Invalid order item' using errcode = 'check_violation';
    end if;

    select pr.id, pr.price, pr.sale_price, pr.category_id, pr.brand_id, pr.option_groups into p
      from public.products pr where pr.id = pid and pr.status = 'active';
    if not found then
      raise exception 'A product in your cart is no longer available' using errcode = 'check_violation';
    end if;

    if vid is not null then
      select case when v.sale_price > 0 and v.sale_price < v.price then v.sale_price else v.price end into base
        from public.product_variants v where v.id = vid and v.product_id = pid and v.active;
      if not found then
        raise exception 'A product in your cart is no longer available' using errcode = 'check_violation';
      end if;
    else
      if exists (select 1 from public.product_variants v where v.product_id = pid and v.active) then
        raise exception 'Please choose an option for each product in your cart' using errcode = 'check_violation';
      end if;
      base := case when p.sale_price > 0 and p.sale_price < p.price then p.sale_price else p.price end;
      -- Older products keep prices inside option_groups.
      select least(base, min(x::text::numeric)) into base
        from jsonb_path_query(coalesce(p.option_groups, '[]'::jsonb), 'strict $.**.price') x
       where jsonb_typeof(x) = 'number' and x::text::numeric > 0;
    end if;

    if coalesce(it->>'is_free_gift', '') = 'true' then
      if price <> 0 then
        raise exception 'Invalid order item' using errcode = 'check_violation';
      end if;
      claimed := jsonb_set(claimed, array[pid::text], to_jsonb(coalesce((claimed->>pid::text)::integer, 0) + qty));
      continue;
    end if;

    -- Best storewide/category/brand/product offer running now.
    select least(base, min(greatest(0, round(case when f.discount_type = 'percentage'
               then base * (1 - f.discount_value / 100) else base - f.discount_value end)))) into lowest
      from public.offers f
     where f.enabled
       and (f.start_date is null or f.start_date <= now())
       and (f.end_date is null or f.end_date > now())
       and (f.apply_to = 'entire_store'
            or (f.apply_to = 'specific_products' and pid::text = any (f.target_ids::text[]))
            or (f.apply_to = 'specific_category' and p.category_id::text = any (f.target_ids::text[]))
            or (f.apply_to = 'specific_brand' and p.brand_id::text = any (f.target_ids::text[])));
    if price < lowest - 0.5 then
      raise exception 'PRICE_CHANGED: Prices in your cart have changed. Please check the new total and try again.' using errcode = 'check_violation';
    end if;
    lines := lines + price * qty;
  end loop;

  if lines <= 0 then
    raise exception 'Your cart is empty' using errcode = 'check_violation';
  end if;

  -- Product offers (buy X get Y, % off, spend X save Y, free delivery).
  for o in select * from public.product_offers where enabled order by sort_order loop
    select coalesce(sum((i->>'quantity')::integer), 0), coalesce(sum((i->>'quantity')::integer * (i->>'price')::numeric), 0)
      into m_qty, m_total
      from jsonb_array_elements(new.items) i
     where coalesce(i->>'is_free_gift', '') <> 'true'
       and _safe_uuid(i->>'product_id') = o.product_id
       and (cardinality(o.target_variant_ids) = 0 or (i->>'variant_id') = any (o.target_variant_ids::text[]));

    if o.offer_type in ('buy_x_get_y', 'buy_x_get_y_same', 'buy_x_get_y_diff', 'buy_x_get_y_free_delivery') then
      if o.buy_quantity > 0 and o.get_quantity > 0 and m_qty >= o.buy_quantity then
        gift_pid := case when o.offer_type in ('buy_x_get_y_same', 'buy_x_get_y_free_delivery') then o.product_id
                         else coalesce(o.free_product_id, o.product_id) end;
        gifts := jsonb_set(gifts, array[gift_pid::text],
          to_jsonb(coalesce((gifts->>gift_pid::text)::integer, 0) + (m_qty / o.buy_quantity) * o.get_quantity));
        if o.offer_type = 'buy_x_get_y_free_delivery' then free_shipping := true; end if;
      end if;
    elsif o.offer_type in ('buy_x_get_discount', 'buy_x_get_off') then
      if o.buy_quantity > 0 and o.discount_value > 0 and m_qty >= o.buy_quantity then
        offer_discount := offer_discount + (m_qty / o.buy_quantity) * o.discount_value;
      end if;
    elsif o.offer_type = 'flat_percent' then
      if o.discount_value > 0 and m_qty > 0 and m_qty >= coalesce(o.buy_quantity, 0) then
        offer_discount := offer_discount + round(m_total * o.discount_value / 100);
      end if;
    elsif o.offer_type = 'min_cart_discount' then
      if o.min_cart_total > 0 and o.discount_value > 0 and lines >= o.min_cart_total then
        offer_discount := offer_discount + o.discount_value;
      end if;
    elsif o.offer_type in ('free_shipping', 'free_delivery') then
      if lines >= coalesce(o.min_cart_total, 0) then free_shipping := true; end if;
    end if;
  end loop;

  for k in select jsonb_object_keys(claimed) loop
    if (claimed->>k)::integer > coalesce((gifts->>k)::integer, 0) then
      raise exception 'A free item in your cart is not part of a current offer. Please refresh the page.' using errcode = 'check_violation';
    end if;
  end loop;

  offer_discount := least(offer_discount, lines);
  after_offers := lines - offer_discount;

  -- Coupon: checked again here, with its row locked so its last use cannot be
  -- taken by two orders at once.
  if coalesce(trim(new.coupon_code), '') <> '' then
    select * into c from public.coupons where upper(code) = upper(trim(new.coupon_code)) limit 1 for update;
    if not found or not c.enabled
       or c.start_date > now() or c.expires_at < now() or c.end_date < now()
       or c.used_count >= c.max_uses
       or after_offers < coalesce(nullif(c.min_order_amount, 0), c.min_cart_total, 0) then
      raise exception 'This coupon can no longer be used. Please remove it and try again.' using errcode = 'check_violation';
    end if;
    coupon_discount := case when c.discount_type = 'percentage' then round(after_offers * c.discount_value / 100)
                            else c.discount_value end;
    coupon_discount := least(coupon_discount, after_offers);
    new.coupon_code := c.code;
  else
    new.coupon_code := null;
  end if;

  -- Delivery charge of the chosen zone.
  select min(case when free_shipping
                    or (coalesce(z.free_delivery_minimum, z.free_shipping_threshold, 0) > 0
                        and lines >= coalesce(z.free_delivery_minimum, z.free_shipping_threshold))
                  then 0 else coalesce(z.delivery_charge, z.shipping_cost, 0) end)
    into ship
    from public.delivery_zones z
   where z.enabled and coalesce(nullif(z.zone_name, ''), z.name) = new.shipping_address->>'delivery_zone';
  if ship is null then
    raise exception 'Please select a delivery zone' using errcode = 'check_violation';
  end if;

  if new.discount_amount is null or new.shipping_cost is null or new.subtotal is null or new.total is null
     or not (new.discount_amount between 0 and offer_discount + coupon_discount + 1)
     or not (new.shipping_cost between ship - 1 and ship + 1)
     or not (abs(new.subtotal - lines) <= 1)
     or not (abs(new.total - greatest(0, lines - new.discount_amount + new.shipping_cost)) <= 1) then
    raise exception 'PRICE_CHANGED: The order total has changed. Please check the new total and try again.' using errcode = 'check_violation';
  end if;
  return new;
end
$function$;

-- ── 2. Follow-up work, in the same transaction as the order ───────────────
create or replace function public._upsert_customer_from_order(
  _name text, _email text, _phone text, _order_total numeric, _address text, _city text)
returns void
language plpgsql security definer set search_path to 'public' as $function$
declare
  existing_id uuid;
  e text := nullif(nullif(trim(coalesce(_email, '')), ''), 'pos@store.local');
  ph text := nullif(trim(coalesce(_phone, '')), '');
begin
  -- A walk-in with no phone and no email is nobody in particular.
  if e is null and ph is null then return; end if;
  select id into existing_id from public.customers
   where (ph is not null and phone = ph) or (e is not null and email = e)
   order by (ph is not null and phone = ph) desc
   limit 1;
  if existing_id is null then
    insert into public.customers (name, email, phone, address, city, total_orders, total_spent)
    values (coalesce(nullif(_name, ''), 'Customer'), e, coalesce(ph, ''), _address, _city, 1, coalesce(_order_total, 0));
  else
    update public.customers set
      name = coalesce(nullif(_name, ''), name),
      email = coalesce(e, email),
      phone = coalesce(nullif(phone, ''), ph, ''),
      address = coalesce(nullif(_address, ''), address),
      city = coalesce(nullif(_city, ''), city),
      total_orders = total_orders + 1,
      total_spent = total_spent + coalesce(_order_total, 0),
      updated_at = now()
    where id = existing_id;
  end if;
end
$function$;

create or replace function public.orders_apply()
returns trigger
language plpgsql security definer set search_path to 'public' as $function$
declare
  staff boolean := auth.uid() is not null and public.is_admin_or_staff(auth.uid());
  ship jsonb := coalesce(new.shipping_address, '{}'::jsonb);
begin
  if tg_op = 'INSERT' then
    perform _order_sync_stock(new.id, new.items, new.order_status <> 'cancelled', not staff);
    if coalesce(new.coupon_code, '') <> '' then
      update public.coupons set used_count = used_count + 1 where upper(code) = upper(new.coupon_code);
    end if;
    perform _upsert_customer_from_order(
      new.customer_name, new.customer_email, new.customer_phone, new.total,
      coalesce(nullif(ship->>'line1', ''), nullif(new.customer_address, '')),
      coalesce(nullif(ship->>'city', ''), nullif(ship->>'district', ''), nullif(new.customer_city, '')));
    return null;
  end if;

  if new.items is distinct from old.items or new.order_status is distinct from old.order_status then
    perform _order_sync_stock(new.id, new.items, new.order_status <> 'cancelled', false);
  end if;

  -- "Buy again" reminders follow the order too.
  if new.order_status = 'cancelled' and old.order_status <> 'cancelled' then
    update public.product_reminders
       set status = 'superseded', resolved_at = now(),
           notes_timeline = coalesce(notes_timeline, '[]'::jsonb)
             || jsonb_build_array(jsonb_build_object('at', now(), 'action', 'Order cancelled', 'status', 'superseded'))
     where order_id = new.id and status in ('pending', 'called', 'follow_up', 'no_response', 'interested');
  elsif old.order_status = 'cancelled' and new.order_status <> 'cancelled' then
    update public.product_reminders
       set status = 'pending', resolved_at = null,
           notes_timeline = notes_timeline
             || jsonb_build_array(jsonb_build_object('at', now(), 'action', 'Order reopened', 'status', 'pending'))
     where order_id = new.id and status = 'superseded' and notes_timeline->-1->>'action' = 'Order cancelled';
  end if;
  return null;
end
$function$;

-- "zz": after the reminders trigger, which counts earlier orders only.
drop trigger if exists trg_orders_zz_apply on public.orders;
create trigger trg_orders_zz_apply
  after insert or update of items, order_status on public.orders
  for each row execute function public.orders_apply();

-- Status changes: the audit entry and the restocked time only (stock: above).
create or replace function public.orders_status_transition()
returns trigger
language plpgsql security definer set search_path to 'public' as $function$
begin
  if new.order_status is distinct from old.order_status then
    insert into public.order_audit_log (order_id, admin_id, action, previous_value, new_value)
    values (new.id, auth.uid(), 'order_status_changed',
            jsonb_build_object('order_status', old.order_status),
            jsonb_build_object('order_status', new.order_status));
    if new.order_status = 'cancelled' then new.restocked_at := now();
    elsif old.order_status = 'cancelled' then new.restocked_at := null;
    end if;
  end if;
  return new;
end
$function$;

-- Undo a POS sale: everything, or nothing.
create or replace function public.undo_pos_sale(_order_id uuid)
returns void
language plpgsql security definer set search_path to 'public' as $function$
declare
  o public.orders%rowtype;
  e text;
begin
  if not public.is_admin_or_staff(auth.uid()) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  select * into o from public.orders where id = _order_id and is_pos for update;
  if not found then raise exception 'POS sale not found'; end if;
  perform _order_sync_stock(o.id, o.items, false, false);
  if coalesce(o.coupon_code, '') <> '' then
    update public.coupons set used_count = greatest(0, used_count - 1) where upper(code) = upper(o.coupon_code);
  end if;
  e := nullif(nullif(trim(coalesce(o.customer_email, '')), ''), 'pos@store.local');
  if e is not null or coalesce(o.customer_phone, '') <> '' then
    update public.customers
       set total_orders = greatest(0, total_orders - 1),
           total_spent = greatest(0, total_spent - coalesce(o.total, 0)),
           updated_at = now()
     where id = (select id from public.customers
                  where (o.customer_phone <> '' and phone = o.customer_phone) or (e is not null and email = e)
                  order by (o.customer_phone <> '' and phone = o.customer_phone) desc limit 1);
  end if;
  delete from public.orders where id = o.id;
end
$function$;
revoke all on function public.undo_pos_sale(uuid) from public, anon;
grant execute on function public.undo_pos_sale(uuid) to authenticated;

-- Staff may create orders without a phone number (walk-in sales).
drop policy if exists staff_insert on public.orders;
create policy staff_insert on public.orders for insert to authenticated
  with check (public.is_admin_or_staff((select auth.uid())));

-- ── 3. No longer used ─────────────────────────────────────────────────────
drop function if exists public.finalize_storefront_order(uuid);
drop function if exists public.decrement_product_stock(uuid, integer);
drop function if exists public.decrement_variant_stock(uuid, integer);
drop function if exists public.increment_product_stock(uuid, integer);
drop function if exists public.increment_variant_stock(uuid, integer);
drop function if exists public.increment_coupon_usage(text);
drop function if exists public.decrement_coupon_usage(text);
drop function if exists public.reverse_customer_order(text, numeric);
drop function if exists public.upsert_checkout_customer(text, text, text, numeric, text, text);

-- Product reviews are written in the admin only; nothing in the shop posts them.
drop policy if exists pub_insert on public.reviews;
