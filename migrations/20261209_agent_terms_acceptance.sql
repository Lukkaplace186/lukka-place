-- Agent sign-up: the terms + charter tick (owner request 2026-12-09).
--
-- terms_accepted_at: when the agent ticked "J'accepte les conditions
-- d'utilisation, la politique de confidentialité et la charte des
-- commissionnaires" on the web sign-up form; terms_version / charter_version:
-- which versions (web lib/legal/termsFr.js, lib/legal/charterFr.js).
-- NULL = never ticked (every account opened before this, or on WhatsApp).
-- No backfill: nobody ticked anything before this.
--
-- Additive and re-runnable. The web writes it after the INSERT and tolerates
-- 42703, so the code can ship before this runs.

BEGIN;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS terms_version text;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS charter_version text;
COMMIT;
