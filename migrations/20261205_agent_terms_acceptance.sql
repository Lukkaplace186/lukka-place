-- Acceptance of the Conditions Générales d'Adhésion des Commissionnaires
-- (owner, 2026-12-05; text in web/lib/legal/agentTermsFr.js, page
-- /conditions-commissionnaires). The agent sign-up form's checkbox
-- « J'accepte les Conditions Générales d'Adhésion » records:
--
--   agent_terms_version      the version accepted ('1.4')
--   agent_terms_accepted_at  when, on the database clock
--
-- NULL = no recorded acceptance (accounts created before this, on WhatsApp
-- or by the team). Never backfilled. web lib/agentTermsAcceptance.js tolerates
-- the columns being absent, so the code may deploy first. Idempotent.

BEGIN;

ALTER TABLE agents ADD COLUMN IF NOT EXISTS agent_terms_version text;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS agent_terms_accepted_at timestamptz;

COMMIT;
