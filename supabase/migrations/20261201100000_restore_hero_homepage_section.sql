-- The "hero" row of homepage_sections had been deleted, so the Hero card
-- (with the slide editor) was missing from Admin → Settings → Homepage.
-- Put it back first in the list, matching hero_settings.enabled.
INSERT INTO public.homepage_sections (id, enabled, content, sort_order)
SELECT 'hero', COALESCE((SELECT enabled FROM public.hero_settings WHERE id = 'default'), true), '{}'::jsonb, -1
ON CONFLICT (id) DO NOTHING;
