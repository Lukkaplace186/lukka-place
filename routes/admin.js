/**
 * routes/admin.js
 *
 * Read/write API for the conversations + leads admin dashboard (product
 * spec §19), consumed by the Next.js app in `web/` — same pattern already
 * established by GET /locations (see index.js's doc comment there): the
 * engine owns its own SQLite data, the frontend is a client of this API,
 * never a second process reaching into the same database file.
 *
 * Mounted at /admin in index.js, behind the same `requireApiKey` middleware
 * GET /listings already uses — no new auth mechanism invented. Note: this
 * only gates the API. The web/ admin *pages* themselves have no login of
 * their own yet (see web/CLAUDE.md) — do not deploy this anywhere public
 * without adding one first.
 */

const express = require('express');
const db = require('../services/db');
const chakra = require('../services/chakra');
const { insideSessionWindow } = require('../services/sessionWindow');
const deskAlert = require('../services/deskAlert');
const propertyRepository = require('../services/propertyRepository');
const listingSource = require('../services/listingSource');
const opsDesk = require('../services/opsDesk');
const { STATES } = require('../services/conversationState');
const { dispatchLead, dispatchLeadInBackground, MAX_CLAIMS } = require('../services/leadDispatch');
const leadClaims = require('../services/leadClaims');
const agentPriority = require('../services/agentPriority');
const { handleProjectEnquiry } = require('../services/projectEnquiry');
const agentProfileEnquiry = require('../services/agentProfileEnquiry');
const teamIntroduction = require('../services/teamIntroduction');
const contactTapAlert = require('../services/contactTapAlert');
const {
  normaliseLeadCommunes,
  leadCommunes,
  communesRemoved,
  communesAdded,
} = require('../services/leadCommunes');
const {
  notifyViewingRequestInBackground,
  reassignViewing,
  nudgeViewingAgent,
  respondFromDashboard,
  DASHBOARD_TRANSITIONS,
  recordDirectContact,
  confirmFromDesk,
  respondFromCustomer,
  CUSTOMER_TRANSITIONS,
  notifyOps,
} = require('../services/viewingNotifications');
const { resolveScheduledAtInput, requestedSlotAt, resolvePreferredSlotInput, formatSlotFr } = require('../services/visitSchedule');
const { utcOffsetForCommune, resolveCity } = require('../services/cities');
const visitReceipt = require('../services/visitReceipt');
const pushNotify = require('../services/pushNotify');
const customerAlerts = require('../services/customerAlerts');
const requestFollowup = require('../services/requestFollowup');
const { listingApprovedText, approvedTemplateUrlButton } = require('../services/listingApprovedMessage');

const router = express.Router();

// Demo accounts (services/demoAccounts.js): a request acting for a demo
// customer or agent runs in a demo context, so nothing it triggers can
// WhatsApp a real person (the desk, an agency, a listing's agent).
const demoAccounts = require('../services/demoAccounts');

router.use(demoAccounts.demoContextMiddleware);

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

router.get('/conversations', (req, res) => {
  const { state, q, ai_active: aiActive, limit, offset } = req.query;

  if (state && !Object.values(STATES).includes(state)) {
    return res.status(400).json({ success: false, error: `Invalid state '${state}'.` });
  }
  if (aiActive !== undefined && aiActive !== '' && !['0', '1'].includes(aiActive)) {
    return res.status(400).json({ success: false, error: "ai_active must be '0' or '1'." });
  }

  try {
    const page = db.listConversations({ state, q, aiActive, limit, offset });
    return res.json({ success: true, ...page });
  } catch (err) {
    console.error(`[admin] GET /conversations failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read conversations.' });
  }
});

router.get('/conversations/:id', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const conversation = Number.isFinite(id) ? db.getConversation(id) : null;
  if (!conversation) {
    return res.status(404).json({ success: false, error: 'Conversation not found.' });
  }

  // The END of a long thread, not its first 200 messages — that is where the
  // conversation is now. `messages_total` says how much earlier history exists.
  const { messages, total } = db.getLatestMessagesForAdmin(id, 200);
  const leads = db.getLeadsByConversation(id);
  return res.json({ success: true, conversation, messages, messages_total: total, leads });
});

const CONVERSATION_PATCHABLE = ['state', 'assigned_agent', 'ai_active', 'notes'];

/**
 * Covers "assign agent" (assigned_agent), "take over" (ai_active=false +
 * state=HUMAN_HANDOFF, sent as two fields in one request), "return to AI"
 * (ai_active=true + state=COLLECTING_REQUIREMENTS), and internal notes —
 * all product spec §19 admin actions, applied through the exact same
 * validated functions services/openai.js's buyer assistant uses, so an
 * admin action can never leave the conversation in a state the AI itself
 * couldn't have reached.
 */
router.patch('/conversations/:id', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id) || !db.getConversation(id)) {
    return res.status(404).json({ success: false, error: 'Conversation not found.' });
  }

  const body = req.body || {};
  const unknownKeys = Object.keys(body).filter((k) => !CONVERSATION_PATCHABLE.includes(k));
  if (unknownKeys.length) {
    return res.status(400).json({ success: false, error: `Unknown field(s): ${unknownKeys.join(', ')}` });
  }

  try {
    if (body.state !== undefined) {
      db.updateConversationState(id, body.state);
    }
    if (body.ai_active !== undefined) {
      db.setConversationAiActive(id, Boolean(body.ai_active));
    }
    if (body.assigned_agent !== undefined) {
      db.assignConversationAgent(id, body.assigned_agent);
    }
    if (body.notes !== undefined) {
      db.updateConversationNotes(id, body.notes);
    }
    return res.json({ success: true, conversation: db.getConversation(id) });
  } catch (err) {
    // A rejected state transition is a real, expected outcome (the agent's
    // UI should show why), not a 500 — see conversationState.js's own error
    // messages for what this looks like.
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * A human agent sending a manual reply from the dashboard — the "take
 * over" flow's actual point: once ai_active is false, this is the only way
 * a reply goes out for this conversation.
 */
router.post('/conversations/:id/reply', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const conversation = Number.isFinite(id) ? db.getConversation(id) : null;
  if (!conversation) {
    return res.status(404).json({ success: false, error: 'Conversation not found.' });
  }

  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text) {
    return res.status(400).json({ success: false, error: 'text is required.' });
  }

  try {
    await chakra.sendWhatsAppMessage(conversation.wa_id, text);
  } catch (err) {
    console.error(`[admin] manual reply to conversation #${id} failed to send: ${err.message}`);
    return res.status(502).json({ success: false, error: 'WhatsApp send failed — message was not recorded.' });
  }

  const message = db.recordMessage(id, 'outbound', { text, sender: 'agent' });
  return res.json({ success: true, message });
});

// ---------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------

router.get('/leads', (req, res) => {
  const {
    status, property_ids: propertyIdsRaw, assigned_agent: assignedAgent,
    agent_id: agentIdRaw, matched_agent_id: matchedAgentIdRaw, wa_id: waId, q, unassigned, limit, offset,
  } = req.query;

  if (status && !db.LEAD_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, error: `Invalid status '${status}'.` });
  }

  let agentId;
  if (agentIdRaw !== undefined) {
    agentId = Number.parseInt(agentIdRaw, 10);
    if (!Number.isFinite(agentId)) {
      return res.status(400).json({ success: false, error: 'agent_id must be a real integer.' });
    }
  }

  // Requests the automated dispatcher pushed to this agency (lead_matches).
  // A fourth ownership signal, OR'd with the three above — see
  // services/db.js's listLeads.
  let matchedAgentId;
  if (matchedAgentIdRaw !== undefined) {
    matchedAgentId = Number.parseInt(matchedAgentIdRaw, 10);
    if (!Number.isFinite(matchedAgentId)) {
      return res.status(400).json({ success: false, error: 'matched_agent_id must be a real integer.' });
    }
  }

  // Agent dashboard's Lead Activity Stream — comma-separated real Postgres
  // properties.id values, scoping the stream to one agent's own listings.
  let propertyIds;
  if (propertyIdsRaw) {
    propertyIds = String(propertyIdsRaw)
      .split(',')
      .map((id) => Number.parseInt(id, 10))
      .filter(Number.isFinite);
    if (propertyIds.length === 0) {
      return res.status(400).json({ success: false, error: 'property_ids must contain at least one valid id.' });
    }
  }

  // Customer inquiry history (web/) — scopes the stream to one customer's
  // own submitted leads. Same digits-only wa_id shape POST /send-whatsapp
  // already validates, since a lead's wa_id is always a real WhatsApp number.
  if (waId !== undefined && !/^\d{7,15}$/.test(String(waId))) {
    return res.status(400).json({ success: false, error: 'wa_id must be a real digits-only WhatsApp number.' });
  }

  try {
    const page = db.listLeads({
      status, propertyIds, assignedAgent, agentId, matchedAgentId, waId,
      q: typeof q === 'string' ? q.slice(0, 100) : undefined,
      unassigned: unassigned === '1' || unassigned === 'true',
      limit, offset,
    });
    // An agency reaching a request only through the matching sees the
    // customer's name and number once it has claimed it, plus its own match
    // (wave, claim, how many agencies took it) — services/leadClaims.js.
    if (Number.isFinite(matchedAgentId)) {
      page.data = page.data.map((lead) => {
        const match = db.getLeadMatchForAgent(lead.id, matchedAgentId);
        if (!match) return lead;
        const ownedOtherwise = (propertyIds || []).includes(Number(lead.property_id))
          || (assignedAgent && lead.assigned_agent === assignedAgent)
          || (Number.isFinite(agentId) && Number(lead.agent_id) === agentId);
        return leadClaims.redactForMatchedAgency(lead, match, {
          ownedOtherwise, claims: db.countLeadClaims(lead.id),
        });
      });
    }
    return res.json({ success: true, ...page });
  } catch (err) {
    console.error(`[admin] GET /leads failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read leads.' });
  }
});

/**
 * Agent storefront's "Demandez ce bien à cet agent" inquiry form (web/) —
 * a real visitor-initiated lead, same table/shape every other lead already
 * uses (buyer-conversation tool calls, etc.), not a separate mechanism.
 * wa_id is required (matches db.createLead's own invariant) since the whole
 * point of a lead is the agent following up on WhatsApp.
 */
// ---------------------------------------------------------------------------
// /projets enquiries (services/projectEnquiry.js) — the web form on a project
// page. The project is re-read under the public gate there, so a crafted id
// for an unpublished project is a 404, and the developer is alerted only on a
// verified, routing-enabled number. Never dispatched to ranked agencies.
// ---------------------------------------------------------------------------
router.post('/project-enquiries', async (req, res) => {
  const {
    development_id: developmentId, wa_id: waId, name, interest, message,
  } = req.body || {};
  if (!/^\d{7,15}$/.test(String(waId || '').replace(/\D/g, ''))) {
    return res.status(400).json({ success: false, error: 'wa_id is required.' });
  }
  try {
    const result = await handleProjectEnquiry({ developmentId, waId, name, interest, message });
    if (!result.ok) {
      const status = result.error === 'Project not found.' ? 404 : 400;
      return res.status(status).json({ success: false, error: result.error });
    }
    return res.status(201).json({
      success: true,
      lead: result.lead,
      developer_notified: result.developerNotified,
      ops_notified: result.opsNotified,
    });
  } catch (err) {
    console.error(`[admin] POST /project-enquiries failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Enquiry could not be recorded.' });
  }
});

// A one-line heads-up to Lukka Place's desk (OPS_WHATSAPP_NUMBER, read at call
// time) — used by web when a developer submits a project for review. Unset
// number → 200 with sent:false, never an error: the project is still in the
// /admin/projets queue, which is the record; this message is a courtesy.
router.post('/ops-notify', async (req, res) => {
  const message = String((req.body || {}).message || '').trim();
  if (!message || message.length > 1000) {
    return res.status(400).json({ success: false, error: 'message is required (max 1000 chars).' });
  }
  const ops = opsDesk.opsNumber();
  if (!ops) return res.json({ success: true, sent: false, reason: 'OPS_WHATSAPP_NUMBER is not set' });
  try {
    await deskAlert.sendDeskAlert(ops, message, { label: 'ops-notify' });
    return res.json({ success: true, sent: true });
  } catch (err) {
    console.error(`[admin] ops-notify failed: ${err.message}`);
    return res.json({ success: true, sent: false, reason: 'send failed' });
  }
});

// A listing typed in the agent dashboard just entered the approval queue:
// WhatsApp the owners a link to it (services/moderationAlerts.js — once per
// listing). Always 200 unless the body is invalid: the queue is the record.
router.post('/moderation-alert', async (req, res) => {
  const body = req.body || {};
  const propertyId = Number.parseInt(body.property_id, 10);
  if (!Number.isInteger(propertyId) || propertyId <= 0) {
    return res.status(400).json({ success: false, error: 'property_id is required.' });
  }
  const result = await require('../services/moderationAlerts').alertPendingListing({
    propertyId,
    type: body.type,
    purpose: body.purpose,
    place: body.place,
    price: body.price,
    currency: body.currency,
    pricePeriod: body.price_period,
    photoCount: body.photo_count,
    agentName: body.agent_name,
    source: 'site',
  });
  return res.json({ success: true, ...result });
});

// A listing written by the web forms (agent dashboard, admin console) never
// passes through syncListingToPostgres, so it was never located: locate it
// from its stored row (services/geocoding.js geocodeStoredProperty). `replace`
// when its quartier / reference / commune changed. Web calls it without
// waiting; a failure only leaves the listing on its commune, as before.
router.post('/properties/:id/geocode', async (req, res) => {
  const propertyId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(propertyId) || propertyId <= 0) {
    return res.status(400).json({ success: false, error: 'invalid property id' });
  }
  const pg = require('../services/postgres');
  if (!pg.isConfigured()) return res.status(503).json({ success: false, error: 'Postgres is not configured' });
  try {
    const result = await require('../services/geocoding').geocodeStoredProperty(pg.getPool(), propertyId, {
      replace: req.body?.replace === true,
    });
    console.log(`[geocoding] property #${propertyId} (web): ${result.status}${result.query ? ` via "${result.query}"` : ''}`);
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error(`[geocoding] property #${propertyId} (web) failed: ${err.message}`);
    return res.status(502).json({ success: false, error: err.message });
  }
});

// Demand report — what customers asked for, by commune × transaction ×
// bedrooms × budget band (db.getDemandReport). `days` 7..365, default 90.
router.get('/demand-report', (req, res) => {
  const days = Math.min(365, Math.max(7, Number.parseInt(req.query.days, 10) || 90));
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  try {
    return res.json({ success: true, days, ...db.getDemandReport({ since, limit: req.query.limit }) });
  } catch (err) {
    console.error(`[admin] GET /demand-report failed: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// A move story is a few short phrases; anything longer is not one.
const MAX_MOVE_STORY = 500;

router.post('/leads', (req, res) => {
  const {
    wa_id: waId,
    name,
    source,
    property_id: propertyId,
    assigned_agent: assignedAgent,
    requirements_summary: requirementsSummary,
    // Agent Demand Feed needs these as real structured columns to filter on
    // (commune, budget, bedrooms) — previously only web/'s "Trouver pour
    // moi" form folded them into requirements_summary as free text and
    // never forwarded the structured values this far, which silently broke
    // commune-based routing for every request submitted that way.
    transaction_type: transactionType,
    commune,
    // Every commune the customer picked (services/leadCommunes.js). Before
    // this, only the first reached the engine, and the agencies covering the
    // rest were never pushed the request.
    communes: communesRaw,
    price_min: priceMin,
    price_max: priceMax,
    bedrooms,
    // The agent a profile enquiry is addressed to (web's agents/[id] form).
    agent_id: agentIdRaw,
    // The customer's move story (web "Mon déménagement"), French text.
    move_story: moveStoryRaw,
    // The city, for a request that names no commune (2026-11-16): it is
    // then offered to the agencies of that city (leadDispatch cityWideOf).
    city: cityRaw,
  } = req.body || {};
  if (!waId) {
    return res.status(400).json({ success: false, error: 'wa_id is required.' });
  }
  const profileAgentId = Number.parseInt(agentIdRaw, 10);
  const isProfileEnquiry = (source || 'agent-profile-inquiry') === agentProfileEnquiry.SOURCE
    && Number.isFinite(profileAgentId) && profileAgentId > 0;

  const requestedCommunes = normaliseLeadCommunes(communesRaw, commune);

  try {
    const lead = db.createLead({
      wa_id: waId,
      name: name || null,
      source: source || 'agent-profile-inquiry',
      property_id: propertyId ?? null,
      assigned_agent: assignedAgent || null,
      requirements_summary: requirementsSummary || null,
      transaction_type: transactionType || null,
      commune: requestedCommunes[0] || null,
      communes: requestedCommunes.length > 1 ? JSON.stringify(requestedCommunes) : null,
      price_min: priceMin ?? null,
      price_max: priceMax ?? null,
      bedrooms: bedrooms ?? null,
      move_story: typeof moveStoryRaw === 'string' && moveStoryRaw.trim()
        ? moveStoryRaw.replace(/\s+/g, ' ').trim().slice(0, MAX_MOVE_STORY)
        : null,
      // Canonical only; an unknown city is not said (services/cities.js).
      city: typeof cityRaw === 'string' ? resolveCity(cityRaw) : null,
    });

    // AUTOMATED AGENT MATCHING — the event trigger.
    //
    // Every customer request that reaches this endpoint (the Espace Client's
    // "Trouver pour moi" form and the agent-profile inquiry form both post
    // here) is immediately ranked against the real agencies covering its
    // commune and pushed to the best seven on WhatsApp. This is the whole
    // difference between the matching service working and not working: it
    // fires on creation, rather than waiting for an agent to open a feed.
    //
    // Fire-and-forget, after the row is committed and outside the response:
    // the customer's confirmation must not wait on seven outbound WhatsApp
    // sends, and a dispatch failure must never turn a successfully-saved
    // request into a 400. See services/leadDispatch.js's failure posture.
    dispatchLeadInBackground(lead);

    // A profile enquiry names one agent and no commune, so the dispatch above
    // skips it; this tells that agent and the desk instead
    // (services/agentProfileEnquiry.js).
    if (isProfileEnquiry) {
      agentProfileEnquiry.notifyAgentProfileEnquiryInBackground({ lead, agentId: profileAgentId });
    }

    return res.status(201).json({ success: true, lead });
  } catch (err) {
    console.error(`[admin] POST /leads failed: ${err.message}`);
    return res.status(400).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Agent Demand Feed — open "Trouver pour moi" requests + multi-agent
// pitching. Registered before GET /leads/:id so 'open'/'proposals' are
// never swallowed as an :id value.
// ---------------------------------------------------------------------------

router.get('/leads/open', (req, res) => {
  const { communes: communesRaw, limit } = req.query;
  const communes = communesRaw ? String(communesRaw).split(',').filter(Boolean) : undefined;

  try {
    const page = db.listOpenLeads({ communes, limit });
    // The actual privacy boundary: an agent who hasn't pitched (or been
    // assigned) a lead must never receive its real phone/name over the
    // wire, not just have the UI choose not to render them.
    const data = page.data.map(({ wa_id, name, ...rest }) => rest);
    return res.json({ success: true, ...page, data });
  } catch (err) {
    console.error(`[admin] GET /leads/open failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read open leads.' });
  }
});

/**
 * The matching console's data. One round trip rather than five endpoints —
 * every figure on that page comes from the same window and would be
 * incoherent if the requests raced.
 *
 * Registered ahead of GET /leads/:id, like 'open' and 'proposals-usage', so
 * 'matching-stats' is never parsed as a lead id.
 */
router.get('/leads/matching-stats', (req, res) => {
  const days = Number.parseInt(req.query.days, 10);
  const window = Number.isFinite(days) ? Math.min(Math.max(days, 1), 365) : 30;
  const since = new Date(Date.now() - window * 24 * 60 * 60 * 1000).toISOString();

  try {
    return res.json({ success: true, days: window, ...db.getMatchingStats({ since }) });
  } catch (err) {
    console.error(`[admin] GET /leads/matching-stats failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read matching stats.' });
  }
});

function windowStart(daysRaw, fallback = 30) {
  const days = Number.parseInt(daysRaw, 10);
  const window = Number.isFinite(days) ? Math.min(Math.max(days, 1), 365) : fallback;
  return { window, since: new Date(Date.now() - window * 24 * 60 * 60 * 1000).toISOString() };
}

/** /admin/matching's paginated (request × agency) table — see db.listLeadMatches. */
router.get('/lead-matches', (req, res) => {
  const { window, since } = windowStart(req.query.days);
  const {
    commune, budget_min: budgetMin, budget_max: budgetMax, min_score: minScore, status, agent_id: agentId, limit, offset,
  } = req.query;
  try {
    const page = db.listLeadMatches({ since, commune, budgetMin, budgetMax, minScore, status, agentId, limit, offset });
    return res.json({ success: true, days: window, ...page });
  } catch (err) {
    if (/^Invalid/.test(err.message)) return res.status(400).json({ success: false, error: err.message });
    console.error(`[admin] GET /lead-matches failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read lead matches.' });
  }
});

/**
 * Enquiry/viewing counts for a page of customers (/admin/customers). Registered
 * ahead of GET /leads/:id so 'counts' is never parsed as a lead id.
 */
router.get('/leads/counts', (req, res) => {
  const waIds = String(req.query.wa_ids || '').split(',').filter(Boolean);
  if (waIds.length > 200) {
    return res.status(400).json({ success: false, error: 'At most 200 wa_ids per request.' });
  }
  try {
    return res.json({ success: true, counts: db.countLeadsByWaIds(waIds) });
  } catch (err) {
    console.error(`[admin] GET /leads/counts failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not count leads.' });
  }
});

/**
 * /admin/telemetry's performance cards. The configuration flags are read at
 * call time, like OPS_WHATSAPP_NUMBER everywhere else, so pointing ops at a new
 * handset shows up here without a restart.
 */
router.get('/lead-analytics', (req, res) => {
  const { window, since } = windowStart(req.query.days);
  try {
    return res.json({
      success: true,
      days: window,
      ...db.getLeadAnalytics({ since }),
      config: {
        opsNumberConfigured: Boolean(opsDesk.opsNumber()),
        templates: {
          leadMatch: chakra.templateConfigured(process.env.AGENT_LEAD_MATCH_TEMPLATE || null),
          viewingRequest: chakra.templateConfigured(process.env.VIEWING_REQUEST_TEMPLATE || null),
          otp: chakra.templateConfigured(process.env.AGENT_OTP_TEMPLATE || null),
        },
      },
    });
  } catch (err) {
    console.error(`[admin] GET /lead-analytics failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read lead analytics.' });
  }
});

/**
 * /admin/interactions — every customer → agent interaction this engine
 * recorded in the window (enquiries, profile and project requests, visit
 * requests, desk introductions). The storefront taps live in Postgres; web
 * adds them and attributes the listing-only rows (db.getInteractionCounts).
 */
router.get('/interaction-counts', (req, res) => {
  const { window, since } = windowStart(req.query.days);
  try {
    return res.json({ success: true, days: window, ...db.getInteractionCounts({ since }) });
  } catch (err) {
    console.error(`[admin] GET /interaction-counts failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read interaction counts.' });
  }
});

/**
 * /admin/contacts' engine half (db.listContactLog): enquiries, desk
 * introductions, visit requests and tap alerts in the window, one row each.
 * Read-only; carries customers' numbers, so it stays behind the API key.
 */
router.get('/contact-log', (req, res) => {
  const { window, since } = windowStart(req.query.days);
  try {
    return res.json({ success: true, days: window, ...db.listContactLog({ since, limit: req.query.limit }) });
  } catch (err) {
    console.error(`[admin] GET /contact-log failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read the contact log.' });
  }
});

/**
 * "Mise en relation" — the desk records that it put a customer in touch with
 * an agent outside the site (services/teamIntroduction.js). Sends nothing.
 */
router.post('/team-introductions', (req, res) => {
  try {
    const result = teamIntroduction.recordIntroduction(req.body || {});
    if (!result.ok) return res.status(400).json({ success: false, error: result.error, code: result.error });
    return res.status(201).json({ success: true, lead: result.lead });
  } catch (err) {
    console.error(`[admin] POST /team-introductions failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not record the introduction.' });
  }
});

/** The engine half of the console's work queues and sidebar badges. Cheap: indexed COUNTs. */
router.get('/work-queues', (req, res) => {
  try {
    return res.json({ success: true, counts: db.getWorkQueueCounts() });
  } catch (err) {
    console.error(`[admin] GET /work-queues failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read work queues.' });
  }
});

/**
 * /admin/health — what an operator needs to see before a customer notices:
 * whether the scheduled jobs are succeeding, whether WhatsApp traffic is still
 * arriving, whether sends are failing, and which delivery settings are missing.
 */
router.get('/health', (req, res) => {
  try {
    return res.json({
      success: true,
      ...db.getEngineHealth(),
      process: {
        uptimeSeconds: Math.round(process.uptime()),
        node: process.version,
        memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      },
      config: {
        opsNumberConfigured: Boolean(opsDesk.opsNumber()),
        // Whether the desk can actually hear us right now (24h window), not
        // just whether a number is set. services/opsDesk.js.
        opsDesk: opsDesk.deskStatus(),
        templates: {
          leadMatch: chakra.templateConfigured(process.env.AGENT_LEAD_MATCH_TEMPLATE || null),
          viewingRequest: chakra.templateConfigured(process.env.VIEWING_REQUEST_TEMPLATE || null),
          otp: chakra.templateConfigured(process.env.AGENT_OTP_TEMPLATE || null),
        },
      },
    });
  } catch (err) {
    console.error(`[admin] GET /health failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read engine health.' });
  }
});

router.get('/leads/proposals', (req, res) => {
  const { lead_ids: leadIdsRaw } = req.query;
  if (!leadIdsRaw) {
    return res.status(400).json({ success: false, error: 'lead_ids is required.' });
  }
  const leadIds = String(leadIdsRaw)
    .split(',')
    .map((id) => Number.parseInt(id, 10))
    .filter(Number.isFinite);

  try {
    const proposals = db.getLeadProposals(leadIds);
    return res.json({ success: true, proposals });
  } catch (err) {
    console.error(`[admin] GET /leads/proposals failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read proposals.' });
  }
});

/**
 * Agent Demand Feed's monthly pitch quota — a real count of this agent's own
 * lead_proposals rows since `since`. Registered before GET /leads/:id so
 * 'proposals-usage' is never parsed as a lead id, same reason
 * 'open'/'proposals' above are.
 */
router.get('/leads/proposals-usage', (req, res) => {
  const agentId = Number.parseInt(req.query.agent_id, 10);
  const since = String(req.query.since || '');
  if (!Number.isFinite(agentId)) {
    return res.status(400).json({ success: false, error: 'agent_id is required.' });
  }
  if (!since || Number.isNaN(new Date(since).getTime())) {
    return res.status(400).json({ success: false, error: 'since must be a valid ISO timestamp.' });
  }

  try {
    const used = db.countAgentProposalsSince({ agentId, since });
    return res.json({ success: true, used, since });
  } catch (err) {
    console.error(`[admin] GET /leads/proposals-usage failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read pitch usage.' });
  }
});

router.post('/leads/:id/proposals', (req, res) => {
  const leadId = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(leadId) || !db.getLead(leadId)) {
    return res.status(404).json({ success: false, error: 'Lead not found.' });
  }

  const agentId = Number.parseInt(req.body?.agent_id, 10);
  const propertyId = Number.parseInt(req.body?.property_id, 10);
  if (!Number.isFinite(agentId) || !Number.isFinite(propertyId)) {
    return res.status(400).json({ success: false, error: 'agent_id and property_id are required.' });
  }

  try {
    const proposal = db.createLeadProposal({ leadId, agentId, propertyId });
    // A proposal from a matched agency that had not tapped "Je m'en occupe"
    // is its claim (services/leadClaims.js), while a place is left.
    leadClaims.claimOnProposal({ leadId, agentId });
    return res.status(201).json({ success: true, proposal });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * Which agencies the automated dispatcher pushed a request to, and whether
 * each was actually reached. The admin lead detail page renders this — a
 * matching engine nobody can inspect is a matching engine nobody trusts.
 *
 * Unlike '/leads/open' and '/leads/proposals' above, this one does NOT need
 * to be declared before '/leads/:id' — the paths differ in segment count, so
 * '/leads/:id' cannot match '/leads/7/matches'. It sits here to keep every
 * /leads/* sub-resource together.
 */
router.get('/leads/:id/matches', (req, res) => {
  const leadId = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(leadId) || !db.getLead(leadId)) {
    return res.status(404).json({ success: false, error: 'Lead not found.' });
  }
  try {
    return res.json({ success: true, matches: db.getLeadMatches(leadId) });
  } catch (err) {
    console.error(`[admin] GET /leads/${leadId}/matches failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read matches.' });
  }
});

/**
 * Manual re-dispatch, for the two cases the automatic trigger can't cover:
 * a request that arrived before any agency covered its commune, and one
 * whose commune an admin has since corrected.
 *
 * Awaited, not fire-and-forget like the creation-time trigger — an admin
 * clicking "Relancer la diffusion" is asking a question ("how many did that
 * reach?") and deserves the real answer rather than a 202 and a log line.
 * Already-notified agencies are skipped by the UNIQUE(lead_id, agent_id)
 * constraint, so this is safe to press twice.
 */
router.post('/leads/:id/dispatch', async (req, res) => {
  const leadId = Number.parseInt(req.params.id, 10);
  const lead = Number.isFinite(leadId) ? db.getLead(leadId) : null;
  if (!lead) {
    return res.status(404).json({ success: false, error: 'Lead not found.' });
  }
  try {
    // "Relancer la diffusion" sends the next wave now (the first one for a
    // request never dispatched, or one whose commune was just corrected),
    // reopening a request closed for lack of agencies.
    if (db.countLeadClaims(leadId) < MAX_CLAIMS) {
      db.db.prepare('UPDATE leads SET dispatch_closed_at = NULL WHERE id = ?').run(leadId);
    }
    const result = await dispatchLead(lead);
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error(`[admin] POST /leads/${leadId}/dispatch failed: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * The agent dashboard's answer to a request alert: "Je m'en occupe" or "Pas
 * dispo" (services/leadClaims.js). `agent_id` is the signed-in agent, set by
 * web from its session; only that agent's own match can be answered. A claim
 * returns the customer's name and number.
 */
router.post('/leads/:id/claim', async (req, res) => {
  const leadId = Number.parseInt(req.params.id, 10);
  const agentId = Number.parseInt(req.body?.agent_id, 10);
  const answer = String(req.body?.answer || '');
  if (!Number.isFinite(leadId) || !Number.isFinite(agentId)) {
    return res.status(400).json({ success: false, error: 'lead id and agent_id are required.' });
  }
  try {
    const out = await leadClaims.answerFromDashboard({ leadId, agentId, answer });
    if (out.status) return res.status(out.status).json({ success: false, error: out.outcome });
    return res.json({ success: out.ok, ...out });
  } catch (err) {
    console.error(`[admin] POST /leads/${leadId}/claim failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not record the answer.' });
  }
});

/**
 * The customer's answer to the 24 h follow-up from the Espace Client
 * (web /compte/client/suivi/<id>): `{answer: YES|NOT_YET|NO_LONGER, wa_ids}`.
 * `wa_ids` are the customer's account numbers (web reads them from the
 * session); a request that is not theirs answers 404 like a missing one.
 */
router.post('/leads/:id/followup-answer', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const waIds = Array.isArray(req.body?.wa_ids) ? req.body.wa_ids.map((w) => String(w).replace(/\D/g, '')).filter((w) => /^\d{7,15}$/.test(w)).slice(0, 10) : [];
  if (!Number.isFinite(id) || waIds.length === 0) {
    return res.status(400).json({ success: false, error: 'a lead id and the customer’s wa_ids are required.' });
  }
  try {
    const result = await requestFollowup.recordAnswer({ leadId: id, answer: req.body?.answer, waIds, channel: 'web' });
    if (!result.ok) {
      const status = result.reason === 'unknown-request' ? 404 : 400;
      return res.status(status).json({ success: false, error: result.reason });
    }
    return res.json({ success: true, answer: result.answer, unchanged: Boolean(result.unchanged) });
  } catch (err) {
    console.error(`[admin] follow-up answer for lead #${id} failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not record the answer.' });
  }
});

router.get('/leads/:id', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const lead = Number.isFinite(id) ? db.getLead(id) : null;
  if (!lead) {
    return res.status(404).json({ success: false, error: 'Lead not found.' });
  }
  return res.json({ success: true, lead });
});

// Console "Supprimer" on a prospect: the lead, its visit requests, matches and
// proposals (db.deleteLead, one transaction). 404 for an unknown id.
router.delete('/leads/:id', (req, res) => {
  try {
    const removed = db.deleteLead(req.params.id);
    if (!removed) return res.status(404).json({ success: false, error: 'Lead not found.' });
    console.log(`[admin] lead #${req.params.id} deleted (${removed.visits} visit request(s) with it)`);
    return res.json({ success: true, visits: removed.visits });
  } catch (err) {
    console.error(`[admin] DELETE /leads/${req.params.id} failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Lead could not be deleted.' });
  }
});

router.patch('/leads/:id', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const existingLead = Number.isFinite(id) ? db.getLead(id) : null;
  if (!existingLead) {
    return res.status(404).json({ success: false, error: 'Lead not found.' });
  }

  const {
    status,
    agent_id: agentId,
    assigned_agent: assignedAgent,
    // Customer-side "Modifier ma recherche" edit (web/'s Messages & Visites)
    // — the same structured columns POST /leads already accepts, now
    // writable after the fact. requirements object keys mirror
    // db.LEAD_REQUIREMENT_FIELDS exactly.
    transaction_type: transactionType,
    commune,
    communes: communesRaw,
    quartier,
    price_min: priceMin,
    price_max: priceMax,
    bedrooms,
    requirements_summary: requirementsSummary,
  } = req.body || {};
  const requirementsPatch = {
    transaction_type: transactionType,
    commune,
    quartier,
    price_min: priceMin,
    price_max: priceMax,
    bedrooms,
    requirements_summary: requirementsSummary,
  };

  // A patch that touches location rewrites BOTH columns together, so a
  // single-commune edit can never leave a stale multi-commune list behind it.
  const previousCommunes = leadCommunes(existingLead);
  let nextCommunes = null;
  if (communesRaw !== undefined || commune !== undefined) {
    nextCommunes = normaliseLeadCommunes(communesRaw, commune);
    requirementsPatch.commune = nextCommunes[0] ?? null;
    requirementsPatch.communes = nextCommunes.length > 1 ? JSON.stringify(nextCommunes) : null;
  }
  const hasRequirementsPatch = Object.values(requirementsPatch).some((v) => v !== undefined);

  if (status === undefined && agentId === undefined && assignedAgent === undefined && !hasRequirementsPatch) {
    return res.status(400).json({
      success: false,
      error: 'status, agent_id, assigned_agent, or a requirements field is required.',
    });
  }

  // Commune-sensitive reset: decided here, against the row fetched *before*
  // any write above, never from anything the caller asserts — a client
  // claiming "commune changed" is not trustworthy, the engine's own before/
  // after comparison is. Only fires when this patch actually carries a
  // commune (every other PATCH caller — status changes, Request Assignment
  // Routing — never touches this field, so `undefined` correctly means
  // "leave it alone", same as updateLeadRequirements' own convention.
  //
  // With several communes per request, "changed" means a commune the request
  // named is gone: a proposal does not record which commune it was pitched
  // for, so any removal may have made one irrelevant. A pure addition keeps
  // every proposal (each was pitched for a commune still wanted) and instead
  // pushes the request to the agencies covering the new commune.
  const communeChanged = nextCommunes !== null && communesRemoved(previousCommunes, nextCommunes);
  const addedCommunes = nextCommunes !== null ? communesAdded(previousCommunes, nextCommunes) : [];

  try {
    if (status !== undefined) db.updateLeadStatus(id, status);
    // Admin dashboard's Request Assignment Routing — web/ resolves the real
    // agent's display name before calling this (it has Postgres access to
    // agent_infos, which this SQLite-only engine doesn't), so both fields
    // arrive together; agentId: null explicitly un-assigns.
    if (agentId !== undefined || assignedAgent !== undefined) {
      db.assignLead(id, { agentId: agentId ?? null, assignedAgent: assignedAgent ?? null });
    }
    if (hasRequirementsPatch) db.updateLeadRequirements(id, requirementsPatch);
    // Runs after updateLeadRequirements so the reset's own status='NEW' /
    // pitches_count=0 win over anything the requirements patch itself set —
    // a stale pitch count is exactly what this is meant to fix.
    if (communeChanged) db.resetLeadProposals(id);
    const updatedLead = db.getLead(id);
    // Idempotent on (lead_id, agent_id): an agency already pushed this request
    // is skipped, so only the new commune's agencies hear about it.
    if (addedCommunes.length > 0) dispatchLeadInBackground(updatedLead);
    return res.json({ success: true, lead: updatedLead, proposals_reset: communeChanged });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Viewing requests — the agent dashboard's Visit Scheduler. Same
// property_ids/assigned_agent ownership-scoping convention as GET /leads
// above (see db.listViewingRequestsForOwner's doc comment for why this has
// to go through the parent lead, one hop, since viewing_requests carries no
// agent column of its own).
// ---------------------------------------------------------------------------

/**
 * Public "Demander une visite" form (web/app/(site)/listings/[id] — a real
 * visitor submitting a visit request for a specific listing, not the agent
 * dashboard). `lead_id` is required (matches db.createViewingRequest's own
 * invariant) — the caller creates the lead first via POST /leads, same
 * two-step sequence the buyer-assistant's request_viewing tool already does
 * internally (services/openai.js).
 */
router.post('/viewing-requests', (req, res) => {
  const {
    lead_id: leadId, property_id: propertyId, requested_time: requestedTime, preferred_slot_at: preferredSlotRaw,
    // 'video' = a WhatsApp video call instead of a visit on site (db.normalizeVisitMode).
    visit_mode: visitMode,
  } = req.body || {};
  const numericLeadId = Number.parseInt(leadId, 10);
  if (!Number.isFinite(numericLeadId) || !db.getLead(numericLeadId)) {
    return res.status(400).json({ success: false, error: 'lead_id must reference a real lead.' });
  }
  // The listing page's picker (web VisitSlotPicker) sends the exact instant;
  // older pages send only the phrase. A present-but-invalid slot is refused.
  let preferredSlotAt = null;
  if (preferredSlotRaw !== undefined && preferredSlotRaw !== null && preferredSlotRaw !== '') {
    const resolved = resolvePreferredSlotInput(preferredSlotRaw);
    if (resolved.error) return res.status(400).json({ success: false, error: resolved.error });
    preferredSlotAt = resolved.value;
  }

  try {
    // Same customer, same listing, still unanswered: the form was sent again
    // (a new time, a double tap). That request takes the new time and the
    // agent is not alerted twice (2026-11-11, visits #21/#22).
    const open = db.findPendingViewingFor({ waId: db.getLead(numericLeadId)?.wa_id, propertyId });
    if (open) {
      const viewingRequest = db.refreshPendingViewing(open.id, { requestedTime, preferredSlotAt, visitMode });
      console.log(`[admin] POST /viewing-requests: request #${open.id} on property #${propertyId} repeated — updated, no new alert`);
      return res.status(200).json({ success: true, viewingRequest, reused: true });
    }

    const viewingRequest = db.createViewingRequest({ leadId: numericLeadId, propertyId, requestedTime, preferredSlotAt, visitMode });
    // The lead IS a visit request now. Without this the web form's leads sat at
    // NEW forever, and the customer's own account could not show them as visits.
    db.markLeadViewingRequested(numericLeadId);

    // THE SEND THE LISTING PAGE ALREADY PROMISES.
    //
    // "Votre demande de visite a été envoyée — l'agent vous répondra sur
    // WhatsApp" was printed by web/app/(site)/listings/[id] the moment this
    // row committed, while nothing anywhere sent anything. Fire-and-forget,
    // after the commit, for the same reason dispatchLeadInBackground is:
    // the row is the transaction that matters and the visitor's confirmation
    // must not wait on an outbound WhatsApp round trip.
    notifyViewingRequestInBackground({
      viewingRequest,
      lead: db.getLead(numericLeadId),
      propertyId,
    });

    return res.status(201).json({ success: true, viewingRequest });
  } catch (err) {
    console.error(`[admin] POST /viewing-requests failed: ${err.message}`);
    return res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/viewing-requests', (req, res) => {
  const { status, property_ids: propertyIdsRaw, assigned_agent: assignedAgent, limit, offset } = req.query;

  if (status && !db.VIEWING_REQUEST_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, error: `Invalid status '${status}'.` });
  }

  let propertyIds;
  if (propertyIdsRaw) {
    propertyIds = String(propertyIdsRaw)
      .split(',')
      .map((id) => Number.parseInt(id, 10))
      .filter(Number.isFinite);
    if (propertyIds.length === 0) {
      return res.status(400).json({ success: false, error: 'property_ids must contain at least one valid id.' });
    }
  }

  try {
    const page = db.listViewingRequestsForOwner({ propertyIds, assignedAgent, status, limit, offset });
    // The engine's own reading of the customer's phrase, relative to when they
    // wrote it (visitSchedule.requestedSlotAt) — the agent dashboard prefills
    // its confirmation with it and flags a request whose asked-for time has
    // gone by unanswered. Computed here so web/ never re-implements the parser.
    const data = page.data.map((row) => ({
      ...row,
      // A structured pick wins while the request is still the customer's own.
      requested_slot_at: (row.status === 'PENDING' && row.preferred_slot_at)
        || requestedSlotAt(row.requested_time, row.created_at, { utcOffset: utcOffsetForCommune(row.commune || null) }),
    }));
    return res.json({ success: true, ...page, data });
  } catch (err) {
    console.error(`[admin] GET /viewing-requests failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read viewing requests.' });
  }
});

const CUSTOMER_WA_ID = /^\d{7,15}$/;

/** "Mes visites": at most this many listings in one submission. */
const VISIT_BATCH_MAX = 4;
const VISIT_BATCH_PER_HOUR = 1;

/**
 * POST /admin/viewing-requests/batch — "Mes visites", up to four listings in one
 * go (web's visit cart). Body: { wa_id, name?, items: [{ property_id,
 * preferred_slot_at, requested_time }] }. web re-reads every listing under the
 * public gate before calling this.
 *
 * One lead + one viewing request per listing, sharing a batch id, so each is
 * an ordinary request everywhere else (agent inbox, SLA, check-in). Each
 * listing's OWN agent is alerted about their listing only — never the other
 * listings, never competing agencies (the leadDispatch separation rule). The
 * desk gets ONE summary instead of four copies. One batch per number per hour.
 */
router.post('/viewing-requests/batch', (req, res) => {
  const { wa_id: waId, name } = req.body || {};
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!CUSTOMER_WA_ID.test(String(waId || ''))) {
    return res.status(400).json({ success: false, error: 'wa_id must be 7-15 digits.' });
  }
  if (items.length < 1 || items.length > VISIT_BATCH_MAX) {
    return res.status(400).json({ success: false, error: `items must hold 1 to ${VISIT_BATCH_MAX} listings.` });
  }
  const now = new Date();
  const parsed = [];
  const seen = new Set();
  for (const item of items) {
    const propertyId = Number.parseInt(item?.property_id, 10);
    if (!Number.isSafeInteger(propertyId) || propertyId <= 0 || seen.has(propertyId)) {
      return res.status(400).json({ success: false, error: 'Each item needs a distinct numeric property_id.' });
    }
    seen.add(propertyId);
    const slot = resolvePreferredSlotInput(item?.preferred_slot_at, now);
    if (slot.error) return res.status(400).json({ success: false, error: slot.error, property_id: propertyId });
    const requestedTime = String(item?.requested_time || formatSlotFr(slot.value) || '').trim().slice(0, 200);
    parsed.push({ propertyId, preferredSlotAt: slot.value, requestedTime, visitMode: db.normalizeVisitMode(item?.visit_mode) });
  }
  if (db.countRecentVisitBatches(waId, new Date(now.getTime() - 3600 * 1000).toISOString()) >= VISIT_BATCH_PER_HOUR) {
    return res.status(429).json({ success: false, error: 'One multi-visit request per hour.' });
  }

  const batchId = `b${now.getTime().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const created = [];
  try {
    for (const item of parsed) {
      const lead = db.createLead({
        wa_id: String(waId),
        name: name ? String(name).trim().slice(0, 120) : null,
        source: 'listing-visit-request',
        property_id: item.propertyId,
        requirements_summary: `Demande de visite${item.visitMode === 'video' ? ' par appel vidéo' : ''} (sélection de ${parsed.length}) — créneau souhaité : ${item.requestedTime}`,
      });
      const viewingRequest = db.createViewingRequest({
        leadId: lead.id,
        propertyId: item.propertyId,
        requestedTime: item.requestedTime,
        preferredSlotAt: item.preferredSlotAt,
        batchId,
        visitMode: item.visitMode,
      });
      db.markLeadViewingRequested(lead.id);
      created.push({ lead, viewingRequest });
    }
  } catch (err) {
    console.error(`[admin] POST /viewing-requests/batch failed: ${err.message}`);
    return res.status(400).json({ success: false, error: err.message });
  }

  for (const { lead, viewingRequest } of created) {
    notifyViewingRequestInBackground({
      viewingRequest,
      lead: db.getLead(lead.id),
      propertyId: viewingRequest.property_id,
      notifyOpsCopy: false,
    });
  }
  setImmediate(() => {
    const lines = [
      `🏠 [Lukka Place] Demande de visites groupée (${created.length} biens)`,
      '',
      `Client : ${name || ''} +${String(waId).replace(/\D/g, '')}`.replace('  ', ' '),
      ...created.map(({ viewingRequest }) => `• Bien #${viewingRequest.property_id} — ${viewingRequest.requested_time}`),
      '',
      'Chaque agent a été alerté pour son propre bien uniquement.',
    ];
    notifyOps(lines.join('\n'), 'batch summary').catch(() => {});
  });

  return res.status(201).json({
    success: true,
    batchId,
    viewingRequests: created.map(({ viewingRequest }) => viewingRequest),
  });
});

/**
 * GET /admin/viewing-requests/busy-slots?property_ids=1,2&agent_id=7 — the
 * confirmed visit instants of one agent in the next 15 days (the calendar
 * shows 14 — web/lib/visitSlots.js VISIT_DAYS), for the public
 * slot picker to grey out a clash. Instants only: no customer, no listing.
 */
router.get('/viewing-requests/busy-slots', (req, res) => {
  const propertyIds = String(req.query.property_ids || '')
    .split(',')
    .map((id) => Number.parseInt(id, 10))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
  const agentId = Number.parseInt(req.query.agent_id, 10);
  const now = Date.now();
  try {
    const data = db.listBusySlots({
      propertyIds,
      agentId: Number.isSafeInteger(agentId) ? agentId : null,
      fromIso: new Date(now - 2 * 3600 * 1000).toISOString(),
      toIso: new Date(now + 15 * 86400 * 1000).toISOString(),
    });
    return res.json({ success: true, data });
  } catch (err) {
    console.error(`[admin] GET /viewing-requests/busy-slots failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read busy slots.' });
  }
});

/**
 * POST /admin/viewing-requests/:id/agent-completed — the agent dashboard's
 * "Visite effectuée" / "Pas eu lieu" (services/visitReceipt.js). Body:
 * { agent_id, outcome: 'DONE' | 'NOT_DONE' }. Status stays CONFIRMED.
 */
router.post('/viewing-requests/:id/agent-completed', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const agentId = Number.parseInt(req.body?.agent_id, 10);
  const outcome = req.body?.outcome;
  if (!Number.isFinite(id)) return res.status(404).json({ success: false, error: 'Viewing request not found.' });
  if (!Number.isFinite(agentId)) return res.status(400).json({ success: false, error: 'agent_id must be a numeric agents.id.' });
  if (!db.AGENT_VISIT_OUTCOMES.includes(outcome)) {
    return res.status(400).json({ success: false, error: `outcome must be one of: ${db.AGENT_VISIT_OUTCOMES.join(', ')}` });
  }
  try {
    const result = await visitReceipt.completeFromDashboard({ viewingRequestId: id, agentId, outcome });
    if (!result.ok) {
      const httpStatus = { 'unknown-request': 404, 'not-this-requests-agent': 403 }[result.reason] || 400;
      return res.status(httpStatus).json({ success: false, reason: result.reason });
    }
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error(`[admin] POST /viewing-requests/${id}/agent-completed failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not record the visit.' });
  }
});

/**
 * One customer's own viewing requests — web/'s Espace Client visit timeline.
 * web/ passes the signed-in account's stored phone; the same digits-only gate
 * as every other wa_id in this file.
 */
/**
 * Visit requests per listing — web's market-data export. Counts only: no
 * customer, no agent, no free text leaves the engine through this route.
 */
router.get('/viewing-requests/counts-by-property', (req, res) => {
  try {
    return res.json({ success: true, data: db.countViewingRequestsByProperty() });
  } catch (err) {
    console.error(`[admin] GET /viewing-requests/counts-by-property failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not count viewing requests.' });
  }
});

/**
 * What the agent sent for each listing — web's review mode shows it beside
 * what we extracted (services/listingSource.js). `ids` = property ids, at most
 * 100. Inbound text only; nothing is sent to anyone.
 */
router.get('/properties/sources', (req, res) => {
  const ids = listingSource.parseIds(req.query.ids);
  if (!ids.length) return res.status(400).json({ success: false, error: 'ids must list property ids.' });
  try {
    return res.json({ success: true, data: listingSource.getListingSources(ids) });
  } catch (err) {
    console.error(`[admin] GET /properties/sources failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read listing sources.' });
  }
});

router.get('/viewing-requests/by-customer', (req, res) => {
  const waId = String(req.query.wa_id || '');
  if (!CUSTOMER_WA_ID.test(waId)) {
    return res.status(400).json({ success: false, error: 'wa_id must be a real digits-only WhatsApp number.' });
  }
  try {
    return res.json({ success: true, data: db.listViewingRequestsForCustomer(waId, { limit: req.query.limit }) });
  } catch (err) {
    console.error(`[admin] GET /viewing-requests/by-customer failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read viewing requests.' });
  }
});

/**
 * Every viewing request across every agent — /admin/viewings and
 * /admin/telemetry. Deliberately a separate path from GET /viewing-requests,
 * whose owner scoping (no ownership signal -> nothing) must stay intact for the
 * agent dashboard.
 */
router.get('/viewing-requests/feed', (req, res) => {
  const {
    status, routing_type: routingType, view, q, agent_ids: agentIdsRaw, commune, from, to, limit, offset,
    visit_mode: visitMode,
  } = req.query;
  const instant = (value) => {
    if (!value) return undefined;
    const date = new Date(String(value));
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  };
  const fromIso = instant(from);
  const toIso = instant(to);
  if (fromIso === null || toIso === null) {
    return res.status(400).json({ success: false, error: 'from/to must be ISO-8601 instants.' });
  }
  const agentIds = agentIdsRaw ? String(agentIdsRaw).split(',').map((id) => Number.parseInt(id, 10)) : undefined;
  try {
    return res.json({
      success: true,
      ...db.listAllViewingRequests({
        status, routingType, view, q, agentIds, commune, from: fromIso, to: toIso, limit, offset, visitMode,
      }),
    });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * `scheduled_at` accepts either an ISO instant with an offset or a French
 * phrase ("samedi 14h") read by the same parser the agent's WhatsApp answer
 * goes through. A day with no hour is refused there, and so it is here —
 * an admin override must not invent the 9am the agent loop refuses to.
 */
function resolveScheduledAt(raw, request = null) {
  if (raw === null || raw === '') return { value: null };
  // "samedi 14h" is read on the visit's own clock (Lubumbashi, Goma… are UTC+2).
  return resolveScheduledAtInput(raw, new Date(), { utcOffset: utcOffsetForCommune(request?.commune || null) });
}

// Console "Supprimer" on a visit request (db.deleteViewingRequest): the row and
// its open WhatsApp questions; the prospect stays. Nobody is messaged.
router.delete('/viewing-requests/:id', (req, res) => {
  try {
    const removed = db.deleteViewingRequest(req.params.id);
    if (!removed) return res.status(404).json({ success: false, error: 'Viewing request not found.' });
    console.log(`[admin] viewing request #${req.params.id} deleted`);
    return res.json({ success: true, leadId: removed.lead_id ?? null });
  } catch (err) {
    console.error(`[admin] DELETE /viewing-requests/${req.params.id} failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Viewing request could not be deleted.' });
  }
});

router.patch('/viewing-requests/:id', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id) || !db.getViewingRequest(id)) {
    return res.status(404).json({ success: false, error: 'Viewing request not found.' });
  }

  const { status, requested_time: requestedTime, scheduled_at: scheduledAtRaw } = req.body || {};
  if (status === undefined && requestedTime === undefined && scheduledAtRaw === undefined) {
    return res.status(400).json({ success: false, error: 'status, requested_time or scheduled_at is required.' });
  }

  let scheduledAt;
  if (scheduledAtRaw !== undefined) {
    const resolved = resolveScheduledAt(scheduledAtRaw, db.getViewingRequest(id));
    if (resolved.error) return res.status(400).json({ success: false, error: resolved.error });
    scheduledAt = resolved.value;
  }

  const before = db.getViewingRequest(id);
  try {
    if (status !== undefined || requestedTime !== undefined) {
      db.updateViewingRequest(id, { status, requestedTime });
    }
    if (scheduledAt !== undefined) db.setViewingScheduledAt(id, scheduledAt);
    // The customer's app hears a desk change (push only; WhatsApp unchanged:
    // this route is still an override that messages nobody on WhatsApp).
    setImmediate(() => {
      try {
        const after = db.getViewingRequestWithLead(id);
        if (!after) return;
        if (status === 'CANCELLED' && before?.status !== 'CANCELLED') {
          customerAlerts.notifyVisitChanged(after, 'desk-cancelled');
        } else if (scheduledAt && scheduledAt !== before?.scheduled_at && after.status === 'CONFIRMED') {
          customerAlerts.notifyVisitChanged(after, 'desk-rescheduled', { scheduledAt });
        }
      } catch (err) {
        console.error(`[admin] visit #${id} customer app notice failed: ${err.message}`);
      }
    });
    return res.json({ success: true, viewingRequest: db.getViewingRequest(id) });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * An AGENT's answer from the web dashboard (web/app/compte/agent/actions.js,
 * updateViewingRequestAction) — the twin of the WhatsApp Accepter / Autre
 * créneau / Décliner buttons. Deliberately not PATCH /viewing-requests/:id:
 * that is an admin override which changes the row and tells nobody. This
 * messages the customer, stamps the agent's first response and records the
 * channel; respondFromDashboard re-checks that agent_id is this request's agent.
 */
router.post('/viewing-requests/:id/agent-response', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.status(404).json({ success: false, error: 'Viewing request not found.' });
  }
  const agentId = Number.parseInt(req.body?.agent_id, 10);
  if (!Number.isFinite(agentId)) {
    return res.status(400).json({ success: false, error: 'agent_id must be a numeric agents.id.' });
  }
  const status = req.body?.status;
  const allowed = Object.keys(DASHBOARD_TRANSITIONS);
  if (!allowed.includes(status)) {
    return res.status(400).json({ success: false, error: `status must be one of: ${allowed.join(', ')}` });
  }

  try {
    const result = await respondFromDashboard({
      viewingRequestId: id,
      agentId,
      status,
      requestedTime: req.body?.requested_time,
      scheduledAt: req.body?.scheduled_at,
    });
    if (!result.ok) {
      const httpStatus = { 'unknown-request': 404, 'not-this-requests-agent': 403 }[result.reason] || 400;
      const error = {
        'unknown-request': 'Viewing request not found.',
        'not-this-requests-agent': 'This viewing request does not belong to that agent.',
        'invalid-transition': `A ${result.current} viewing request cannot be set to ${status}.`,
        'requested-time-required': 'requested_time is required to reschedule.',
        'scheduled-at-invalid': "scheduled_at must be an ISO instant with an offset, or a phrase with a day and an hour ('samedi 14h').",
        'scheduled-at-past': 'scheduled_at is in the past — a visit cannot be confirmed for a time that has gone by.',
      }[result.reason] || result.reason;
      return res.status(httpStatus).json({ success: false, error, reason: result.reason });
    }
    return res.json({ success: true, ...result, viewingRequest: db.getViewingRequest(id) });
  } catch (err) {
    console.error(`[admin] POST /viewing-requests/${id}/agent-response failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not record the agent response.' });
  }
});

/**
 * A customer just tapped a verified agent's WhatsApp / Appeler button on a
 * listing (web's lead-click and track routes, visitors only). Tells the agent
 * straight away and asks whether they answered (services/contactTapAlert.js).
 * Always 200 with what happened: web fires and forgets.
 */
router.post('/contact-taps', async (req, res) => {
  const result = await contactTapAlert.alertAgentOfTap({
    propertyId: req.body?.listing_id,
    kind: req.body?.kind,
    visitorKey: req.body?.visitor_key || null,
    // What the customer chose before WhatsApp opened (2026-11-16); unknown → none.
    intent: req.body?.intent || null,
    // Optional, « Je veux le visiter » only (2026-11-20): who to confirm the visit to.
    customerName: req.body?.customer_name || null,
    customerPhone: req.body?.customer_phone || null,
  });
  return res.json({ success: true, ...result });
});

/**
 * One agent's "Un client vous contacte" alerts since `since` — "Faites le
 * point" lists them as « Vos contacts de la semaine » (2026-11-20). The
 * customer's name and number are included only when they left them.
 */
router.get('/contact-taps/agent/:agentId', (req, res) => {
  const agentId = Number.parseInt(req.params.agentId, 10);
  const since = Date.parse(String(req.query.since || ''));
  if (!Number.isInteger(agentId) || agentId <= 0) return res.status(400).json({ success: false, error: 'agentId must be a positive integer.' });
  if (!Number.isFinite(since)) return res.status(400).json({ success: false, error: 'since must be an ISO date.' });
  try {
    return res.json({ success: true, alerts: db.listContactTapAlertsForAgent(agentId, new Date(since).toISOString()) });
  } catch (err) {
    console.error(`[admin] GET /contact-taps/agent/${agentId} failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read contact-tap alerts.' });
  }
});

/**
 * Did agents answer the "Un client vous contacte" alerts? (2026-11-21) Per
 * agent since `since` (ISO): alerts that left, how many the agent said they
 * answered (« J'ai répondu », « Visite fixée », a typed reply, an outcome),
 * how many they said brought nothing. The agent's own word — a direct
 * WhatsApp chat is never visible to us. `agent_ids` (comma-separated, ≤ 500)
 * narrows it; web's agent dashboard asks for its own agent only. Read-only.
 */
router.get('/contact-taps/reply-rates', (req, res) => {
  const since = Date.parse(String(req.query.since || ''));
  if (!Number.isFinite(since)) return res.status(400).json({ success: false, error: 'since must be an ISO date.' });
  const raw = String(req.query.agent_ids || '').trim();
  const agentIds = raw ? raw.split(',').map((v) => Number.parseInt(v, 10)).filter((n) => Number.isInteger(n) && n > 0) : null;
  if (raw && agentIds.length === 0) return res.status(400).json({ success: false, error: 'agent_ids must be positive integers.' });
  try {
    return res.json({ success: true, since: new Date(since).toISOString(), rates: db.contactTapReplyRates({ since: new Date(since).toISOString(), agentIds }) });
  } catch (err) {
    console.error(`[admin] GET /contact-taps/reply-rates failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read reply rates.' });
  }
});

/**
 * What came of one contact, from the agent ("Faites le point"): body
 * `{ agent_id, outcome }`, outcome one of db.CONTACT_TAP_OUTCOMES. Only the
 * alert's own agent. « Visite prévue » / « Visite faite » create the visit
 * (services/directVisit.js) — "faite" also records the agent's DONE on it.
 * Sends nothing to anybody.
 */
router.post('/contact-taps/:id/outcome', async (req, res) => {
  const alertId = Number.parseInt(req.params.id, 10);
  const agentId = Number.parseInt(req.body?.agent_id, 10);
  const outcome = String(req.body?.outcome || '');
  if (!Number.isInteger(alertId) || alertId <= 0) return res.status(400).json({ success: false, error: 'id must be a positive integer.' });
  if (!db.CONTACT_TAP_OUTCOMES.includes(outcome)) return res.status(400).json({ success: false, error: 'unknown outcome.' });
  const alert = db.getContactTapAlert(alertId);
  if (!alert || !Number.isInteger(agentId) || Number(alert.agent_id) !== agentId) {
    return res.status(404).json({ success: false, error: 'Contact not found for this agent.' });
  }
  try {
    const now = new Date();
    db.recordContactTapOutcome(alertId, outcome, 'POINT', now.toISOString());
    let viewingRequestId = alert.viewing_request_id || null;
    if (outcome === 'VISIT_PLANNED' || outcome === 'VISITED') {
      db.answerContactTapAlert(alertId, 'VISIT_SET', now.toISOString());
      // eslint-disable-next-line global-require
      const visit = await require('../services/directVisit').ensureDirectVisit(alert, { by: 'AGENT_DASHBOARD' });
      viewingRequestId = visit?.id || viewingRequestId;
      if (visit && outcome === 'VISITED') db.recordAgentVisitOutcome(visit.id, { outcome: 'DONE', at: now.toISOString() });
      // ensureDirectVisit stamps VISIT_PLANNED only through onVisitSet; keep the agent's word.
      db.recordContactTapOutcome(alertId, outcome, 'POINT', now.toISOString());
    } else {
      db.answerContactTapAlert(alertId, 'REPLIED', now.toISOString());
    }
    return res.json({ success: true, outcome, viewingRequestId });
  } catch (err) {
    console.error(`[admin] POST /contact-taps/${alertId}/outcome failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not record the outcome.' });
  }
});

/**
 * The "Un client vous contacte" alerts for the listings on one page of the
 * console's tap log (`property_ids` comma-separated, `since` ISO), with how
 * each left and the agent's answer. Read-only.
 */
router.get('/contact-taps', (req, res) => {
  const propertyIds = String(req.query.property_ids || '').split(',').filter(Boolean);
  const since = Date.parse(String(req.query.since || ''));
  if (!Number.isFinite(since)) return res.status(400).json({ success: false, error: 'since must be an ISO date.' });
  try {
    const alerts = db.listContactTapAlerts({ propertyIds, since: new Date(since).toISOString() });
    return res.json({ success: true, alerts });
  } catch (err) {
    console.error(`[admin] GET /contact-taps failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read contact-tap alerts.' });
  }
});

/**
 * "Le client a déjà été contacté" — the agent reached the customer from their
 * own phone, which this system cannot see. Told to us by the agent on their
 * dashboard (`by: 'AGENT_DASHBOARD'` + agent_id, re-checked against the
 * request) or by the desk (`by: 'DESK'`). Records it and stops the SLA
 * escalation; sends nothing to anybody.
 */
router.post('/viewing-requests/:id/direct-contact', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.status(404).json({ success: false, error: 'Viewing request not found.' });
  }
  const by = req.body?.by;
  const agentId = req.body?.agent_id == null ? null : Number.parseInt(req.body.agent_id, 10);
  if (by === 'AGENT_DASHBOARD' && !Number.isFinite(agentId)) {
    return res.status(400).json({ success: false, error: 'agent_id must be a numeric agents.id.' });
  }
  try {
    const result = await recordDirectContact({ viewingRequestId: id, channel: req.body?.channel, by, agentId });
    if (!result.ok) {
      const httpStatus = { 'unknown-request': 404, 'not-this-requests-agent': 403, 'request-closed': 409 }[result.reason] || 400;
      return res.status(httpStatus).json({ success: false, error: result.reason, reason: result.reason });
    }
    return res.json({ success: true, recorded: result.recorded, viewingRequest: db.getViewingRequest(id) });
  } catch (err) {
    console.error(`[admin] POST /viewing-requests/${id}/direct-contact failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not record the direct contact.' });
  }
});

/**
 * An agent opened WhatsApp or a call to a customer from their dashboard, or
 * declared "J'ai déjà contacté le client" on a lead (2026-11-09). Web's
 * Server Action has already checked the agent session and that the lead or
 * visit is theirs; this records the attempt (db.recordAgentContactAttempt:
 * a NEW lead moves to CONTACTED, a visit is only annotated). Sends nothing.
 */
router.post('/contact-attempts', (req, res) => {
  const body = req.body || {};
  const agentId = Number.parseInt(body.agent_id, 10);
  const leadId = body.lead_id == null ? null : Number.parseInt(body.lead_id, 10);
  const viewingRequestId = body.viewing_request_id == null ? null : Number.parseInt(body.viewing_request_id, 10);
  if (!Number.isFinite(agentId)) return res.status(400).json({ success: false, error: 'agent_id must be a numeric agents.id.' });
  if ((leadId == null) === (viewingRequestId == null) || (leadId != null && !Number.isFinite(leadId))
    || (viewingRequestId != null && !Number.isFinite(viewingRequestId))) {
    return res.status(400).json({ success: false, error: 'Give exactly one of lead_id or viewing_request_id.' });
  }
  if (!db.CONTACT_ATTEMPT_CHANNELS.includes(body.channel)) return res.status(400).json({ success: false, error: 'invalid channel' });
  if (!db.CONTACT_ATTEMPT_SOURCES.includes(body.source)) return res.status(400).json({ success: false, error: 'invalid source' });
  if (leadId != null && !db.getLead(leadId)) return res.status(404).json({ success: false, error: 'Lead not found.' });
  if (viewingRequestId != null && !db.getViewingRequest(viewingRequestId)) {
    return res.status(404).json({ success: false, error: 'Viewing request not found.' });
  }
  try {
    const result = db.recordAgentContactAttempt({ agentId, leadId, viewingRequestId, channel: body.channel, source: body.source });
    if (result.recorded) {
      console.log(
        `[contact-attempt] agent #${agentId} opened ${body.channel} from ${body.source} — ${leadId != null ? `lead #${leadId}` : `visit #${viewingRequestId}`}${result.leadMoved ? ' (lead → CONTACTED)' : ''}`,
      );
    }
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error(`[admin] POST /contact-attempts failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not record the contact attempt.' });
  }
});

/** One number's WhatsApp history with us, newest first (whatsapp_message_log). */
router.get('/whatsapp-log', (req, res) => {
  const waId = String(req.query.wa_id || '').replace(/\D/g, '');
  if (!/^\d{7,15}$/.test(waId)) return res.status(400).json({ success: false, error: 'wa_id must be 7-15 digits.' });
  try {
    const data = db.listWhatsAppMessages({ waId, limit: req.query.limit, before: req.query.before });
    return res.json({ success: true, data });
  } catch (err) {
    console.error(`[admin] GET /whatsapp-log failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not read the WhatsApp history.' });
  }
});

/**
 * The desk confirms a visit the agent agreed outside our loop, at the agreed
 * instant (`scheduled_at`, ISO with offset). Messages the customer (and the
 * agent) exactly as a dashboard confirmation would — see confirmFromDesk.
 */
router.post('/viewing-requests/:id/desk-confirm', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.status(404).json({ success: false, error: 'Viewing request not found.' });
  }
  try {
    const result = await confirmFromDesk({ viewingRequestId: id, scheduledAt: req.body?.scheduled_at });
    if (!result.ok) {
      const httpStatus = { 'unknown-request': 404, 'invalid-transition': 409 }[result.reason] || 400;
      return res.status(httpStatus).json({ success: false, error: result.reason, reason: result.reason, current: result.current });
    }
    return res.json({ success: true, ...result, viewingRequest: db.getViewingRequest(id) });
  } catch (err) {
    console.error(`[admin] POST /viewing-requests/${id}/desk-confirm failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not confirm the visit.' });
  }
});

/**
 * A CUSTOMER's own answer from the Espace Client: cancel the visit, or accept
 * the new slot an agent proposed. respondFromCustomer re-checks that wa_id is
 * this request's customer, and a request that is not theirs is a 404 — the
 * same answer as one that does not exist, so ids cannot be probed.
 */
router.post('/viewing-requests/:id/customer-response', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.status(404).json({ success: false, error: 'Viewing request not found.' });
  }
  const waId = String(req.body?.wa_id || '');
  if (!CUSTOMER_WA_ID.test(waId)) {
    return res.status(400).json({ success: false, error: 'wa_id must be a real digits-only WhatsApp number.' });
  }
  const action = req.body?.action;
  const allowed = Object.keys(CUSTOMER_TRANSITIONS);
  if (!allowed.includes(action)) {
    return res.status(400).json({ success: false, error: `action must be one of: ${allowed.join(', ')}` });
  }

  try {
    const result = await respondFromCustomer({ viewingRequestId: id, waId, action });
    if (!result.ok) {
      const httpStatus = result.reason === 'unknown-request' ? 404 : 400;
      const error = {
        'unknown-request': 'Viewing request not found.',
        'invalid-transition': `A ${result.current} viewing request cannot be ${action === 'CANCEL' ? 'cancelled' : 'accepted'}.`,
      }[result.reason] || result.reason;
      return res.status(httpStatus).json({ success: false, error, reason: result.reason });
    }
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error(`[admin] POST /viewing-requests/${id}/customer-response failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not record the customer response.' });
  }
});

const WEB_CHECKIN_RESPONSES = ['GOOD', 'BAD', 'AGENT_ABSENT'];

/** The customer's viewing, only if it is theirs — or null. */
function customersOwnViewing(id, waId) {
  const request = Number.isFinite(id) ? db.getViewingRequestWithLead(id) : null;
  if (!request) return null;
  return String(request.lead_wa_id || '').replace(/\D/g, '') === waId ? request : null;
}

/**
 * "Comment s'est passée la visite ?" answered in the Espace Client instead of
 * on WhatsApp. Same recordCheckinResponse as the WhatsApp buttons — so the
 * same COMPLETED / VIEWING_COMPLETED / no-show escalation — minus the WhatsApp
 * thank-you and the WhatsApp reason question, which the page asks itself.
 *
 * Only once the agreed time has passed: asking how a visit went before it
 * happened is exactly what the check-in sweep refuses to do.
 */
router.post('/viewing-requests/:id/checkin', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const waId = String(req.body?.wa_id || '');
  if (!CUSTOMER_WA_ID.test(waId)) {
    return res.status(400).json({ success: false, error: 'wa_id must be a real digits-only WhatsApp number.' });
  }
  const response = req.body?.response;
  if (!WEB_CHECKIN_RESPONSES.includes(response)) {
    return res.status(400).json({ success: false, error: `response must be one of: ${WEB_CHECKIN_RESPONSES.join(', ')}` });
  }
  const request = customersOwnViewing(id, waId);
  if (!request) return res.status(404).json({ success: false, error: 'Viewing request not found.' });
  if (request.checkin_response) {
    return res.json({ success: true, unchanged: true, response: request.checkin_response, status: request.status });
  }
  const scheduled = request.scheduled_at ? new Date(request.scheduled_at) : null;
  if (request.status !== 'CONFIRMED' || !scheduled || Number.isNaN(scheduled.getTime()) || scheduled > new Date()) {
    return res.status(400).json({ success: false, error: 'This visit cannot be reviewed yet.', reason: 'not-yet' });
  }

  try {
    const { recordCheckinResponse } = require('../services/viewingSweeps');
    await recordCheckinResponse({ from: waId, viewingRequestId: id, response, notifyCustomer: false });
    return res.json({ success: true, unchanged: false, response, status: db.getViewingRequest(id).status });
  } catch (err) {
    console.error(`[admin] POST /viewing-requests/${id}/checkin failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not record the visit feedback.' });
  }
});

/** Why a visit fell through, after a 👎 given in the Espace Client. */
router.post('/viewing-requests/:id/falloff-reason', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const waId = String(req.body?.wa_id || '');
  if (!CUSTOMER_WA_ID.test(waId)) {
    return res.status(400).json({ success: false, error: 'wa_id must be a real digits-only WhatsApp number.' });
  }
  const { recordFalloffReason, FALLOFF_REASON_BY_CHOICE } = require('../services/viewingSweeps');
  const code = req.body?.code;
  if (!Object.values(FALLOFF_REASON_BY_CHOICE).includes(code)) {
    return res.status(400).json({ success: false, error: 'Unknown reason code.' });
  }
  const request = customersOwnViewing(id, waId);
  if (!request) return res.status(404).json({ success: false, error: 'Viewing request not found.' });
  if (request.checkin_response !== 'BAD') {
    return res.status(400).json({ success: false, error: 'A reason follows a disappointing visit only.', reason: 'not-applicable' });
  }

  try {
    await recordFalloffReason({ from: waId, viewingRequestId: id, code, notifyCustomer: false });
    return res.json({ success: true, code });
  } catch (err) {
    console.error(`[admin] POST /viewing-requests/${id}/falloff-reason failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not record the reason.' });
  }
});

/**
 * "Notez l'agent" answered in the Espace Client (services/agentReviews.js).
 * Same rule as WhatsApp: the lead's own number, a visit the check-in said
 * happened, one rating per visit. The comment is optional and waits for
 * moderation before it is shown.
 */
router.post('/viewing-requests/:id/agent-rating', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const waId = String(req.body?.wa_id || '');
  if (!CUSTOMER_WA_ID.test(waId)) {
    return res.status(400).json({ success: false, error: 'wa_id must be a real digits-only WhatsApp number.' });
  }
  const stars = Number(req.body?.stars);
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
    return res.status(400).json({ success: false, error: 'stars must be an integer from 1 to 5.' });
  }
  const comment = req.body?.comment == null ? null : String(req.body.comment);
  if (!customersOwnViewing(id, waId)) return res.status(404).json({ success: false, error: 'Viewing request not found.' });

  try {
    const agentReviews = require('../services/agentReviews');
    const result = await agentReviews.rateAgent({ from: waId, viewingRequestId: id, stars, comment, channel: 'WEB' });
    if (!result.ok) {
      if (result.reason === 'unavailable') {
        return res.status(503).json({ success: false, error: 'Ratings are not available right now.', reason: result.reason });
      }
      return res.status(400).json({ success: false, error: 'This visit cannot be rated.', reason: result.reason });
    }
    db.clearPendingCustomerActionsForViewing(id);
    return res.json({ success: true, stars: result.stars, unchanged: Boolean(result.unchanged) });
  } catch (err) {
    console.error(`[admin] POST /viewing-requests/${id}/agent-rating failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not record the rating.' });
  }
});

/** Ratings, newest first, for moderation (/admin/agent-reviews). */
router.get('/agent-reviews', async (req, res) => {
  try {
    const agentReviews = require('../services/agentReviews');
    const result = await agentReviews.listReviews({
      commentStatus: req.query.comment_status || undefined,
      agentId: req.query.agent_id || undefined,
      limit: req.query.limit,
      offset: req.query.offset,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/** Approve or reject a comment. The stars count either way. */
router.patch('/agent-reviews/:id', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const status = req.body?.comment_status;
  if (!Number.isFinite(id) || !['APPROVED', 'REJECTED'].includes(status)) {
    return res.status(400).json({ success: false, error: 'comment_status must be APPROVED or REJECTED.' });
  }
  try {
    const result = await require('../services/agentReviews').moderateComment(id, status);
    if (!result.ok) {
      return res.status(result.reason === 'unavailable' ? 503 : 404).json({ success: false, error: 'Review not found.', reason: result.reason });
    }
    return res.json({ success: true, id: result.id, comment_status: result.comment_status });
  } catch (err) {
    console.error(`[admin] PATCH /agent-reviews/${id} failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not moderate the review.' });
  }
});

/** Admin override: hand the request to another verified agent and alert them. */
router.post('/viewing-requests/:id/reassign', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id) || !db.getViewingRequest(id)) {
    return res.status(404).json({ success: false, error: 'Viewing request not found.' });
  }
  const agentId = Number.parseInt(req.body?.agent_id, 10);
  if (!Number.isFinite(agentId)) {
    return res.status(400).json({ success: false, error: 'agent_id must be a numeric agents.id.' });
  }
  try {
    const result = await reassignViewing(id, agentId);
    if (!result.ok) return res.status(400).json({ success: false, error: result.reason });
    return res.json({ success: true, ...result, viewingRequest: db.getViewingRequest(id) });
  } catch (err) {
    console.error(`[admin] POST /viewing-requests/${id}/reassign failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not reassign the viewing request.' });
  }
});

/** Re-engagement ping — resend the current agent's alert. */
router.post('/viewing-requests/:id/nudge', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id) || !db.getViewingRequest(id)) {
    return res.status(404).json({ success: false, error: 'Viewing request not found.' });
  }
  try {
    const result = await nudgeViewingAgent(id);
    if (!result.ok) return res.status(400).json({ success: false, error: result.reason || 'agent not reached' });
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error(`[admin] POST /viewing-requests/${id}/nudge failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not nudge the agent.' });
  }
});

// ---------------------------------------------------------------------------
// Properties (moderation notifications)
// ---------------------------------------------------------------------------

const MODERATION_MESSAGES = {
  // Links to the public listing page (services/listingApprovedMessage.js).
  approved: (propertyId) => listingApprovedText(propertyId),
  rejected: (propertyId, reason) => {
    const why = MODERATION_REJECTION_REASONS[reason?.code];
    const note = typeof reason?.note === 'string' ? reason.note.trim().slice(0, 500) : '';
    if (!why && !note) {
      return `Bonjour, votre annonce nécessite quelques ajustements avant de pouvoir être publiée. Notre équipe vous contactera bientôt pour en discuter.`;
    }
    return [
      'Bonjour, votre annonce n’a pas pu être publiée pour le moment.',
      why ? `Motif : ${why}` : null,
      note ? `Précision de notre équipe : ${note}` : null,
      'Répondez simplement à ce message avec les corrections, et nous la revérifierons.',
    ].filter(Boolean).join('\n\n');
  },
  // The team took a live listing offline because the same agent has the same
  // property online twice (web /admin/listings/compare, services/resendGuard.js).
  // `reason.keepId` is the copy that stays; no template exists for this one.
  withdrawn_duplicate: (propertyId, reason) => {
    const keep = Number.parseInt(reason?.keepId, 10);
    return [
      `Bonjour, votre annonce n° ${propertyId} a été retirée du site : c’est le même bien que ${Number.isInteger(keep) && keep > 0 ? `votre annonce n° ${keep}, qui reste en ligne` : 'une autre de vos annonces, qui reste en ligne'}.`,
      'Un bien n’est publié qu’une fois. Pour changer le prix ou les photos, modifiez l’annonce existante dans votre espace : https://lukkaplace.com/compte/agent/biens',
    ].join('\n\n');
  },
};

/**
 * What the agent is told for each rejection code web/lib/moderation.js offers.
 * The code is chosen by a moderator from a fixed list, so the agent always gets
 * a real reason rather than "needs adjustments" — which gave them nothing to fix.
 */
const MODERATION_REJECTION_REASONS = {
  MISSING_INFO: 'des informations essentielles manquent (prix, commune, description ou type de bien).',
  BAD_PHOTOS: 'les photos sont absentes, floues ou ne montrent pas le bien.',
  WRONG_PRICE: 'le prix indiqué semble incorrect ou incohérent.',
  DUPLICATE: 'cette annonce existe déjà sur Lukka Place.',
  SUSPECTED_FRAUD: 'nous devons vérifier l’annonce avant publication.',
  NOT_REAL_ESTATE: 'le message ne décrit pas un bien immobilier à louer ou à vendre.',
  OTHER: null,
};

/**
 * Templates for the two moderation messages, so the agent hears the verdict
 * even when it lands more than 24h after their last WhatsApp message. Unset
 * by default and read at call time; unset or failing → the session text
 * above. Exact wording to submit: CLAUDE.md, "Listing approved / rejected".
 *   LISTING_APPROVED_TEMPLATE  body {{1}} listing number, {{2}} what + where;
 *                              button: v2's DYNAMIC …/listings/{{1}} (needs the id),
 *                              v3's STATIC "Mes annonces" → /compte/agent/biens
 *                              (no parameter) — services/listingApprovedMessage.js
 *   LISTING_REJECTED_TEMPLATE  body {{1}} listing number, {{2}} what + where,
 *                              {{3}} reason; no button (the agent replies)
 */
const MODERATION_TEMPLATE_ENV = { approved: 'LISTING_APPROVED_TEMPLATE', rejected: 'LISTING_REJECTED_TEMPLATE' };

const TRANSACTION_WORDS = { location: 'à louer', vente: 'à vendre' };

function templateText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** "Appartement à louer — Limete" from the engine's own row; "votre bien" when it says nothing. */
function moderationListingSummary(listing) {
  const type = String(listing?.property_type || '').replace(/_/g, ' ').trim();
  const what = [type ? type.charAt(0).toUpperCase() + type.slice(1) : '', TRANSACTION_WORDS[listing?.transaction_type] || '']
    .filter(Boolean).join(' ');
  const where = listing?.commune || listing?.quartier || '';
  return templateText([what, where].filter(Boolean).join(' — ') || 'votre bien', 120);
}

/** The {{3}} of the rejection template: the coded reason and the team's note, or the generic follow-up. */
function moderationRejectionReason(reason) {
  const why = MODERATION_REJECTION_REASONS[reason?.code];
  const note = typeof reason?.note === 'string' ? reason.note.trim() : '';
  const parts = [why ? why.replace(/\.$/, '') : '', note].filter(Boolean);
  return templateText(parts.join(' — ') || 'à préciser par notre équipe, qui vous contactera', 400);
}

/**
 * propertyRepository.getModerationRecipient's row in the shape the engine's
 * own listing row has (wa_id, property_type, transaction_type, commune,
 * quartier), so both sources share the summary and the send. null stays null.
 */
function moderationListingFromRepository(row) {
  if (!row?.agent_phone) return null;
  return {
    wa_id: row.agent_phone,
    property_type: row.category_name ? String(row.category_name).toLowerCase() : null,
    transaction_type: row.purpose === 'rent' ? 'location' : row.purpose === 'sale' ? 'vente' : null,
    commune: row.commune || null,
    quartier: row.quartier || null,
  };
}

/** @returns {Promise<boolean>} true when the template was accepted. */
async function sendModerationTemplate(status, to, propertyId, listing, reason) {
  const name = String(process.env[MODERATION_TEMPLATE_ENV[status]] || '').trim();
  if (!chakra.templateConfigured(name)) return false;
  const bodyParams = [String(propertyId), moderationListingSummary(listing)];
  if (status === 'rejected') bodyParams.push(moderationRejectionReason(reason));
  try {
    await chakra.sendTemplate(to, name, {
      languageCode: String(process.env.LISTING_MODERATION_TEMPLATE_LANG || 'fr').trim() || 'fr',
      bodyParams,
      ...(status === 'approved' && approvedTemplateUrlButton(name, propertyId)
        ? { urlButton: approvedTemplateUrlButton(name, propertyId) } : {}),
    });
    // Accepted by Chakra, not proof of delivery — but without it a working
    // template left no trace at all (only failures were logged).
    console.log(`[admin] moderation ${status} template '${name}' for property #${propertyId} accepted for ${to}`);
    return true;
  } catch (err) {
    console.warn(`[admin] moderation ${status} template '${name}' for property #${propertyId} failed, sending text: ${err.message}`);
    return false;
  }
}

/**
 * Notifies the original WhatsApp submitter that their listing was
 * approved/rejected — called by web/'s admin moderation dashboard right
 * after it flips `properties.approve_status` in Postgres. That table has no
 * wa_id/phone column at all; the only link back to the sender is
 * `listings.remote_property_id` here in the engine's own SQLite.
 *
 * Validation (bad status, no matching submitter) still happens synchronously
 * and gets a real 4xx — those are caller mistakes, worth surfacing. The
 * actual Chakra send is deferred via setImmediate and this returns 202
 * before it resolves, so a slow/hanging WhatsApp API call never holds this
 * response open. The deferred callback has its own try/catch specifically
 * so a send failure can only ever become a console.error — letting it
 * throw uncaught inside a bare setImmediate would not be caught by
 * Express's error handling and risks crashing the whole engine process
 * (which also serves agent-intake and buyer-conversation WhatsApp traffic,
 * not just this admin feature) over what's meant to be a best-effort
 * courtesy notification.
 */
router.post('/properties/:remotePropertyId/notify', async (req, res) => {
  const remotePropertyId = Number.parseInt(req.params.remotePropertyId, 10);
  if (!Number.isFinite(remotePropertyId)) {
    return res.status(400).json({ success: false, error: 'remotePropertyId must be numeric.' });
  }

  const status = req.body?.status;
  const buildMessage = MODERATION_MESSAGES[status];
  if (!buildMessage) {
    return res.status(400).json({ success: false, error: `status must be one of: ${Object.keys(MODERATION_MESSAGES).join(', ')}` });
  }

  // A WhatsApp submission is found through SQLite; a listing typed on the
  // website has no row here, so its own (phone-verified) agent is told instead.
  let listing = db.getListingByRemotePropertyId(remotePropertyId);
  // A post captured in a WhatsApp group (services/groupRelay.js): its poster
  // never sent it to us, so "votre annonce a été validée" to the number the
  // engine filed it under would come from a stranger. The verdict goes to the
  // agent a moderator attached (phone-verified), or to nobody.
  const groupCapture = listing?.parsed_json?.source === 'whatsapp-group';
  if (!listing || groupCapture) {
    listing = moderationListingFromRepository(await propertyRepository.getModerationRecipient(remotePropertyId));
  }
  if (!listing && groupCapture) {
    return res.status(200).json({ success: true, queued: false, skipped: 'group-capture' });
  }
  if (!listing) {
    return res.status(404).json({ success: false, error: 'No submitter or verified agent found for this property.' });
  }

  setImmediate(async () => {
    const reason = { code: req.body?.reason_code, note: req.body?.note, keepId: req.body?.keep_id };
    try {
      await deliverModerationVerdict(status, listing, remotePropertyId, reason);
    } catch (err) {
      console.error(`[admin] moderation notify for property #${remotePropertyId} failed to send: ${err.message}`);
    }
  });

  return res.status(202).json({ success: true, queued: true });
});

/**
 * The verdict as plain text while the agent's 24 h window is open (the
 * message agents knew, with the link), the template only once it has closed —
 * the text would be accepted and never arrive (services/sessionWindow.js).
 * No template configured, or a refused one → the text, as before.
 * @returns {Promise<'session'|'template'>}
 */
async function deliverModerationVerdict(status, listing, propertyId, reason = {}, now = new Date()) {
  // An agent with the app hears it there (services/pushNotify.js); WhatsApp,
  // as below, when they have no app. Not urgent: no late WhatsApp copy.
  const why = MODERATION_REJECTION_REASONS[reason?.code];
  const note = typeof reason?.note === 'string' ? reason.note.trim() : '';
  const outcome = await pushNotify.pushFirst({
    phone: listing.wa_id,
    kind: 'listing_verdict',
    refId: propertyId,
    title: status === 'approved' ? 'Votre annonce est en ligne' : 'Votre annonce est à corriger',
    body: status === 'approved'
      ? `Bonne nouvelle ! L'annonce n° ${propertyId} a été validée et est maintenant visible sur Lukka Place.`
      : [`L'annonce n° ${propertyId} n'a pas pu être publiée pour le moment.`, why ? `Motif : ${why}` : null, note ? `Précision : ${note}` : null]
        .filter(Boolean).join(' '),
    url: `/compte/agent/biens/${propertyId}`,
    urgent: false,
    sendWhatsApp: () => deliverModerationVerdictWhatsApp(status, listing, propertyId, reason, now),
  });
  return outcome.pushed ? 'push' : outcome.whatsapp;
}

async function deliverModerationVerdictWhatsApp(status, listing, propertyId, reason = {}, now = new Date()) {
  if (!insideSessionWindow(listing.wa_id, now)
    && await sendModerationTemplate(status, listing.wa_id, propertyId, listing, reason)) {
    return 'template';
  }
  await chakra.sendWhatsAppMessage(listing.wa_id, MODERATION_MESSAGES[status](propertyId, reason));
  return 'session';
}

// ---------------------------------------------------------------------------
// Agency priority levels (services/agentPriority.js)
// ---------------------------------------------------------------------------

/**
 * Priority levels of several agencies at once, for the admin console
 * (/admin/matching's agency table): `ids` comma-separated, at most 200.
 * Answers { levels: { <id>: { level, points } } }. Declared before
 * '/agents/:id/...' routes so 'levels' is never read as an id.
 */
router.get('/agents/priority-levels', async (req, res) => {
  const ids = String(req.query.ids || '')
    .split(',')
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, 200);
  try {
    const levels = await agentPriority.computeLevels(ids);
    const out = {};
    for (const [id, value] of levels) out[id] = { level: value.level, points: value.points };
    return res.json({ success: true, levels: out });
  } catch (err) {
    console.error(`[admin] GET /agents/priority-levels failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not compute the priority levels.' });
  }
});

/**
 * An agency's priority level for customer requests (services/agentPriority.js):
 * Or / Argent / Bronze, its points per part, and what is left to the next
 * level. For that agency's own dashboard and its admin profile; never public.
 */
router.get('/agents/:id/priority', async (req, res) => {
  const agentId = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(agentId) || agentId <= 0) {
    return res.status(400).json({ success: false, error: 'agent id must be a positive integer.' });
  }
  try {
    const priority = await agentPriority.getAgentPriority(agentId);
    return res.json({ success: true, priority });
  } catch (err) {
    console.error(`[admin] GET /agents/${agentId}/priority failed: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Could not compute the priority level.' });
  }
});

// ---------------------------------------------------------------------------
// Agent listing attribution (web/)
// ---------------------------------------------------------------------------

/**
 * Attribute the listings a phone number already published to the agent who
 * now owns that number.
 *
 * This lives in the engine because only the engine can answer the question.
 * `properties` in Postgres records a resolved `agent_id` but never a
 * submitter phone, so the wa_id -> property_id mapping exists nowhere except
 * this engine's own SQLite `listings` table.
 *
 * The gap it closes: attribution is resolved during a sync, and a sync only
 * happens on publish or correction. An agent who sends listings by WhatsApp
 * *before* registering on the web — overwhelmingly the real order — was never
 * linked to any of them, permanently. 23 of 31 live listings had no agent at
 * all when this was written; their submitters could not edit them, mark them
 * sold, or see them in a dashboard, and every enquiry went to the central
 * number instead of to them.
 *
 * Intended caller: web/'s phone-verification step, right after an agent
 * proves they hold the number. Safe to call repeatedly — it only ever fills a
 * NULL agent_id, so an attribution an admin made by hand always wins, and a
 * second call simply links nothing.
 */
router.post('/agents/claim-listings', async (req, res) => {
  const waId = String(req.body?.wa_id ?? '').replace(/\D/g, '');
  if (!waId) {
    return res.status(400).json({ success: false, error: 'wa_id is required (digits only)' });
  }

  try {
    const remotePropertyIds = db.getRemotePropertyIdsForWaId(waId);
    if (!remotePropertyIds.length) {
      return res.json({ success: true, agentId: null, linkedIds: [], linked: 0 });
    }

    const { agentId, linkedIds } = await require('../services/postgres').linkListingsToAgent(
      remotePropertyIds,
      waId,
    );
    if (agentId) {
      console.log(`[admin] claim-listings ${waId} -> agent #${agentId}: linked ${linkedIds.length}`);
    }
    return res.json({ success: true, agentId, linkedIds, linked: linkedIds.length });
  } catch (err) {
    console.error(`[admin] claim-listings failed for ${waId}: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Agent accounts the team creates or verifies from the console, with no code
 * from the agent's phone (services/adminAgentAccounts.js has why, and why
 * this must stay behind requireApiKey). The console audits who did it.
 */
function adminAgentFailure(res, err, label) {
  const { ERROR_STATUS } = require('../services/adminAgentAccounts');
  const status = ERROR_STATUS[err.code];
  if (status) {
    return res.status(status).json({ success: false, code: err.code, error: err.message, agentId: err.agentId ?? null });
  }
  console.error(`[admin] ${label} failed: ${err.message}`);
  return res.status(500).json({ success: false, error: err.message });
}

router.post('/agents/admin-create', async (req, res) => {
  const body = req.body || {};
  try {
    const result = await require('../services/adminAgentAccounts').createAgentByAdmin({
      phone: body.phone,
      firstName: body.first_name,
      lastName: body.last_name,
      agencyName: body.agency_name,
      primaryCommunes: Array.isArray(body.primary_communes) ? body.primary_communes : [],
    });
    return res.status(201).json({ success: true, ...result });
  } catch (err) {
    return adminAgentFailure(res, err, 'agents/admin-create');
  }
});

router.post('/agents/:id/admin-verify', async (req, res) => {
  try {
    const result = await require('../services/adminAgentAccounts').verifyAgentByAdmin(req.params.id, {
      issueLink: req.body?.issue_link !== false,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return adminAgentFailure(res, err, `agents/${req.params.id}/admin-verify`);
  }
});

/**
 * Extra WhatsApp numbers an agent sends listings from
 * (services/agentNumbers.js). Adding one is the team vouching for it: same
 * console-only posture as admin-verify, and it claims the number's listings.
 */
router.get('/agents/:id/whatsapp-numbers', async (req, res) => {
  try {
    const result = await require('../services/agentNumbers').listAgentNumbers(req.params.id);
    return res.json({ success: true, ...result });
  } catch (err) {
    return adminAgentFailure(res, err, `agents/${req.params.id}/whatsapp-numbers`);
  }
});

router.post('/agents/:id/whatsapp-numbers', async (req, res) => {
  try {
    const result = await require('../services/agentNumbers').addAgentNumber(req.params.id, req.body?.phone, {
      addedBy: req.body?.added_by,
    });
    return res.status(201).json({ success: true, ...result });
  } catch (err) {
    return adminAgentFailure(res, err, `agents/${req.params.id}/whatsapp-numbers`);
  }
});

router.delete('/agents/:id/whatsapp-numbers/:phone', async (req, res) => {
  try {
    const result = await require('../services/agentNumbers').removeAgentNumber(req.params.id, req.params.phone);
    return res.json({ success: true, ...result });
  } catch (err) {
    return adminAgentFailure(res, err, `agents/${req.params.id}/whatsapp-numbers/${req.params.phone}`);
  }
});

// ---------------------------------------------------------------------------
// Asking-price changes from web/ — one writer for both stores
// ---------------------------------------------------------------------------

/**
 * PATCH /admin/properties/:id/price  { price, price_original?, currency?, source, agent_id? }
 *
 * Every price edit on lukkaplace.com (the agent's Mes biens cell and editor,
 * the admin listing editor) comes through here, so the engine's SQLite
 * `listings.price` changes with Postgres and a later syncListingToPostgres
 * cannot put the old price back (postgres.setListingPrice). `agent_id` scopes
 * the UPDATE to that agent's own listing; 404 when nothing matched.
 */
router.patch('/properties/:id/price', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const price = Number(req.body?.price);
  const source = String(req.body?.source || '');
  const currency = String(req.body?.currency || 'USD').toUpperCase();
  const agentId = req.body?.agent_id == null ? null : Number.parseInt(req.body.agent_id, 10);
  const priceOriginal = req.body?.price_original == null ? null : Number(req.body.price_original);
  if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(price) || price <= 0) {
    return res.status(400).json({ success: false, error: 'a property id and a positive price are required' });
  }
  if (!['AGENT_DASHBOARD', 'ADMIN_DASHBOARD'].includes(source)) {
    return res.status(400).json({ success: false, error: 'source must be AGENT_DASHBOARD or ADMIN_DASHBOARD' });
  }
  if (source === 'AGENT_DASHBOARD' && !Number.isSafeInteger(agentId)) {
    return res.status(400).json({ success: false, error: 'agent_id is required for an agent price change' });
  }
  const pg = require('../services/postgres');
  if (!pg.isConfigured()) return res.status(503).json({ success: false, error: 'Postgres is not configured' });
  try {
    const result = await pg.setListingPrice(id, price, { source, priceOriginal, currency, agentId });
    if (!result.updated) return res.status(404).json({ success: false, error: 'listing not found' });
    return res.json({ success: true, previousPrice: result.previousPrice, sqliteRows: result.sqliteRows });
  } catch (err) {
    console.error(`[admin] price change for property #${id} failed: ${err.message}`);
    return res.status(/unknown|requires/.test(err.message) ? 400 : 500).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Smart Paste (agent dashboard "Auto-Fill from WhatsApp Text", web/)
// ---------------------------------------------------------------------------

/**
 * Extracts structured listing-form fields + a clean description from raw
 * agent-pasted text — the dashboard equivalent of what the WhatsApp intake
 * bot's parseMessage() already does for inbound messages. Text-only: the
 * dashboard has its own photo uploader, so there is no image path here.
 *
 * A 502 on model failure (not 500) mirrors send-whatsapp's posture just
 * above: the request is a normal outcome that failed on the far side, not a
 * bug in this route.
 */
/**
 * "Coller des annonces" (web /admin/market-data/marche): one paste → each
 * advert's price facts AND its poster's name / agency / phone, for the price
 * guide and the prospects list. Stores nothing (services/marketPaste.js).
 */
router.post('/parse-market-paste', async (req, res) => {
  const marketPaste = require('../services/marketPaste');
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (text.length < 15) return res.status(400).json({ success: false, error: 'text is required.' });
  if (text.length > marketPaste.MAX_TEXT) {
    return res.status(400).json({ success: false, error: `text is too long (max ${marketPaste.MAX_TEXT} characters).` });
  }
  try {
    const result = await marketPaste.parseMarketPaste(text);
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error(`[admin] parse-market-paste failed: ${err.message}`);
    return res.status(502).json({ success: false, error: 'Could not read the pasted text.' });
  }
});

router.post('/parse-listing', async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text) {
    return res.status(400).json({ success: false, error: 'text is required.' });
  }
  if (text.length > 4000) {
    return res.status(400).json({ success: false, error: 'text is too long (max 4000 characters).' });
  }

  try {
    const result = await require('../services/openai').parseListingTextForForm(text);
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error(`[admin] parse-listing failed: ${err.message}`);
    return res.status(502).json({ success: false, error: 'Could not parse the pasted text.' });
  }
});

// ---------------------------------------------------------------------------
// Generic WhatsApp send (agent phone-verification OTP, web/)
// ---------------------------------------------------------------------------

/**
 * Deliberately generic ("send this message to this phone"), not
 * "/send-otp" — the engine has no concept of "agents" at all; OTP
 * generation, hashing, and expiry all live on the Postgres side in web/
 * (lib/agentAuth.js). This is the one thing only the engine can do (hold
 * real Chakra credentials and call the WhatsApp API), nothing more.
 *
 * Synchronous, not the setImmediate+202 pattern the moderation-notify route
 * above uses — that one is a best-effort courtesy after a DB write that
 * already succeeded; this one gates whether the caller can even tell a
 * registering agent "check your WhatsApp," so the caller genuinely needs to
 * know whether the send worked before responding.
 */
// The 7-digit floor is E.164's real minimum (a 3-digit country code plus a
// 4-digit subscriber number), not a typo for the old 9. It was widened when
// web/ opened signup to every country: the previous floor rejected a
// legitimate short international number outright, which surfaced to the
// person signing up as "we couldn't send you a code" for a number that was
// perfectly valid. See web/lib/phone.js, which applies the same 7..15 range.
/**
 * POST /admin/push — an app alert from web (saved-search matches, price
 * drops, an agent's reply from the dashboard…): record it in the person's
 * inbox and push it to their phones (services/pushNotify.js). Answers
 * `{pushed}`; when false the caller sends its WhatsApp message itself, as
 * before. With `urgent` and `fallbackText`, a pushed alert still unread after
 * the delay also goes on WhatsApp as that text, once.
 *
 * Body: { userType: 'agent'|'customer', userId?, phone?, kind, category?,
 *         refId?, title, body, url?, urgent?, fallbackText? }
 */
router.post('/push', async (req, res) => {
  const b = req.body || {};
  const userType = b.userType === 'agent' ? 'agent' : b.userType === 'customer' ? 'customer' : null;
  const userId = b.userId == null || b.userId === '' ? null : Number.parseInt(b.userId, 10);
  const phone = b.phone == null ? null : String(b.phone).replace(/\D/g, '');
  const kind = typeof b.kind === 'string' ? b.kind.trim() : '';
  const category = typeof b.category === 'string' && b.category.trim() ? b.category.trim() : null;
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  const body = typeof b.body === 'string' ? b.body : '';
  const fallbackText = typeof b.fallbackText === 'string' ? b.fallbackText : '';
  if (!userType) return res.status(400).json({ success: false, error: 'userType must be agent or customer.' });
  if (userId != null && !(Number.isSafeInteger(userId) && userId > 0)) {
    return res.status(400).json({ success: false, error: 'userId must be a positive integer.' });
  }
  if (phone && !/^\d{7,15}$/.test(phone)) return res.status(400).json({ success: false, error: 'phone must be 7–15 digits.' });
  if (userId == null && !phone) return res.status(400).json({ success: false, error: 'userId or phone is required.' });
  if (!/^[a-z_]{1,60}$/.test(kind)) return res.status(400).json({ success: false, error: 'kind must be lowercase letters and _.' });
  if (category && !/^[a-z_]{1,40}$/.test(category)) return res.status(400).json({ success: false, error: 'bad category.' });
  if (!title || title.length > 120) return res.status(400).json({ success: false, error: 'title is required (max 120).' });
  if (body.length > 500) return res.status(400).json({ success: false, error: 'body max 500.' });
  if (fallbackText.length > 1000) return res.status(400).json({ success: false, error: 'fallbackText max 1000.' });

  const urgent = b.urgent === true && Boolean(fallbackText) && Boolean(phone);
  const outcome = await pushNotify.tryPush({
    userType,
    agentId: userType === 'agent' ? userId : undefined,
    customerId: userType === 'customer' ? userId : undefined,
    phone,
    kind,
    category,
    refId: b.refId == null ? null : String(b.refId),
    title,
    body,
    url: typeof b.url === 'string' ? b.url : null,
    urgent,
    fallback: urgent ? { sender: 'customer_text', phone, text: fallbackText } : null,
  });
  return res.json({ success: true, pushed: outcome.pushed, notificationId: outcome.notificationId, reason: outcome.reason });
});

router.post('/send-whatsapp', async (req, res) => {
  const { phone, message } = req.body || {};
  if (!phone || !/^\d{7,15}$/.test(String(phone))) {
    return res.status(400).json({ success: false, error: 'phone must be a real digits-only wa_id.' });
  }
  if (!message || typeof message !== 'string' || message.length > 1000) {
    return res.status(400).json({ success: false, error: 'message is required (max 1000 chars).' });
  }

  try {
    // Log Meta's accepted-message envelope, not just failures. A Cloud API
    // send can return 200 with a real message id and still never reach the
    // handset (24h customer-service window, an app still in development
    // mode with an allow-list of test recipients, a number with no WhatsApp
    // account). Without this line those cases are indistinguishable from a
    // message that was delivered, because the only other log here fires on
    // throw — which is exactly the dead end an OTP that "sends" but never
    // arrives leaves you in.
    const result = await chakra.sendWhatsAppMessage(phone, message);
    console.log(
      `[admin] send-whatsapp to ${phone} accepted by Meta: ${JSON.stringify({
        messageId: chakra.sentMessageId(result),
        messageStatus: result?.messages?.[0]?.message_status ?? null,
        contactWaId: result?.contacts?.[0]?.wa_id ?? null,
        contactInput: result?.contacts?.[0]?.input ?? null,
      })}`,
    );
    return res.json({ success: true });
  } catch (err) {
    console.error(`[admin] send-whatsapp to ${phone} failed: ${err.message}`);
    return res.status(502).json({ success: false, error: 'WhatsApp send failed.' });
  }
});

/**
 * Template send — the only reliable way to deliver an agent's verification
 * code.
 *
 * A free-form text (POST /send-whatsapp above) is only delivered to someone
 * who has messaged this business within the last 24 hours. A brand-new agent
 * signing up never has, so Meta accepts the call with a real message id and
 * then never delivers it — a silent dead end, diagnosed directly against the
 * live account. An approved AUTHENTICATION-category template has no such
 * window, which is why the OTP path uses this endpoint instead.
 *
 * `otp_code` is passed separately from `body_params` on purpose: an
 * authentication template needs the same code in BOTH the body and its
 * copy-code button, and services/chakra.js builds that second component
 * only when this field is present.
 */
router.post('/send-whatsapp-template', async (req, res) => {
  const {
    phone,
    template,
    language_code: languageCode,
    body_params: bodyParams,
    otp_code: otpCode,
    // 2026-11-11: a dynamic link button's value, and "only when the
    // recipient is outside their 24 h window" (web's price-drop alert sends
    // its text inside the window and the template only outside it).
    url_button: urlButton,
    only_outside_window: onlyOutsideWindow,
  } = req.body || {};

  if (!phone || !/^\d{7,15}$/.test(String(phone))) {
    return res.status(400).json({ success: false, error: 'phone must be a real digits-only wa_id.' });
  }
  if (!template || typeof template !== 'string') {
    return res.status(400).json({ success: false, error: 'template name is required.' });
  }
  if (bodyParams !== undefined && !Array.isArray(bodyParams)) {
    return res.status(400).json({ success: false, error: 'body_params must be an array.' });
  }
  if (onlyOutsideWindow === true) {
    // eslint-disable-next-line global-require
    if (require('../services/sessionWindow').insideSessionWindow(String(phone))) {
      return res.json({ success: true, sent: false, reason: 'inside-window' });
    }
  }

  try {
    const result = await chakra.sendTemplate(phone, template, {
      languageCode: languageCode || 'fr',
      bodyParams: bodyParams || [],
      otpCode: otpCode || undefined,
      ...(urlButton != null && urlButton !== '' ? { urlButton: String(urlButton) } : {}),
    });
    console.log(
      `[admin] send-whatsapp-template '${template}' to ${phone} accepted by Meta: ${JSON.stringify({
        messageId: chakra.sentMessageId(result),
        messageStatus: result?.messages?.[0]?.message_status ?? null,
      })}`,
    );
    return res.json({ success: true, sent: true });
  } catch (err) {
    console.error(`[admin] send-whatsapp-template '${template}' to ${phone} failed: ${err.message}`);
    return res.status(502).json({ success: false, error: `WhatsApp template send failed: ${err.message}` });
  }
});

// ---------------------------------------------------------------------------
// Demo accounts (web /admin/demo): the SQLite half of "Réinitialiser" /
// "Supprimer". Refuses anything that is not a demo number or a demo agent.
// ---------------------------------------------------------------------------

router.post('/demo-accounts/purge', async (req, res) => {
  try {
    // eslint-disable-next-line global-require
    const { purgeDemoEngineData } = require('../services/demoPurge');
    const result = await purgeDemoEngineData({
      phones: Array.isArray(req.body?.phones) ? req.body.phones : [],
      agentIds: Array.isArray(req.body?.agentIds) ? req.body.agentIds : [],
      dryRun: req.body?.dryRun === true,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
// Exposed for scripts/verify-pipeline.js — the agent-facing wording is a contract worth pinning.
module.exports.MODERATION_MESSAGES = MODERATION_MESSAGES;
module.exports.sendModerationTemplate = sendModerationTemplate;
module.exports.deliverModerationVerdict = deliverModerationVerdict;
module.exports.moderationListingSummary = moderationListingSummary;
module.exports.moderationRejectionReason = moderationRejectionReason;
module.exports.moderationListingFromRepository = moderationListingFromRepository;
