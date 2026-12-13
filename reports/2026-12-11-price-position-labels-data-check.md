# Can a listing say "below / at / above the usual price"? (2026-12-11)

> **Replaced on 2026-12-13 (owner: too confusing).** The page now gives one
> answer from one median: every price we hold, ours and outside, for the same
> commune, type and bedrooms, at least 20 adverts, no outside site above half.
> What follows is the history.

**Owner's question:** do we have enough data to show, on a listing, whether its
price is below, at or above the median?

**Answer:**
- **Rentals:** yes, for about half of live long-term rentals.
- **Sales:** no.

**As built, the rule is stricter than the first check proposed.** See "The rule
that was built"; the sections after it are the first check.

## The rule that was built

The first check tested how precise each median is. That only measures sampling
noise. It missed that one outside site can dominate a group: in Lingwala
2 chambres, SmartImmo holds about 100 of the outside adverts at a median of
700 $, while our own flats there sit at 1,000 $.

Comparing our prices with the outside ones (same commune, bedrooms and type; 23
groups with 10 or more on both sides):
- Limete 2 and 3 ch, Kintambo 3 ch, Gombe 3 ch: within 3 %;
- Lingwala, Kintambo 2 ch, Ngiri-Ngiri 2 ch: ours 24–42 % higher;
- for 749 rentals judged on both sides, the label is the same for 73 % and never
  the opposite.

So a label shows only when both sides, judged separately with at least 10 prices
each, give the same answer. Comparisons are same type only, so villas are never
compared with flats, and a Maison Type Locataire gets no label. This replaces
the ± 15 % condition below.

Result: **535 rentals labelled** of 1,041 in scope (92 below the usual range,
309 in it, 134 above).

Read-only check on production, using exactly the price guide's own rules (web
`lib/marketGuide.js`):
- our live rentals plus outside asking prices from the last 12 months, still
  online in the last 60 days;
- unfurnished, 1–5 bedrooms, rent per month;
- the same flat seen on several sites counted once;
- adverts from the last 92 days weighted ×2.

Each listing was left out of its own median.

## Rentals: 1,244 live, 1,039 inside the guide's rules

The other 205 are furnished, short-stay, have 0 or 6+ bedrooms, or have no
commune.

| The listing's commune × bedrooms has… | Share of the 1,039 |
|---|---|
| ≥ 5 comparable prices | 98 % |
| ≥ 10 | 93 % |
| ≥ 30 | 77 % |
| a median known to ± 15 % (95 % interval) | 65 % |
| a median known to ± 10 % | 29 % |

Biggest cells:

| Cell | Prices | Median | Usual range (p25–p75) | Median ± |
|---|---|---|---|---|
| Limete 2 ch | 257 | 500 $ | 400–700 $ | ± 5 % |
| Ngaliema 3 ch | 142 | 1,350 $ | 800–1,800 $ | ± 11 % |
| Lingwala 2 ch | 119 | 750 $ | 600–1,000 $ | ± 7 % |
| Gombe 3 ch | 72 | 3,000 $ | 2,000–5,000 $ | ± 22 % |

### Four conditions

1. **Compare to the usual range, not to the median.** Inside a cell the upper
   quartile is typically 1.8× the lower one, and most medians are only known to
   ± 10–15 %. A "±10 % of the median" label would move listings between "at" and
   "above" on noise. Quartiles are what the data can carry:
   - below p25: « moins cher que 3 annonces sur 4 » (comparable homes);
   - p25–p75: « dans la fourchette habituelle »;
   - above p75: « plus cher que 3 sur 4 ».
2. **Only where the cell holds it:** at least 10 comparable prices, and a median
   known to ± 15 %. Elsewhere, no label at all (never a guess).
3. **Like with like.** A commune × bedrooms cell mixes flats and houses. Villas
   come out at 2.5× their cell's median, and Maison Type Locataire at 0.83×.
   Leave villas, compounds, offices and commercial space out until a cell can be
   split by type.
4. **Say what it is:** asking prices (ours plus public adverts), not achieved
   rents.

With those rules, **668 rentals (54 % of all live rentals)** get a label:
- 94 below the usual range;
- 407 in it;
- 167 above.

## Sales: not yet

- 525 live sale listings; only 13 commune × type groups have 10 or more of our
  own.
- Half of the 2,340 outside sale prices have no property kind.
- Land (218 live, the largest group) is priced by plot size, not by bedrooms.
  (Corrected: a first version said 32.)

This matches the owner's 2026-11-09 decision to defer a sales price guide.

## Not measured

Whether a label changes contacts. Since the edit log started on 2026-12-11, a
price change made after a label appears can be tracked.
