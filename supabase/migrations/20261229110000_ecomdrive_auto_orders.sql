-- EcomDrive: this account's API address, and a job that sends new orders and
-- refreshes order status every 5 minutes. It does nothing until EcomDrive is
-- connected and switched on in Settings > Courier API.
alter table public.ecomdrive_settings
  alter column api_base_url set default 'https://grow.ecomdrivebd.com/api/external';
update public.ecomdrive_settings
  set api_base_url = 'https://grow.ecomdrivebd.com/api/external'
  where api_base_url = 'https://app.ecomdrivebd.com/api/external';

create or replace function public.run_ecomdrive_jobs()
returns void
language plpgsql security definer set search_path to 'public' as $function$
begin
  if not exists (select 1 from delivery_partners
                  where slug = 'ecomdrive' and enabled and config->>'connected' = 'true') then return; end if;
  if not exists (select 1 from orders
                  where created_at > now() - interval '60 days'
                    and order_status::text not in ('delivered', 'cancelled', 'returned')) then return; end if;
  perform net.http_post(
    url := 'https://pyzjuxdznayzenxjpiea.supabase.co/functions/v1/ecomdrive-proxy',
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-Worker-Secret',
      (select secret from worker_secrets where name = 'worker_cron_secret' limit 1)),
    body := '{"action":"run_scheduled"}'::jsonb,
    timeout_milliseconds := 60000);
end
$function$;
revoke all on function public.run_ecomdrive_jobs() from public, anon, authenticated;

select cron.schedule('ecomdrive-orders', '*/5 * * * *', 'select public.run_ecomdrive_jobs()');
