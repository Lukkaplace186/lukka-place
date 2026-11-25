-- The smallest budget an agency takes (owner, 2026-11-25).
--
-- Lead #99 (Ngaliema/Gombe, 1 chambre, 200–400 $) went to DONYVES, who
-- answered in words that the agency handles requests "à partir de 1500 $".
-- The alert was a wasted slot in a 2-agency wave, and his answer fell through
-- to the listing-intake fallback. Now the agency's minimum is kept and the
-- matching (services/leadDispatch.js) skips a request whose budget ceiling is
-- under it.
--
--   agents.min_rental_budget      USD per month, NULL = takes every budget
--   agents.min_sale_budget        USD, NULL = takes every budget
--   agents.min_budget_updated_at  when either was last set
--   agents.min_budget_source      'admin' | 'agent' | 'whatsapp'
--
-- NULL means "not stated", never 0. Code tolerates this file not having run
-- (services/agentMinBudget.js reads through a 42703 guard; web too).
-- Idempotent.

BEGIN;

ALTER TABLE agents ADD COLUMN IF NOT EXISTS min_rental_budget numeric(12,2);
ALTER TABLE agents ADD COLUMN IF NOT EXISTS min_sale_budget numeric(14,2);
ALTER TABLE agents ADD COLUMN IF NOT EXISTS min_budget_updated_at timestamptz;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS min_budget_source text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agents_min_budget_positive') THEN
    ALTER TABLE agents ADD CONSTRAINT agents_min_budget_positive
      CHECK ((min_rental_budget IS NULL OR min_rental_budget > 0)
         AND (min_sale_budget IS NULL OR min_sale_budget > 0));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agents_min_budget_source_check') THEN
    ALTER TABLE agents ADD CONSTRAINT agents_min_budget_source_check
      CHECK (min_budget_source IS NULL OR min_budget_source IN ('admin', 'agent', 'whatsapp'));
  END IF;
END $$;

COMMIT;
