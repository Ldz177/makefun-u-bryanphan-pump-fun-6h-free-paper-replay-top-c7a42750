// Pump.fun 6h paper-replay bot (agent-fun/replay/v2).
//
// Idea, from studying the dev window's structure (not any other entry):
// most launches pump and dump inside a minute, and the instant "bundled"
// completions are gone before a 2-slot-latency order can fill. The only
// repeatable shape is an early organic launch: real reserves already at a
// few SOL within a minute, ten-plus distinct buyers, buy flow dominating
// sell flow, and -- the strongest filter in a sweep of the dev window --
// no single wallet holding more than about a fifth of the buy volume,
// with the creator's share also capped (a concentrated launch is the
// usual dump). Enter at the size cap, pyramid only into a winner still
// near its peak (total cost capped), take profit into strength, trail
// the rest, and cut fast on a creator sell or a momentum break. A
// small-size filler lane keeps the 20-coin round-trip guardrail reachable
// in a 6-hour final window without betting real size on it.
//
// Deterministic: no clock, no environment, no randomness. Time comes only
// from event timestamps in the batches.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const P = {
  // tier-1 entry lane (consensus of a parameter sweep on the dev window,
  // checked per 6-hour sub-window so it is not tuned to one stretch)
  rMin: 6, // real SOL reserves at entry
  rMax: 45,
  minBuyers: 10,
  maxSellRatio: 0.45, // sell volume / buy volume so far
  minBuySellCount: 2, // buy trades per sell trade
  maxTopShare: 0.19, // largest single buyer's share of buy volume: the key filter
  maxCreatorShare: 0.15, // creator's share of buy volume
  maxAgeSec: 60,
  peakDropMax: 0.12, // do not chase a coin already 12% off its peak
  buySlippageBps: 800,
  // pyramiding: add only to a winner still near its peak, capped total cost
  maxAdds: 4,
  addMinGain: 1.06,
  addPeakFrac: 0.92,
  addTargetCostLamports: 900_000_000n, // 0.9 SOL
  addGapSlots: 2,
  // exits
  takeProfit: 1.15, // sell all at +15% vs average cost
  trail: 0.18,
  trailArm: 1.1,
  stop: 0.28,
  maxHoldSec: 300,
  inactiveSec: 600,
  holdNearCompleteR: 72, // let the harness close a completing curve
  sellSlippageBps: 4000,
  // filler lane (guardrail pace only, tiny size)
  fillerSizeLamports: 20_000_000n, // 0.02 SOL
  fillerRMin: 3,
  fillerRMax: 40,
  fillerMinBuyers: 8,
  windowHours: 6,
  targetCoins: 24,
};

const INITIAL_PRICE = 30_000_000_000 / 1_073_000_000_000_000; // lamports per raw token at launch

interface MintInfo {
  createdTs: number;
  creator: string;
  buyers: Set<string>;
  buyerVol: Map<string, number>;
  buyVol: number;
  sellVol: number;
  nBuy: number;
  nSell: number;
  creatorBuyVol: number;
  creatorSold: boolean;
  peak: number;
  price: number;
  realSol: number;
  lastTs: number;
  complete: boolean;
  recent: { ts: number; amt: number }[];
}

interface PosMeta {
  entryTs: number;
  peak: number;
  buys: number;
  lastBuySlot: number;
}

const mints = new Map<string, MintInfo>();
const posMeta = new Map<string, PosMeta>();
const exited = new Set<string>();
const entered = new Set<string>();
let startTs = 0;
let nowTs = 0;

function priceMultiple(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves) / INITIAL_PRICE;
}

function newMint(ts: number, creator: string): MintInfo {
  return {
    createdTs: ts, creator, buyers: new Set(), buyerVol: new Map(),
    buyVol: 0, sellVol: 0, nBuy: 0, nSell: 0, creatorBuyVol: 0,
    creatorSold: false, peak: 0, price: 1, realSol: 0, lastTs: ts, complete: false, recent: [],
  };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const traded: string[] = [];

    for (const e of batch.events) {
      const ts = e.block_time ?? Number(e.timestamp);
      if (ts > 0) {
        if (startTs === 0) startTs = ts;
        nowTs = ts;
      }
      if (e.event === 'CreateEvent') {
        mints.set(e.mint, newMint(nowTs, e.creator));
      } else if (e.event === 'TradeEvent') {
        let m = mints.get(e.mint);
        if (!m) { m = newMint(nowTs, e.creator); mints.set(e.mint, m); }
        const amt = Number(BigInt(e.sol_amount)) / 1e9;
        m.price = priceMultiple(state, e.mint);
        if (m.price > m.peak) m.peak = m.price;
        m.realSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
        m.lastTs = nowTs;
        if (e.is_buy) {
          m.buyers.add(e.user);
          m.buyerVol.set(e.user, (m.buyerVol.get(e.user) ?? 0) + amt);
          m.buyVol += amt; m.nBuy++;
          if (e.user === m.creator) m.creatorBuyVol += amt;
        } else {
          m.sellVol += amt; m.nSell++;
          if (e.user === m.creator) m.creatorSold = true;
        }
        m.recent.push({ ts: nowTs, amt: e.is_buy ? amt : -amt });
        while (m.recent.length && m.recent[0].ts < nowTs - 180) m.recent.shift();
        traded.push(e.mint);
      } else {
        const m = mints.get(e.mint);
        if (m) m.complete = true;
      }
    }

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') entered.add(f.mint);
      if (f.side === 'sell') { exited.add(f.mint); posMeta.delete(f.mint); }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- exits ----
    for (const [mint, holding] of state.positions) {
      const m = mints.get(mint);
      if (!m || pendingMints.has(mint)) continue;
      let meta = posMeta.get(mint);
      if (!meta) { meta = { entryTs: nowTs, peak: m.price, buys: 1, lastBuySlot: batch.slot }; posMeta.set(mint, meta); }
      if (m.price > meta.peak) meta.peak = m.price;
      const avg = (Number(holding.cost_lamports) / Number(holding.token_amount)) / INITIAL_PRICE;
      const gain = avg > 0 ? m.price / avg : 1;
      let sell = false;
      if (m.realSol < P.holdNearCompleteR) {
        if (gain >= P.takeProfit) sell = true;
        else if (m.creatorSold && gain < 1.6) sell = true;
        else if (meta.peak >= avg * P.trailArm && m.price <= meta.peak * (1 - P.trail)) sell = true;
        else if (gain <= 1 - P.stop) sell = true;
        else if (nowTs - meta.entryTs > P.maxHoldSec) sell = true;
        else if (nowTs - m.lastTs > P.inactiveSec && gain < 1.05) sell = true;
        else {
          // momentum break: recent sell flow dominating buy flow under the peak
          let rb = 0, rs = 0;
          for (const r of m.recent) { if (r.amt > 0) rb += r.amt; else rs -= r.amt; }
          if (rs > 1.5 * Math.max(rb, 0.05) && m.price < meta.peak * 0.9) sell = true;
        }
      }
      if (sell) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: P.sellSlippageBps });
        pendingMints.add(mint);
      }
    }

    // ---- pyramiding adds: only into a winner still near its peak ----
    for (const [mint, holding] of state.positions) {
      const m = mints.get(mint);
      const meta = posMeta.get(mint);
      if (!m || !meta || m.complete || pendingMints.has(mint)) continue;
      if (meta.buys >= P.maxAdds) continue;
      if (batch.slot - meta.lastBuySlot < P.addGapSlots) continue;
      if (holding.cost_lamports >= P.addTargetCostLamports) continue;
      if (m.peak === 0 || m.price < m.peak * P.addPeakFrac) continue;
      if (m.realSol >= P.holdNearCompleteR || m.creatorSold) continue;
      const avg = (Number(holding.cost_lamports) / Number(holding.token_amount)) / INITIAL_PRICE;
      if (avg <= 0 || m.price < avg * P.addMinGain) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(mint);
      let amt = (cap * 99n) / 100n;
      const room = P.addTargetCostLamports - holding.cost_lamports;
      if (amt > room) amt = room;
      const free = state.freeCashLamports();
      if (amt > free / 2n) amt = free / 2n;
      if (amt < 11_000_000n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.buySlippageBps });
      meta.buys++;
      meta.lastBuySlot = batch.slot;
      pendingMints.add(mint);
    }

    // ---- entries ----
    let committed = state.committedPositionCount();
    const elapsedHours = startTs > 0 ? (nowTs - startTs) / 3600 : 0;
    const paceNeeded = Math.min(P.targetCoins, Math.floor((elapsedHours / P.windowHours) * P.targetCoins));
    const behindPace = elapsedHours > 0.5 && entered.size + committed < paceNeeded;

    interface Cand { mint: string; score: number; filler: boolean }
    const cands: Cand[] = [];
    for (const mint of new Set(traded)) {
      const m = mints.get(mint);
      if (!m || m.complete || exited.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
      const age = nowTs - m.createdTs;
      const nb = m.buyers.size;
      const sellRatio = m.sellVol / Math.max(m.buyVol, 0.01);
      const topShare = m.buyerVol.size ? Math.max(...m.buyerVol.values()) / Math.max(m.buyVol, 0.01) : 1;
      const creatorShare = m.creatorBuyVol / Math.max(m.buyVol, 0.01);
      const tier1 =
        m.realSol >= P.rMin && m.realSol <= P.rMax && nb >= P.minBuyers &&
        sellRatio <= P.maxSellRatio && m.nBuy / Math.max(m.nSell, 1) >= P.minBuySellCount &&
        topShare <= P.maxTopShare && creatorShare <= P.maxCreatorShare &&
        age <= P.maxAgeSec && !m.creatorSold &&
        (m.peak === 0 || m.price >= m.peak * (1 - P.peakDropMax));
      if (tier1) {
        cands.push({ mint, score: 2 + m.realSol / 50 + nb / 100, filler: false });
      } else if (
        behindPace && m.realSol >= P.fillerRMin && m.realSol <= P.fillerRMax &&
        nb >= P.fillerMinBuyers && sellRatio <= 0.5 && !m.creatorSold && age <= 300
      ) {
        cands.push({ mint, score: 0.1 + m.realSol / 100, filler: true });
      }
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const c of cands) {
      if (committed >= state.hello.caps.max_open_positions) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(c.mint);
      if (cap < 11_000_000n) continue;
      let amt = (cap * 99n) / 100n;
      if (c.filler && amt > P.fillerSizeLamports) amt = P.fillerSizeLamports;
      const free = state.freeCashLamports();
      if (amt > free / 2n) amt = free / 2n;
      if (amt < 11_000_000n) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amt, max_slippage_bps: P.buySlippageBps });
      committed++;
    }

    return orders;
  },
});
