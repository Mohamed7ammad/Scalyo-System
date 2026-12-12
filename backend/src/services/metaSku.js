/* ── Meta campaign → product SKU (pure, no I/O) ───────────────────────────────
   Moved out of routes/meta.js (2026-12-13) so the sync, the tests and the
   one-off backfill read campaign names the same way.

   classifyCampaign decides what a synced campaign-day row becomes:
     • 'sku'        — a SKU this tenant owns is in the name            → per product
     • 'loose'      — no exact SKU, but a model code in the name is the
                      start of exactly ONE owned SKU (SF3500 → SF3500-RETRO) → per product
     • 'unassigned' — no owned SKU, and the ad account is this tenant's
                      alone → kept with sku NULL: counted in the total ad
                      spend, shown as «تيستات / صرف غير مربوط بمنتج»
                      (owner 2026-12-13: the total must equal Meta's)
     • 'dropped'    — no owned SKU on an ad account SHARED with another
                      tenant: we can't tell whose it is, so it stays out
                      (the original strict gate — protects the other tenant). */
'use strict';

/* For campaigns that cannot be renamed: exact campaign name → raw SKU code. */
const CAMPAIGN_OVERRIDES = {
  'جهاز البطن مصر - 11/4': 'MASSAG',
  'جهاز البطن مصر':        'MASSAG',
};

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* A KNOWN SKU as a standalone token anywhere in the name; longest wins. */
function findKnownSku(campaignName, knownSkus) {
  if (!campaignName || !Array.isArray(knownSkus) || knownSkus.length === 0) return null;
  const hay = campaignName.toUpperCase();
  const sorted = knownSkus.filter((s) => s && s.length >= 2).sort((a, b) => b.length - a.length);
  for (const sku of sorted) {
    const re = new RegExp('(^|[^A-Z0-9])' + escapeRegex(sku) + '([^A-Z0-9]|$)');
    if (re.test(hay)) return sku;
  }
  return null;
}

/**
 * The SKU in a Meta campaign name: overrides → a known SKU anywhere → the
 * «SKU-<code>» / «صفقة-<code>» tag → null.
 */
function extractSku(campaignName, knownSkus = []) {
  if (!campaignName || typeof campaignName !== 'string') return null;
  const key = campaignName.trim().toLowerCase();
  for (const [pattern, code] of Object.entries(CAMPAIGN_OVERRIDES)) {
    if (pattern.trim().toLowerCase() === key) return code.toUpperCase();
  }
  const known = findKnownSku(campaignName, knownSkus);
  if (known) return known;
  const match = campaignName.match(/(?:\bSKU|صفقة)[-]\s*([A-Za-z0-9\-_]+)/i);
  if (!match) return null;
  const raw = match[1].replace(/[-_]?\d{1,2}[/\\]\d{1,2}.*$/, '').trim();
  return raw ? raw.toUpperCase() : null;
}

/**
 * Loose fallback: a MODEL CODE in the name (a token with letters AND digits,
 * 4+ characters) that is the start of exactly one owned SKU ("SF3500" →
 * "SF3500-RETRO"). Plain words never match ("dash" is not DASH-CAM), and two
 * candidates → null (ambiguous stays unassigned).
 */
function looseSku(campaignName, knownSkus = []) {
  if (!campaignName) return null;
  const tokens = String(campaignName).toUpperCase().split(/[^A-Z0-9]+/)
    .filter((t) => t.length >= 4 && /[A-Z]/.test(t) && /\d/.test(t));
  const found = new Set();
  for (const t of tokens) {
    const hits = knownSkus.filter((s) => s.startsWith(`${t}-`) || s.startsWith(`${t}_`));
    if (hits.length === 1) found.add(hits[0]);
    else if (hits.length > 1) return null;
  }
  return found.size === 1 ? [...found][0] : null;
}

/** What a campaign-day row becomes. knownSkus UPPERCASED + trimmed (this tenant's). */
function classifyCampaign(campaignName, knownSkus = [], { sharedAccount = false } = {}) {
  const owned = new Set(knownSkus);
  const sku = extractSku(campaignName, knownSkus);
  if (sku && owned.has(sku)) return { kind: 'sku', sku };
  const loose = looseSku(campaignName, knownSkus);
  if (loose) return { kind: 'loose', sku: loose };
  if (sharedAccount) return { kind: 'dropped', sku: null, parsed: sku };
  return { kind: 'unassigned', sku: null, parsed: sku };
}

module.exports = { CAMPAIGN_OVERRIDES, escapeRegex, findKnownSku, extractSku, looseSku, classifyCampaign };
