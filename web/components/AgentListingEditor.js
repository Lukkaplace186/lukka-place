'use client';

import { useMemo, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, CircleCheck, Plus, Sparkles } from 'lucide-react';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { convertToCdf } from '@/lib/currency';
import { convertCdfToUsd } from '@/lib/format';
import { updateListingAction } from '@/app/compte/agent/actions';
import { useToast } from './Toast';
import { useT } from '@/lib/i18n/client';
import SmartPasteSection from './SmartPasteSection';
import { buildFormValuesFromParsed } from '@/lib/smartPaste';
import { validatePhotoSelection } from '@/lib/uploadLimits.mjs';
import { shrinkPhotos } from '@/lib/photoShrink';
import AgentPhotoSorter from './AgentPhotoSorter';
import ListingVideoPicker from './ListingVideoPicker';
import { UTILITY_FILTERS, UTILITY_FILTER_KEYS, normaliseUtilities, utilityLabelKey } from '@/lib/utilityTags';
import CommercialSpecFields from './CommercialSpecFields';
import ListingDetailFields, { applyDetailsToForm } from './ListingDetailFields';
import { detailSections, detailsOf } from '@/lib/listingDetails';
import { commercialSpecsOf, isCommercial } from '@/lib/commercialSpaces';
import { RENT_PERIOD_OPTIONS, normaliseRentPeriod, rentPeriodLabel } from '@/lib/leaseTerm';
import CommuneOptions from './CommuneOptions';

const FIELD_CLASS =
  'u-focus-ring h-11 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink placeholder:text-ink-35';
const LABEL_CLASS = 'mb-1.5 block text-[0.8125rem] font-semibold text-ink-70';
const HINT_CLASS = 'mt-1.5 text-xs text-ink-35';

/**
 * The native listing editor — the whole point of this refactor. An agent
 * changes a price, a description, a photo order here and it is live on the
 * public storefront on save (updateListingAction revalidates every surface
 * the listing appears on). Nothing routes out to WhatsApp.
 *
 * Both of the things this editor could not honestly offer before now have
 * real columns behind them (scripts/migrate-currency-amenities-pitch.js):
 *
 *  - **$/FC toggle.** Dual-column: the agent's own figure is stored verbatim
 *    in `price_original` with its `currency`, while `price` stays canonical
 *    USD — converted at save from the same dated rate the whole site displays
 *    with. That split is what lets every `WHERE price >= / <=`, `ORDER BY
 *    price`, `MAX(price)` and the engine's budget matcher keep working
 *    untouched while an FC price is still shown to visitors exactly as it was
 *    written. The panel shows the other currency live as you type, so the
 *    agent sees both figures before saving.
 *  - **Amenity checkboxes.** Real rows in `property_amenities`, the same
 *    table that stores a listing's commune — the two never collide because
 *    communes are ids 21-44 and features are 45+, and each write path is
 *    scoped to its own range.
 *
 * Photo reorder is drag-and-drop over the real gallery (AgentPhotoSorter —
 * touch, mouse and keyboard). The first photo is the cover (featured_image),
 * which is what the card grids and every WhatsApp share preview use — so it
 * is labelled as such rather than left as an invisible side effect of ordering.
 */
export default function AgentListingEditor({ listing, communes, cdfRate, amenities = [] }) {
  const t = useT();
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const formRef = useRef(null);

  // One list for both kinds of photo: `url` is what renders, `file` is set
  // only on a not-yet-uploaded one. Keeping them in a single ordered array
  // is what lets an agent drag a brand-new photo into the cover slot before
  // ever saving.
  // `id` is what the sorter tracks an item by across reorders.
  const [photos, setPhotos] = useState(() =>
    (listing.gallery || []).map((url, index) => ({ id: `saved:${index}:${url}`, url, file: null })),
  );
  const [photosTouched, setPhotosTouched] = useState(false);
  const [videoState, setVideoState] = useState({ busy: false, failed: false });
  // Seeded from what the agent actually authored (price_original), not from
  // the canonical USD `price` — reopening an FC listing must show the FC
  // figure they typed, not a converted round-trip of it.
  const [currency, setCurrency] = useState(listing.currency === 'CDF' ? 'CDF' : 'USD');
  const [price, setPrice] = useState(() => {
    const authored = listing.price_original ?? listing.price;
    return authored != null ? String(authored) : '';
  });

  const [amenityIds, setAmenityIds] = useState(() => new Set(listing.amenity_ids || []));
  const [amenitiesTouched, setAmenitiesTouched] = useState(false);
  // Kinshasa utility codes (lib/utilityTags.js) — sent only once touched, like
  // the amenities, so an untouched form never clears codes from WhatsApp.
  const commercial = isCommercial(listing);
  const [utilities, setUtilities] = useState(() => new Set(normaliseUtilities(listing.utilities)));
  const [utilitiesTouched, setUtilitiesTouched] = useState(false);

  function toggleUtility(code) {
    setUtilitiesTouched(true);
    setUtilities((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  }

  // Tracked only for the live quality hint below — the textarea itself
  // stays uncontrolled (defaultValue), so this doesn't change what actually
  // gets submitted, it just mirrors its length as the agent types.
  const [descriptionLength, setDescriptionLength] = useState((listing.description || '').length);

  function toggleAmenity(id) {
    setAmenityIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setAmenitiesTouched(true);
  }

  // The *other* currency, live. Whichever one the agent is typing in is the
  // real, stored figure; this is the derived side and is labelled as such.
  const conversionPreview = useMemo(() => {
    const entered = Number.parseFloat(price);
    if (!Number.isFinite(entered) || entered <= 0) return null;
    return currency === 'CDF'
      ? { value: convertCdfToUsd(entered, cdfRate.cdfPerUsd), unit: '$' }
      : { value: convertToCdf(entered, cdfRate.cdfPerUsd), unit: 'FC' };
  }, [price, currency, cdfRate.cdfPerUsd]);

  const [optimizingPhotos, setOptimizingPhotos] = useState(false);

  // Shrunk on the phone before upload — lib/photoShrink.js.
  async function addPhotos(event) {
    const input = event.target;
    const picked = Array.from(input.files || []);
    input.value = '';
    if (!picked.length) return;
    setOptimizingPhotos(true);
    let shrunk;
    try {
      shrunk = await shrinkPhotos(picked);
    } finally {
      setOptimizingPhotos(false);
    }
    setPhotos((prev) => [
      ...prev,
      ...shrunk.map((file) => {
        const url = URL.createObjectURL(file);
        return { id: `new:${url}`, file, url };
      }),
    ]);
    setPhotosTouched(true);
  }

  // The sorter hands back the whole new order (a move, a new cover or a
  // removal). Only a locally-created object URL is ours to revoke — revoking
  // a real Supabase Storage URL would be a no-op at best.
  function changePhotos(next) {
    const kept = new Set(next.map((p) => p.id));
    for (const photo of photos) if (photo.file && !kept.has(photo.id)) URL.revokeObjectURL(photo.url);
    setPhotos(next);
    setPhotosTouched(true);
  }

  function handleSubmit(event) {
    event.preventDefault();
    const formData = new FormData(formRef.current);

    // The file input's own entries are dropped and rebuilt from `photos`, so
    // the server receives them in the exact order shown on screen — a raw
    // <input multiple> submits in selection order, which is not what the
    // agent just dragged into place.
    formData.delete('photos');
    formData.delete('existing_photos');
    formData.set('photos_touched', photosTouched ? '1' : '0');
    formData.set('currency', currency);

    // Only sent when the agent actually opened the amenity section — an
    // untouched form must leave existing amenities alone, not clear them.
    formData.delete('amenities');
    formData.set('amenities_touched', amenitiesTouched ? '1' : '0');
    if (amenitiesTouched) for (const id of amenityIds) formData.append('amenities', String(id));
    // The four commercial specs are always sent for a commercial listing:
    // the form holds their whole current state (an unticked box is "not
    // stated"), and the server only writes them when the category is one.
    if (commercial) formData.set('commercial_touched', '1');
    // The details fieldset always holds the whole current state.
    formData.set('details_touched', '1');
    formData.delete('utilities');
    formData.set('utilities_touched', utilitiesTouched ? '1' : '0');
    if (utilitiesTouched) for (const code of utilities) formData.append('utilities', code);
    // Same pre-flight as CreateListingDialog, with the already-stored photos
    // counted toward the per-listing maximum but not toward the byte budget:
    // those are URLs being kept, not files being uploaded.
    const newFiles = photos.filter((p) => p.file).map((p) => p.file);
    const problem = validatePhotoSelection(newFiles, {
      keptCount: photos.length - newFiles.length,
    });
    if (problem) {
      showToast({ type: 'error', message: t(problem.key, problem.vars) });
      return;
    }
    // Videos go to Storage on their own (ListingVideoPicker); the save waits.
    if (videoState.busy || videoState.failed) {
      showToast({ type: 'error', message: t(videoState.busy ? 'errors.videoStillUploading' : 'errors.videoFailedRemoveOrRetry') });
      return;
    }

    for (const photo of photos) {
      if (photo.file) formData.append('photos', photo.file);
      else formData.append('existing_photos', photo.url);
    }

    startTransition(async () => {
      let result;
      try {
        result = await updateListingAction(listing.id, communes, formData);
      } catch (err) {
        // See CreateListingDialog: a transport-level failure (413, dropped
        // connection, a session that expired and made the action throw)
        // rejects rather than returning {ok:false}, and used to leave the
        // agent staring at a Save button that did nothing.
        console.error('[AgentListingEditor] updateListingAction failed', err);
        showToast({ type: 'error', message: t('errors.submissionFailed') });
        return;
      }

      if (!result.ok) {
        showToast({ type: 'error', message: result.error });
        return;
      }
      showToast({
        type: result.photoWarning || result.videoWarning ? 'error' : 'success',
        message: result.photoWarning
          ? t('agent.editor.savedWithPhotoWarning')
          : result.videoWarning
            ? t('agent.editor.savedWithVideoWarning')
            : t('agent.editor.savedAndPublished'),
      });
      setPhotosTouched(false);
      setAmenitiesTouched(false);
      router.push('/compte/agent/biens');
      router.refresh();
    });
  }

  const isRent = listing.purpose === 'rent';
  // Per month, or per day / week for a short-term rental (lib/leaseTerm.js).
  const [rentPeriod, setRentPeriod] = useState(normaliseRentPeriod(listing.price_period) || 'mois');

  /**
   * Same reasoning as CreateListingDialog's own handleParsed: only the
   * fields the extraction actually returned are touched, so a partial paste
   * never clears something the agent already typed. Uncontrolled inputs
   * (title, area, beds, bath, units_count, deposit_months, commune,
   * quartier, description) are set directly on the form node; price,
   * currency and amenities go through their own React state since this
   * editor already controls those.
   */
  function handleParsed(extracted, rawText) {
    const mapped = buildFormValuesFromParsed(extracted, { communes, amenities, rawText });
    const form = formRef.current;
    if (!form) return;

    if (mapped.title) form.elements.title.value = mapped.title;
    if (mapped.description) {
      form.elements.description.value = mapped.description;
      setDescriptionLength(mapped.description.length);
    }
    if (mapped.commune) form.elements.commune.value = mapped.commune;
    if (mapped.quartier) form.elements.quartier.value = mapped.quartier;
    if (mapped.reference) form.elements.reference.value = mapped.reference;
    if (mapped.area) form.elements.area.value = mapped.area;
    if (mapped.beds) form.elements.beds.value = mapped.beds;
    if (mapped.bath) form.elements.bath.value = mapped.bath;
    if (mapped.unitsCount) form.elements.units_count.value = mapped.unitsCount;
    if (mapped.depositMonths) form.elements.deposit_months.value = mapped.depositMonths;
    if (mapped.advanceMonths) form.elements.advance_months.value = mapped.advanceMonths;
    if (mapped.commissionMonths) form.elements.commission_months.value = mapped.commissionMonths;
    applyDetailsToForm(form, mapped.details);
    if (commercial) {
      if (mapped.officeCount != null) form.elements.office_count.value = mapped.officeCount;
      if (mapped.floorLevel != null) form.elements.floor_level.value = String(mapped.floorLevel);
      if (mapped.roadFrontage) form.elements.road_frontage.checked = true;
      if (mapped.truckAccess) form.elements.truck_access.checked = true;
    }

    if (mapped.price) setPrice(mapped.price);
    if (mapped.currency) setCurrency(mapped.currency);

    if (mapped.amenityIds.length) {
      setAmenityIds((prev) => new Set([...prev, ...mapped.amenityIds]));
      setAmenitiesTouched(true);
    }
  }

  return (
    <form ref={formRef} onSubmit={handleSubmit} className="flex flex-col gap-6">
      <QualityHints photoCount={photos.length} descriptionLength={descriptionLength} />

      <SmartPasteSection onParsed={handleParsed} />

      <div className="u-card flex flex-col gap-4 rounded-card bg-surface p-4 sm:p-6">
        <h2 className="text-[1.0625rem] font-bold text-ink">{t('agent.editor.descriptionSection')}</h2>

        <div>
          <label htmlFor="title" className={LABEL_CLASS}>Titre</label>
          <input
            id="title"
            name="title"
            required
            maxLength={150}
            defaultValue={listing.title || ''}
            className={FIELD_CLASS}
          />
        </div>

        <div>
          <label htmlFor="description" className={LABEL_CLASS}>{t('listings.detail.description')}</label>
          <textarea
            id="description"
            name="description"
            required
            minLength={15}
            rows={6}
            defaultValue={listing.description || ''}
            onChange={(e) => setDescriptionLength(e.target.value.length)}
            className="u-focus-ring w-full resize-y rounded-lg border border-line bg-surface p-3 text-sm leading-relaxed text-ink placeholder:text-ink-35"
          />
          <p className={HINT_CLASS}>
            Citez les équipements en toutes lettres (groupe électrogène, forage, parking, meublé…) : c’est ce texte
            {t('agent.editor.searchFiltersHint')}
          </p>
        </div>
      </div>

      <div className="u-card flex flex-col gap-4 rounded-card bg-surface p-4 sm:p-6">
        <h2 className="text-[1.0625rem] font-bold text-ink">{t('agent.editor.priceAndFeatures')}</h2>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="price" className={LABEL_CLASS}>
              Prix{isRent ? ` ${rentPeriodLabel(rentPeriod)}` : ''}
            </label>
            <div className="flex items-stretch gap-2">
              <input
                id="price"
                name="price"
                type="number"
                min="1"
                step={currency === 'CDF' ? '1000' : '1'}
                required
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                className={`${FIELD_CLASS} u-tabular`}
              />
              {/* The toggle changes the currency the figure is *stored in*
                  (price_original + currency), not just how it's displayed —
                  switching it does not convert what's already typed, because
                  silently rewriting the agent's number would be worse than
                  making them retype it deliberately. */}
              <div
                role="group"
                aria-label={t('agent.editor.priceCurrency')}
                className="flex shrink-0 items-center rounded-lg border border-line bg-canvas-alt p-0.5"
              >
                {[
                  { value: 'USD', label: '$' },
                  { value: 'CDF', label: 'FC' },
                ].map((option) => {
                  const active = currency === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => setCurrency(option.value)}
                      aria-pressed={active}
                      className={`h-10 w-12 rounded-md text-[0.8125rem] font-bold transition-colors ${
                        active ? 'bg-surface text-blue-deep shadow-sm' : 'text-ink-45 hover:text-ink'
                      }`}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <p className={HINT_CLASS}>
              {conversionPreview?.value != null ? (
                <>
                  ≈{' '}
                  <span className="u-tabular font-semibold text-ink-45">
                    {conversionPreview.value.toLocaleString('fr-FR')} {conversionPreview.unit}
                  </span>{' '}
                  au taux du {cdfRate.updatedAt}.{' '}
                </>
              ) : null}
              {currency === 'CDF'
                ? 'Le prix est enregistré en FC tel que saisi ; l’équivalent en dollars sert au tri et aux filtres.'
                : 'Le prix est enregistré en dollars.'}
            </p>
          </div>

          <div>
            <label htmlFor="area" className={LABEL_CLASS}>Superficie (m²)</label>
            <input
              id="area"
              name="area"
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              defaultValue={Number(listing.area) > 0 ? listing.area : ''}
              placeholder={t('agent.editor.notSpecified')}
              className={FIELD_CLASS}
            />
          </div>
        </div>

        {isRent ? (
          <div>
            <label htmlFor="rent_period" className={LABEL_CLASS}>{t('agent.editor.rentPeriodLabel')}</label>
            <select
              id="rent_period"
              name="rent_period"
              value={rentPeriod}
              onChange={(e) => setRentPeriod(e.target.value)}
              className={FIELD_CLASS}
            >
              {RENT_PERIOD_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{t(option.labelKey)}</option>
              ))}
            </select>
            <p className={HINT_CLASS}>{t('agent.editor.rentPeriodHint')}</p>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {/* An office, shop or warehouse has no bedrooms (the field is not
              sent, so a save stores none) and its bathrooms are toilets. */}
          {commercial ? null : (
            <div>
              <label htmlFor="beds" className={LABEL_CLASS}>Chambres</label>
              <input id="beds" name="beds" type="number" min="0" step="1" defaultValue={listing.beds ?? ''} className={FIELD_CLASS} />
            </div>
          )}
          <div>
            <label htmlFor="bath" className={LABEL_CLASS}>
              {commercial ? t('listings.commercial.facts.toilets') : t('agent.editor.bathrooms')}
            </label>
            <input id="bath" name="bath" type="number" min="0" step="1" defaultValue={listing.bath ?? ''} className={FIELD_CLASS} />
          </div>
          <div>
            <label htmlFor="units_count" className={LABEL_CLASS}>Portes</label>
            <input
              id="units_count"
              name="units_count"
              type="number"
              min="0"
              step="1"
              defaultValue={listing.units_count ?? ''}
              className={FIELD_CLASS}
            />
            <p className={HINT_CLASS}>Parcelle « Type Locataire ».</p>
          </div>
          <div>
            <label htmlFor="deposit_months" className={LABEL_CLASS}>Garantie (mois)</label>
            <input
              id="deposit_months"
              name="deposit_months"
              type="number"
              min="0"
              max="12"
              step="1"
              defaultValue={listing.deposit_months ?? ''}
              className={FIELD_CLASS}
            />
            <p className={HINT_CLASS}>Nombre de mois (ex. 3), pas le montant en $.</p>
          </div>
          <div>
            <label htmlFor="advance_months" className={LABEL_CLASS}>Loyer d&apos;avance (mois)</label>
            <input
              id="advance_months"
              name="advance_months"
              type="number"
              min="0"
              max="12"
              step="1"
              defaultValue={listing.advance_months ?? ''}
              className={FIELD_CLASS}
            />
            <p className={HINT_CLASS}>Nombre de mois (ex. 3), pas le montant en $.</p>
          </div>
          <div>
            <label htmlFor="commission_months" className={LABEL_CLASS}>Commission (mois)</label>
            <input
              id="commission_months"
              name="commission_months"
              type="number"
              min="0"
              max="12"
              step="1"
              defaultValue={listing.commission_months ?? ''}
              className={FIELD_CLASS}
            />
            <p className={HINT_CLASS}>Nombre de mois (ex. 3), pas le montant en $.</p>
          </div>
        </div>

        {commercial ? (
          <div id="commercial">
            <CommercialSpecFields
              defaults={commercialSpecsOf(listing)}
              fieldClass={FIELD_CLASS}
              labelClass={LABEL_CLASS}
            />
          </div>
        ) : null}

        <div id="details">
          <ListingDetailFields
            defaults={detailsOf(listing)}
            sections={detailSections({ categoryName: listing.category_name_fr, categoryType: listing.category_type, purpose: listing.purpose })}
            fieldClass={FIELD_CLASS}
            labelClass={LABEL_CLASS}
          />
        </div>
      </div>

      <div className="u-card flex flex-col gap-4 rounded-card bg-surface p-4 sm:p-6">
        <h2 className="text-[1.0625rem] font-bold text-ink">{t('common.shared.location')}</h2>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="commune" className={LABEL_CLASS}>Commune</label>
            <select
              id="commune"
              name="commune"
              required
              defaultValue={communes.includes(listing.commune) ? listing.commune : ''}
              className={FIELD_CLASS}
            >
              <option value="" disabled>Choisir…</option>
              <CommuneOptions communes={communes} />
            </select>
          </div>
          <div>
            <label htmlFor="quartier" className={LABEL_CLASS}>{t('listings.filters.quartier')}</label>
            <input
              id="quartier"
              name="quartier"
              maxLength={120}
              defaultValue={listing.quartier || ''}
              className={FIELD_CLASS}
            />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="reference" className={LABEL_CLASS}>{t('agent.editor.reference')}</label>
            <input
              id="reference"
              name="reference"
              maxLength={120}
              defaultValue={listing.reference || ''}
              placeholder={t('agent.editor.referencePlaceholder')}
              className={FIELD_CLASS}
            />
            <p className={HINT_CLASS}>{t('agent.editor.referenceHint')}</p>
          </div>
        </div>
      </div>

      {amenities.length > 0 && (
        <div className="u-card flex flex-col gap-4 rounded-card bg-surface p-4 sm:p-6">
          <div>
            <h2 className="text-[1.0625rem] font-bold text-ink">{t('agent.editor.amenities')}</h2>
            <p className={HINT_CLASS}>
              {t('agent.editor.amenitiesHint')}
            </p>
          </div>

          <div className="grid grid-cols-1 gap-x-6 gap-y-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {amenities.map((amenity) => {
              const checked = amenityIds.has(amenity.id);
              return (
                <label
                  key={amenity.id}
                  className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm text-ink-70 transition-colors hover:bg-canvas-alt"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleAmenity(amenity.id)}
                    className="h-4 w-4 rounded-sm accent-[var(--blue)]"
                  />
                  {amenity.name}
                </label>
              );
            })}
          </div>
        </div>
      )}

      <div id="utilities" className="u-card flex scroll-mt-24 flex-col gap-4 rounded-card bg-surface p-4 sm:p-6">
        <div>
          <h2 className="text-[1.0625rem] font-bold text-ink">{t('agent.editor.utilities')}</h2>
          <p className={HINT_CLASS}>{t('agent.editor.utilitiesHint')}</p>
        </div>
        <div className="flex flex-col gap-3">
          {UTILITY_FILTER_KEYS.map((group) => (
            <div key={group}>
              <p className="mb-1.5 text-[0.8125rem] font-semibold text-ink-70">{t(UTILITY_FILTERS[group].labelKey)}</p>
              <div className="flex flex-wrap gap-1.5">
                {UTILITY_FILTERS[group].codes.map((code) => {
                  const on = utilities.has(code);
                  return (
                    <button
                      key={code}
                      type="button"
                      aria-pressed={on}
                      onClick={() => toggleUtility(code)}
                      className={`u-press min-h-10 rounded-full border px-3 text-sm font-semibold ${
                        on ? 'border-blue bg-blue-tint text-blue-deep' : 'border-line bg-surface text-ink-70'
                      }`}
                    >
                      {t(utilityLabelKey(code))}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div id="photos" className="u-card flex scroll-mt-24 flex-col gap-4 rounded-card bg-surface p-4 sm:p-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-[1.0625rem] font-bold text-ink">{t('agent.editor.photos')}</h2>
          <span className="text-xs text-ink-35">{t('agent.editor.photoOrderHint', { count: photos.length })}</span>
        </div>

        {photos.length === 0 ? (
          <p className="rounded-lg bg-canvas-alt px-4 py-3 text-sm text-ink-45">
            {t('agent.editor.noPhotos')}
          </p>
        ) : (
          <AgentPhotoSorter photos={photos} onChange={changePhotos} />
        )}

        <label className="inline-flex h-11 w-fit cursor-pointer items-center gap-1.5 rounded-lg border border-dashed border-line px-3.5 text-[0.8125rem] font-bold text-ink-70 hover:bg-canvas-alt">
          <Plus strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
          {t('agent.editor.addPhotos')}
          <input type="file" accept="image/jpeg,image/png,image/webp" multiple hidden onChange={addPhotos} />
        </label>
        <p className="text-xs text-ink-35" role={optimizingPhotos ? 'status' : undefined}>
          {optimizingPhotos ? t('agent.editor.optimizingPhotos') : t('agent.editor.photoHint')}
        </p>
      </div>

      <div id="videos" className="u-card flex scroll-mt-24 flex-col gap-4 rounded-card bg-surface p-4 sm:p-6">
        <h2 className="text-[1.0625rem] font-bold text-ink">{t('agent.editor.videos')}</h2>
        <ListingVideoPicker initialVideos={listing.videos || []} onStateChange={setVideoState} />
      </div>

      <div className="sticky bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-10 flex flex-wrap items-center justify-between gap-3 border-t border-line bg-surface/95 px-1 py-4 lg:bottom-0 lg:backdrop-blur-md">
        <Link
          href="/compte/agent/biens"
          className="u-press inline-flex h-11 items-center gap-1.5 rounded-lg px-4 text-sm font-semibold text-ink-45 hover:bg-canvas-alt hover:text-ink"
        >
          <ArrowLeft strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
          {t('common.actions.back')}
        </Link>
        <button
          type="submit"
          disabled={pending}
          className="u-btn-primary u-press h-11 rounded-lg bg-blue px-6 text-sm font-bold text-white disabled:opacity-60"
        >
          {pending ? 'Enregistrement…' : t('common.actions.save')}
        </button>
      </div>
    </form>
  );
}

// Thresholds are the same ones the design's own guidance already implies
// elsewhere (10-photo cap, a description long enough to actually describe
// the place) — not invented numbers, just made visible and live instead of
// silently governing acceptance after the fact.
const MIN_RECOMMENDED_PHOTOS = 3;
const MIN_RECOMMENDED_DESCRIPTION_LENGTH = 150;

/**
 * A live prompt, not a gate — nothing here blocks saving (the form's real
 * `required`/`minLength` validation on title/description/photos still does
 * that). This only tells the agent, before they scroll past it, what would
 * make the listing show better: more photos, a fuller description. Both
 * numbers are read straight from the same state the rest of the form
 * already tracks (`photos.length`, the description textarea's live
 * length) — never a separate, possibly-stale computation.
 */
function QualityHints({ photoCount, descriptionLength }) {
  const t = useT();
  const hints = [];
  if (photoCount < MIN_RECOMMENDED_PHOTOS) {
    const remaining = MIN_RECOMMENDED_PHOTOS - photoCount;
    hints.push(
      `Ajoutez au moins ${remaining} photo${remaining > 1 ? 's' : ''} de plus pour une visibilité maximale.`,
    );
  }
  if (descriptionLength < MIN_RECOMMENDED_DESCRIPTION_LENGTH) {
    hints.push('Détaillez la description (150 caractères ou plus) pour aider les visiteurs à se projeter.');
  }

  if (hints.length === 0) {
    return (
      <div className="flex items-center gap-2.5 rounded-card bg-success-tint px-5 py-3.5 text-[0.8125rem] font-semibold text-success">
        <CircleCheck strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4 shrink-0" aria-hidden="true" />
        {t('agent.editor.complete')}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 rounded-card bg-warning-tint px-5 py-3.5 text-[0.8125rem] font-semibold text-warning">
      <div className="flex items-center gap-2.5">
        <Sparkles strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4 shrink-0" aria-hidden="true" />
        {t('agent.editor.forBetterVisibility')}
      </div>
      <ul className="ml-[1.625rem] list-disc font-normal">
        {hints.map((hint) => (
          <li key={hint}>{hint}</li>
        ))}
      </ul>
    </div>
  );
}
