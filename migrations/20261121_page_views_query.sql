-- page_views.query: the query string a page view landed with (2026-11-21).
-- web/CLAUDE.md, "Measurement fixes (2026-11-21)".
--
-- Run with:  node scripts/run-sql-migration.js migrations/20261121_page_views_query.sql --write
--
-- Why: page_views.path has no query, so a Facebook ad landing on
-- /listings?ville=toutes&transaction_type=location could not be told from a
-- plain /listings visit. The web stores only whitelisted search filters and
-- utm_* (web lib/landingQuery.js: no phone, name, token, code, free text or
-- click id), at most 400 characters.
--
-- IDEMPOTENT and additive. Nothing is backfilled: rows written before this
-- have NULL, which means "not recorded", not "no query". The web writes
-- correctly before it runs (lib/trackIngest.js falls back on 42703 and stops
-- trying for a minute), so the deploy order does not matter.

BEGIN;

ALTER TABLE page_views ADD COLUMN IF NOT EXISTS query text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'page_views_query_length' AND conrelid = 'public.page_views'::regclass
  ) THEN
    ALTER TABLE page_views ADD CONSTRAINT page_views_query_length CHECK (query IS NULL OR char_length(query) <= 400) NOT VALID;
    -- NOT VALID: every existing row is NULL; skip the full-table scan under lock.
  END IF;
END $$;

COMMIT;
