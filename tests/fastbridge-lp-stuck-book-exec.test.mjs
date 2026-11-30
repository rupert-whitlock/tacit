import test from 'node:test';
import assert from 'node:assert/strict';

import { makeStuckBookExec } from '../fastbridge-lp/lib/stuck-book-exec.mjs';
import { makeSerial } from '../fastbridge-lp/lib/serial.mjs';

const ASSET = 'f0bbe868af10c6c67652a99709bf32048d1aa7194efe3e9a1ef1bde43f94762b';

test('withForwardWallet: serializes concurrent calls and restores previous reverse key even on error', async () => {
  const revPriv = new Uint8Array(32).fill(9);
  const revPub = new Uint8Array(33).fill(8);
  const fwdPriv = new Uint8Array(32).fill(1);
  const fwdPub = new Uint8Array(33).fill(2);
  const fakeTacit = { wallet: { priv: revPriv, pub: revPub } };

  const exec = makeStuckBookExec({ tacit: fakeTacit, priv: fwdPriv, pub: fwdPub, address: 'bc1qtest', assetId: ASSET });
  const order = [];

  const p1 = exec.withForwardWallet(async () => {
    order.push('start-1');
    assert.equal(fakeTacit.wallet.priv, fwdPriv);
    await new Promise((r) => setTimeout(r, 15));
    order.push('end-1');
    throw new Error('boom');
  });
  const p2 = exec.withForwardWallet(async () => {
    order.push('start-2');
    assert.equal(fakeTacit.wallet.priv, fwdPriv);
    order.push('end-2');
    return 'ok';
  });

  await assert.rejects(() => p1, /boom/);
  assert.equal(await p2, 'ok');
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
  assert.equal(fakeTacit.wallet.priv, revPriv);
  assert.equal(fakeTacit.wallet.pub, revPub);
});

test('withForwardWallet: waits behind an existing operation on the shared wallet turn', async () => {
  const revPriv = new Uint8Array(32).fill(9);
  const revPub = new Uint8Array(33).fill(8);
  const fwdPriv = new Uint8Array(32).fill(1);
  const fwdPub = new Uint8Array(33).fill(2);
  const fakeTacit = { wallet: { priv: revPriv, pub: revPub } };
  const walletTurn = makeSerial();
  const order = [];
  let releaseReverse;
  const reverseReady = new Promise((resolve) => { releaseReverse = resolve; });

  const exec = makeStuckBookExec({
    tacit: fakeTacit,
    priv: fwdPriv,
    pub: fwdPub,
    address: 'bc1qtest',
    assetId: ASSET,
    walletTurn,
  });

  const reverseScan = walletTurn(async () => {
    order.push('reverse-start');
    assert.equal(fakeTacit.wallet.priv, revPriv);
    await reverseReady;
    order.push('reverse-end');
  });
  const forward = exec.withForwardWallet(async () => {
    order.push('forward');
    assert.equal(fakeTacit.wallet.priv, fwdPriv);
  });

  await Promise.resolve();
  assert.deepEqual(order, ['reverse-start']);
  releaseReverse();
  await Promise.all([reverseScan, forward]);
  assert.deepEqual(order, ['reverse-start', 'reverse-end', 'forward']);
  assert.equal(fakeTacit.wallet.priv, revPriv);
  assert.equal(fakeTacit.wallet.pub, revPub);
});

test('scanNotes: uses tacit scanHoldings with the forward wallet and maps confirmed TAC notes', async () => {
  const fwdPriv = new Uint8Array(32).fill(1);
  const fwdPub = new Uint8Array(33).fill(2);
  const revPriv = new Uint8Array(32).fill(9);
  const revPub = new Uint8Array(33).fill(8);
  let scans = 0;

  const fakeTacit = {
    wallet: { priv: revPriv, pub: revPub },
    async scanHoldings(force) {
      scans++;
      assert.equal(force, true);
      assert.equal(fakeTacit.wallet.priv, fwdPriv);
      assert.equal(fakeTacit.wallet.pub, fwdPub);
      return new Map([
        [ASSET, {
          utxos: [
            { utxo: { txid: '11'.repeat(32), vout: 0, value: 546, status: { confirmed: true } }, amount: '5000000000', blinding: '123' },
            { utxo: { txid: '22'.repeat(32), vout: 1, value: 546, status: { confirmed: false } }, amount: '2500000000', blinding: '456' },
            { utxo: { txid: '33'.repeat(32), vout: 0, value: 546, status: { confirmed: true } }, amount: '0', blinding: '789' },
            { utxo: { txid: '44'.repeat(32), vout: 0, value: 546, status: { confirmed: true } }, amount: '7000000000', blinding: '999', stealthTweakedSk: new Uint8Array(32) },
            { utxo: { txid: '55'.repeat(32), vout: 0, value: 546, status: { confirmed: true } }, amount: '3000000000', blinding: '321' },
          ],
        }],
        ['ff'.repeat(32), {
          utxos: [
            { utxo: { txid: '66'.repeat(32), vout: 0, value: 546, status: { confirmed: true } }, amount: '9000000000', blinding: '654' },
          ],
        }],
      ]);
    },
  };

  const exec = makeStuckBookExec({
    tacit: fakeTacit,
    priv: fwdPriv,
    pub: fwdPub,
    address: 'bc1qtest',
    assetId: ASSET,
  });

  const notes = await exec.scanNotes();
  assert.deepEqual(
    notes.map((n) => ({ txid: n.txid, vout: n.vout, amount: n.amount })),
    [
      { txid: '11'.repeat(32), vout: 0, amount: 5000000000n },
      { txid: '55'.repeat(32), vout: 0, amount: 3000000000n },
    ],
  );
  assert.equal(scans, 1);
  assert.equal(fakeTacit.wallet.priv, revPriv);
  assert.equal(fakeTacit.wallet.pub, revPub);
});

test('traceNote: retries pending responses until resolved and caps retries after 3 attempts', async () => {
  let calls = 0;
  const exec = makeStuckBookExec({
    tacit: { wallet: {} }, priv: new Uint8Array(32), pub: new Uint8Array(33), address: 'bc1q', assetId: ASSET,
    sleep: async () => {},
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return { ok: true, status: 200, json: async () => ({ pending: true, retryAfter: 1 }) };
      if (calls === 2) return { ok: true, status: 200, json: async () => ({ ok: true, hops: 7 }) };
      return { ok: true, status: 200, json: async () => ({ pending: true, retryAfter: 1 }) };
    },
  });

  assert.deepEqual(await exec.traceNote('aa'.repeat(32), 0, 254), { ok: true, hops: 7 });
  assert.equal(calls, 2);

  const stuckPending = await exec.traceNote('bb'.repeat(32), 0, 254);
  assert.equal(stuckPending.pending, true);
  assert.equal(calls, 5);
});

test('traceNote: returns unread errors on HTTP 429 and network failures', async () => {
  let mode = '429';
  const exec = makeStuckBookExec({
    tacit: { wallet: {} }, priv: new Uint8Array(32), pub: new Uint8Array(33), address: 'bc1q', assetId: ASSET,
    fetchImpl: async () => {
      if (mode === '429') return { ok: false, status: 429, json: async () => ({}) };
      throw new Error('ECONNRESET');
    },
  });

  assert.match((await exec.traceNote('aa'.repeat(32), 0)).error, /429/);
  mode = 'throw';
  assert.match((await exec.traceNote('aa'.repeat(32), 0)).error, /network: ECONNRESET/);
});

test('traceNote: preserves worker trace failures without relabeling them as network errors', async () => {
  const exec = makeStuckBookExec({
    tacit: { wallet: {} }, priv: new Uint8Array(32), pub: new Uint8Array(33), address: 'bc1q', assetId: ASSET,
    fetchImpl: async () => ({
      ok: false,
      status: 502,
      headers: new Headers(),
      json: async () => ({ ok: false, error: "trace failed: classified as 'swap_var'" }),
    }),
  });

  assert.deepEqual(await exec.traceNote('aa'.repeat(32), 0), {
    ok: false,
    error: "trace failed: classified as 'swap_var'",
  });
});

test('traceNote: routes signet requests with the network query parameter', async () => {
  let request = null;
  const exec = makeStuckBookExec({
    tacit: { wallet: {} }, priv: new Uint8Array(32), pub: new Uint8Array(33), address: 'tb1q', assetId: ASSET,
    network: 'signet',
    fetchImpl: async (url, init) => {
      request = { url, init };
      return { ok: true, status: 200, json: async () => ({ ok: true, hops: 1 }) };
    },
  });

  assert.deepEqual(await exec.traceNote('aa'.repeat(32), 2, 254), { ok: true, hops: 1 });
  assert.equal(request.url, 'https://api.tacit.finance/reflection/burndep/trace?network=signet');
  assert.deepEqual(JSON.parse(request.init.body), {
    note: { txid: 'aa'.repeat(32), vout: 2 },
    assetId: ASSET,
    maxDepth: 254,
  });
});

test('fetchBook: reads and normalizes the asset-book batch response', async () => {
  const seen = [];
  const exec = makeStuckBookExec({
    tacit: { wallet: {} }, priv: new Uint8Array(32), pub: new Uint8Array(33), address: 'bc1q', assetId: ASSET,
    network: 'signet',
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          preauth_sales: { sales: [{ sale_id: 's1' }] },
          intents: { intents: [{ intent_id: 'i1' }] },
          bids: { intents: [{ bid_id: 'b1' }] },
        }),
      };
    },
  });

  const book = await exec.fetchBook();
  assert.deepEqual(book.listings, [
    { sale_id: 's1', kind: 'preauth' },
    { intent_id: 'i1', kind: 'intent' },
  ]);
  assert.deepEqual(book.bids, [{ bid_id: 'b1' }]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://api.tacit.finance/asset-book?network=signet');
  assert.equal(seen[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(seen[0].init.body), {
    asset_id: ASSET,
    include: ['bids', 'intents', 'preauth_sales'],
  });
});

test('fetchBook: fails closed on malformed JSON and transient non-OK responses', async () => {
  let mode = 'malformed';
  const exec = makeStuckBookExec({
    tacit: { wallet: {} }, priv: new Uint8Array(32), pub: new Uint8Array(33), address: 'bc1q', assetId: ASSET,
    fetchImpl: async () => {
      if (mode === 'malformed') return { ok: true, status: 200, json: async () => { throw new SyntaxError('malformed JSON'); } };
      return { ok: false, status: 503, headers: new Headers(), json: async () => ({ error: 'temporarily unavailable' }) };
    },
  });

  assert.deepEqual(await exec.fetchBook(), {
    listings: [],
    bids: [],
  });
  mode = 'transient';
  assert.deepEqual(await exec.fetchBook(), { listings: [], bids: [] });
});

test('isSpent: fails over across explorer failures and treats 404 as conclusive only when all explorers agree', async () => {
  let scenario = 'failover';
  const textResp = (ok, status, body) => ({ ok, status, text: async () => JSON.stringify(body) });
  const exec = makeStuckBookExec({
    tacit: { wallet: {} }, priv: new Uint8Array(32), pub: new Uint8Array(33), address: 'bc1q', assetId: ASSET,
    btcBases: ['https://bad.example', 'https://good.example'],
    fetchImpl: async (url) => {
      if (scenario === 'all-404') return textResp(false, 404, {});
      if (scenario === 'mixed-404') {
        if (url.startsWith('https://bad.example')) return textResp(false, 404, {});
        throw new Error('ECONNREFUSED');
      }
      if (scenario === 'all-fail') throw new Error('ECONNREFUSED');
      if (url.startsWith('https://bad.example')) throw new Error('ECONNREFUSED');
      return textResp(true, 200, { spent: true, txid: 'bb'.repeat(32) });
    },
  });

  assert.equal(await exec.isSpent('aa'.repeat(32), 0), true);
  scenario = 'all-404';
  assert.equal(await exec.isSpent('aa'.repeat(32), 0), false);
  scenario = 'mixed-404';
  await assert.rejects(() => exec.isSpent('aa'.repeat(32), 0), /ECONNREFUSED/);
  scenario = 'all-fail';
  await assert.rejects(() => exec.isSpent('aa'.repeat(32), 0), /ECONNREFUSED/);
});

test('isSpent: does not trust a stale explorer 404 when another explorer reports spent', async () => {
  const seen = [];
  const exec = makeStuckBookExec({
    tacit: { wallet: {} }, priv: new Uint8Array(32), pub: new Uint8Array(33), address: 'bc1q', assetId: ASSET,
    btcBases: ['https://stale.example', 'https://current.example'],
    fetchImpl: async (url) => {
      seen.push(url);
      if (url.startsWith('https://stale.example')) return { ok: false, status: 404, text: async () => '{}' };
      return { ok: true, status: 200, text: async () => JSON.stringify({ spent: true, txid: 'bb'.repeat(32) }) };
    },
  });

  assert.equal(await exec.isSpent('aa'.repeat(32), 1), true);
  assert.deepEqual(seen, [
    `https://stale.example/tx/${'aa'.repeat(32)}/outspend/1`,
    `https://current.example/tx/${'aa'.repeat(32)}/outspend/1`,
  ]);
});

test('isSpent: delegates directly to an injected btc chain instance when provided', async () => {
  const calls = [];
  let result = 'cc'.repeat(32);
  const exec = makeStuckBookExec({
    tacit: { wallet: {} }, priv: new Uint8Array(32), pub: new Uint8Array(33), address: 'bc1q', assetId: ASSET,
    btc: {
      async outspend(txid, vout) {
        calls.push([txid, vout]);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  });

  assert.equal(await exec.isSpent('aa'.repeat(32), 2), true);
  result = null;
  assert.equal(await exec.isSpent('aa'.repeat(32), 2), false);
  result = Object.assign(new Error('not found'), { status: 404 });
  assert.equal(await exec.isSpent('aa'.repeat(32), 2), false);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], ['aa'.repeat(32), 2]);
});

test('listSale: publishes with the forward key and rejects a missing sale_id', async () => {
  const revPriv = new Uint8Array(32).fill(9);
  const fwdPriv = new Uint8Array(32).fill(1);
  const fwdPub = new Uint8Array(33).fill(2);
  let returnEmpty = false;

  const fakeTacit = {
    wallet: { priv: revPriv, pub: new Uint8Array(33).fill(8) },
    async publishPreauthSale(args) {
      assert.equal(fakeTacit.wallet.priv, fwdPriv);
      assert.equal(args.minPriceSats, 18000);
      return returnEmpty ? {} : { sale_id: 'a'.repeat(32) };
    },
  };

  const exec = makeStuckBookExec({ tacit: fakeTacit, priv: fwdPriv, pub: fwdPub, address: 'bc1q', assetId: ASSET });
  const listed = await exec.listSale({ note: { txid: '11'.repeat(32), vout: 0 }, priceSats: 18000, expiry: 1_800_003_600 });
  assert.equal(listed.saleId, 'a'.repeat(32));
  assert.equal(fakeTacit.wallet.priv, revPriv);

  returnEmpty = true;
  await assert.rejects(() => exec.listSale({ note: { txid: '11'.repeat(32), vout: 0 }, priceSats: 18000, expiry: 1_800_003_600 }), /no sale_id/);
  assert.equal(fakeTacit.wallet.priv, revPriv);
});

test('cancelSale: cancels with the forward key and returns the worker result', async () => {
  const revPriv = new Uint8Array(32).fill(9);
  const revPub = new Uint8Array(33).fill(8);
  const fwdPriv = new Uint8Array(32).fill(1);
  const fwdPub = new Uint8Array(33).fill(2);
  const fakeTacit = {
    wallet: { priv: revPriv, pub: revPub },
    async cancelPreauthSale(args) {
      assert.equal(fakeTacit.wallet.priv, fwdPriv);
      assert.equal(fakeTacit.wallet.pub, fwdPub);
      assert.deepEqual(args, { assetIdHex: ASSET, saleIdHex: 'a'.repeat(32) });
      return { ok: true, cancelled: true };
    },
  };

  const exec = makeStuckBookExec({ tacit: fakeTacit, priv: fwdPriv, pub: fwdPub, address: 'bc1q', assetId: ASSET });
  assert.deepEqual(await exec.cancelSale({ saleId: 'a'.repeat(32) }), { ok: true, cancelled: true });
  assert.equal(fakeTacit.wallet.priv, revPriv);
  assert.equal(fakeTacit.wallet.pub, revPub);
});

test('listSale then cancelSale: publishes and cancels the same listing with the forward wallet', async () => {
  const revPriv = new Uint8Array(32).fill(9);
  const fwdPriv = new Uint8Array(32).fill(1);
  const fwdPub = new Uint8Array(33).fill(2);
  const saleId = 'b'.repeat(32);
  const calls = [];
  const fakeTacit = {
    wallet: { priv: revPriv, pub: new Uint8Array(33).fill(8) },
    async publishPreauthSale(args) {
      assert.equal(fakeTacit.wallet.priv, fwdPriv);
      calls.push(['publish', args]);
      return { sale_id: saleId };
    },
    async cancelPreauthSale(args) {
      assert.equal(fakeTacit.wallet.priv, fwdPriv);
      calls.push(['cancel', args]);
      return { ok: true, sale_id: args.saleIdHex };
    },
  };

  const exec = makeStuckBookExec({ tacit: fakeTacit, priv: fwdPriv, pub: fwdPub, address: 'bc1q', assetId: ASSET });
  const listed = await exec.listSale({ note: { txid: '11'.repeat(32), vout: 0 }, priceSats: 20000, expiry: 1_800_003_600 });
  const cancelled = await exec.cancelSale({ saleId: listed.saleId });

  assert.deepEqual(cancelled, { ok: true, sale_id: saleId });
  assert.deepEqual(calls.map(([kind]) => kind), ['publish', 'cancel']);
  assert.equal(calls[1][1].saleIdHex, saleId);
  assert.equal(fakeTacit.wallet.priv, revPriv);
});

test('fulfilBid: passes whole sellerUtxo to fulfilBidIntent and flags only broadcast/network errors uncertain', async () => {
  const revPriv = new Uint8Array(32).fill(9);
  const fwdPriv = new Uint8Array(32).fill(1);
  const fwdPub = new Uint8Array(33).fill(2);
  let mode = 'ok';

  const fakeTacit = {
    wallet: { priv: revPriv, pub: new Uint8Array(33).fill(8) },
    async fulfilBidIntent({ bid, sellerUtxo, fillAmount }) {
      assert.equal(fakeTacit.wallet.priv, fwdPriv);
      assert.deepEqual(bid, { bid_id: 'bid-1', asset_id: 'a'.repeat(64), amount: '100', price_sats: 18000 });
      assert.equal(sellerUtxo.amount, 100n);
      assert.equal(fillAmount, 100n);
      if (mode === 'ok') {
        return { offer: { intent_id: 'ax-1' }, claim: {}, commit_txid: 'c'.repeat(64), split_txid: null };
      }
      if (mode === 'local') throw new Error('insufficient UTXO');
      throw new Error('broadcast timeout');
    },
  };

  const exec = makeStuckBookExec({ tacit: fakeTacit, priv: fwdPriv, pub: fwdPub, address: 'bc1q', assetId: ASSET });
  const note = { txid: '11'.repeat(32), vout: 0, amount: 100n, blinding: '00' };
  const bid = { raw: { bid_id: 'bid-1', asset_id: 'a'.repeat(64), amount: '100', price_sats: 18000 } };

  assert.deepEqual(
    await exec.fulfilBid({ bid, note, sats: 18000 }),
    { txid: 'c'.repeat(64), intentId: 'ax-1', satsReceived: 18000 },
  );

  mode = 'local';
  await assert.rejects(() => exec.fulfilBid({ bid, note, sats: 18000 }), (err) => !err.uncertain);

  mode = 'net';
  await assert.rejects(() => exec.fulfilBid({ bid, note, sats: 18000 }), (err) => err.uncertain === true);
  assert.equal(fakeTacit.wallet.priv, revPriv);
});

test('buyAsk: settles preauth asks using real reveal_txid shape, rejects intent asks, and flags broadcast errors uncertain', async () => {
  const revPriv = new Uint8Array(32).fill(9);
  const fwdPriv = new Uint8Array(32).fill(1);
  const fwdPub = new Uint8Array(33).fill(2);
  let shouldTimeout = false;

  const fakeTacit = {
    wallet: { priv: revPriv, pub: new Uint8Array(33).fill(8) },
    async takePreauthSale(args) {
      assert.equal(fakeTacit.wallet.priv, fwdPriv);
      assert.equal(args.assetIdHex, ASSET);
      assert.equal(args.saleIdHex, 'b'.repeat(32));
      assert.equal(args._skipApiFailurePrompt, true);
      assert.equal(args.sale, undefined);
      if (shouldTimeout) throw new Error('fetch timeout');
      return { commit_txid: 'c'.repeat(64), reveal_txid: 'e'.repeat(64), hex: '0200' };
    },
  };

  const exec = makeStuckBookExec({
    tacit: fakeTacit,
    priv: fwdPriv,
    pub: fwdPub,
    address: 'bc1q',
    assetId: ASSET,
  });
  const bought = await exec.buyAsk({ ask: { kind: 'preauth', raw: { sale_id: 'b'.repeat(32) } }, amountBase: 8500000000n, sats: 16320 });
  assert.equal(bought.txid, 'e'.repeat(64));
  assert.equal(bought.commitTxid, 'c'.repeat(64));
  assert.equal(bought.amountBase, 8500000000n);
  assert.equal(bought.satsSpent, 16320);

  await assert.rejects(() => exec.buyAsk({ ask: { kind: 'intent', raw: {} }, amountBase: 1n, sats: 1000 }), /unsupported ask kind/);

  shouldTimeout = true;
  await assert.rejects(
    () => exec.buyAsk({ ask: { kind: 'preauth', raw: { sale_id: 'b'.repeat(32) } }, amountBase: 8500000000n, sats: 16320 }),
    (err) => err.uncertain === true,
  );
  assert.equal(fakeTacit.wallet.priv, revPriv);
});
