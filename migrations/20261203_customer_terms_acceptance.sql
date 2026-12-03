-- Customer sign-up: the terms tick (owner request 2026-12-03).
--
-- terms_accepted_at: when the customer ticked "J'accepte les conditions
-- d'utilisation" on the web sign-up form; terms_version: which version of
-- /conditions they accepted (web lib/legal/termsFr.js TERMS_VERSION).
-- NULL = never ticked (every account opened before this, on WhatsApp, or by a
-- visit booking). No backfill: nobody ticked anything before this.
--
-- Additive and re-runnable. The web writes it after the INSERT and tolerates
-- 42703, so the code can ship before this runs.

ALTER TABLE customers ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS terms_version text;
