-- Photo cleanup: look everywhere before deleting, and actually run.

create or replace function public._r2_ref_tables()
returns text[] language sql stable set search_path to 'public' as $$
  -- Every public table a photo can be shown from. Read from the catalog, so a
  -- new table is included by itself. Left out: logs, queues and order/visitor
  -- history, which do not keep a photo alive.
  select array_agg(c.relname::text)
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r'
     and c.relname not in ('r2_deletion_queue', 'r2_orphan_sweep_runs', 'media_audit_log', 'order_audit_log',
       'orders', 'incomplete_orders', 'inventory_transactions', 'admin_notifications', 'capi_event_logs',
       'capi_test_results', 'analytics_events', 'attribution_touchpoints', 'sessions', 'visitors',
       'ecomdrive_logs', 'bdcourier_verifications', 'worker_secrets', 'service_credentials',
       'storefront_version', 'contact_submissions', 'newsletter_subscribers', 'customers', 'product_reminders')
$$;

create or replace function public.r2_refs_in_use(_refs text[])
returns text[]
language plpgsql stable security definer set search_path to 'public' as $function$
declare
  t text;
  found_refs text[];
  used text[] := array[]::text[];
begin
  if coalesce(array_length(_refs, 1), 0) = 0 then return used; end if;
  -- No error handling on purpose: if a table cannot be read, the caller must
  -- stop rather than treat its photos as unused.
  foreach t in array _r2_ref_tables() loop
    execute format(
      'select coalesce(array_agg(distinct r), array[]::text[]) from unnest($1) r
        where exists (select 1 from public.%I x where position(r in row_to_json(x.*)::text) > 0)', t)
      into found_refs using _refs;
    used := used || found_refs;
  end loop;
  return (select coalesce(array_agg(distinct x), array[]::text[]) from unnest(used) x);
end
$function$;

create or replace function public.r2_ref_in_use(_ref text)
returns boolean
language sql stable security definer set search_path to 'public' as $$
  select case when coalesce(_ref, '') = '' then false
              else cardinality(public.r2_refs_in_use(array[_ref])) > 0 end
$$;
revoke all on function public._r2_ref_tables() from public, anon, authenticated;

-- The queue had never been processed. What was already in it waits for the
-- owner's OK (attempts >= 8 is never claimed).
update public.r2_deletion_queue
   set attempts = 99, last_error = 'On hold: queued before cleanup was switched on, waiting for the owner''s OK'
 where processed_at is null;

create extension if not exists pg_net;
create extension if not exists pg_cron;

insert into public.worker_secrets (name, secret, description)
select 'worker_cron_secret', encode(extensions.gen_random_bytes(32), 'hex'), 'Scheduled jobs (pg_cron)'
 where not exists (select 1 from public.worker_secrets where name = 'worker_cron_secret');

create or replace function public.run_r2_cleanup()
returns void
language plpgsql security definer set search_path to 'public' as $function$
begin
  if not exists (select 1 from r2_deletion_queue where processed_at is null and attempts < 8) then return; end if;
  perform net.http_post(
    url := 'https://pyzjuxdznayzenxjpiea.supabase.co/functions/v1/r2-cleanup-worker',
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-Worker-Secret',
      (select secret from worker_secrets where name = 'worker_cron_secret' limit 1)),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000);
end
$function$;
revoke all on function public.run_r2_cleanup() from public, anon, authenticated;

-- Replaced by the schedule (it also ran before the 2-minute wait was over).
drop trigger if exists trg_r2_queue_kick on public.r2_deletion_queue;
drop function if exists public.tg_r2_queue_kick();

select cron.schedule('r2-cleanup', '*/10 * * * *', 'select public.run_r2_cleanup()');
