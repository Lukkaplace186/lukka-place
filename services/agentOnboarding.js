/**
 * services/agentOnboarding.js
 *
 * Turns a stranger who WhatsApps us a property into a real, registered agent
 * with a working dashboard — without ever asking them to leave WhatsApp, and
 * without a single SMS.
 *
 * THE PROBLEM THIS SOLVES
 * -----------------------
 * Before this, an agent messaging a listing got a confirmation, their listing
 * reached moderation, and that was the end of the relationship. Registering
 * was a completely separate, self-serve web flow (/compte/agent/inscription)
 * they had to discover on their own, and which then sent an OTP over WhatsApp
 * to a number we had *just* received a message from. So the number was
 * verified twice, and 23 of 31 live listings had `agent_id IS NULL` — their
 * submitters could not edit them, could not mark them sold, and never saw an
 * enquiry.
 *
 * THE FLOW
 *   1. Unregistered sender submits a listing.
 *      -> reply carries the usual paraphrase PLUS a structured summary card
 *         and one question: "your name and your agency?"
 *      -> an `agent_onboarding` row is opened, state AWAITING_NAME.
 *   2. They answer in WhatsApp.
 *      -> a real `agents` row is created in Postgres, phone ALREADY VERIFIED
 *         (see below), agency name stored, listings retroactively claimed,
 *         their pending listing published into the moderation queue.
 *      -> reply is a single-use magic link.
 *   3. They tap it (now, or in three days — it doesn't gate anything above).
 *      -> web/app/(site)/compte/agent/activer sets a password and signs them
 *         in. Nothing about their listings depends on this step happening.
 *
 * WHY THE PHONE IS VERIFIED WITHOUT AN OTP
 * A WhatsApp message from a number IS proof of control of that number — it is
 * strictly stronger evidence than an SMS OTP, which can be intercepted or
 * mis-delivered, and it is evidence we already hold before we send anything.
 * Sending a code back to the number that just messaged us verifies nothing
 * new. `phone_verified_at` is therefore set at account creation here, and the
 * activation token that follows protects the *password*, not the phone.
 *
 * TOKEN HANDLING
 * The raw token exists in exactly two places: the WhatsApp message we send,
 * and the agent's browser when they click it. Postgres stores only its
 * SHA-256 (`agents.activation_token_hash`), and it is cleared the moment it
 * is redeemed — the same posture `otp_code_hash` beside it already takes.
 */

const crypto = require('crypto');

const db = require('./db');
const chakra = require('./chakra');
const { getPool, isConfigured } = require('./postgres');
const salesReferral = require('./salesReferral');
const { hasVisualMedia } = require('./listingMedia');
const agentNumbers = require('./agentNumbers');

const SITE_URL = (process.env.PUBLIC_SITE_URL || 'https://lukkaplace.com').replace(/\/+$/, '');

/**
 * How long the magic link stays usable. Long, on purpose: this is not a
 * second factor guarding an existing account, it's a convenience link to a
 * brand-new one whose phone is already proven. An agent submitting listings
 * from the field on Friday should still be able to set a password on Monday
 * rather than being stonewalled by a 15-minute expiry and having no idea why.
 */
const ACTIVATION_TTL_HOURS = Number.parseInt(process.env.AGENT_ACTIVATION_TTL_HOURS, 10) || 72;

/** The French language slot every content table in this schema writes to. */
const CONTENT_LANGUAGE_ID = 20;

// ---------------------------------------------------------------------------
// Local session state
//
// The table and its three accessors live in services/db.js with every other
// table this engine owns — see `agent_onboarding` there. This module holds the
// policy (how many times to ask, what to say); db.js holds the storage.
// ---------------------------------------------------------------------------

/**
 * Stop asking after this many listings from the same unanswered sender. An
 * agent who submits five properties and ignores the question every time is
 * telling us something; the sixth listing should just be accepted quietly
 * rather than nagging them into blocking the number.
 */
const MAX_ASKS = 3;

const getSession = db.getOnboardingSession;
const openSession = db.openOnboardingSession;
const completeSession = db.completeOnboardingSession;

// ---------------------------------------------------------------------------
// Postgres — the real agents table
// ---------------------------------------------------------------------------

/** Digits-only, matching the `wa_id` shape every lead/listing row already stores. */
function normalisePhone(waId) {
  return String(waId || '').replace(/\D/g, '');
}

/**
 * Any agents row for this number — verified or not, active or not.
 *
 * Deliberately broader than services/postgres.js's resolveAgentId, which
 * additionally requires `phone_verified_at IS NOT NULL` because it decides
 * public listing *attribution*. Here the question is only "does an account
 * already exist?", and answering "no" for an existing-but-unverified account
 * would create a duplicate agent for the same phone number.
 *
 * Also returns `first_name` (from agent_infos), so recognising a sender and
 * greeting them by name cost one round trip between them rather than two.
 */
async function findAgentByPhone(waId) {
  // Read through the module at call time (as upsertAgentFromWhatsApp does) so
  // §68's fake pool reaches the real lookup.
  const postgres = require('./postgres');
  if (!postgres.isConfigured()) return null;
  const digits = normalisePhone(waId);
  if (!digits) return null;
  // first_name lives in agent_infos, not agents — and is read as a correlated
  // subquery rather than a LEFT JOIN because agent_infos has no unique
  // constraint on (agent_id, language_id) (verified against the live schema,
  // see upsertAgentFromWhatsApp below), so a join could fan one agent out into
  // several rows and leave LIMIT 1 picking an arbitrary one.
  //
  // A number the team linked to an agent (services/agentNumbers.js) answers
  // for that agent too. Order: a live account whose own phone it is, then a
  // live account it is linked to, then anything — a soft-deleted owner still
  // stops a second registration of its number. 2026-11-03: agent #50 sent
  // from a number whose only owner was their own deleted first attempt (#49).
  const pool = postgres.getPool();
  const extra = await agentNumbers.extraNumbersAvailable(pool);
  const { rows } = await pool.query(
    `SELECT id, username, phone, status, password_hash, phone_verified_at, agency_name,
            (SELECT ai.first_name FROM agent_infos ai
              WHERE ai.agent_id = agents.id AND ai.language_id = $2 AND ai.first_name IS NOT NULL
              LIMIT 1) AS first_name, deleted_at
     FROM agents
     WHERE ${agentNumbers.numberMatchSql('', '$1', extra)}
     ${extra ? "ORDER BY (deleted_at IS NULL AND regexp_replace(phone, '\\D', '', 'g') = $1) DESC, (deleted_at IS NULL) DESC, id" : ''}
     LIMIT 1`,
    [digits, CONTENT_LANGUAGE_ID],
  );
  return rows[0] || null;
}

/**
 * Who is this sender — a registered agent, or nobody we know yet?
 *
 * One Postgres round trip serving both halves of the intake fork in
 * routes/webhook.js, so recognising an agent and deciding whether to ask an
 * unknown sender to register never costs two queries for the same answer.
 *
 * `registered` deliberately requires `phone_verified_at`, matching
 * services/postgres.js's resolveAgentId exactly. The two must agree: greeting
 * someone by name and telling them their listing is linked to their account is
 * a promise that the sync will then actually attribute it, and resolveAgentId
 * refuses an unverified account. An existing but unverified row is therefore
 * reported as `{ registered: false, agent }` — known well enough not to be
 * asked to register all over again, not proven enough to claim a listing.
 *
 * Never throws: Postgres being unreachable degrades to "we don't know this
 * sender", which costs a greeting, not the listing.
 *
 * @param {string} waId
 * @returns {Promise<{registered: boolean, agentId: number|null, firstName: string|null, agent: Object|null}>}
 */
async function identifySender(waId) {
  const unknown = { registered: false, agentId: null, firstName: null, agent: null };
  if (!require('./postgres').isConfigured()) return unknown;

  try {
    const agent = await findAgentByPhone(waId);
    const identity = senderIdentityFrom(agent);

    if (agent && !identity.registered) {
      console.log(
        `[recognition] ${waId} matches agent #${agent.id}, but that account is ` +
          `${agent.deleted_at ? 'deleted' : 'unverified'} — no attribution`,
      );
    }

    return identity;
  } catch (err) {
    console.warn(`[recognition] agent lookup failed for ${waId}: ${err.message}`);
    return unknown;
  }
}

/**
 * The identity decision itself, separated from the Postgres round trip that
 * fetches the row so it can be exercised on its own.
 *
 * The `phone_verified_at` gate here is the same one services/postgres.js's
 * resolveAgentId applies when it populates properties.agent_id, and they have
 * to stay identical: this is what decides whether we tell an agent their
 * listing is linked to their account, and saying so has to be true once the
 * listing is published.
 *
 * @param {Object|null} agent A row from findAgentByPhone(), or null.
 * @returns {{registered: boolean, agentId: number|null, firstName: string|null, agent: Object|null}}
 */
function senderIdentityFrom(agent) {
  if (!agent) return { registered: false, agentId: null, firstName: null, agent: null };
  if (!agent.phone_verified_at) return { registered: false, agentId: null, firstName: null, agent };
  // Deleted from the console (web/lib/adminSoftDelete.js): nothing is attributed to it.
  if (agent.deleted_at) return { registered: false, agentId: null, firstName: null, agent };

  return {
    registered: true,
    agentId: Number(agent.id),
    firstName: displayFirstName(agent),
    agent,
  };
}

/**
 * The name to greet a recognised agent by, or null.
 *
 * agent_infos.first_name is the real one. `username` is a fallback only when
 * it is not simply the phone number read back at them: WhatsApp-created
 * accounts default `username` to the digits when the sender gave no name
 * (upsertAgentFromWhatsApp above), and "Bonjour 243997123456 !" is worse than
 * no greeting at all. Never invents a name — the caller drops the name from
 * the sentence rather than guessing one.
 */
function displayFirstName(agent) {
  const first = agent && agent.first_name && String(agent.first_name).trim();
  if (first) return first.split(/\s+/)[0];

  const username = agent && agent.username && String(agent.username).trim();
  if (username && !/^\+?[\d\s().-]+$/.test(username)) return username.split(/\s+/)[0];

  return null;
}

/**
 * Appended to the intake reply for a sender we recognised — the mirror image
 * of onboardingPrompt() above.
 *
 * Says the two things a recognised agent cannot otherwise tell from the
 * generic acknowledgement: that we know who they are, and that this property
 * is attached to their account rather than sitting anonymously in a queue. It
 * reuses the same summary card the onboarding path shows, because the value of
 * that card — catching a wrong price or commune while it is still cheap to
 * fix — has nothing to do with whether the sender has an account.
 *
 * @param {{firstName: string|null}} identity
 * @param {Object} listing     getListing() row.
 * @param {number} photoCount
 * @returns {string}
 */
function recognitionNote({ firstName } = {}, listing = {}, photoCount = 0) {
  const greeting = firstName
    ? `Bonjour ${firstName} ! Votre bien a été reconnu et lié à votre compte. ✅`
    : 'Votre bien a été reconnu et lié à votre compte Lukka Place. ✅';

  const card = summaryCard(listing, photoCount);

  return [
    greeting,
    card ? `\n${card}` : null,
    `\nRetrouvez-le dans votre tableau de bord : ${SITE_URL}/compte/agent/biens`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * For a sender whose number matches an agent account that was never
 * verified (opened on the website, code never sent). Their listing is stored
 * and still publishes on "OK", but nothing is attributed to an account nobody
 * proved they own, and the WhatsApp onboarding cannot run either — the
 * account exists. Before this they were told nothing, so to them the system
 * simply did not recognise them (2026-11-03, agent #103, who had also opened a
 * customer account and verified that one instead).
 *
 * Only the password holder can open a verification code (login), and only
 * the phone holder can send it, which is why this points at the login page
 * rather than verifying the account from this message (root CLAUDE.md, "Why
 * the phone_verified_at gate is the same one twice"). Verifying claims every
 * listing already sent from the number (web lib/agents.js).
 *
 * @param {Object|null} agent A row from findAgentByPhone().
 * @returns {string|null} null when the sender is not in that state.
 */
function unverifiedAccountNote(agent) {
  if (!agent || agent.phone_verified_at || agent.deleted_at) return null;
  const lines = [
    '⚠️ Votre compte agent Lukka Place sur ce numéro n’est pas encore vérifié, donc ce bien n’est pas encore lié à votre compte.',
    agent.password_hash
      ? `Pour le vérifier : connectez-vous sur ${SITE_URL}/compte/agent/connexion, puis envoyez-nous depuis ce WhatsApp le code affiché.`
      : `Pour le vérifier, écrivez à notre service client (+243 846 962 654), en un clic : ${require('./supportHandoff').supportLink('Je veux vérifier mon compte agent.')}`,
    'Une fois vérifié, tous les biens envoyés depuis ce numéro rejoignent votre compte.',
  ];
  return lines.join('\n');
}

/** The single-use magic link that sets the account's first password. */
function activationLink(waId, token) {
  return `${SITE_URL}/compte/agent/activer?phone=${encodeURIComponent(normalisePhone(waId))}&token=${token}`;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/**
 * Creates the agents row (and its French agent_infos name row) for a
 * WhatsApp-onboarded agent, or updates the existing one, then issues a fresh
 * activation token.
 *
 * `agents.id` is GENERATED BY DEFAULT AS IDENTITY (checked against the live
 * schema), so the INSERT omits it and takes the sequence's next value —
 * never MAX(id) + 1 (see the comment at the INSERT and
 * migrations/20260921_admin_deletions_and_photo_allowances.sql).
 *
 * @returns {Promise<{agentId: number, token: string, created: boolean}>}
 */
async function upsertAgentFromWhatsApp({
  waId,
  fullName,
  agencyName,
  firstName = null,
  lastName = null,
  source = 'whatsapp',
  refuseExisting = false,
  primaryCommunes = null,
}) {
  const digits = normalisePhone(waId);
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + ACTIVATION_TTL_HOURS * 60 * 60 * 1000);

  // Through the module, not the destructured binding, so a test can hand it a
  // fake pool (scripts/verify-pipeline.js §66).
  const client = await require('./postgres').getPool().connect();
  try {
    await client.query('BEGIN');

    // An admin creating an account (services/adminAgentAccounts.js) must not
    // race a second creation of the same number into two rows: agents.phone
    // has no unique constraint.
    if (refuseExisting) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`agent-phone:${digits}`]);
    }

    // Soft-deleted rows are found too: a deleted account still owns its number.
    const { rows: existing } = await client.query(
      `SELECT id FROM agents WHERE regexp_replace(phone, '\\D', '', 'g') = $1 LIMIT 1`,
      [digits],
    );

    let agentId;
    let created = false;

    if (existing.length && refuseExisting) {
      const err = new Error(`phone ${digits} already belongs to agent #${existing[0].id}`);
      err.code = 'phone-taken';
      err.agentId = Number(existing[0].id);
      throw err;
    }

    if (existing.length) {
      agentId = existing[0].id;
      // Never overwrite a name/agency an agent has already set for
      // themselves in the dashboard — COALESCE keeps whatever is there and
      // only fills a genuine blank.
      await client.query(
        `UPDATE agents
         SET agency_name = COALESCE(agency_name, $1),
             phone_verified_at = COALESCE(phone_verified_at, NOW()),
             onboarding_source = COALESCE(onboarding_source, 'whatsapp'),
             activation_token_hash = $2,
             activation_expires_at = $3,
             updated_at = NOW()
         WHERE id = $4`,
        [agencyName || null, hashToken(token), expiresAt, agentId],
      );
    } else {
      // The id comes from agents' identity sequence. It used to be
      // MAX(id) + 1, which never advanced the sequence (web signups then
      // collided on the primary key) and, once admins can delete agents,
      // would hand a deleted agent's id — and every engine row still
      // carrying it — to the next sender.
      const { rows: idRows } = await client.query(
        `INSERT INTO agents
           (username, phone, status, agency_name, phone_verified_at, onboarding_source,
            activation_token_hash, activation_expires_at, created_at, updated_at)
         VALUES ($1, $2, 1, $3, NOW(), $6, $4, $5, NOW(), NOW())
         RETURNING id`,
        [fullName || digits, digits, agencyName || null, hashToken(token), expiresAt, source],
      );
      agentId = idRows[0].id;
      created = true;
      // Territory, when an admin's form named it. A specialty is also
      // coverage, the same union web's adminSaveAgentAction applies.
      if (Array.isArray(primaryCommunes) && primaryCommunes.length) {
        await client.query(
          'UPDATE agents SET primary_communes = $1, serviced_communes = $1 WHERE id = $2',
          [primaryCommunes, agentId],
        );
      }
    }

    if (fullName || firstName) {
      // An admin types first and last name apart; a WhatsApp reply is one
      // string, split on its first space.
      const [head, ...rest] = firstName ? [firstName] : fullName.split(/\s+/);
      const infoFirst = head;
      const infoLast = firstName ? lastName || null : rest.join(' ') || null;
      // agent_infos has no unique constraint on (agent_id, language_id) —
      // verified against the live schema — so ON CONFLICT has nothing to
      // target. UPDATE-then-INSERT, same as web/lib/agencies.js's
      // updateAgentIdentity.
      const { rowCount } = await client.query(
        `UPDATE agent_infos SET first_name = COALESCE(first_name, $1), last_name = COALESCE(last_name, $2), updated_at = NOW()
         WHERE agent_id = $3 AND language_id = $4`,
        [infoFirst, infoLast, agentId, CONTENT_LANGUAGE_ID],
      );
      if (rowCount === 0) {
        await client.query(
          `INSERT INTO agent_infos (agent_id, language_id, first_name, last_name, created_at, updated_at)
           VALUES ($1, $2, $3, $4, NOW(), NOW())`,
          [agentId, CONTENT_LANGUAGE_ID, infoFirst, infoLast],
        );
      }
    }

    // A sales rep's referral code sent earlier from this number becomes the
    // permanent attribution — only for an account created right here, never
    // for one that already existed (services/salesReferral.js).
    if (created) {
      const referral = await salesReferral.attributeNewAgentInTransaction(client, { agentId: Number(agentId), waId: digits });
      // Where the account came from (services/accountAcquisition.js): the
      // channel, and the rep's code when it was attributed. Own SAVEPOINT.
      await require('./accountAcquisition').recordAgentAcquisitionInTransaction(client, {
        agentId: Number(agentId),
        source,
        refCode: referral?.attributed ? referral.code || null : null,
      });
    }

    await client.query('COMMIT');
    return { agentId: Number(agentId), token, created };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

function formatPrice(row) {
  if (row.price == null) return null;
  const amount = Number(row.price).toLocaleString('fr-FR');
  const currency = row.currency === 'CDF' ? 'FC' : '$';
  const period = row.transaction_type === 'location' ? ' / mois' : '';
  return `${amount} ${currency}${period}`;
}

/**
 * The structured pre-verification card.
 *
 * Every line is omitted when the underlying value is genuinely absent rather
 * than printed as "—": an agent scanning this on a phone is checking for
 * *wrong* values, and a column of dashes for things they never mentioned is
 * noise that makes a real mistake harder to spot.
 */
function summaryCard(listing, photoCount) {
  const lines = [];
  if (listing.commune) lines.push(`📍 Commune : ${listing.commune}${listing.quartier ? ` (${listing.quartier})` : ''}`);
  const price = formatPrice(listing);
  if (price) lines.push(`💰 Prix : ${price}`);
  if (listing.bedrooms != null) lines.push(`🛏️ Chambres : ${listing.bedrooms}`);
  if (listing.units_count != null) lines.push(`🚪 Portes : ${listing.units_count}`);
  if (photoCount > 0) lines.push(`📸 Photos : ${photoCount} reçue${photoCount > 1 ? 's' : ''}`);
  return lines.join('\n');
}

/** Appended to the intake reply for a sender who has no account yet. */
function onboardingPrompt(listing, photoCount) {
  const card = summaryCard(listing, photoCount);
  return [
    card ? `${card}\n` : '',
    'Pour publier ce bien sur Lukka Place, il nous manque votre profil d’agent.',
    '',
    'Répondez simplement avec votre *nom complet* et le *nom de votre agence*.',
    'Exemple : Jean Kabeya, Agence Horizon',
  ]
    .filter((part) => part !== '')
    .join('\n');
}

function activationMessage({ fullName, link, listingQueued, photoNeeded }) {
  const lines = [
    `Merci ${fullName} ! Votre compte agent Lukka Place est créé et votre numéro est vérifié. ✅`,
    '',
  ];
  if (listingQueued) {
    lines.push('Votre bien est maintenant chez notre équipe de modération. Vous serez notifié dès sa mise en ligne.');
    lines.push('');
  } else if (photoNeeded) {
    // Without this the registration reply is silent about the listing, and the
    // agent is left assuming it went live.
    lines.push(
      '⚠️ *Photo ou vidéo obligatoire* : votre bien est bien enregistré, mais il ne peut pas être publié sans photo ni vidéo. ' +
        'Envoyez au moins une photo ou une vidéo du bien pour finaliser sa publication. 📸',
    );
    lines.push('');
  }
  lines.push('Cliquez ici à tout moment pour choisir votre mot de passe et accéder à votre tableau de bord :');
  lines.push(link);
  lines.push('');
  lines.push(`Ce lien reste valable ${ACTIVATION_TTL_HOURS} heures.`);
  return lines.join('\n');
}

/**
 * Extracts a name and an agency from one free-text WhatsApp reply.
 *
 * Real answers look like "Jean Kabeya, Agence Horizon", "Jean Kabeya -
 * Horizon Immo", or just "Jean Kabeya". Splitting on the first separator and
 * treating everything after it as the agency handles all three, and an answer
 * with no separator correctly yields no agency rather than half a name.
 *
 * Nothing here is guessed into existence: no agency named means
 * `agencyName: null`, which is stored as NULL and shown as an honest blank in
 * the dashboard for the agent to fill in themselves.
 */
function parseNameReply(text) {
  const cleaned = String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    // A polite lead-in is extremely common and is not part of the name.
    .replace(/^(bonjour|salut|bjr|hello|hi|ok|oui)[\s,.:!-]+/i, '')
    .trim();
  if (!cleaned) return null;

  const [namePart, ...agencyParts] = cleaned.split(/\s*[,/|]\s*|\s+[-–—]\s+/);
  const fullName = (namePart || '').trim().slice(0, 120);
  if (!fullName) return null;

  const agencyName = agencyParts.join(', ').trim().slice(0, 160) || null;
  return { fullName, agencyName };
}

/**
 * Is this reply a sentence rather than "name, agency"? (2026-11-10)
 *
 * Two customers' sentences became agents' names that day: "Je contacte parce
 * que j’ai vu cette annonce dans votre site et je suis interessé" and "J’ai vu
 * cette annoncr dans votre site". A name never asks a question, never speaks
 * in the first person, and is not five words long before its agency.
 *
 * @returns {{sentence: boolean, customerLike: boolean}}
 *   `customerLike`: it reads as someone asking about a property (interest,
 *   availability, a visit, "j'ai vu…"), not as an agent's answer.
 */
function nameReplyShape(text) {
  const folded = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(bonjour|salut|bjr|hello|hi|ok|oui)[\s,.:!-]+/, '')
    .trim();
  if (!folded) return { sentence: false, customerLike: false };
  const customerLike = /\?|\bj'ai vu\b|\bvu (?:cette|votre|l'|une|ce)\b|\binteress|\bdisponible|\bvisite|\bvisiter|\bannonc|\bvotre site\b|\bje cherche\b|\bje (?:voudrais|veux|souhaite|contacte|vous contacte)\b|\bencore libre\b|\bc'est combien\b|\bquel prix\b/.test(folded);
  const firstPerson = /^(?:je|j'|nous|on|est-ce|cette|ce|cet|est|svp|s'il|pourquoi|comment|quand|combien|quel|quelle|ou)\b/.test(folded);
  const namePart = folded.split(/\s*[,/|]\s*|\s+[-–—]\s+/)[0] || '';
  const tooLong = namePart.split(' ').filter(Boolean).length > 4;
  return { sentence: customerLike || firstPerson || tooLong, customerLike };
}

/** Re-asked when the reply was a sentence, with a way out for a customer. */
const NAME_REASK_REPLY = [
  'Pour créer votre compte agent, répondez uniquement avec votre *nom complet* et le *nom de votre agence*.',
  'Exemple : Jean Kabeya, Agence Horizon',
  '',
  'Vous êtes un client à la recherche d’un bien ? Dites-nous simplement ce que vous cherchez, notre équipe vous répond.',
].join('\n');

// ---------------------------------------------------------------------------
// Orchestration — called from routes/webhook.js
// ---------------------------------------------------------------------------

/**
 * Should this sender be asked to onboard?
 *
 * Cheap local checks first, the Postgres round trip last — this runs on every
 * inbound listing, and the overwhelmingly common case (an agent who is
 * already registered, or who has already been asked) must not cost a database
 * query it doesn't need.
 *
 * Errors are swallowed to `false`: Postgres being unreachable must never stop
 * a listing from being recorded and confirmed. The agent is simply asked on
 * their next submission instead.
 */
async function shouldOnboard(waId, { agent: knownAgent } = {}) {
  if (!isConfigured()) return false;
  const session = getSession(waId);
  if (session && session.state !== 'COMPLETED' && session.asked_count >= MAX_ASKS) return false;

  try {
    // identifySender() has usually already resolved this sender; reuse that
    // answer rather than asking Postgres the same question twice per listing.
    // `undefined` means "not looked up yet"; `null` is a real "no such agent".
    const agent = knownAgent !== undefined ? knownAgent : await findAgentByPhone(waId);
    // An account that already has a password is a finished registration —
    // nothing to onboard. An account with a verified phone but no password is
    // one of these WhatsApp onboardings still waiting for its magic link to
    // be clicked, which is fine and needs no re-prompt either. A soft-deleted
    // account still counts: an admin removed it, and it is not re-created
    // behind their back.
    if (agent) return false;
    // COMPLETED with no agents row: the account this session created was
    // deleted from the console since. The old session used to block the
    // question forever, so the sender's listings were stored and published
    // with nobody attached. Start them over as a new sender.
    if (session?.state === 'COMPLETED') {
      db.db.prepare('DELETE FROM agent_onboarding WHERE wa_id = ?').run(String(waId));
      console.log(`[onboarding] ${waId}: completed session but no account any more — asking again`);
    }
    return true;
  } catch (err) {
    console.warn(`[onboarding] agent lookup failed for ${waId}: ${err.message}`);
    return false;
  }
}

/**
 * Opens (or re-arms) the onboarding session and returns the text to append to
 * the normal intake reply. Returns null when nothing should be appended.
 */
function startOnboarding(waId, listing, photoCount) {
  const session = openSession(waId);
  if (!session) return null;
  console.log(`[onboarding] asked ${waId} for name/agency (attempt ${session.asked_count})`);
  return onboardingPrompt(listing, photoCount);
}

/**
 * Handles the sender's answer: creates the account, claims their listings,
 * publishes the listing that triggered this, and sends the magic link.
 *
 * @param {string} waId
 * @param {string} text The raw reply.
 * @param {{pendingListingId?: number|null}} [options]
 * @returns {Promise<{handled: boolean, reason?: string}>}
 */
async function completeOnboarding(waId, text, { pendingListingId = null } = {}) {
  // A property offer is never a name. "OFFRE DE LOCATION IMMOBILIERE … 1500$"
  // was stored as an agent's full name on 2026-10-20 because the model had
  // called the listing a non-listing; whatever the model says, a reply that
  // names a property and a price goes back to intake (services/listingBoundary.js).
  if (require('./listingBoundary').standsAloneAsListing(text)) {
    return { handled: false, reason: 'looks-like-listing' };
  }
  // A question or a sentence is never a name (2026-11-10): the caller re-asks,
  // or hands a customer to the customer assistant. No account is created.
  const shape = nameReplyShape(salesReferral.stripReferralPhrase(text));
  if (shape.sentence) {
    return { handled: false, reason: 'sentence', customerLike: shape.customerLike };
  }
  // "Jean Kabeya, Agence Horizon, code parrainage JEAN01": the code was already
  // captured by the webhook; it is not part of the agency's name.
  const parsed = parseNameReply(salesReferral.stripReferralPhrase(text));
  if (!parsed) return { handled: false, reason: 'unparseable' };

  let agentId;
  let token;
  try {
    ({ agentId, token } = await upsertAgentFromWhatsApp({
      waId,
      fullName: parsed.fullName,
      agencyName: parsed.agencyName,
    }));
  } catch (err) {
    console.error(`[onboarding] could not create agent for ${waId}: ${err.message}`);
    return { handled: false, reason: 'create-failed' };
  }

  completeSession(waId, { ...parsed, agentId });

  // Publish the listing that started this, so answering the question is also
  // the confirmation. Asking an unregistered agent for their name AND a
  // separate "OK" is two acknowledgements for one action.
  //
  // The mandatory-photo rule applies here too — this is a real publish path,
  // not a special case. A listing with no photo stays pending instead, so the
  // registration still completes (the account is theirs either way) and the
  // agent can send a photo and confirm normally afterwards.
  //
  // Through the same gate as every other confirmation (services/draftPublish.js,
  // 2026-11-21): this path used to call db.publishListing directly, skipping the
  // plan limit, the re-send guard and the multi-unit expansion — a new agent's
  // building went out as one listing.
  let listingQueued = false;
  let photoNeeded = false;
  let gateReply = null;
  if (pendingListingId) {
    try {
      const listing = db.getListing(pendingListingId);
      if (!listing) {
        console.warn(`[onboarding] listing #${pendingListingId} vanished before publication`);
      } else if (!hasVisualMedia(listing)) {
        photoNeeded = true;
        console.log(`[onboarding] listing #${pendingListingId} left pending — no photo or video`);
      } else {
        // eslint-disable-next-line global-require
        const result = await require('./draftPublish').publishDraft(pendingListingId, { sender: waId });
        if (result.outcome === 'published') {
          listingQueued = true;
          console.log(`[onboarding] listing #${pendingListingId} published on ${waId}'s registration (${result.ids.length} row(s))`);
        } else {
          gateReply = result.reply || null;
          console.log(`[onboarding] listing #${pendingListingId} left pending — ${result.outcome}`);
        }
      }
    } catch (err) {
      console.error(`[onboarding] could not publish listing #${pendingListingId}: ${err.message}`);
    }
  }

  // Retroactive claiming — everything they ever sent us, not just today's.
  // Best-effort: a failure here costs attribution on old listings, which an
  // admin can still fix, and must not cost them the account they just made.
  try {
    const remoteIds = db.getRemotePropertyIdsForWaId(normalisePhone(waId));
    if (remoteIds.length) {
      const { linkedIds } = await require('./postgres').linkListingsToAgent(remoteIds, normalisePhone(waId));
      if (linkedIds.length) {
        console.log(`[onboarding] claimed ${linkedIds.length} existing listing(s) for agent #${agentId}`);
      }
    }
  } catch (err) {
    console.warn(`[onboarding] retroactive claim failed for ${waId}: ${err.message}`);
  }

  const link = activationLink(waId, token);
  await chakra.sendWhatsAppMessage(
    waId,
    // A plan-limit or re-send refusal is said after the welcome, word for word.
    [activationMessage({ fullName: parsed.fullName, link, listingQueued, photoNeeded }), gateReply]
      .filter(Boolean).join('\n\n'),
    { previewUrl: true },
  );

  console.log(`[onboarding] ${waId} -> agent #${agentId} (${parsed.fullName}${parsed.agencyName ? `, ${parsed.agencyName}` : ''})`);
  return { handled: true, agentId };
}

module.exports = {
  identifySender,
  senderIdentityFrom,
  recognitionNote,
  unverifiedAccountNote,
  shouldOnboard,
  startOnboarding,
  completeOnboarding,
  getSession,
  // Exposed for scripts/verify-pipeline.js.
  parseNameReply,
  nameReplyShape,
  NAME_REASK_REPLY,
  summaryCard,
  onboardingPrompt,
  activationMessage,
  findAgentByPhone,
  displayFirstName,
  upsertAgentFromWhatsApp,
  activationLink,
  normalisePhone,
  hashToken,
  MAX_ASKS,
  ACTIVATION_TTL_HOURS,
};
