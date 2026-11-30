// Automated stuck-TAC rebalance loop for fastbridge-lp (Track B).
//
// Safe by default: off unless explicitly enabled (`mode: 'dry' | 'on'`),
// refuses to start on missing or invalid floors/caps, classifies unreadable
// trace responses as `unread`, and pre-screens buy-side asks before spending sats.

import {
  DUST,
  FEE_EST_SELL_SATS,
  FEE_EST_TAKE_SATS,
  parseAmount,
  planBuy,
} from '../../dapp/btc-book.js';
import { unprovableThrough } from '../../dapp/burndep-ux.js';

export const TAC_DECIMALS = 8;
export const TAC_UNIT = 10n ** 8n;
export const DAY_SECS = 86400;
export const TAC_AMOUNT_RE = /^\d{1,12}(\.\d{1,8})?$/;
export const STUCK_REBALANCE_BOUNDS = Object.freeze({
  minRecoverBps: [1000, 10000],
  maxBuyHops: [1, 255],
  maxOpenListings: [1, 10],
  listingTtlSecs: [300, 7 * DAY_SECS],
  everySecs: [15, 3600],
});

const VALID_CLASSES = new Set(['long', 'pool-exit', 'other-stuck']);
const TRANSIENT_TRACE_ERROR = /network|timeout|timed? ?out|aborted|rate limit|429|5\d\d|unreachable|fetch failed|failed to fetch|load failed/i;
const SHIELDED_TRACE_ERROR = /does not recogni|shielded|\bopcode 0x6[cd]\b/i;
const LONG_TRACE_ERROR = /provenance exceeded (?:maxDepth \(\d+\)|\d+ outpoints)|too long|more than \d+ transfers|max.?depth|ncx/i;
const OTHER_STUCK_TRACE_ERROR = /unprovable|unbound/i;

function posNum(name, v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`stuckRebalance.${name} must be > 0 (got "${v}")`);
  return n;
}

function posInt(name, v, min, max) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`stuckRebalance.${name} must be ${min}..${max} (got "${v}")`);
  return n;
}

const traceResult = (cls, hops = null, reason = null) => ({ cls, hops, reason });
const finiteHops = (value, fallback = null) => {
  if (value == null || value === '') return fallback;
  const hops = Number(value);
  return Number.isFinite(hops) && hops >= 0 ? hops : fallback;
};
const traceReason = (verdict, fallback) => verdict.reason || verdict.detail || fallback;

// Parse and validate operator config. Returns null when disabled; throws on bad values
// so the daemon never starts with a guessed floor or cap.
export function stuckRebalanceConfig(raw) {
  if (raw == null || raw === false) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('stuckRebalance must be an object or false');
  const mode = String(raw.mode ?? 'off').trim().toLowerCase();
  if (mode === 'off') return null;
  if (mode !== 'dry' && mode !== 'on') throw new Error(`stuckRebalance.mode must be off, dry, or on (got "${raw.mode}")`);

  const minSellUnitSats = posNum('minSellUnitSats', raw.minSellUnitSats);
  const maxBuyUnitSats = posNum('maxBuyUnitSats', raw.maxBuyUnitSats);
  if (maxBuyUnitSats < minSellUnitSats) {
    throw new Error(`stuckRebalance.maxBuyUnitSats (${maxBuyUnitSats}) must be >= minSellUnitSats (${minSellUnitSats})`);
  }

  const minRecoverBps = posInt('minRecoverBps', raw.minRecoverBps ?? 8000, ...STUCK_REBALANCE_BOUNDS.minRecoverBps);
  const maxBuyHops = posInt('maxBuyHops', raw.maxBuyHops ?? 254, ...STUCK_REBALANCE_BOUNDS.maxBuyHops);
  const maxOpenListings = posInt('maxOpenListings', raw.maxOpenListings ?? 1, ...STUCK_REBALANCE_BOUNDS.maxOpenListings);
  const listingTtlSecs = posInt('listingTtlSecs', raw.listingTtlSecs ?? 3600, ...STUCK_REBALANCE_BOUNDS.listingTtlSecs);
  const everySecs = posInt('everySecs', raw.everySecs ?? 120, ...STUCK_REBALANCE_BOUNDS.everySecs);
  const maxPerTickBase = parseAmount(raw.maxPerTickTac ?? '1000', TAC_DECIMALS);
  const maxPerDayBase = parseAmount(raw.maxPerDayTac ?? '5000', TAC_DECIMALS);
  if (maxPerTickBase == null || maxPerTickBase <= 0n) throw new Error('stuckRebalance.maxPerTickTac must be > 0');
  if (maxPerDayBase == null || maxPerDayBase < maxPerTickBase) throw new Error('stuckRebalance.maxPerDayTac must be >= maxPerTickTac');

  const classes = Array.isArray(raw.classes) ? raw.classes.map((c) => String(c).trim()) : ['long', 'pool-exit'];
  if (!classes.length || classes.some((c) => !VALID_CLASSES.has(c))) {
    throw new Error(`stuckRebalance.classes must be a non-empty subset of ${[...VALID_CLASSES].join(', ')}`);
  }

  return {
    mode,
    minSellUnitSats,
    maxBuyUnitSats,
    minRecoverBps,
    maxBuyHops,
    maxOpenListings,
    listingTtlSecs,
    everySecs,
    maxPerTickBase,
    maxPerDayBase,
    classes: new Set(classes),
    allowListing: raw.allowListing !== false,
    includeIntentAsks: raw.includeIntentAsks === true,
    inventoryPath: raw.inventoryPath ? String(raw.inventoryPath).trim() : null,
  };
}

function classifyUnprovableTrace(verdict) {
  return verdict.through === 'shielded'
    ? traceResult('pool-exit', null, traceReason(verdict, 'shielded pool'))
    : traceResult('other-stuck', null, verdict.through || traceReason(verdict, 'unprovable'));
}

function classifyTraceError(message) {
  const reason = String(message).slice(0, 120);
  if (TRANSIENT_TRACE_ERROR.test(reason)) return traceResult('unread', null, reason);
  const through = unprovableThrough(reason);
  if (through === 'shielded' || SHIELDED_TRACE_ERROR.test(reason)) return traceResult('pool-exit', null, reason);
  if (through) return traceResult('other-stuck', null, reason);
  if (LONG_TRACE_ERROR.test(reason)) return traceResult('long', null, reason);
  if (OTHER_STUCK_TRACE_ERROR.test(reason)) return traceResult('other-stuck', null, reason);
  return traceResult('unread', null, reason);
}

// Classify a /reflection/burndep/trace response or burndep-ux.js lineage() verdict.
// Mirrors burndep-ux.js unprovableThrough() and long-history patterns; network,
// pending, and unknown errors always return 'unread' so clean notes are never sold.
export function classifyTrace(verdict, { maxCleanHops = 255 } = {}) {
  if (!verdict || typeof verdict !== 'object') return traceResult('unread', null, 'missing verdict');
  const state = verdict.state ?? verdict.verdict;
  if (verdict.ok === true || state === 'tracked' || state === 'traced') {
    const hops = finiteHops(verdict.hops, 0);
    return hops > maxCleanHops
      ? traceResult('long', hops, `hops ${hops} > ${maxCleanHops}`)
      : traceResult('clean', hops);
  }
  if (state === 'long') return traceResult('long', finiteHops(verdict.hops, 256), traceReason(verdict, 'long history'));
  if (verdict.tooLong) return traceResult('long', finiteHops(verdict.hops), traceReason(verdict, 'long history'));
  if (state === 'unprovable' || verdict.unprovable || verdict.through === 'shielded') return classifyUnprovableTrace(verdict);
  if (state === 'unread' || verdict.pending || verdict.retry || verdict.reading) {
    return traceResult('unread', null, verdict.reason || verdict.error || 'unread');
  }
  const message = String(verdict.error || verdict.reason || '');
  return message ? classifyTraceError(message) : traceResult('unread', null, 'empty error');
}

// Extract the TAC UTXO outpoint carried by a normalized order-book ask
// (`asset_outpoint` for preauth sales, `asset_utxo` for atomic intents).
export function extractUtxoOutpoint(ask) {
  const raw = ask && ask.raw;
  if (!raw) return null;
  const o = raw.asset_outpoint || raw.asset_utxo || null;
  const txid = o && typeof o.txid === 'string' ? o.txid.trim().toLowerCase() : '';
  const vout = o && o.vout != null && o.vout !== '' ? Number(o.vout) : NaN;
  if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isInteger(vout) || vout < 0) return null;
  return { txid, vout };
}

// Pre-screen candidate asks on the order book BEFORE spending any sats.
// Rejects own asks, asks over maxUnit, missing outpoints, stuck/unread asks, and
// asks with hops > maxBuyHops (default 254 so the buy transfer stays <= 255 hops).
// Caches deterministic verdicts only; transient unread errors are always re-checked.
export async function screenCleanAsks(asks = [], traceNote, {
  maxBuyHops = 254,
  maxUnit = Infinity,
  includeIntents = false,
  cache = null,
} = {}) {
  const cleanIds = new Set();
  const excludeIds = new Set();
  const checked = [];

  for (const ask of asks) {
    if (!ask) continue;
    if (ask.mine || ask.unit > maxUnit || (!includeIntents && !ask.instant)) {
      excludeIds.add(ask.id);
      continue;
    }
    const outpoint = extractUtxoOutpoint(ask);
    if (!outpoint) {
      excludeIds.add(ask.id);
      checked.push({ id: ask.id, outpoint: null, cls: 'unread', hops: null, accepted: false, reason: 'no outpoint on ask' });
      continue;
    }
    const key = `${outpoint.txid}:${outpoint.vout}`;
    let verdict = cache && cache.has(key) ? cache.get(key) : null;
    if (!verdict) {
      try {
        verdict = await traceNote(outpoint.txid, outpoint.vout, maxBuyHops);
      } catch (e) {
        verdict = { error: String((e && e.message) || e || 'trace error').slice(0, 120) };
      }
      const initial = classifyTrace(verdict, { maxCleanHops: maxBuyHops });
      if (cache && initial.cls !== 'unread') cache.set(key, verdict);
    }
    const classifiedTrace = classifyTrace(verdict, { maxCleanHops: maxBuyHops });
    const accepted = classifiedTrace.cls === 'clean' && (classifiedTrace.hops == null || classifiedTrace.hops <= maxBuyHops);
    if (accepted) cleanIds.add(ask.id);
    else excludeIds.add(ask.id);
    checked.push({ id: ask.id, outpoint: key, cls: classifiedTrace.cls, hops: classifiedTrace.hops, accepted, reason: classifiedTrace.reason });
  }
  return { cleanIds, excludeIds, checked };
}

// Compute expected TAC recovery (in bps) if `amountBase` sells for `sellSats` and
// net proceeds (after sell + buy fee estimates) buy back verified-clean asks on `book`.
export function previewRecovery({
  book,
  amountBase,
  sellSats,
  maxBuyUnitSats,
  includeIntents = false,
  excludeIds = null,
}) {
  const amt = BigInt(amountBase);
  const netSats = Math.max(0, Math.floor(sellSats) - FEE_EST_SELL_SATS - FEE_EST_TAKE_SATS);
  if (netSats < DUST || amt <= 0n) {
    return { ok: false, netSats, buyPlan: null, recoveredBase: 0n, recoverBps: 0 };
  }
  const buyPlan = planBuy(book, {
    spendSats: netSats,
    maxUnit: maxBuyUnitSats,
    includeIntents,
    excludeIds,
  });
  const recoveredBase = BigInt(buyPlan.amount);
  const recoverBps = recoveredBase > 0n ? Number((recoveredBase * 10000n) / amt) : 0;
  return { ok: buyPlan.fills.length > 0, netSats, buyPlan, recoveredBase, recoverBps };
}
