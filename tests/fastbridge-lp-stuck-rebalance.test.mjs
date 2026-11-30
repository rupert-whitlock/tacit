import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  TAC_DECIMALS,
  TAC_UNIT,
  extractUtxoOutpoint,
  classifyTrace,
  previewRecovery,
  screenCleanAsks,
  stuckRebalanceConfig,
} from '../fastbridge-lp/lib/stuck-rebalance.mjs';
import { applyEnv } from '../fastbridge-lp/lib/env-config.mjs';
import { buildBook, parseAmount } from '../dapp/btc-book.js';

export function baseToTacNum(base) {
  return Number(BigInt(base)) / 1e8;
}

test('baseToTacNum: converts base units to 8-decimal TAC numbers', () => {
  assert.equal(baseToTacNum(0n), 0);
  assert.equal(baseToTacNum(TAC_UNIT), 1);
  assert.equal(baseToTacNum(1234567890n), 12.3456789);
});

test('stuckRebalanceConfig: off by default when null, false, or mode=off', () => {
  assert.equal(stuckRebalanceConfig(null), null);
  assert.equal(stuckRebalanceConfig(false), null);
  assert.equal(stuckRebalanceConfig({ mode: 'off' }), null);
});

test('stuckRebalanceConfig: returns normalized defaults for valid dry/on config', () => {
  const c = stuckRebalanceConfig({
    mode: 'dry',
    minSellUnitSats: 180,
    maxBuyUnitSats: 220,
    maxPerTickTac: '500',
    maxPerDayTac: '1000',
  });
  assert.equal(c.mode, 'dry');
  assert.equal(c.maxBuyHops, 254);
  assert.equal(c.minRecoverBps, 8000);
  assert.equal(c.maxPerTickBase, 500n * TAC_UNIT);
  assert.equal(c.maxPerDayBase, 1000n * TAC_UNIT);
  assert.deepEqual([...c.classes], ['long', 'pool-exit']);
});

test('stuckRebalanceConfig: rejects invalid mode, price floors/ceilings, and recovery bounds', () => {
  assert.throws(() => stuckRebalanceConfig([]), /object or false/);
  assert.throws(() => stuckRebalanceConfig({ mode: 'invalid', minSellUnitSats: 180, maxBuyUnitSats: 200 }), /mode/);
  assert.throws(() => stuckRebalanceConfig({ mode: 'on', minSellUnitSats: 0, maxBuyUnitSats: 200 }), /minSellUnitSats/);
  assert.throws(() => stuckRebalanceConfig({ mode: 'on', minSellUnitSats: 210, maxBuyUnitSats: 200 }), /maxBuyUnitSats/);
  assert.throws(() => stuckRebalanceConfig({ mode: 'on', minSellUnitSats: 180, maxBuyUnitSats: 200, minRecoverBps: 500 }), /minRecoverBps/);
});

test('stuckRebalanceConfig: honors explicit boolean flags and optional inventoryPath', () => {
  const c = stuckRebalanceConfig({
    mode: 'on',
    minSellUnitSats: 180,
    maxBuyUnitSats: 220,
    allowListing: false,
    includeIntentAsks: true,
    inventoryPath: ' /tmp/bridge-home.json ',
  });
  assert.equal(c.allowListing, false);
  assert.equal(c.includeIntentAsks, true);
  assert.equal(c.inventoryPath, '/tmp/bridge-home.json');
});

test('stuckRebalanceConfig: rejects invalid hop, TTL, interval, open-listing, volume cap, and class settings', () => {
  assert.throws(() => stuckRebalanceConfig({ mode: 'on', minSellUnitSats: 180, maxBuyUnitSats: 200, maxBuyHops: 256 }), /maxBuyHops/);
  assert.throws(() => stuckRebalanceConfig({ mode: 'on', minSellUnitSats: 180, maxBuyUnitSats: 200, listingTtlSecs: 60 }), /listingTtlSecs/);
  assert.throws(() => stuckRebalanceConfig({ mode: 'on', minSellUnitSats: 180, maxBuyUnitSats: 200, everySecs: 5 }), /everySecs/);
  assert.throws(() => stuckRebalanceConfig({ mode: 'on', minSellUnitSats: 180, maxBuyUnitSats: 200, maxOpenListings: 0 }), /maxOpenListings/);
  assert.throws(() => stuckRebalanceConfig({ mode: 'on', minSellUnitSats: 180, maxBuyUnitSats: 200, maxPerTickTac: '0' }), /maxPerTickTac/);
  assert.throws(() => stuckRebalanceConfig({ mode: 'on', minSellUnitSats: 180, maxBuyUnitSats: 200, maxPerTickTac: '500', maxPerDayTac: '200' }), /maxPerDayTac/);
  assert.throws(() => stuckRebalanceConfig({ mode: 'on', minSellUnitSats: 180, maxBuyUnitSats: 200, classes: ['clean'] }), /classes/);
  assert.throws(() => stuckRebalanceConfig({ mode: 'on', minSellUnitSats: 180, maxBuyUnitSats: 200, classes: [] }), /classes/);
});

test('applyEnv: preserves existing config fields without mutating caller object', () => {
  const base = { stuckRebalance: { mode: 'dry', minSellUnitSats: 180, maxBuyUnitSats: 220 } };
  const out = applyEnv(base, { FB_LP_STUCK_REBALANCE: 'on' });
  assert.equal(base.stuckRebalance.mode, 'dry');
  assert.equal(out.stuckRebalance.mode, 'on');
  assert.equal(out.stuckRebalance.minSellUnitSats, 180);
  assert.equal(out.stuckRebalance.maxBuyUnitSats, 220);
});

test('applyEnv: maps valid FB_LP_STUCK_* environment overrides', () => {
  const out = applyEnv({}, {
    FB_LP_STUCK_REBALANCE: 'dry',
    FB_LP_STUCK_MIN_SELL_SATS: '175.5',
    FB_LP_STUCK_MAX_BUY_SATS: '215',
    FB_LP_STUCK_MIN_RECOVER_BPS: '8200',
    FB_LP_STUCK_MAX_DAILY_TAC: '2500',
    FB_LP_STUCK_LISTING_TTL_SECS: '1800',
  });
  const cfg = stuckRebalanceConfig(out.stuckRebalance);
  assert.equal(cfg.mode, 'dry');
  assert.equal(cfg.minSellUnitSats, 175.5);
  assert.equal(cfg.maxBuyUnitSats, 215);
  assert.equal(cfg.minRecoverBps, 8200);
  assert.equal(cfg.maxPerDayBase, 2500n * TAC_UNIT);
  assert.equal(cfg.listingTtlSecs, 1800);
});

test('applyEnv: rejects invalid FB_LP_STUCK_* environment values loudly', () => {
  assert.throws(() => applyEnv({}, { FB_LP_STUCK_REBALANCE: 'yolo' }), /FB_LP_STUCK_REBALANCE/);
  assert.throws(() => applyEnv({}, { FB_LP_STUCK_MIN_SELL_SATS: '-10' }), /FB_LP_STUCK_MIN_SELL_SATS/);
  assert.throws(() => applyEnv({}, { FB_LP_STUCK_MAX_BUY_SATS: 'abc' }), /FB_LP_STUCK_MAX_BUY_SATS/);
  assert.throws(() => applyEnv({}, { FB_LP_STUCK_MIN_RECOVER_BPS: '500' }), /FB_LP_STUCK_MIN_RECOVER_BPS/);
  assert.throws(() => applyEnv({}, { FB_LP_STUCK_LISTING_TTL_SECS: '10' }), /FB_LP_STUCK_LISTING_TTL_SECS/);
  assert.throws(() => applyEnv({}, { FB_LP_STUCK_MAX_DAILY_TAC: '0' }), /FB_LP_STUCK_MAX_DAILY_TAC/);
});

test('classifyTrace: classifies clean notes', () => {
  const cases = [
    [{ state: 'tracked' }, { cls: 'clean', hops: 0, reason: null }],
    [{ verdict: 'tracked' }, { cls: 'clean', hops: 0, reason: null }],
    [{ state: 'traced', hops: 42 }, { cls: 'clean', hops: 42, reason: null }],
    [{ state: 'traced', hops: 254 }, { cls: 'clean', hops: 254, reason: null }],
    [{ ok: true, hops: 12 }, { cls: 'clean', hops: 12, reason: null }],
    [{ ok: true, hops: '12' }, { cls: 'clean', hops: 12, reason: null }],
    [{ ok: true, hops: 'not-a-number' }, { cls: 'clean', hops: 0, reason: null }],
    [{ ok: true, hops: 255 }, { cls: 'clean', hops: 255, reason: null }],
  ];
  for (const [input, expected] of cases) assert.deepEqual(classifyTrace(input), expected);
  assert.deepEqual(classifyTrace({ ok: true, hops: 1, error: 'network timeout' }), {
    cls: 'clean',
    hops: 1,
    reason: null,
  });
});

test('classifyTrace: classifies over-limit histories as long', () => {
  const cases = [
    [{ state: 'long' }, { cls: 'long', hops: 256, reason: 'long history' }],
    [{ state: 'long', hops: 260, reason: 'operator limit' }, { cls: 'long', hops: 260, reason: 'operator limit' }],
    [{ ok: true, hops: 256 }, { cls: 'long', hops: 256, reason: 'hops 256 > 255' }],
    [{ name: 'trace', tooLong: true, hops: 300, detail: 'preflight trace' }, { cls: 'long', hops: 300, reason: 'preflight trace' }],
    [{ name: 'trace', tooLong: true, hops: null }, { cls: 'long', hops: null, reason: 'long history' }],
  ];
  for (const [input, expected] of cases) assert.deepEqual(classifyTrace(input), expected);
  assert.equal(classifyTrace({ state: 'traced', hops: 255 }, { maxCleanHops: 254 }).cls, 'long');

  for (const error of [
    'burndep-live-tracer: provenance exceeded maxDepth (256)',
    'burndep-live-tracer: provenance exceeded 256 outpoints',
    'provenance exceeded maxDepth (256)',
    'provenance exceeded 300 outpoints',
    'history is too long',
    'more than 255 transfers',
    'max-depth reached',
    'trace exceeded ncx capacity',
  ]) {
    assert.equal(classifyTrace({ error }).cls, 'long', error);
  }
});

test('classifyTrace: classifies unprovable shielded notes as pool-exit', () => {
  const cases = [
    [{ state: 'unprovable', through: 'shielded' }, { cls: 'pool-exit', hops: null, reason: 'shielded pool' }],
    [{ through: 'shielded', reason: 'shielded output' }, { cls: 'pool-exit', hops: null, reason: 'shielded output' }],
    [{ name: 'trace', unprovable: true, through: 'shielded', detail: 'preflight trace' }, { cls: 'pool-exit', hops: null, reason: 'preflight trace' }],
  ];
  for (const [input, expected] of cases) assert.deepEqual(classifyTrace(input), expected);

  const errors = [
    'module does not recognize this transaction',
    'input is shielded',
    'burndep-live-tracer: input abc not a resolvable leaf (opcode 0x6c)',
    'burndep-live-tracer: input abc not a resolvable leaf (opcode 0x6d)',
    'burndep-live-tracer: input abc opcode 0x6d',
  ];
  for (const error of errors) assert.equal(classifyTrace({ error }).cls, 'pool-exit', error);
  assert.deepEqual(classifyTrace({ state: 'unprovable', through: 'shielded', error: 'network timeout' }), {
    cls: 'pool-exit',
    hops: null,
    reason: 'shielded pool',
  });
});

test('classifyTrace: classifies other unprovable notes as other-stuck', () => {
  const cases = [
    [{ state: 'unprovable', through: 'pool' }, { cls: 'other-stuck', hops: null, reason: 'pool' }],
    [{ state: 'unprovable', through: 'arrived' }, { cls: 'other-stuck', hops: null, reason: 'arrived' }],
    [{ state: 'unprovable', through: 'other' }, { cls: 'other-stuck', hops: null, reason: 'other' }],
    [{ state: 'unprovable', reason: 'opaque provenance' }, { cls: 'other-stuck', hops: null, reason: 'opaque provenance' }],
    [{ name: 'trace', unprovable: true, through: 'pool', detail: 'preflight trace' }, { cls: 'other-stuck', hops: null, reason: 'pool' }],
  ];
  for (const [input, expected] of cases) assert.deepEqual(classifyTrace(input), expected);

  const errors = [
    "burndep-live-tracer: classified as 'crossout_mint'",
    "burndep-live-tracer: classified as 'swap'",
    "classified as 'lp_add'",
    'not produced by a known cxfer and not a supply leaf',
    'non-confidential input at index 1',
    'atomic settlement whose asset input is unknown',
    'unprovable provenance',
    'unbound note',
  ];
  for (const error of errors) assert.equal(classifyTrace({ error }).cls, 'other-stuck', error);
});

test('classifyTrace: treats network, rate-limit, pending, and empty verdicts as unread', () => {
  for (const error of [
    'network failure',
    'request timeout',
    'request timed out',
    'rate limit',
    'request rate limited',
    'API 429',
    'service answered 500',
    'service answered 504',
    'service answered 599',
    'worker unreachable',
    'fetch failed',
    'failed to fetch',
    'networkerror',
    'load failed',
    'request aborted',
  ]) {
    assert.equal(classifyTrace({ error }).cls, 'unread', error);
  }
  for (const verdict of [
    { state: 'unread', reason: 'still scanning' },
    { pending: true },
    { retry: true },
    { reading: true },
  ]) {
    assert.equal(classifyTrace(verdict).cls, 'unread');
  }
  assert.deepEqual(classifyTrace({}), { cls: 'unread', hops: null, reason: 'empty error' });
  assert.deepEqual(classifyTrace(null), { cls: 'unread', hops: null, reason: 'missing verdict' });
  assert.deepEqual(classifyTrace('not an object'), { cls: 'unread', hops: null, reason: 'missing verdict' });
  assert.deepEqual(classifyTrace({ reason: 'an unfamiliar failure' }), {
    cls: 'unread',
    hops: null,
    reason: 'an unfamiliar failure',
  });
  assert.deepEqual(classifyTrace({ error: 'network timeout; classified as swap' }), {
    cls: 'unread',
    hops: null,
    reason: 'network timeout; classified as swap',
  });
  assert.equal(classifyTrace({ error: 'failed to fetch: classified as swap' }).cls, 'unread');
  assert.equal(classifyTrace({ error: 'load failed; classified as lp_add' }).cls, 'unread');
  assert.equal(classifyTrace({ error: 'request aborted: unprovable provenance' }).cls, 'unread');
  assert.deepEqual(classifyTrace({ ok: false, hops: 12 }), {
    cls: 'unread',
    hops: null,
    reason: 'empty error',
  });
});

// --- Stage 3: askOutpoint, screenCleanAsks & previewRecovery ---

const ASSET = 'f0bbe868af10c6c67652a99709bf32048d1aa7194efe3e9a1ef1bde43f94762b';
const NOW = 1_800_000_000;

function makePreauthAsk({ saleId, txid, vout = 0, tac, priceSats, sellerPub = '02' + 'aa'.repeat(32) }) {
  return {
    kind: 'preauth',
    asset_id: ASSET,
    sale_id: saleId,
    seller_pubkey: sellerPub,
    asset_outpoint: txid ? { txid, vout } : undefined,
    asset_opening: { amount: String(parseAmount(String(tac), TAC_DECIMALS)) },
    min_price_sats: priceSats,
    expiry: NOW + 7200,
    created_at: NOW - 60,
    expired: false,
  };
}

test('askOutpoint: extracts normalized outpoint from preauth and intent asks and rejects malformed ones', () => {
  const tx = 'AA'.repeat(32);
  assert.deepEqual(extractUtxoOutpoint({ raw: { asset_outpoint: { txid: tx, vout: 1 } } }), { txid: 'aa'.repeat(32), vout: 1 });
  assert.deepEqual(extractUtxoOutpoint({ raw: { asset_utxo: { txid: tx, vout: 0 } } }), { txid: 'aa'.repeat(32), vout: 0 });
  assert.equal(extractUtxoOutpoint({ raw: { asset_outpoint: { txid: 'not-hex', vout: 0 } } }), null);
  assert.equal(extractUtxoOutpoint({ raw: { asset_outpoint: { txid: tx, vout: -1 } } }), null);
  assert.equal(extractUtxoOutpoint({ raw: {} }), null);
  assert.equal(extractUtxoOutpoint(null), null);
});

test('screenCleanAsks: accepts clean asks <= maxBuyHops and rejects stuck, unread, hops==255, own, and over-cap asks', async () => {
  const myPub = '02' + 'ff'.repeat(32);
  const book = buildBook({
    assetId: ASSET,
    decimals: 8,
    myPubHex: myPub,
    nowSec: NOW,
    listings: [
      makePreauthAsk({ saleId: 'a'.repeat(32), txid: '11'.repeat(32), tac: 100, priceSats: 18500 }), // pool-exit
      makePreauthAsk({ saleId: 'b'.repeat(32), txid: '22'.repeat(32), tac: 100, priceSats: 18600 }), // hops 255 -> unsafe (buy adds 1 hop)
      makePreauthAsk({ saleId: 'c'.repeat(32), txid: '33'.repeat(32), tac: 100, priceSats: 18700 }), // network error -> unread
      makePreauthAsk({ saleId: 'd'.repeat(32), txid: '44'.repeat(32), tac: 100, priceSats: 19200 }), // clean (40 hops)
      makePreauthAsk({ saleId: 'e'.repeat(32), txid: '55'.repeat(32), tac: 100, priceSats: 19000, sellerPub: myPub }), // own listing
      makePreauthAsk({ saleId: 'f'.repeat(32), txid: '66'.repeat(32), tac: 100, priceSats: 25000 }), // 250 > maxUnit 220
      makePreauthAsk({ saleId: '0'.repeat(32), txid: null, tac: 100, priceSats: 18800 }),           // missing outpoint
    ],
    bids: [],
  });

  const verdicts = {
    ['11'.repeat(32)]: { error: 'burndep-live-tracer: input abc not a resolvable leaf (opcode 0x6d)' },
    ['22'.repeat(32)]: { ok: true, hops: 255 },
    ['33'.repeat(32)]: { error: 'network timeout' },
    ['44'.repeat(32)]: { ok: true, hops: 40 },
  };
  const res = await screenCleanAsks(book.asks, async (txid) => verdicts[txid], { maxBuyHops: 254, maxUnit: 220, includeIntents: false });

  assert.deepEqual([...res.cleanIds], ['p:' + 'd'.repeat(32)]);
  for (const id of ['a', 'b', 'c', 'e', 'f', '0']) {
    assert.ok(res.excludeIds.has('p:' + id.repeat(32)), `expected p:${id}... to be excluded`);
  }
});

test('screenCleanAsks: caches deterministic verdicts and re-checks transient unread errors', async () => {
  const book = buildBook({
    assetId: ASSET,
    decimals: 8,
    nowSec: NOW,
    listings: [
      makePreauthAsk({ saleId: 'a'.repeat(32), txid: '11'.repeat(32), tac: 100, priceSats: 19000 }),
      makePreauthAsk({ saleId: 'b'.repeat(32), txid: '22'.repeat(32), tac: 100, priceSats: 19100 }),
    ],
    bids: [],
  });

  const cache = new Map();
  let calls = 0;
  let recovered = false;
  const trace = async (txid) => {
    calls++;
    if (txid === '11'.repeat(32)) return { ok: true, hops: 10 };
    return recovered ? { ok: true, hops: 12 } : { error: 'rate limit 429' };
  };

  const first = await screenCleanAsks(book.asks, trace, { maxBuyHops: 254, maxUnit: 220, cache });
  assert.deepEqual([...first.cleanIds], ['p:' + 'a'.repeat(32)]);
  assert.equal(calls, 2);

  recovered = true;
  const second = await screenCleanAsks(book.asks, trace, { maxBuyHops: 254, maxUnit: 220, cache });
  assert.equal(calls, 3); // '11...' came from cache; '22...' was retried after 429
  assert.equal(second.cleanIds.size, 2);
});

test('previewRecovery: subtracts sell+buy fees and respects excludeIds so stuck asks are skipped', () => {
  const book = buildBook({
    assetId: ASSET,
    decimals: 8,
    nowSec: NOW,
    listings: [
      makePreauthAsk({ saleId: '1'.repeat(32), txid: '11'.repeat(32), tac: 90, priceSats: 15500 }), // cheaper but excluded
      makePreauthAsk({ saleId: '2'.repeat(32), txid: '22'.repeat(32), tac: 82, priceSats: 15500 }), // clean
    ],
    bids: [],
  });

  const excluded = new Set(['p:' + '1'.repeat(32)]);
  const prev = previewRecovery({
    book,
    amountBase: parseAmount('100', TAC_DECIMALS),
    sellSats: 18000,
    maxBuyUnitSats: 220,
    excludeIds: excluded,
  });
  assert.equal(prev.ok, true);
  assert.equal(prev.netSats, 18000 - 1600 - 800);
  assert.equal(prev.buyPlan.fills[0].ask.id, 'p:' + '2'.repeat(32));
  assert.equal(prev.recoverBps, 8200);

  // Below dust net sats -> ok: false
  const tiny = previewRecovery({ book, amountBase: parseAmount('100', TAC_DECIMALS), sellSats: 2000, maxBuyUnitSats: 220 });
  assert.equal(tiny.ok, false);
  assert.equal(tiny.recoverBps, 0);
});

test('captured mainnet book (2026-09-29): screenCleanAsks + previewRecovery work on real book snapshot', async () => {
  const snap = JSON.parse(readFileSync(new URL('./fixtures/btc-book-tac-2026-09-29.json', import.meta.url), 'utf8'));
  const book = buildBook({
    assetId: snap.asset_id,
    decimals: snap.decimals,
    listings: snap.listings,
    bids: snap.bids || [],
    nowSec: snap.captured_at,
  });

  const { excludeIds, cleanIds } = await screenCleanAsks(
    book.asks,
    async () => ({ ok: true, hops: 20 }),
    { maxBuyHops: 254, maxUnit: 250, includeIntents: true },
  );
  assert.ok(cleanIds.size > 0);

  const prev = previewRecovery({
    book,
    amountBase: parseAmount('1000', TAC_DECIMALS),
    sellSats: 180_000,
    maxBuyUnitSats: 250,
    includeIntents: true,
    excludeIds,
  });
  assert.equal(prev.ok, true);
  assert.ok(prev.recoverBps >= 8000, `expected >= 8000 bps recovery, got ${prev.recoverBps}`);
});
