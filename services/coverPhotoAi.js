/**
 * services/coverPhotoAi.js — the cover photo of a WhatsApp listing, chosen by
 * a vision model from the listing's own photos (2026-12-03, owner: covers with
 * a man in the frame, a mattress or building work made the whole feed look
 * cheap). A free brightness/sharpness score was built and tested first and
 * dropped: it preferred a cluttered corridor to a clean room.
 *
 * OFF unless COVER_AI_PICK=on (read at call time). This is the one flag here
 * that is off when unset, on purpose: it costs money per listing, and the
 * owner decides when it runs. Every call logs its real cost on the
 * `[ai-cost] cover-pick` line (services/openai.js logCallCost).
 *
 * How: at most MAX_PHOTOS photos, each shrunk to 512 px and sent at
 * `detail: low` (a fixed ~85 tokens per image on gpt-4o), one call per
 * listing, on its FIRST publish only (services/postgres.js) — the chosen
 * order is saved to the SQLite row, so later syncs keep it and an agent's
 * own reordering in the dashboard is never overruled. The model only picks
 * an index; nothing about the listing is written from its answer. Any
 * failure keeps the agent's order.
 */
const fs = require('fs');

const MODEL = 'gpt-4o';
const MAX_PHOTOS = 10;
const THUMB_PX = 512;

const PROMPT = [
  'Tu choisis la photo de couverture d’une annonce immobilière à Kinshasa.',
  'Les photos sont numérotées dans l’ordre (0, 1, 2…).',
  'Choisis la photo qui donne la meilleure première impression du bien : une pièce principale lumineuse et rangée, ou la façade / la parcelle vue de l’extérieur.',
  'Évite : une personne dans l’image, des travaux ou des outils (seau, balai, échelle, ciment), un matelas ou du linge, des cartons, une salle de bain ou des toilettes, une photo sombre, floue ou de travers, une capture d’écran ou un document.',
  'Si la photo 0 convient déjà, garde 0.',
  'Réponds seulement en JSON : {"cover": <numéro>}.',
].join('\n');

function enabled() {
  return String(process.env.COVER_AI_PICK || '').trim().toLowerCase() === 'on';
}

async function thumbnailDataUrl(file) {
  const sharp = require('sharp');
  const buffer = await sharp(fs.readFileSync(file), { failOn: 'none' })
    .rotate()
    .resize(THUMB_PX, THUMB_PX, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 70 })
    .toBuffer();
  return `data:image/jpeg;base64,${buffer.toString('base64')}`;
}

/**
 * The index the model picks among `photos`, or 0 (keep the agent's order).
 * `client` and `resolveLocalPath` are injectable for tests.
 */
async function pickCoverIndex(photos, { client, resolveLocalPath, log = console } = {}) {
  if (!Array.isArray(photos) || photos.length < 2) return 0;
  const considered = photos.slice(0, MAX_PHOTOS);
  const images = [];
  for (const webPath of considered) {
    try {
      images.push(await thumbnailDataUrl(resolveLocalPath(webPath)));
    } catch {
      images.push(null);
    }
  }
  if (images.filter(Boolean).length < 2) return 0;
  const content = [{ type: 'text', text: PROMPT }];
  images.forEach((url, i) => {
    if (!url) return;
    content.push({ type: 'text', text: `Photo ${i}` });
    content.push({ type: 'image_url', image_url: { url, detail: 'low' } });
  });
  const completion = await client.chat.completions.create({
    model: MODEL,
    messages: [{ role: 'user', content }],
    response_format: { type: 'json_object' },
    max_tokens: 20,
    temperature: 0,
  });
  try {
    require('./openai').logCallCost('cover-pick', completion, MODEL);
  } catch {
    // Cost logging never blocks a publish.
  }
  const text = completion?.choices?.[0]?.message?.content || '';
  let index = 0;
  try {
    index = Number(JSON.parse(text).cover);
  } catch {
    index = 0;
  }
  if (!Number.isInteger(index) || index < 0 || index >= considered.length || !images[index]) {
    log.warn?.(`[cover] answer ${JSON.stringify(text)} not usable — agent's order kept`);
    return 0;
  }
  return index;
}

/**
 * `photos` with the chosen cover first and the rest in the agent's order,
 * or `photos` unchanged (flag off, one photo, any failure). Never throws.
 */
async function coverFirst(photos, { client, resolveLocalPath, log = console } = {}) {
  if (!enabled() || !Array.isArray(photos) || photos.length < 2) return photos;
  try {
    const realClient = client || require('./openai').getClient();
    const index = await pickCoverIndex(photos, { client: realClient, resolveLocalPath, log });
    if (index === 0) return photos;
    log.log?.(`[cover] photo ${index + 1}/${photos.length} chosen as the cover`);
    return [photos[index], ...photos.filter((_, i) => i !== index)];
  } catch (err) {
    log.warn?.(`[cover] kept the agent's order: ${err.message}`);
    return photos;
  }
}

module.exports = { coverFirst, pickCoverIndex, enabled, MAX_PHOTOS, MODEL, PROMPT };
