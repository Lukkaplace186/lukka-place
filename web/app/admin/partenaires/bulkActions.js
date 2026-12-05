'use server';

import { revalidatePath } from 'next/cache';
import { requireAdmin } from '@/lib/adminSession';
import { recordAudit } from '@/lib/adminAudit';
import { bulkPartnerKind } from '@/lib/partnerRules';
import { bulkSetPartnerStatus } from '@/lib/partnersAdmin';
import { getT } from '@/lib/i18n/server';

/**
 * "Tout désactiver" / "Tout activer" and the bulk bar on /admin/partenaires.
 * Writes the same `partners.status` the per-code switch on the partner page
 * writes (setPartnerStatusAction), and nothing else — so a bulk change is
 * exactly N single changes, each audited with the code it moved.
 *
 * What a switched-off code does: links carrying it land untagged, /i/<code>
 * is a 404, a sign-up with it credits nobody (web lib/partners.js and the
 * engine's services/customerOnboarding.js both require status 'active'),
 * agents' new share links leave it out (ensureAgentShareCode), and the credit
 * run leaves its pending sign-ups waiting. Nothing is deleted: the code,
 * clicks, accounts and credits already written stay, and switching it back on
 * restores exactly that.
 *
 * An agency's partner mark (partner_agencies, the agency page) is NOT touched:
 * it is the commercial deal, it also drives the "Agence partenaire" chips on
 * /admin/listings, and it is an agents.manage decision. Switching the code
 * off is enough to stop it; switching it back on does not re-mark an agency
 * someone unmarked on purpose.
 *
 * @param {{kind: string, ids?: number[]|null, q?: string|null}} scope ids null = every code of the tab matching q
 * @param {'active'|'inactive'} status
 */
export async function bulkSetPartnerStatusAction(scope, status) {
  const t = await getT();
  try {
    const session = await requireAdmin('partners.manage');
    const kind = bulkPartnerKind(scope?.kind);
    if (!kind) return { ok: false, error: t('errors.actionFailed') };
    const target = status === 'inactive' ? 'inactive' : 'active';
    const all = !Array.isArray(scope?.ids);
    const q = all ? String(scope?.q || '').trim().slice(0, 80) || null : null;
    const changed = await bulkSetPartnerStatus({ kind, ids: all ? null : scope.ids, q }, target);
    for (const row of changed) {
      await recordAudit(session, {
        action: `partner.${target === 'active' ? 'activate' : 'deactivate'}`,
        entityType: 'partner',
        entityId: row.id,
        details: { code: row.code, bulk: changed.length, scope: all ? 'all' : 'selection', kind, q },
      });
    }
    revalidatePath('/admin/partenaires');
    return {
      ok: true,
      count: changed.length,
      message: target === 'active'
        ? t('admin.partners.bulk.activated', { count: changed.length })
        : t('admin.partners.bulk.deactivated', { count: changed.length }),
    };
  } catch (err) {
    console.error(`[admin/partenaires] bulk status failed: ${err.message}`);
    return { ok: false, error: err.message || t('errors.actionFailed') };
  }
}
