-- Nightly owner WhatsApp reports (additive, safe to re-run)
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS owner_report_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS owner_report_phones text[] NOT NULL DEFAULT ARRAY[]::text[];
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS owner_report_time text NOT NULL DEFAULT '22:00';
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS owner_report_types text[] NOT NULL DEFAULT ARRAY['POSITIVE','NEGATIVE','ESCALATION','OVERVIEW']::text[];
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS owner_report_last_sent_on text;
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS owner_report_last_status text;
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS owner_report_messages_sent integer NOT NULL DEFAULT 0;
