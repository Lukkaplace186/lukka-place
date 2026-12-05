# Outbound WhatsApp — delivery, templates, desk, alerts

> Moved verbatim from the root CLAUDE.md on 2026-11-06 to keep it short. The rules in CLAUDE.md
> still bind; this file is the detail and history. When you change this area, update this file
> (a dated section: what, why, env vars, the verify-pipeline §). "See X below/above" may point to a
> section now in another docs/claude file: `grep -rn "X" docs/claude`.

## Outbound WhatsApp (moved out of "Viewing-Request Notifications")


Diagnosed live 2026-09-12, against production logs and the production SQLite.
**Outbound is not broken as a channel** — `[chakra] reply sent to …` lines
prove agent-intake replies send fine. What fails, fails for three distinct
reasons, and only one of them was a code bug:

1. **Viewing requests sent nothing at all.** A code gap, fixed above.
2. **No approved Meta template exists.** `agent_auth_otp` (the signup OTP) and
   `agent_lead_match` (the agent-matching push) both return
   `(#132001) Template name does not exist in the translation`. This cannot be
   fixed in this repo — the templates live in Meta's WhatsApp Manager behind
   the Chakra account. Until they are approved, **every** outbound message
   falls back to a free-form session message.
3. **A session message only reaches somebody who messaged this business number
   in the last 24 hours.** Outside that window Chakra/Meta accept the call and
   the message never arrives. This is why a first-time registrant's OTP is a
   silent dead end (`web/lib/otpBypass.js` documents that, and
   `AUTH_OTP_BYPASS=1` is the live workaround), and why an agent who has not
   WhatsApped us recently will not receive a viewing-request notification even
   now that one is sent.

#### Template-first, and what that now actually means

**`chakra.sendTemplate` can carry quick-reply buttons.** This was the blocker
under the whole feedback loop: `sendInteractiveButtons` is a **session**
message type, so every tappable button in this product silently stops existing
for anyone outside the 24h window. A template is the only way to put buttons in
front of a cold contact, and `sendTemplate` now emits
`components: [{ type: 'button', sub_type: 'quick_reply', index, parameters: [{ type: 'payload', payload }] }]`.
Only the payload travels — labels are fixed in the approved template — and it
comes back as `interactive.button_reply.id`, the same field the interactive
path produces, so `parseViewingButtonId` needed no change. `index` must match
the order the template declares its buttons in. `otpCode` and `buttons` cannot
be combined: an AUTHENTICATION template's copy-code button already claims
index 0.

**Every template name now defaults to `null`.** `AGENT_LEAD_MATCH_TEMPLATE`
and `AGENT_OTP_TEMPLATE` used to default to `'agent_lead_match'` and
`'agent_auth_otp'` — names Meta has never heard of — so every send paid a
guaranteed-failing round trip (seven per lead dispatch) before falling back to
the session message that was always going to be what actually sent. Worse, that
failure was indistinguishable in the logs from an APPROVED template failing to
deliver. `chakra.templateConfigured(name)` is what callers use to tell "no
template configured" (expected during launch, quiet) from "template send
failed" (real, logged). `VIEWING_REQUEST_TEMPLATE` had made this choice
already; the other two have caught up.

**`OPS_WHATSAPP_NUMBER` is read at call time**, not module load, so ops can be
pointed at a different handset without `pm2 restart --update-env` — the same
shape as `web/lib/otpBypass.js`'s `otpBypassEnabled()`. It is still unset by
default, deliberately, and `index.js` now **warns at boot** when it is missing:
previously an unset ops number announced itself only at the moment a request
ALSO failed to reach an agent, so a healthy-looking deployment could be
dropping every desk copy in silence.

Note `POST /admin/send-whatsapp`'s "accepted by Meta" log line prints
`messageId: null` in production: Chakra does not forward Meta's
`{messages:[{id}]}` envelope, so that line confirms a 2xx and nothing more.
Do not read it as proof of delivery.

**`lead_matches` held 0 rows in production** as of this check: the agent
matching push has never fired, because every lead created so far carried no
`commune` (leads #1–#3 predate the structured fields; #4–#6 are
`listing-visit-request` rows, which correctly have none — a visit request
names a listing and must not be broadcast). `conversations`/`messages` are
also empty — the WhatsApp buyer assistant has never been routed to in
production.

**There is no web-push pipeline at all** — no service worker, no VAPID keys,
no FCM. Browser push notifications are not silent; they were never built.
WhatsApp is the only notification channel this product has. *(Superseded
2026-11-10: agents get app push through FCM — "App alerts" at the end of this
file. There is still no browser push, on purpose.)*

## The ops desk phone — OPS_WHATSAPP_NUMBER (2026-10-07)

`services/opsDesk.js`, set up with `scripts/ops-desk.js`. A dedicated SIM
receives every desk copy (viewing requests, listing enquiries, project
enquiries, declines, closing prices, ops alerts).

- **One reader.** `opsDesk.opsNumber()` normalises at call time: a local
  "0812…" / "812…" / "00243…" becomes 243…; anything not 7–15 digits is unset
  (and said so at boot). Every module that used to strip non-digits and send
  "0812345678" as-is now delegates to it. `/admin/health`'s config carries
  `opsDesk` (configured, last desk message, estimated window).
- **The 24h window is the whole game.** No template is approved, so every
  desk copy is a session message. A desk phone silent for 24h stops receiving
  everything while every send is still "accepted". Any message from the desk
  reopens it and is answered with when it closes; the `ops-desk-keepalive`
  job asks "répondez OK" once, 20h after the desk's last message (never after
  23h45 — it would not land). No reply → nothing more is sent.
- **The desk phone is not an agent.** `routes/webhook.js` hands a message
  from it to `handleDeskMessage` right after the button taps: no model call,
  never a listing, a forwarded listing is refused with an explanation. A
  number used as the desk loses agent commands and intake on purpose.
- **Setup** (VPS, engine dir): `node scripts/ops-desk.js set <n> --write` →
  `pm2 restart lukka-place-engine --update-env` → from the desk phone,
  WhatsApp "OK" to the business number → `node scripts/ops-desk.js test`.
  The script refuses the business number itself. §46 of verify-pipeline.

## "Annonce à valider" — owners approve from their phone (2026-10-17)

`services/moderationAlerts.js`. Each listing entering the approval queue is
WhatsApped to `ADMIN_ALERT_NUMBERS` (the owners' phones; unset → the desk)
with a link to `/admin/listings/<id>`, where on a phone the decision panel and
photos now come before the editor. Two callers: `db.publishListing` on a
listing's FIRST Postgres sync (never a correction's re-sync) and
`POST /admin/moderation-alert` from web's `createListingAction`. Once per
listing (`moderation_alerts_sent`, written only after a send was accepted).
`MODERATION_ALERT_TEMPLATE` (body: number, what + where, agent; dynamic URL
button = listing id) when set, else a session message — which reaches an
owner's phone only within 24h of it messaging the intake number. §50.
Without its own template it now falls back to the desk-alert template below.

## Desk alerts and moderation verdicts as templates (2026-10-19)

Built so the desk and owners' phones need no daily "OK", and an agent hears
the moderation verdict however long it took. Every name is unset by default
and read at call time (set in `.env`, then `pm2 restart lukka-place-engine
--update-env`); unset or failing → the session text, so nothing that used to
arrive can be lost. All four live on the INTAKE number's account ("Lukka
Place", +243 976 321 848), UTILITY, French. §54.

- **`DESK_ALERT_TEMPLATE`** (`services/deskAlert.js`) — every message to
  `OPS_WHATSAPP_NUMBER` (visit copies, declines, SLA, closing prices, listing
  and project enquiries, ops alerts, `/admin/ops-notify`) and the owners'
  moderation-alert fallback. {{1}} = the message's first line, {{2}} = the
  rest on one line (Meta refuses newlines in a variable). While it is set the
  `ops-desk-keepalive` job asks nothing. Submitted as `alerte_bureau`:
  > Alerte Lukka Place : {{1}}
  >
  > {{2}}
  >
  > Vous recevez ce message car ce numéro reçoit les notifications de l'équipe Lukka Place.

  Button: Visit website, STATIC, "Ouvrir la console" → `https://lukkaplace.com/admin`.
- **`MODERATION_ALERT_TEMPLATE`** (`annonce_a_valider`): "Nouvelle annonce à
  valider sur Lukka Place : n° {{1}} — {{2}}. Agent : {{3}}." Button DYNAMIC
  "Valider l'annonce" → `https://lukkaplace.com/admin/listings/{{1}}`.
- **`LISTING_APPROVED_TEMPLATE`** (`annonce_en_ligne`, `routes/admin.js`
  `POST /properties/:id/notify`): "Bonne nouvelle ! Votre annonce n° {{1}}
  ({{2}}) a été validée et est maintenant en ligne sur Lukka Place." Button
  DYNAMIC "Voir l'annonce" → `https://lukkaplace.com/listings/{{1}}`.
- **`LISTING_REJECTED_TEMPLATE`** (`annonce_a_corriger`): "Votre annonce n°
  {{1}} ({{2}}) n'a pas pu être publiée pour le moment. Motif : {{3}}.
  Répondez à ce message avec les corrections et nous la vérifierons à
  nouveau." No button. {{3}} is the coded reason + the team's note, else
  "à préciser par notre équipe, qui vous contactera".
- {{2}} on both verdicts is "Appartement à louer — Limete" from the engine's
  row, "votre bien" when it holds nothing. The recipient is the WhatsApp
  submitter (SQLite); for a listing typed on the website (no SQLite row) it
  is the listing's own agent from Postgres, phone-verified and not deleted
  (`propertyRepository.getModerationRecipient`, no public filter — the
  listing is pending or rejected). Neither → 404, nothing sent (2026-10-20,
  #314–#317 had reached nobody). §57.
- **Text inside the 24 h window, template outside it** (2026-10-27, owner:
  the template shows as "[annonce_en_ligne]" in Chakra's inbox and the old
  text with its link was preferred). `services/sessionWindow.js` keeps each
  number's last inbound message (`whatsapp_last_inbound`, written by the
  webhook's inbound loop); `deliverModerationVerdict` sends the old text when
  the agent wrote within 23 h (1 h margin), else the template, else the text.
  No record = outside (the table started empty on 2026-10-27). Each accepted
  template send is logged. §54.

## Agent templates approved 2026-11-03 — switched on 2026-11-04

All four are on the INTAKE account, French, set in the engine `.env`:

- `DESK_ALERT_TEMPLATE=alerte_bureau` — every desk copy; the keepalive stops asking "OK".
- `AGENT_LEAD_MATCH_TEMPLATE=agent_lead_match` (approved as MARKETING) — the
  "Trouver pour moi" push, five variables as `leadDispatch.templateParams`.
- `LISTING_AVAILABILITY_TEMPLATE=disponibilite_annonce_agent` — sent with the
  three quick-reply payloads; a template approved without them is refused and
  the check falls back to buttons / numbered text.
- `AGENT_ENQUIRY_TEMPLATE=nouvelle_demande_agent` — `services/agentEnquiryAlert.js`,
  used by listing, profile and project enquiries: text inside the agent's 24 h
  window, else the template (agent, subject, client, message; DYNAMIC button =
  lead id), else the text. A listing enquiry now records its lead before the
  alert so the button has an id. The profile enquiry's desk warning only fires
  when the alert still went as text outside the window. §73.
- **All four were approved with a PICTURE header** — a send without it is
  #132012. `TEMPLATES_WITH_IMAGE` (comma list, read at call time) names them,
  and `chakra.sendTemplate` adds `TEMPLATE_HEADER_IMAGE` (else
  `VIEWING_REQUEST_TEMPLATE_IMAGE`) to any listed template whose caller passed
  no image, so every caller is covered. Live-tested 2026-11-04 to the desk.
- **`annonce_en_ligne` is OFF again (2026-11-05, owner).** Its "Visit website"
  button opened a 404 for listing #685, while `/listings/685` itself answered
  200 — the button URL registered at Meta is not `/listings/{{1}}`.
  `LISTING_APPROVED_TEMPLATE` is commented out in production, so every
  approval goes as the text with `https://lukkaplace.com/listings/<id>`, which
  only reaches an agent who wrote within 24 h. To bring the template back, fix
  its button at Meta to `https://lukkaplace.com/listings/{{1}}` (listing pages
  are `/listings/`, never `/biens/`).
- **The "Toujours disponible ?" check was PAUSED (2026-11-05, owner: to be
  reworked; replaced by "Faites le point", switched ON 2026-11-11).** `AVAILABILITY_CHECK=off` in production makes the
  `listing-availability-check` job never run (`availabilityCheck.checkEnabled`,
  read at call time); answers to questions already sent are still handled.
  Delete the line and restart to resume. §74. **Reworked 2026-11-09**: the
  same job now sends one "Faites le point" request per agent
  (whatsapp-intake-and-agents.md) and needs the new template
  `LISTING_STATUS_TEMPLATE` (`disponibilite_annonce_agent` is per listing and
  no longer sent). Resume only after the migration and the template.
- **The agent morning digest is PAUSED (2026-11-06, owner).** `AGENT_DIGEST=off`
  in production makes the `agent-daily-digest` job never run
  (`agentDigest.digestEnabled`, read at call time) — no 08:00 "Votre journée
  sur Lukka Place", no `visites_programme_agent`. Its "N biens à confirmer"
  lines pointed at the availability check paused the day before. Delete the
  line and restart to resume. §77.

## Messagerie — WhatsApp alerts for unread site messages (2026-11-05)

The conversations themselves live in Postgres and on the site (web/CLAUDE.md,
"Messagerie"; tables `migrations/20261105_chat.sql`, applied 2026-11-05).
`services/chatNotify.js`, scheduler job `chat-notify` (registered after
`viewing-agent-done`, pinned in §24), every 2 minutes. §76 of verify-pipeline.

- **When**: a message from the other side unread for `CHAT_NOTIFY_DELAY_MIN`
  (3) minutes. Someone with the conversation open reads it within seconds
  (the page marks it read), so they are not pinged about what they see.
- **Once per unread run**: `chat_threads.agent_notified_at` /
  `customer_notified_at` is claimed by an UPDATE before sending; a new alert
  only when the first unread message is newer than that stamp (the person
  read everything since). Ten messages = one alert. The stamp stays when the
  send fails — no retry every 2 minutes.
- **Who**: agents with a verified phone, not deleted; customers with a
  verified phone who did not opt out of WhatsApp alerts. Never a blocked
  thread, never a run older than 7 days.
- **Quiet hours** 21 h – 7 h Kinshasa (`CHAT_NOTIFY_QUIET_FROM` / `_TO`):
  held until 7 h. `CHAT_NOTIFY=off` stops the job.
- **Text inside the 24 h window, template outside it** (`sessionWindow`),
  same posture as the enquiry alerts. Both templates are unset by default;
  without one an alert outside the window goes as text and is logged
  "probably not delivered" — which is every customer who signed up on the
  website, until `nouveau_message_client` is approved. To submit (UTILITY,
  fr, intake account, DYNAMIC link button = the thread id):
  - `CHAT_AGENT_TEMPLATE` = `nouveau_message_agent`: « Bonjour {{1}}, {{2}}
    vous a écrit sur Lukka Place au sujet de : {{3}}. « {{4}} » Répondez
    depuis votre espace agent. » Button "Répondre" →
    `https://lukkaplace.com/compte/agent/messages/{{1}}`.
  - `CHAT_CUSTOMER_TEMPLATE` = `nouveau_message_client`: « Bonjour {{1}},
    {{2}} vous a répondu sur Lukka Place au sujet de : {{3}}. « {{4}} » »
    Button "Lire le message" → `https://lukkaplace.com/messages/{{1}}`.
  - If Meta approves either with a picture header, add it to
    `TEMPLATES_WITH_IMAGE` (#132012 otherwise). Register the button URLs
    exactly as written (the `annonce_en_ligne` 404 came from a wrong one).
- **No lead is recorded for a chat** (a change from the first plan): it would
  have sat in the agent's Demandes as a second, never-answered copy of the
  conversation. web's `/admin/interactions` counts conversations straight
  from `chat_threads` instead (channel `siteChat`, "answered" =
  `agent_first_reply_at`).

## Send logs carry the wamid; the OTP template delivers (2026-11-07)

- **Chakra answers a send with `{ _data: { whatsappMessageId } }`**, not Meta's
  `{ messages: [{ id }] }`. The "[admin] send-whatsapp(-template) … accepted by
  Meta" lines read only Meta's shape, so every send printed `messageId: null`
  and a delivered message looked like a lost one. `chakra.sentMessageId()`
  reads both; give Chakra support the wamid when a message never arrived.
  verify-pipeline §79.
- **Delivery receipts reach the webhook since 2026-11-26.** Until then Chakra's
  "Status events for outbound messages" box (Whatsapp Setup → More) was
  unticked, so no receipt ever arrived. They come in Chakra's own shape
  (`{event: 'status', payload: {deliveryStatus, externalId, recipientId}}`);
  refusals are stored and alerted on — see "WhatsApp refusals and Chakra
  forwarding are alerted (2026-11-26)" below. The Chakra Chats inbox shows each
  message's status and, on the ⓘ, Meta's error code.
- **`agent_auth_otp` works.** Authentication, fr, intake account, switched on
  as `AGENT_OTP_TEMPLATE` in web `.env.local`. A send with its copy-code
  button was delivered to the owner's phone on 2026-11-07, so password-reset
  codes reach cold numbers. The 2026-11-04 non-delivery did not reproduce.

## `agent_lead_claim` — request alert with claim buttons (draft, 2026-11-10)

To submit on the INTAKE account (+243 976 321 848). Until approved, agencies
outside their 24 h window get `agent_lead_match` (no buttons) and claim from
the dashboard link; inside the window they get the interactive message.

- **Name**: `agent_lead_claim` · **Category**: UTILITY · **Language**: French (fr)
- **Header**: IMAGE, like the other agent templates (then add the name to
  `TEMPLATES_WITH_IMAGE`), or none.
- **Body** (the same 5 variables as `agent_lead_match`, so `templateParams` is unchanged):

  > Bonjour {{1}},
  > Un client cherche un logement à {{2}} : {{3}} chambre(s), budget {{4}}.
  > Touchez « Je m'en occupe » pour recevoir son numéro (3 agences au plus), ou « Pas dispo » si vous n'avez rien à lui proposer.
  > Détails de la demande : {{5}}
  > Merci de répondre rapidement.

  (Meta refuses a body that ends on a variable, hence the last line.)

  - `{{1}}` agency/agent name — "Ritchie Mbaki"
  - `{{2}}` commune(s), the agency's own first — "Lingwala"
  - `{{3}}` bedrooms or "Non précisé" — "2"
  - `{{4}}` budget or "Budget non précisé" — "400 $ – 450 $"
  - `{{5}}` dashboard link — "https://lukkaplace.com/compte/agent/demandes?lead=22"
- **Footer**: "Vous recevez ce message car vous couvrez cette commune sur Lukka Place."
- **Buttons**: two QUICK REPLY, in this order: 1 « Je m'en occupe », 2 « Pas dispo ».
  The payloads (`lead_claim:<id>`, `lead_pass:<id>`) are set at send time.
- **Switch on**: `AGENT_LEAD_CLAIM_TEMPLATE=agent_lead_claim` in the engine
  `.env`, restart with `--update-env`, test-send to the desk number, tap both
  buttons. Keep `AGENT_LEAD_MATCH_TEMPLATE` as the fallback.

## App alerts — push first, WhatsApp as the fallback (2026-11-10)

**Why.** WhatsApp only reaches someone who wrote to us in the last 24 h unless
a template is approved, and several are missing or paused. The owner chose a
store app (Google Play + App Store) for agents, agents first, and no
browser-installed version (agents in DRC do not add sites to their home
screen). Plan: `~/.claude/plans/hi-claude-we-are-giggly-squirrel.md`. App
project: `mobile/` (Capacitor shell loading `/compte/agent`, README there).

- **Engine `services/pushNotify.js` `pushFirst`.** Each agent alert records a
  `notifications` row (the in-app "Alertes" inbox), pushes to the agent's
  `push_devices` through the FCM HTTP v1 API (OAuth token signed with the
  service account's key, so no `firebase-admin` dependency), and calls the
  alert's own WhatsApp send at once when it could not push: Postgres not
  configured, tables missing (before the migration), no verified/undeleted
  agent, no device, FCM not configured, every device refused, or
  `PUSH_NOTIFY=off`. A dead token (404 / UNREGISTERED / malformed
  registration token) is revoked; a network error is not. The WhatsApp half
  throws exactly as before, so callers keep their error handling.
- **Wired so far:** viewing requests (`viewingNotifications.notifyViewingRequest`,
  urgent), customer enquiries (`agentEnquiryAlert.sendAgentEnquiryAlert`, used by
  listing / profile / project / contact-link enquiries; urgent), unread chat for
  agents (`chatNotify.deliverAlert`, not urgent, quiet hours unchanged), listing
  approved / rejected (`routes/admin.js deliverModerationVerdict`) and trusted
  auto-approval (`trustedAutoApprove`), both not urgent. **2026-12-05 (owner:
  agents carry most of the paid alerts), not urgent, no late copy:** the
  open-request offer (`leadDispatch.notifyAgency`, kind `lead_offer`, opens
  `/compte/agent/demandes?lead=`), contact taps (`contactTapAlert`, kind
  `contact_tap`; a push has no « on s'est parlé » buttons, so the reply rate
  counts only WhatsApp-alerted taps), "Faites le point" (`agentStatusCheck`,
  kind `status_check`, opens `/point/<token>`), the contact check
  (`askAgentContactCheck`, kind `contact_check`), the agent's visit updates
  (`tellAgentVisitUpdate`, kind `visit_update`) and "La visite a eu lieu ?"
  (`visitReceipt.runVisitDoneSweep`, kind `visit_done_ask`; answered on the
  dashboard, so no pending OUI/NON is claimed when pushed). The customer's
  visit receipt and check-in were already app-first (`tellCustomer`).
  **Not yet:** the agent digest (paused) and the desk / owner alerts.
- **Urgent late copy.** A pushed urgent alert stores what its WhatsApp send
  needs in `notifications.fallback` and is due `PUSH_FALLBACK_MIN` (5, 1–120)
  minutes later. The `push-fallback` job (every tick, before `sqlite-backup`)
  claims due, unread rows (`whatsapp_fallback_at` first, `FOR UPDATE SKIP
  LOCKED`) and calls the kind's own sender (`FALLBACK_SENDERS`): viewing
  requests only while still PENDING for that agent
  (`sendViewingAlertFallback`), enquiries always. Older than 6 h → dropped.
  Opening the alert (`/compte/agent/alertes/<id>`) marks it read and cancels
  the copy.
- **Env** (engine, read at call time): `FCM_SERVICE_ACCOUNT` (path to the
  Firebase service-account JSON, or the JSON) — unset means alerts are
  recorded for the inbox but not pushed; `PUSH_NOTIFY=off`; `PUSH_FALLBACK_MIN`.
  Web: `NEXT_PUBLIC_PLAY_STORE_URL`, `NEXT_PUBLIC_APP_STORE_URL` (Réglages ›
  Application shows "bientôt disponible" until set).
- **Migration** `migrations/20261110_push_notifications.sql` (two tables, RLS
  on, nothing granted). Everything runs unchanged before it: all WhatsApp.
- **Web:** `/api/push/register` · `/unregister` · `/unread`, the inbox
  `/compte/agent/alertes`, `lib/appBridge.js` (only active inside the app,
  through `window.Capacitor`), logout revokes this phone (cookie
  `lukka_push_token`). web/CLAUDE.md, "Lukka Place app".
- verify-pipeline §98; web `tests/unit/push-notifications.test.js`.

### Customers, one app (2026-11-10, part 2 phase 0)

Owner decisions:
- **One "Lukka Place" app for everyone.** It starts at `/app`
  (`web/app/app/route.js`): a signed-in agent goes to `/compte/agent`,
  everyone else to the listings. App id `com.lukkaplace.app`.
- **Discovery alerts are app-only for app users** (saved-search matches, price
  drops, similar listings); customers without the app keep WhatsApp. Visit,
  request and chat alerts fall back to WhatsApp when left unread.
- Plan: `~/.claude/plans/hi-claude-we-are-giggly-squirrel.md` (phases 1–3 wire
  the customer alerts, the gaps, then the standard portal alerts).

What phase 0 built:
- **`pushNotify` takes `userType: 'customer'`**, with `customerId`, or `phone`
  matched against `customers.phone`. Visit and request alerts only know the
  lead's wa_id; this is the Espace Client's own phone match.
- **`category`**: checked against `notification_preferences` (no row = on;
  missing table = on). Off means not pushed, so WhatsApp goes as before.
- **Customers' urgent late copy** waits `PUSH_CUSTOMER_FALLBACK_MIN` (10).
- **The FCM data carries `audience`**, so a tap opens the right inbox.
- **`fallback.sender`** names the WhatsApp send when it is not the kind's own.
  `customer_text` is a plain text to `fallback.phone`.
- **`POST /admin/push`** (API key) lets web push: `{userType, userId|phone,
  kind, category?, title, body?, url?, urgent?, fallbackText?}` → `{pushed,
  reason}`. When `pushed` is false the caller sends its WhatsApp itself. Web
  helper: `lib/adminApi.js` `pushToAccount` (never throws).
- **Migration** `20261110_push_notifications.sql` now also creates
  `notification_preferences` (PK user_type, user_id, category).
- verify-pipeline §99.

### Customer alerts app-first (2026-11-10, part 2 phase 1)

Today's customer alerts try the app first. Without the app, every one of them
is the same WhatsApp message as before. Categories are the customer's Mon
profil switches.

- **Visits** (`viewingNotifications.tellCustomer`, category `visits`, opens
  `/compte/client/visites?visite=<id>`):
  - Urgent, with a late WhatsApp copy only while the visit is still in the
    status it was sent for (`sendCustomerVisitFallback`, `expectStatus`):
    - confirmed (WhatsApp accept, dashboard, desk), status `CONFIRMED`
    - new time proposed and its 3 h reminder, `RESCHEDULED`; the copy re-runs
      `proposalWhatsApp`, buttons included
    - cancelled by the agent, `CANCELLED`
    - the 15-minute "no answer yet", `PENDING`
  - Urgent, no status check: agent can't do the visit. One notification; the
    WhatsApp copy is the unavailable template plus the alternatives text.
  - Not urgent, no late copy:
    - post-visit check-in (the visit card carries the three answers)
    - visit receipt (`visitReceipt.sendReceipt`)
  - The proposal still claims the customer's next WhatsApp message whichever
    channel carried it.
- **An agency took the request** (`leadClaims`, category `requests`, opens
  `/compte/client/messages`): urgent, sender `customer_text`.
- **Chat** (`chatNotify.deliverAlert` customer role, category `messages`,
  opens `/messages/<thread>`): urgent, sender `customer_text`.
- **Website-side senders** go through `lib/adminApi.js`:
  - `sendToCustomerAppFirst` (urgent, the WhatsApp text as `fallbackText`):
    the agent's dashboard reply and alternatives.
  - The cron route `api/cron/search-alerts` calls `pushToAccount` for
    saved-search matches (`search_alerts`) and price drops on saved listings
    (`saved_listings`). These are app only when pushed, with no late copy
    (owner decision), and WhatsApp as before otherwise.
- **Stays on WhatsApp:** replies to a WhatsApp message the customer just
  sent (proposal thanks, check-in follow-ups, "Notez l'agent", enquiry
  handoff, signup welcome, assistant), and the codes.
- ~~Known gap: a customer who turned WhatsApp alerts off got these in the app
  neither.~~ Fixed in phase 2: the sweeps read them and the route only
  pushes.
- verify-pipeline §100; web `tests/unit/push-notifications.test.js`.

### New customer alerts (2026-11-10, part 2 phase 2)

New since the app. Every alert here is fire-and-forget. None of them has a
Meta template, so "WhatsApp in window" means a session text that is sent only
when the customer wrote to us in the last 24 h (`sessionWindow`).

**Opt-out fix.** The saved-search and price-drop sweeps now also read
customers who turned WhatsApp alerts off (`whatsapp_opted_out`). The cron
route pushes to them and never WhatsApps them.

**`services/customerAlerts.js`:**

| | Alert | Channel | Where it is sent |
|---|---|---|---|
| B1 | Visit request sent | push only | end of `notifyViewingRequest`; new requests only, not reassignments |
| B2 | Visit reminders: the evening before (18–21 h Kinshasa) and 2 h before | push, else WhatsApp in window | job `visit-reminders`, every 5 min |
| B3 | The desk changed the visit: cancelled or rescheduled from the console, or reassigned | push only | the console `PATCH /viewing-requests/:id` still WhatsApps nobody; reassignment via `reassignViewing` |
| B4 | The customer's own cancel or accept from the Espace Client | push only | `respondFromCustomer` |
| B7 | Nobody took the request (`unclaimed` / `no-coverage`): the team takes over | push, else WhatsApp in window | `leadDispatch.alertDeskOnce` |
| B8 | Move project, 24 h with no agency: the team is calling | push, else WhatsApp in window | `moveFollowup` |
| B12 | A project enquiry was passed on | push only | `projectEnquiry` |

Notes on B2:
- Each reminder is stamped on the row before it is sent, in the new SQLite
  columns `viewing_requests.reminder_eve_sent_at` and
  `reminder_soon_sent_at`.
- A 2 h reminder also closes the evening one.
- `VISIT_REMINDERS=off` stops the job.

**B5, an agent proposed a listing:** web `proposeListingAction` →
`notifyCustomerOfProposal`, using `sendToCustomerAppFirst` with the lead's
stored number. Category `requests`.

**B9–B11, saved listings** (`services/favoriteStatus.js`, job
`favorite-status`, 11 h Kinshasa):
- Detects a saved listing that was let or sold, went under offer, was
  withdrawn, or is back on the market.
- Records the last state told in the new Postgres table
  `favorite_status_notices`.
- First sight is recorded silently.
- App only, category `saved_listings`, at most 5 a customer per run.
- `FAVORITE_STATUS=off`, `FAVORITE_STATUS_HOUR`.

**B6** is built: see "The 24 h follow-up" in docs/claude/leads-and-enquiries.md.

verify-pipeline §101.

### Standard portal alerts, first batch (2026-11-10, part 2 phase 3)

App only, never WhatsApp: no template covers them, and the owner chose
app-only for discovery alerts. Only customers with the app are read.

- **C1, instant match.** Engine job `instant-alerts` runs at minutes 5, 15,
  25 and so on (`INSTANT_ALERTS=off`). It calls web's `/api/cron/instant-alerts`
  (`lib/instantMatchSweep.js`).
  - Same rules as the daily sweep: only listings published after the search
    was saved, never a widened result, nothing already notified.
  - Only searches of customers with a live device; the WhatsApp opt-out does
    not apply.
  - At most 3 a customer per 24 h.
  - A pushed listing is recorded in `saved_search_notifications`, so the
    daily alert skips it. A push that did not go records nothing, so the
    daily alert still carries it.
- **C3, similar listings** (`portalAlerts.similarListingsPath`): a
  `/listings` search on the same commune and type of deal, up to 30 % above
  the price.
  - Pushed after a visit took place (`visitReceipt`). `SIMILAR_SUGGESTIONS=off`.
  - The "let / sold" notice for a saved listing opens it too.
- **C8, new photos** (`favoriteStatus`): a saved listing still on the market
  with more photos than when last told. Uses the new column
  `favorite_status_notices.photo_count`.
- **C7, "Toujours en recherche ?"**: job `search-checkup`, Mondays 10 h
  Kinshasa (`SEARCH_CHECKUP=off`).
  - Each customer's oldest active search that has been saved for over 30 days.
  - Asked again only after 60 days.
- The rest of phase 3 is below ("Standard portal alerts, second batch").
- verify-pipeline §103; web `tests/unit/push-notifications.test.js`.

### Standard portal alerts, second batch (2026-11-10, part 2 phase 3)

**How they run.**
- Web computes them (`lib/portalDigests.js`), for app users only: every query
  reads customers with a live `push_devices` row.
- Every send is a push through `pushToAccount`, never WhatsApp.
- Repeats are stopped by the `notifications` rows the pushes write (kind +
  `ref_id`), so there is no bookkeeping table.
- The engine only calls web on time (`services/portalAlerts.js`,
  `/api/cron/portal-alerts`, one `task` per call).

| | Alert | Schedule | Notes |
|---|---|---|---|
| C2 | A price cut on a listing the customer visited or enquired about | job `portal-daily`, 12 h Kinshasa | See below |
| C5 | A new project in a commune the customer searches | same job | Public projects under 14 days old; one per customer per run |
| C9 | Weekly summary: new matches for their searches, unread messages | job `weekly-summary`, Sundays 18 h | Nothing on a quiet week; at most one per 6 days |
| C6 | Monthly price report | job `monthly-market`, the 1st at 10 h | The price guide (`getPriceGuides`) for the first commune they search, 2 bedrooms first; opens `/combien-coute/<slug>`; at most once in 25 days |
| C4 | New listing from a followed agency | rides on `instant-alerts` | See below |

**C2, price cut on an enquired listing:**
- The engine sends the wa_id × listing pairs from its SQLite: leads and
  visit requests, last 60 days.
- Same cut rule as the card badge.
- Only a cut made after the interest counts.
- Never a listing the customer saved: that one is the favourites' own
  message.

**C4, following an agency:**
- **Button:** "Suivre" on `/agents/<id>` (`components/FollowAgentButton.js`).
  A signed-out visitor gets a sign-in link that comes back to the page.
- **Route:** `POST /api/account/follows` uses the session's customer and a
  live agent, with a 100-follows cap.
- **New table:** `customer_follows`, in the push migration.
- **What is pushed:** listings published after the follow.

**Kill switches:** `PORTAL_DAILY=off`, `WEEKLY_SUMMARY=off`, `MONTHLY_MARKET=off`.

**Notifications can now open more pages:** `safeCustomerPath` and
`alertTarget` allow `/projets`, `/combien-coute` and `/agents`.

verify-pipeline §104; web `tests/unit/push-notifications.test.js`.

## Templates approved 2026-11-11 — all switched on (except the listing-approved one)

Owner submitted the gap-analysis set (2026-11-09) plus `agent_lead_claim` and
`point_annonces_agent`; all approved. Each was test-sent to the desk the same
day (`template-probe`, accepted by Chakra): **every one carries the picture
header except `bon_de_visite_client`**, so they are all in
`TEMPLATES_WITH_IMAGE` (viewing lifecycle ones in `VIEWING_TEMPLATES_WITH_IMAGE`).
Every sender is "text inside the 24 h window, template outside it" unless noted;
the shared helper is `services/templateOutsideWindow.js`
(`sendTemplateOutsideWindow`: env name read at call time, one-line non-empty
variables, never throws).

| Template | Env (engine unless noted) | Variables · buttons | Sender |
|---|---|---|---|
| `demande_visite_agent_v3` | `VIEWING_REQUEST_TEMPLATE` + `VIEWING_TEMPLATES_WITH_BUTTONS` | agent, client, listing, slot · Accepter / Autre créneau / Décliner | viewing alert (template first) |
| `visite_proposition_client_v2` | `VIEWING_PROPOSAL_TEMPLATE` + `…WITH_BUTTONS` | listing, new slot · Ce créneau me va / Il ne me convient pas | agent's new time |
| `nouveau_message_agent` / `_client` | `CHAT_AGENT_TEMPLATE` / `CHAT_CUSTOMER_TEMPLATE` | 4 · link = thread id | `chatNotify` |
| `bon_de_visite_client` | `VISIT_RECEIPT_TEMPLATE` | listing, date, agent · none, **no header** | `visitReceipt.sendReceipt` (template first) |
| `avis_visite_client` | `VISIT_FEEDBACK_TEMPLATE` | first name, listing · Bien passée / Pas convaincu / Agent absent | check-in |
| `annonce_en_ligne_v2` (off 2026-11-12 → **on again 2026-11-16**) | `LISTING_APPROVED_TEMPLATE` | n°, what+where · link `/listings/{{1}}` | moderation verdict — see below |
| `suivi_demande_client` | `SUIVI_DEMANDE_TEMPLATE` | **first name, request** (was sent with one — fixed) · 3 quick replies | `requestFollowup` |
| `client_vous_contacte_agent` | `CONTACT_TAP_TEMPLATE` | agent, Appeler/WhatsApp, listing — since 2026-11-16 {{3}} leads with the customer's choice ("une demande de visite — …") · 2 quick replies (the « Visite fixée » button is session-only) | `contactTapAlert` |
| `contact_client_verif_agent` | `VIEWING_CONTACT_CHECK_TEMPLATE` | agent, client, listing · 3 quick replies | `askAgentContactCheck` |
| `visite_mise_a_jour_agent` | `VIEWING_AGENT_UPDATE_TEMPLATE` | agent, listing, what happened, slot · static link | `tellAgentVisitUpdate`: customer accepted / refused a time / cancelled, desk confirmed |
| `visite_effectuee_agent` | `VISIT_DONE_TEMPLATE` | agent, listing, client, when · Oui / Non | `runVisitDoneSweep` |
| `biens_similaires_client` | `VIEWING_ALTERNATIVES_TEMPLATE` | first name, listing, what happened · link `listings?commune=…` | SLA and decline, only when there ARE alternatives |
| `baisse_prix_client` | web `PRICE_DROP_TEMPLATE` | first name, listing, old, new · link `/listings/{{1}}` | web cron, via engine `/send-whatsapp-template` `only_outside_window` |
| `alerte_nouveaux_biens` | web `SEARCH_ALERT_TEMPLATE` | label, count, first, link | web cron (template first) |
| `agent_lead_claim` | `AGENT_LEAD_CLAIM_TEMPLATE` | 5 · Je m'en occupe / Pas dispo | `leadDispatch` |
| `point_annonces_agent` | `LISTING_STATUS_TEMPLATE` | name, what · link + Rien n'a changé | `agentStatusCheck` (on since 2026-11-11, daily 10:00 Kinshasa) |

`/admin/send-whatsapp-template` now also takes `url_button` and
`only_outside_window` (answers `sent: false, reason: 'inside-window'`).
§106 of verify-pipeline; web `tests/unit/price-drop-template.test.js`.

### Listing approved → the listing page (2026-11-11, owner)

Tried for a few hours the same day: switching `annonce_en_ligne_v2` off and
pointing the approval to Mes biens. The owner chose the listing page back —
it is the page the agent shares with customers.

- **Switched OFF again 2026-11-12 (owner).** Its first real send (listing
  874 to +243 816 335 150, accepted 10:51 UTC) arrived with the picture and
  text, but the owner reports the "Voir l'annonce" button does not work,
  while https://lukkaplace.com/listings/874 loads (200). The send carried
  `urlButton: '874'`, so the likely fault is the button URL registered at
  Meta (v1 404'd the same way). Agents get the session text with the link
  again — which only arrives inside their 24 h window. Check the registered
  URL in WhatsApp Manager before switching it back on.
- Was: `LISTING_APPROVED_TEMPLATE=annonce_en_ligne_v2` on (DYNAMIC button
  `/listings/{{1}}`). The session text (team approval and trusted
  auto-approval, one wording in `services/listingApprovedMessage.js`) says
  "Votre annonce n° X est maintenant en ligne : …/listings/X". The app push
  opens the listing in the dashboard (`/compte/agent/biens/<id>`).
- `approvedTemplateUrlButton` sends the id only to `annonce_en_ligne` /
  `_v2` (dynamic); a future template with a STATIC button (e.g.
  `annonce_en_ligne_v3` → Mes biens) would get none, so it needs no code
  change. verify-pipeline §107.

## Demo accounts — sealed demo customer + agent pairs (2026-11-14)

Owner request: let the team try the product exactly as a customer and an
agent would, without touching real people, real data or the storefront.
Console: `/admin/demo` (web/CLAUDE.md, "Demo accounts"). Engine:
`services/demoAccounts.js`, `services/demoPurge.js`; Postgres:
`migrations/20261114_demo_accounts.sql` (`demo_accounts` + trigger
`properties_demo_guard`). verify-pipeline §114, web
`tests/unit/demo-accounts.test.js`.

- **Reserved numbers are the whole mechanism.** A pair's agent is
  `2430000 1NNNN`, its customer `2430000 2NNNN` (N = `demo_accounts.id`). No
  DRC mobile starts 2430, so the engine knows demo traffic from the number
  alone (`isDemoPhone`). Web twin: `web/lib/demoPhone.js` (§114 compares).
- **`chakra.js` asks `interceptSend` before every send** (text, template,
  buttons). To a demo number: never posted to Chakra, recorded in
  `whatsapp_message_log` under that number, and copied to the pair's
  `deliver_to_phone` when set (texts prefixed "🧪 Démo Lukka Place — message
  pour …", templates re-sent as the same template, buttons as text; the copy
  passes `_demoForward` so it is not intercepted again). The 24 h rule applies
  to the copy like any send.
- **Demo context** (AsyncLocalStorage): inside it, a send to a REAL number is
  not posted either; it is recorded on the demo number as "[Démo — non envoyé
  à +…]". Set by `routes/admin.js` for any request carrying `x-lukka-demo`
  (web's engineFetch adds it while a demo session acts) or a demo number in
  `phone`/`wa_id`…; by `leadDispatch` for a demo lead; by the three viewing
  sweeps per demo row (`runForPhone`); by the profile and project enquiry
  handlers.
- **Routing**: a demo customer's visit goes to the paired demo agent
  (`notifyViewingRequest` lays `pairedAgentContact` over the listing, no desk
  copy); an open request gets one "Je m'en occupe ?" to the demo agent then
  closes without the desk (`dispatchDemoLead`); profile and project enquiries
  go to the demo agent. `rankAgentsForRequest` excludes the prefix, so a real
  customer is never offered a demo agent; `reassignViewing` refuses to move a
  visit across the demo/real line.
- **Listings**: the trigger forces `approve_status = 0` on any listing whose
  agent has a demo number, whoever approves (console, Laravel, script).
- **Purge** (`POST /admin/demo-accounts/purge`): demo numbers and demo agent
  ids only (checked in Postgres); deletes leads/visits by the demo numbers
  only, then every SQLite row keyed on them (found by column: wa_id,
  agent_phone, lead_id, viewing_request_id, agent_id) and whatever references
  those through a declared foreign key.
- **Not covered**: a demo pair cannot WhatsApp us (nobody holds the number),
  so the WhatsApp assistant, the listing-link enquiry through the central
  number and WhatsApp intake are not part of the demo. Scheduled jobs that act
  on rows other than leads/visits (digests, "Faites le point", chat alerts)
  reach the demo agent's number, which is the intended experience; a desk
  digest may still list a demo lead line.

## Two drafts for direct contact (2026-11-16) — to submit

Wired, unset by default (read at call time): until Meta approves them nothing
changes. Both on the INTAKE account (+243 976 321 848), UTILITY, French,
picture header like the others (then add the name to `TEMPLATES_WITH_IMAGE`)
or none. docs/claude/leads-and-enquiries.md, "Direct contact, measured".

- **`client_veut_visiter_agent`** → `CONTACT_TAP_VISIT_TEMPLATE`
  (`services/contactTapAlert.js`). A customer chose « Je veux le visiter »
  and the agent is outside the 24 h window. Today they get
  `client_vous_contacte_agent` ("pour : une demande de visite — …") with two
  buttons, so « Visite fixée » can only be tapped inside the window.
  > Bonjour {{1}}, un client veut visiter votre bien sur Lukka Place : {{2}}.
  >
  > Il vous écrit sur WhatsApp. Proposez-lui un créneau, puis dites-nous où vous en êtes.

  Footer: "Votre réponse nous aide à suivre vos clients." Quick replies, in
  this order: « Visite fixée » / « J'ai répondu » / « Rien reçu ».
  Samples: {{1}} Prince · {{2}} Appartement à louer à Limete.
- **`agence_prend_demande_client`** → `AGENCY_CLAIMED_TEMPLATE`
  (`services/leadClaims.js` `sendCustomerClaimed`). An agency took the
  customer's request ("Je m'en occupe"); a website customer is almost always
  outside the window, so today's text rarely arrives and they do not know who
  will call. The text now also carries the agency's own WhatsApp link.
  > Bonjour {{1}}, bonne nouvelle : l'agence {{2}} s'occupe de votre recherche à {{3}} sur Lukka Place.
  >
  > Elle va vous écrire sur WhatsApp. Vous pouvez aussi la joindre directement au {{4}}.

  Footer: "Vous recevez ce message suite à votre demande sur Lukka Place."
  No button. Samples: {{1}} Kera · {{2}} Pharaon immobilier · {{3}} Kinshasa
  (toutes communes) · {{4}} +243 812 345 678.
- **Switch on**: the env name in the engine `.env`, `pm2 restart
  lukka-place-engine --update-env`, test-send to the desk number.
- verify-pipeline §117.

## `annonce_en_ligne_v2` switched back on (2026-11-16, owner)

`LISTING_APPROVED_TEMPLATE=annonce_en_ligne_v2` uncommented in the engine
`.env` (backup `/root/deploy-backups/20261116-080546-env`), engine restarted
with `--update-env`. Test send to the desk (…2654) for listing 1041 (`urlButton`
1041, picture header from `TEMPLATES_WITH_IMAGE`): accepted, wamid
`wamid.HBgMMjQzODQ2OTYyNjU0FQIAERgUQ0VGRDM4N0VBQUI2NUQyNDZCM0IA`;
`https://lukkaplace.com/listings/1041` answers 200. Nothing was changed at
Meta since it was switched off on 2026-11-12, so whether « Voir l'annonce »
opens the listing is the owner's tap on that desk message. If it does not:
comment the line out again, restart, and check the button URL registered at
Meta (must be `https://lukkaplace.com/listings/{{1}}`).

## Approvals stay one message per listing, at once (2026-11-21, owner)

Each approval is sent the moment it happens, one message per listing: the
owner wants agents to see how quickly a listing goes live. A daytime batch
(one message per agent, 8–20 h) was built as 8e01418 and reverted before it
was deployed — do not batch or delay approval messages without asking.

## WhatsApp refusals and Chakra forwarding are alerted (2026-11-26)

**Why.** On 2026-11-26 Meta's billing for the WhatsApp Business account failed
(card declined, $35.19 due) and from 05:45 to 12:05 UTC WhatsApp refused every
message we sent with error **131042** "Business eligibility payment issue" —
226 messages to 68 people. Chakra answered each send "accepted", so the engine
logged success. Separately, after an engine restart at 10:55 Chakra forwarded
no inbound message until its webhook settings were saved again (11:28). Both
were found because agents phoned the owner.

**What.** `services/sendStatus.js` reads status events (Chakra's and Meta's
shapes) from the webhook, marks `whatsapp_status` in `engine_markers`, and stores
each refusal in SQLite `whatsapp_send_failures` (code, title, recipient, wamid).
The 5-minute ops sweep (`services/opsAlerts.js`, see `docs/claude/ops-and-jobs.md`)
opens two critical incidents:
- `sends:refused` — any 131042, or `OPS_ALERT_REFUSED_SENDS` (3) refusals of
  another code in 30 min. Per-recipient codes never count: 131047 (outside the
  24 h window), 131026 (not on WhatsApp), 131049/131050 (marketing limits).
- `webhook:not-forwarding` — `OPS_ALERT_FORWARD_MIN_SENDS` (5) messages sent
  and no webhook at all for `OPS_ALERT_FORWARD_MINUTES` (20). Checked only
  while status events are known to arrive (marker under 7 days old): every send
  normally produces a status within seconds, so silence after sends means
  Chakra stopped forwarding. A plain "no inbound for 20 min" timer was rejected:
  measured daytime gaps over 20 min happen ~10 times a day.

**Limits.** A payment refusal also blocks the desk alert (it is a WhatsApp
message): the incident still shows on `/admin/health` and the console badge.
**Fixes:** 131042 → pay the balance in Meta Business → Billing & payments
(WABA 2745491532518223), not Chakra. Not forwarding → Chakra → Whatsapp Setup →
More → Save (unchanged). The failed form of Chakra's status payload was not
seen when this was written; a refusal without a code is logged with its body.
verify-pipeline §138.
