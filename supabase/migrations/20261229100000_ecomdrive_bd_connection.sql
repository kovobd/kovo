-- EcomDrive (ecomdrivebd.com) connection.
-- The old default address, app.ecomdrive.com, does not exist, and the live
-- table never received the api_key column the ecomdrive-proxy function reads.
-- The key stays in this admin-only table; delivery_partners holds only on/off state.
alter table public.ecomdrive_settings add column if not exists api_key text not null default '';
alter table public.ecomdrive_settings
  alter column api_base_url set default 'https://app.ecomdrivebd.com/api/external';
update public.ecomdrive_settings
  set api_base_url = 'https://app.ecomdrivebd.com/api/external'
  where api_base_url = 'https://app.ecomdrive.com/api/external';
notify pgrst, 'reload schema';
