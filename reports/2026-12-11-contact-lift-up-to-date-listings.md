# Do up-to-date listings get more contacts? (2026-12-11)

**Question (owner):** can we tell an agent "in your area, listings updated in the
last N days get X % more WhatsApp contacts"?

**Answer: not yet. No figure can be quoted.** The data shows no measurable lift,
but it is far too thin to show one either way. The honest message available today is
mechanical, not statistical (see "What we can say to agents now").

Read-only analysis on production (`BEGIN READ ONLY`, `SET LOCAL` only), Kinshasa weeks
26 Oct → 7 Dec 2026 (the last week is partial, to 11 Dec).

## What was measured

- **Unit:** one listing for one week. The listing must be live at the week's start,
  per `property_status_history`: `status = 1`, `approve_status = 1`, not closed, not
  archived, published before the week. That gives 4,826 listing-weeks. Demo numbers
  (`2430000…`), test agents and deleted agents/listings are excluded.
- **Contact:** a distinct visitor who tapped WhatsApp on the listing that week
  (`whatsapp_clicks`, `viewer_kind = 'visitor'`). Exposure is distinct visitors who
  opened the page (`page_views`, `viewer_kind = 'visitor'`).
- **"Up to date":** in the 14 days before the week, the agent did at least one of:
  - confirmed it was still available (`listing_availability_checks` answers, or the
    listing's last `availability_confirmed_at`);
  - changed its price from the dashboard or WhatsApp (`property_price_history`, source
    `AGENT_DASHBOARD` / `WHATSAPP_AGENT_REPLY`).

## Results

| Comparison | Up to date | Not | Ratio (taps per listing-week) |
|---|---|---|---|
| Pooled | 244 listing-weeks, 26 taps (0.107/wk) | 4,582, 757 taps (0.165/wk) | — |
| Same week | | | **0.71** (95 % CI 0.48–1.05) |
| Same agent (26 agents with both kinds) | 244, 26 taps | 2,200, 305 taps | **0.98** (95 % CI 0.66–1.46) |
| Same listing (101 listings with both) | 202, 11 taps | 337, 20 taps | ≈ 0.9 |

- Taps per visitor who opened the page: 6.6 % for up-to-date weeks, 7.2 % for the rest.
  Up-to-date listings also drew fewer viewers (1.6 vs 2.3 a week).
- **Per commune:** no commune has more than 47 up-to-date listing-weeks (Ngaliema),
  and none has more than a handful of taps in that group. Lemba (0.50 vs 0.07 taps a
  week) and Kinshasa (0.00 vs 0.28) point in opposite directions on 18 and 10
  listing-weeks. That is noise, not a finding.
- "Confirmed only" weeks: 22 listing-weeks, 4 taps. Too few to read.

**Verdict:** every interval includes "no difference" and also includes a 30–45 %
effect in either direction. Quoting any percentage to an agent would be inventing it.

## Why the past data cannot answer it

1. **The "up to date" signal is mostly noise.** Of the 143 agent price-history rows,
   136 keep the same authored figure: they are re-saves (a franc price re-converted to
   USD, a legacy `price_original` filled in), not price changes. Only 5 cuts and 2
   rises are real. The fingerprint stamp shipped today (`last_agent_updated_at`) is
   built to ignore exactly these.
2. **Real confirmations are rare.** There are 25 dated "still available" answers in
   total, from a handful of agents, since 3 Nov. `availability_confirmed_at` holds
   only each listing's latest stamp (26 listings).
3. **Contacts are scarce.** About 0.16 WhatsApp taps per listing-week; 91 % of
   listing-weeks get none.
4. **Confounders, all visible here:**
   - Up-to-date listings are pricier: median rent 1,500 $ vs 700 $, and higher prices
     draw fewer contacts everywhere.
   - They are more often rentals (78 % vs 67 %).
   - Their agents are the more active ones: 26 agents, while two agents hold 43 % of
     up-to-date weeks.
   - New listings (0–14 days, the "Nouveau" badge) get the most taps, and most
     listings are new, because live supply grew 2.6× in three weeks (606 → 1,594).
   - Facebook ad traffic swings by week (4,291 viewers in the week of 23 Nov, 2,026 in
     the partial last week). Comparing within the same week handles this.
   - **Our own ranking:** since 2026-11-09 the default search puts up-to-date listings
     first (`UP_TO_DATE_TIER_SQL`). Any future lift will partly be our ordering, not
     customers' preference.
5. **Survivorship:** only listings still approved and not deleted are counted, and the
   status history starts 29 Sep.

## What has to accumulate first

To detect a lift with 80 % power (95 % test), each group needs about:

| Lift to detect | Taps needed in each group |
|---|---|
| +50 % | ~100 |
| +30 % | ~230 |
| +20 % | ~470 |

At today's ~0.1–0.17 taps per listing-week, +30 % takes roughly 1,400–2,300
up-to-date listing-weeks. Today there are about 45 a week, most of them re-saves.
With the new stamp and more agents confirming, re-run this when the up-to-date group
holds 230+ taps. With the same week-matched and agent-matched comparisons, that gives
a number that can be shown, with its sample size, per commune only where a commune
reaches it on its own.

Data that makes the re-run better:
- `properties.last_agent_updated_at` (stamped from 2026-12-11, once the migration
  runs): real content edits only.
- Its history: the column keeps only the latest stamp. A per-edit log (like
  `listing_availability_checks` for confirmations) is needed to count "updated in the
  14 days before week W" for past weeks. Without it, the next analysis has to be
  prospective, snapshotting the column weekly.

## What we can say to agents now (true without a statistic)

- "Les annonces confirmées ou mises à jour depuis moins de 14 jours passent en tête
  des résultats de recherche." This is the default sort since 2026-11-09.
- "Votre annonce n'a pas été confirmée depuis N jours." This is a fact about their
  listing.

No percentage, no "X fois plus de contacts", until the re-run above supports one.

## Reproducing

The scripts were run from a scratch folder:
- an extract script: one query, `BEGIN READ ONLY` with `SET LOCAL TimeZone =
  'Africa/Kinshasa'`, a CTE over `properties`, `agents`, `property_status_history`,
  `listing_availability_checks`, `property_price_history`, `page_views` and
  `whatsapp_clicks`, as described above;
- an analysis script in Node: pooled, week-matched (Mantel–Haenszel-style weights),
  agent-matched and within-listing comparisons; confidence intervals from Poisson
  counts on the log ratio.

Ask for them to be added to `scripts/` if this becomes a recurring report.
