import Link from 'next/link';
import { displayableAgencyName } from '@/lib/agentIdentity';
import { notFound } from 'next/navigation';
import { ArrowLeft, ExternalLink } from 'lucide-react';
import { adminMarketState, getListingForAdmin, getCategoriesForAdmin } from '@/lib/adminListings';
import { getLocationHierarchyWithFallback } from '@/lib/locations';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import AdminListingEditor from './AdminListingEditor';
import ListingModerationPanel from './ListingModerationPanel';
import ListingMarketPanel from './ListingMarketPanel';
import DeleteListingButton from '../DeleteListingButton';
import ListingAgentCard from './ListingAgentCard';
import TeamSocialCardButton from './TeamSocialCardButton';
import { shareBlocker } from '@/lib/listingShareCopy';
import { getAgentNamesByIds } from '@/lib/agents';
import { getListingModerationInfo } from '@/lib/moderationQueue';
import { listEntityAudit } from '@/lib/adminAudit';
import { can } from '@/lib/adminRoles';
import { getAdminSession } from '@/lib/adminSession';
import EntityTimeline from '../../EntityTimeline';
import { getT } from '@/lib/i18n/server';

export async function generateMetadata() {
  const t = await getT();
  return {
    title: t('admin.moderation.editTitle'),
    robots: { index: false, follow: false },
  };
}

// `labelKey`, not `label`: this is a module-level constant, evaluated once at
// import, so it cannot hold translated text — see components/navItems.js.
const APPROVE_LABEL = {
  0: { labelKey: 'admin.moderation.pendingReview', className: 'bg-warning-tint text-warning' },
  1: { labelKey: 'admin.moderation.approved', className: 'bg-success-tint text-success' },
  2: { labelKey: 'admin.moderation.rejected', className: 'bg-danger-tint text-danger' },
};

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/**
 * Granular override editing — the capability the admin console was missing.
 *
 * Before this, /admin/listings offered exactly two verbs: Approuver and
 * Rejeter. A listing with a transposed price, a missing commune tag or an
 * AI-mangled title could only be bounced back to the agent over WhatsApp and
 * re-submitted, which is why 6 approved listings still carry no commune at
 * all — nobody had a way to add one.
 *
 * Communes come from the engine's own canonical hierarchy (falling back to
 * DB-derived names when the engine is unreachable), and categories from the
 * real `property_categories` table — so neither select can offer a value that
 * doesn't exist, and the server action re-validates both against those same
 * lists rather than trusting the submitted form.
 */
export default async function AdminListingEditPage({ params }) {
  const t = await getT();
  const { id } = await params;
  const listing = await getListingForAdmin(id);
  if (!listing) notFound();

  const [{ communes, locations }, categories, moderation, session, history] = await Promise.all([
    getLocationHierarchyWithFallback({ city: 'all' }),
    getCategoriesForAdmin(),
    getListingModerationInfo(listing.id),
    getAdminSession(),
    listEntityAudit('listing', listing.id, 30).catch(() => []),
  ]);

  const approve = APPROVE_LABEL[listing.approve_status];
  const agentNames = listing.agent_id ? await getAgentNamesByIds([listing.agent_id]).catch(() => new Map()) : new Map();
  const currentAgent = listing.agent_id
    ? { id: listing.agent_id, name: agentNames.get(listing.agent_id)?.name || `Agent #${listing.agent_id}` }
    : null;

  return (
    <div className="flex flex-col gap-5">
      <div>
        <Link
          href="/admin/listings"
          className="u-micro-strong inline-flex items-center gap-1.5 text-ink-45 hover:text-ink"
        >
          <ArrowLeft strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
          {t('admin.moderation.backToListings')}
        </Link>

        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="normal-case u-title-page text-ink">{listing.title || `Annonce #${listing.id}`}</h1>
          {approve && (
            <span
              className={`rounded-full px-2.5 py-1 text-[0.6875rem] font-extrabold uppercase tracking-[0.1em] ${approve.className}`}
            >
              {t(approve.labelKey)}
            </span>
          )}
          {can(session?.role, 'listings.delete') ? (
            <div className="ml-auto">
              <DeleteListingButton id={listing.id} />
            </div>
          ) : null}
          {Number(listing.status) === 0 && (
            <span className="rounded-full bg-canvas-deep px-2.5 py-1 text-[0.6875rem] font-extrabold uppercase tracking-[0.1em] text-ink-45">
              {t('admin.moderation.hidden')}
            </span>
          )}
        </div>

        <div className="u-micro mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-ink-45">
          <span className="u-ref">#{listing.id}</span>
          <span>Créée le {formatDate(listing.created_at)}</span>
          <span>Modifiée le {formatDate(listing.updated_at)}</span>
          <span>
            Agent :{' '}
            {listing.agent_id ? (
              <Link href={`/admin/agents?q=${listing.agent_phone || ''}`} className="font-semibold text-blue-deep hover:underline">
                {listing.agency_name || displayableAgencyName(listing.agent_username) || `#${listing.agent_id}`}
              </Link>
            ) : (
              <span className="font-semibold text-warning">{t('admin.actions.unassigned')}</span>
            )}
          </span>
          {listing.approve_status === 1 && Number(listing.status) === 1 && (
            <Link
              href={`/listings/${listing.id}`}
              target="_blank"
              className="inline-flex items-center gap-1 font-semibold text-blue-deep hover:underline"
            >
              {t('common.shared.viewOnline')}
              <ExternalLink strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5" />
            </Link>
          )}
          {/* The company's own social post of this listing; live listings only,
              since the card leads to the public page. */}
          {!shareBlocker(listing) ? (
            <TeamSocialCardButton
              listing={{
                id: listing.id,
                title: listing.title,
                price: listing.price,
                purpose: listing.purpose,
                price_period: listing.price_period,
                featured_image: listing.featured_image,
                gallery: listing.gallery,
                updated_at: listing.updated_at,
              }}
            />
          ) : null}
        </div>
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <AdminListingEditor listing={listing} communes={communes} locations={locations} categories={categories} />
        {/* On a phone the decision and the photos come first: an owner opening
            the WhatsApp alert's link approves without scrolling past the whole
            editor. Side column from xl, as before. */}
        <div className="order-first flex flex-col gap-4 xl:order-none">
          {can(session?.role, 'listings.edit') ? <ListingAgentCard listingId={listing.id} current={currentAgent} /> : null}
          {moderation ? (
            <ListingModerationPanel
              listingId={listing.id}
              info={moderation}
              canModerate={can(session?.role, 'listings.moderate')}
              canEdit={can(session?.role, 'listings.edit')}
            />
          ) : null}
          {/* Loué / Vendu / Plus disponible, for an approved listing (lib/adminListings.js adminSetMarketStatus). */}
          {can(session?.role, 'listings.edit') && Number(listing.approve_status) === 1 ? (
            <ListingMarketPanel
              listingId={listing.id}
              purpose={listing.purpose || null}
              state={adminMarketState(listing)}
              soldAt={listing.sold_at}
              soldPrice={listing.sold_price == null ? null : Number(listing.sold_price)}
            />
          ) : null}
          <EntityTimeline entityType="listing" entityId={listing.id} history={history} notes={[]} canWrite={false} />
        </div>
      </div>
    </div>
  );
}
