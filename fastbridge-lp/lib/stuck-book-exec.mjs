// Headless Node execution adapter for fastbridge-lp/lib/stuck-rebalance.mjs (Stage 2).
//
// Wires the rebalance loop to the live Bitcoin order book and dapp/tacit.js
// signing/broadcasting primitives without reimplementing cryptography or tx building:
//   - serializes access to dapp/tacit.js's global `wallet` via `makeSerial()` and
//     restores the previous key in `finally`, so it coexists safely with reverse mode;
//   - opens confirmed 546-sat confidential TAC notes held by the forward LP key;
//   - queries `/reflection/burndep/trace` for both LP notes and buy-side asks;
//   - executes real order-book sells (`fulfilBidIntent`, `publishPreauthSale`),
//     stale listing cancels (`cancelPreauthSale`), and clean-ask buys
//     (`takePreauthSale` with `_skipApiFailurePrompt: true`).

import { scaledSats } from '../../dapp/btc-book.js';
import { CONFIDENTIAL_DEPLOYMENTS } from '../../dapp/confidential-deployments.js';
import { makeNodeBtcChain } from './btc-chain.mjs';
import { confirmedAssetNotes } from './reverse.mjs';
import { makeSerial } from './serial.mjs';

export function makeStuckBookExec({
  tacit,
  priv,
  pub,
  address,
  assetId,
  network = 'mainnet',
  workerBase = CONFIDENTIAL_DEPLOYMENTS[network]?.relayBase || CONFIDENTIAL_DEPLOYMENTS.mainnet.relayBase,
  btc = null,
  btcBases = null,
  walletTurn = makeSerial(),
  fetchImpl = (u, o) => fetch(u, o),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
}) {
  const apiBase = String(workerBase).replace(/\/$/, '');
  let chain = btc || (Array.isArray(btcBases) && btcBases.length
    ? makeNodeBtcChain({ bases: btcBases, prims: { wallet: { priv, pub, address: () => address } }, fetchImpl, log })
    : null);

  async function requestJson(url, init = {}) {
    const response = await fetchImpl(url, init);
    let body = null;
    try {
      body = await response.json();
    } catch (e) {
      throw Object.assign(new Error(`invalid JSON (${response.status})`), { status: response.status, cause: e });
    }
    if (!response.ok) {
      const retryAfter = Number(response.headers?.get?.('retry-after')) || Number(body && body.retryAfter) || null;
      throw Object.assign(new Error(String(body?.error || `HTTP ${response.status}`)), {
        status: response.status,
        retryAfter,
        body,
      });
    }
    return body;
  }

  // Bind the forward LP key to tacit.wallet exclusively for `fn`, restoring whatever
  // key was previously bound (e.g. the reverse LP key) even if `fn` throws.
  async function withForwardWallet(fn) {
    return walletTurn(async () => {
      const prevPriv = tacit.wallet.priv;
      const prevPub = tacit.wallet.pub;
      tacit.wallet.priv = priv;
      tacit.wallet.pub = pub;
      try {
        return await fn();
      } finally {
        tacit.wallet.priv = prevPriv;
        tacit.wallet.pub = prevPub;
      }
    });
  }

  // Read confirmed confidential TAC notes through tacit's normal holdings path.
  async function scanNotes() {
    return withForwardWallet(async () => {
      const holdings = await tacit.scanHoldings(true);
      return confirmedAssetNotes(holdings, assetId, { positiveOnly: true })
        .map(({ txid, vout, amount, blinding }) => ({ txid, vout, amount, blinding }));
    });
  }

  // Ask Tacit's burn-deposit trace service whether `txid:vout` is provable within `maxDepth`.
  async function traceNote(txid, vout, maxDepth = 256) {
    const url = `${apiBase}/reflection/burndep/trace?network=${encodeURIComponent(network)}`;
    let lastPending = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      let j;
      try {
        j = await requestJson(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ note: { txid, vout }, assetId, maxDepth }),
          signal: AbortSignal.timeout(45_000),
        });
      } catch (e) {
        if (e && e.status === 429) return { error: `rate limit 429`, retryAfter: e.retryAfter || null };
        if (e && e.status) return { ...(e.body || {}), error: String(e.message || `HTTP ${e.status}`) };
        return { error: `network: ${String(e?.message || e).slice(0, 80)}` };
      }
      if (j && j.pending) {
        lastPending = j;
        await sleep(Math.min(5, Math.max(1, Number(j.retryAfter) || 2)) * 1000);
        continue;
      }
      return j || { error: 'trace returned no result' };
    }
    return { ...(lastPending || {}), pending: true, error: (lastPending && lastPending.error) || 'trace still pending' };
  }

  async function fetchBook() {
    let book = {};
    try {
      book = await requestJson(`${apiBase}/asset-book?network=${encodeURIComponent(network)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ asset_id: assetId, include: ['bids', 'intents', 'preauth_sales'] }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      return { listings: [], bids: [] };
    }
    const preauth = Array.isArray(book?.preauth_sales?.sales) ? book.preauth_sales.sales : [];
    const intents = Array.isArray(book?.intents?.intents) ? book.intents.intents : [];
    const bids = Array.isArray(book?.bids?.intents) ? book.bids.intents : (Array.isArray(book?.bids) ? book.bids : []);
    const listings = [
      ...preauth.map((s) => ({ ...s, kind: 'preauth' })),
      ...intents.map((i) => ({ ...i, kind: 'intent' })),
    ];
    return { listings, bids };
  }

  async function isSpent(txid, vout) {
    if (!chain) throw new Error('makeStuckBookExec requires btc or btcBases for isSpent');
    try {
      return Boolean(await chain.outspend(txid, vout));
    } catch (e) {
      if (e && e.status === 404) return false;
      throw e;
    }
  }

  // Sell a whole stuck note into an active watchtower bid (never splits the note).
  async function fulfilBid({ bid, note, sats }) {
    return withForwardWallet(async () => {
      const sellerUtxo = {
        utxo: { txid: note.txid, vout: note.vout },
        amount: BigInt(note.amount),
        blinding: note.blinding,
      };
      try {
        const res = await tacit.fulfilBidIntent({ bid: bid.raw, sellerUtxo, fillAmount: BigInt(note.amount) });
        const received = scaledSats(note.amount, bid.raw.price_sats ?? 0, bid.raw.amount ?? note.amount);
        return {
          txid: res?.commit_txid || null,
          intentId: res?.offer?.intent_id || null,
          satsReceived: received || Number(sats),
        };
      } catch (e) {
        if (/broadcast|timeout|network|fetch/i.test(String(e?.message || ''))) e.uncertain = true;
        throw e;
      }
    });
  }

  // Post a zero-fee pre-authorized limit sale for a whole stuck note.
  async function listSale({ note, priceSats, expiry }) {
    return withForwardWallet(async () => {
      const res = await tacit.publishPreauthSale({
        utxoTxid: note.txid,
        utxoVout: note.vout,
        minPriceSats: Number(priceSats),
        expiry: Number(expiry),
      });
      const saleId = res?.sale_id || res?.saleId || res?.sale?.sale_id;
      if (!saleId) throw new Error('publishPreauthSale returned no sale_id');
      return { saleId };
    });
  }

  // Cancel a stale or expired pre-authorized sale (zero on-chain fee).
  async function cancelSale({ saleId }) {
    return withForwardWallet(async () => {
      return tacit.cancelPreauthSale({ assetIdHex: assetId, saleIdHex: saleId });
    });
  }

  // Buy a pre-screened clean TAC ask on the Bitcoin order book.
  async function buyAsk({ ask, amountBase, sats }) {
    return withForwardWallet(async () => {
      if (ask.kind !== 'preauth') {
        throw new Error(`unsupported ask kind "${ask.kind}" (set includeIntentAsks: false for instant preauth takes)`);
      }
      try {
        const saleId = ask.raw.sale_id;
        const res = await tacit.takePreauthSale({
          assetIdHex: assetId,
          saleIdHex: saleId,
          _skipApiFailurePrompt: true,
        });
        return {
          txid: res?.reveal_txid || res?.txid || res?.revealTxid || null,
          commitTxid: res?.commit_txid || null,
          vout: Number(res?.buyerAssetVout ?? 0),
          amountBase: BigInt(res?.amount ?? amountBase),
          satsSpent: Number(res?.priceSats ?? sats),
          feeSats: Number(res?.feeSats ?? 0),
        };
      } catch (e) {
        if (/broadcast|timeout|network|fetch/i.test(String(e?.message || ''))) e.uncertain = true;
        throw e;
      }
    });
  }

  return {
    withForwardWallet,
    scanNotes,
    traceNote,
    fetchBook,
    isSpent,
    fulfilBid,
    listSale,
    cancelSale,
    buyAsk,
  };
}
