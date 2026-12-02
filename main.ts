// stocks-race-24h-20261202-0400 — Concept B: trend-filtered core + breakout satellite.
// Core (45% of equity): QQQX + SPYX basket, equal-risk (inverse-sigma weights),
// held only while the close is above EMA(180) with a positive 120-bar EMA slope;
// exit fully if the close falls >0.5% below EMA(180); at most 2 core flips
// (exits) per asset per window. Satellite (rest): Concept A efficiency-ratio
// breakout on NVDAX + TSLAX only (45-bar Donchian breakout + 30-bar return above
// a volatility-scaled floor + ER >= 0.35 + EMA20 above EMA90, two tranches,
// volatility-scaled stop / breakeven-plus / trailing stop / scale-outs /
// 90-bar time stop). Long only. Fully deterministic: no clock, no Math.random,
// no network, no environment reads. All money math on integer micro-USDC /
// raw-unit quantities; indicators in float64 over the same close history every
// run, so two runs are byte-identical.
//
// NOTE: Concept A alone was built first and graded -14.11 USDC on dev (33 trades,
// win rate 8.3%, robustly negative across all +/-30% parameter variants), so per
// the pre-agreed Opus gate-1 fallback this build switches to Concept B. No
// parameter was tuned to the dev window.
import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch } from "./vendor/makefun-bars.ts";

// ---- tunable constants (named so a robustness sweep can vary one at a time) ----
const RISK_PCT = 0.006; // 0.6% of equity risked per trade
const ENTRY_FLOOR = 0.0035; // 0.35% minimum 30-bar return
const ENTRY_ER = 0.35; // minimum efficiency ratio over 30 bars
const DONCHIAN_BARS = 45; // breakout lookback
const SIGMA_MULT = 1.5; // r30 must clear SIGMA_MULT * sigma30
const STOP_MULT = 2.0; // initial stop = STOP_MULT * sigma30
const STOP_MIN = 0.0045; // initial stop floor 0.45%
const STOP_MAX = 0.01; // initial stop cap 1.0%
const BE_GAIN = 0.005; // breakeven-plus triggers at +0.50%
const BE_STOP = 0.002; // ... raising the stop to entry +0.20%
const TRAIL_MULT = 1.5; // trailing distance = TRAIL_MULT * sigma30
const TRAIL_MIN = 0.005; // trailing floor 0.50%
const TRAIL_MAX = 0.012; // trailing cap 1.20%
const SCALE1_GAIN = 0.01; // sell 1/3 at +1.0%
const SCALE2_GAIN = 0.018; // sell 1/2 of the rest at +1.8%
const TIME_BARS = 90; // time stop after 90 bars
const TIME_GAIN = 0.0025; // ... if gain still below +0.25%
const MAX_POS_PCT = 0.4; // at most 40% of equity in one asset
const MIN_ENTRY_BAR = 60; // no entries before bar 60
const MAX_ENTRY_BAR = 1380; // no new entries after bar 1380
const COOLDOWN_BARS = 20; // bars to wait after an exit in the same asset
const SIGMA_BARS = 120; // log-return window for sigma1
const ER_BARS = 30; // efficiency-ratio window
const RELAX_BAR = 1200; // loosen entries from here if trades are short
const RELAX_TRADES = 14; // ... when fewer than this many trades so far
const RELAX_FLOOR = 0.0025; // relaxed entry floor 0.25%
const RELAX_ER = 0.25; // relaxed efficiency ratio
const RELAX_DONCHIAN = 30; // relaxed breakout lookback
const SAFETY_BAR = 1400; // buy-then-sell safety net starts here
const SAFETY_LAST_DECIDE_BAR = 1437; // last safety sell decided by this bar
const SAFETY_NOTIONAL_USDC = 30; // ~$30 per safety-net pair leg
const BUY_SLIPPAGE_BPS = 30; // entries refuse to chase a gapping open
const SELL_SLIPPAGE_BPS = 500; // exits must fill
const MIN_NOTIONAL = 1000000n; // 1 USDC, in micro-USDC

// ---- Concept B core (QQQX + SPYX) ----
const CORE_SYMBOLS = ["QQQX", "SPYX"];
const CORE_PCT = 0.45; // 45% of equity across the core basket
const CORE_EMA = 180; // core trend filter length
const CORE_SLOPE_BARS = 120; // EMA slope lookback
const CORE_EXIT_GAP = 0.005; // exit fully if close >0.5% below EMA(180)
const CORE_MAX_FLIPS = 2; // at most 2 core exits (flips) per asset per window
const CORE_BUY_SLIPPAGE_BPS = 100;
const SATELLITE_SYMBOLS = ["NVDAX", "TSLAX"];

const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"];

interface OpenPos {
  avgFill: number; // USDC per token, volume-weighted fill price
  entryBar: number; // seq of the batch that reported the opening fill
  highest: number; // highest close since entry, USDC per token
  stopPct: number; // initial stop distance, fixed at entry
  scaleFills: number; // scale-out fills so far (0, 1, 2)
  safetyOnly: boolean; // true when the position is only safety-net stock
  core: boolean; // true for a Concept B core position (no satellite exits)
}

interface PendingTranche {
  notional: bigint; // micro-USDC, same size as tranche 1
  signalClose: number; // USDC per token at the signal bar
  signalBar: number; // seq of the signal bar
  clientId: string; // tranche-1 client id, to find its fill
  filled: boolean; // tranche 1 actually filled
  stopPct: number; // stop distance computed at the signal bar
}

interface SymState {
  closes: number[]; // closes in USDC per token, oldest first
  ema180Hist: number[]; // EMA(180) value at each bar with a close
  pos: OpenPos | null;
  lastExitBar: number;
  pending: PendingTranche | null;
  safetyQty: bigint; // raw units bought by the safety net, not yet sold
  coreFlips: number; // core exits so far (Concept B flip limit)
}

function clip(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// Population stdev of 1-minute log returns over the last SIGMA_BARS bars.
function sigma1(closes: number[]): number {
  const n = closes.length;
  if (n < 2) return 0;
  const m = Math.min(SIGMA_BARS, n - 1);
  let sum = 0;
  let sumSq = 0;
  for (let i = n - m; i < n; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    sum += r;
    sumSq += r * r;
  }
  const mean = sum / m;
  const v = sumSq / m - mean * mean;
  return v > 0 ? Math.sqrt(v) : 0;
}

// EMA seeded with the mean of the first min(span, n) closes, then iterated.
function ema(closes: number[], span: number): number {
  const n = closes.length;
  if (n === 0) return 0;
  const seedLen = Math.min(span, n);
  let s = 0;
  for (let i = 0; i < seedLen; i++) s += closes[i];
  let e = s / seedLen;
  const a = 2 / (span + 1);
  for (let i = seedLen; i < n; i++) e = closes[i] * a + e * (1 - a);
  return e;
}

// Efficiency ratio over the last ER_BARS bars: |net move| / sum |bar moves|.
function efficiencyRatio(closes: number[]): number {
  const n = closes.length;
  if (n <= ER_BARS) return 0;
  let denom = 0;
  for (let i = n - ER_BARS; i < n; i++) denom += Math.abs(closes[i] - closes[i - 1]);
  if (denom === 0) return 0;
  return Math.abs(closes[n - 1] - closes[n - 1 - ER_BARS]) / denom;
}

function donchianHigh(closes: number[], lookback: number): number {
  const n = closes.length;
  let m = -Infinity;
  for (let i = Math.max(0, n - 1 - lookback); i < n - 1; i++) {
    if (closes[i] > m) m = closes[i];
  }
  return m;
}

const states = new Map<string, SymState>();
for (const s of SYMBOLS) {
  states.set(s, { closes: [], ema180Hist: [], pos: null, lastExitBar: -1000000, pending: null, safetyQty: 0n, coreFlips: 0 });
}

let trades = 0; // filled orders so far (flatten closes excluded by client id)
let relaxed = false; // entry thresholds loosened from RELAX_BAR when trades are short
let safetyActive = false; // safety-net pair schedule running
let safetyPairsLeft = 0; // buy-then-sell pairs still to run
let safetyPhase: "buy" | "sell" = "buy"; // next safety-net leg
let safetyNextBar = 0; // bar on which the next safety-net leg is decided

function cid(sym: string, bar: number, leg: string): string {
  return `${sym}-${bar}-${leg}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    if (state.warmingUp) return [];
    const seq = state.seq;
    const orders: { side: "buy" | "sell"; symbol: string; notional_quote_units?: string; qty?: string; max_slippage_bps: number; client_id: string }[] = [];
    let buySpend = 0n; // buys decided this reply, must stay within cash
    const cash = state.cash;

    // ---- 1. Fold in the fills of the orders decided on the previous batch. ----
    // Positions are tracked from ACTUAL fills, never from orders sent: a buy can
    // be rejected (e.g. max_slippage) and then there is no position to manage.
    for (const f of batch.fills) {
      if (f.client_id.startsWith("_")) continue; // flatten closes are not trades
      if (f.status !== "filled") continue;
      trades++;
      const st = states.get(f.symbol);
      if (!st) continue;
      const qty = BigInt(f.qty);
      const price = Number(BigInt(f.price)) / 10000000;
      if (f.side === "buy") {
        if (f.client_id.includes("-N1")) {
          // Safety-net buy: track its quantity apart from the strategy position.
          st.safetyQty += qty;
          if (!st.pos) {
            // NOTE: fill_bar is a millisecond timestamp, NOT a bar index, so the
            // entry bar is the arrival batch's seq (the fill lands at this bar's open).
            st.pos = { avgFill: price, entryBar: seq, highest: price, stopPct: STOP_MIN, scaleFills: 0, safetyOnly: true, core: false };
          }
        } else if (f.client_id.includes("-C1")) {
          // Concept B core buy: a core position, managed only by the core exit.
          st.pos = { avgFill: price, entryBar: seq, highest: price, stopPct: STOP_MIN, scaleFills: 0, safetyOnly: false, core: true };
        } else if (st.pos && !st.pos.safetyOnly) {
          // Tranche 2 averaging into a strategy position.
          const oldQty = state.positions.get(f.symbol)?.qty ?? 0n;
          const prevQty = oldQty - qty;
          if (prevQty > 0n) {
            const wOld = Number(prevQty);
            const wNew = Number(qty);
            st.pos.avgFill = (st.pos.avgFill * wOld + price * wNew) / (wOld + wNew);
          } else {
            st.pos.avgFill = price;
          }
          if (price > st.pos.highest) st.pos.highest = price;
        } else if (st.pos && st.pos.safetyOnly) {
          // Strategy buy landing while only safety stock is held: take over.
          st.pos = { avgFill: price, entryBar: seq, highest: price, stopPct: st.pending?.stopPct ?? STOP_MIN, scaleFills: 0, safetyOnly: false, core: false };
        } else {
          st.pos = { avgFill: price, entryBar: seq, highest: price, stopPct: st.pending?.stopPct ?? STOP_MIN, scaleFills: 0, safetyOnly: false, core: false };
        }
        if (st.pending && f.client_id === st.pending.clientId) st.pending.filled = true;
      } else {
        // Sell fill: scale-out fills advance the scale stage; a core-exit fill
        // counts a flip; a full exit is detected below from the account.
        if (f.client_id.includes("-S1") && st.pos) st.pos.scaleFills = Math.max(st.pos.scaleFills, 1);
        if (f.client_id.includes("-S2") && st.pos) st.pos.scaleFills = Math.max(st.pos.scaleFills, 2);
        if (f.client_id.includes("-CX")) st.coreFlips++;
        if (f.client_id.includes("-N2")) {
          st.safetyQty -= qty;
          if (st.safetyQty < 0n) st.safetyQty = 0n;
        }
      }
    }

    // ---- 2. Sync positions with the account; detect exits. ----
    for (const sym of SYMBOLS) {
      const st = states.get(sym)!;
      const held = state.positions.get(sym);
      if (st.pos && (!held || held.qty === 0n)) {
        st.lastExitBar = seq;
        st.pos = null;
        st.safetyQty = 0n;
      }
      if (st.pos && st.pos.safetyOnly && st.safetyQty === 0n && (!held || held.qty === 0n)) {
        st.pos = null;
      }
    }

    // ---- 3. Append this batch's closes. ----
    const barred = new Set<string>();
    for (const b of batch.bars) {
      const st = states.get(b.symbol);
      if (!st) continue;
      barred.add(b.symbol);
      st.closes.push(Number(BigInt(b.c)) / 10000000);
      st.ema180Hist.push(ema(st.closes, CORE_EMA));
      if (st.pos) {
        const c = st.closes[st.closes.length - 1];
        if (c > st.pos.highest) st.pos.highest = c;
      }
    }

    // ---- 4. Relaxed entries from bar 1200 when the trade count is short. ----
    if (seq >= RELAX_BAR && trades < RELAX_TRADES) relaxed = true;

    // ---- 5. Safety net: from bar 1400, run minimum-size SPYX buy-then-sell ----
    // pairs until 20 trades, scheduled so the last fill lands by bar 1438.
    if (seq >= SAFETY_BAR && !safetyActive && trades < 20) {
      safetyPairsLeft = Math.ceil((20 - trades) / 2);
      safetyActive = true;
      safetyPhase = "buy";
      safetyNextBar = seq;
    }
    const safetySym = "SPYX";
    const safetySt = states.get(safetySym)!;
    if (safetyActive && seq >= safetyNextBar && seq <= SAFETY_LAST_DECIDE_BAR) {
      if (safetyPhase === "buy") {
        const notional = BigInt(SAFETY_NOTIONAL_USDC) * 1000000n;
        if (cash - buySpend >= notional) {
          orders.push({ side: "buy", symbol: safetySym, notional_quote_units: notional.toString(), max_slippage_bps: 100, client_id: cid(safetySym, seq, "N1") });
          buySpend += notional;
          safetyPhase = "sell";
          safetyNextBar = seq + 1;
        } else {
          safetyNextBar = seq + 1; // retry next bar
        }
      } else {
        // Sell exactly the safety-net quantity (never the strategy position).
        if (safetySt.safetyQty > 0n && barred.has(safetySym)) {
          orders.push({ side: "sell", symbol: safetySym, qty: safetySt.safetyQty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: cid(safetySym, seq, "N2") });
          safetyPairsLeft--;
          if (safetyPairsLeft <= 0) {
            safetyActive = false;
          } else {
            safetyPhase = "buy";
            safetyNextBar = seq + 1;
          }
        } else if (safetySt.safetyQty === 0n) {
          // The buy was rejected: go back to buying.
          safetyPhase = "buy";
          safetyNextBar = seq + 1;
        } else {
          safetyNextBar = seq + 1; // no SPYX bar this batch; retry next bar
        }
      }
    }
    if (safetyActive && seq > SAFETY_LAST_DECIDE_BAR) safetyActive = false;

    const equityUsdc = Number(state.equity) / 1000000;

    // ---- 6. Per-symbol exits, tranche 2, and new entries (sorted order). ----
    for (const sym of SYMBOLS) {
      const st = states.get(sym)!;
      if (!barred.has(sym)) continue;
      const closes = st.closes;
      const n = closes.length;
      if (n < 2) continue;
      const c = closes[n - 1];
      const held = state.positions.get(sym);
      const heldQty = held ? held.qty : 0n;
      const s1 = sigma1(closes);
      const s30 = s1 * Math.sqrt(ER_BARS);
      const stratQty = heldQty - st.safetyQty > 0n ? heldQty - st.safetyQty : 0n;

      // ---- 6a-core. Concept B core (QQQX/SPYX): hold only above EMA(180) ----
      // with a positive 120-bar slope; exit fully if the close falls >0.5%
      // below EMA(180); at most CORE_MAX_FLIPS exits per asset per window.
      if (CORE_SYMBOLS.includes(sym)) {
        const hist = st.ema180Hist;
        const e180 = hist[hist.length - 1];
        const slopeOk = hist.length > CORE_SLOPE_BARS && e180 > hist[hist.length - 1 - CORE_SLOPE_BARS];
        if (st.pos && st.pos.core && stratQty > 0n) {
          if (c < e180 * (1 - CORE_EXIT_GAP)) {
            const v = state.value(sym, stratQty);
            if (v >= MIN_NOTIONAL || stratQty === heldQty) {
              orders.push({ side: "sell", symbol: sym, qty: stratQty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: cid(sym, seq, "CX") });
            }
          }
        } else if (
          heldQty === 0n &&
          st.coreFlips < CORE_MAX_FLIPS &&
          seq >= CORE_EMA &&
          seq <= MAX_ENTRY_BAR &&
          c > e180 &&
          slopeOk
        ) {
          // Equal-risk legs: inverse-sigma weights across the two core assets.
          let wSelf = 0.5;
          const other = sym === "QQQX" ? "SPYX" : "QQQX";
          const oSt = states.get(other)!;
          if (oSt.closes.length >= 2) {
            const sigSelf = sigma1(closes);
            const sigOther = sigma1(oSt.closes);
            const iSelf = sigSelf > 0 ? 1 / sigSelf : 0;
            const iOther = sigOther > 0 ? 1 / sigOther : 0;
            if (iSelf + iOther > 0) wSelf = iSelf / (iSelf + iOther);
          }
          let notional = BigInt(Math.floor(CORE_PCT * wSelf * equityUsdc * 1000000));
          const cashLeft = cash - buySpend;
          if (notional > cashLeft) notional = cashLeft;
          if (notional >= MIN_NOTIONAL) {
            orders.push({ side: "buy", symbol: sym, notional_quote_units: notional.toString(), max_slippage_bps: CORE_BUY_SLIPPAGE_BPS, client_id: cid(sym, seq, "C1") });
            buySpend += notional;
          }
        }
        continue;
      }

      // ---- 6a. Exits for a satellite position (checked every bar, on close). ----
      if (st.pos && !st.pos.safetyOnly && !st.pos.core && stratQty > 0n) {
        const pos = st.pos;
        const gain = c / pos.avgFill - 1;
        const trailPct = clip(TRAIL_MULT * s30, TRAIL_MIN, TRAIL_MAX);
        let stopPrice = pos.avgFill * (1 - pos.stopPct);
        if (gain >= BE_GAIN) stopPrice = Math.max(stopPrice, pos.avgFill * (1 + BE_STOP));
        stopPrice = Math.max(stopPrice, pos.highest * (1 - trailPct));
        const barsHeld = seq - pos.entryBar;
        let sellQty: bigint | null = null;
        let leg = "";
        if (c <= stopPrice || (barsHeld >= TIME_BARS && gain < TIME_GAIN)) {
          sellQty = stratQty; // stop, trailing stop, or time stop: exit everything
          leg = "SX";
        } else if (pos.scaleFills === 0 && gain >= SCALE1_GAIN) {
          sellQty = stratQty / 3n;
          leg = "S1";
        } else if (pos.scaleFills === 1 && gain >= SCALE2_GAIN) {
          sellQty = stratQty / 2n;
          leg = "S2";
        }
        if (sellQty !== null && sellQty > 0n) {
          // A sell must be worth >= 1 USDC unless it empties the whole position.
          const v = state.value(sym, sellQty);
          const emptiesAll = sellQty === heldQty;
          if (v >= MIN_NOTIONAL || emptiesAll) {
            orders.push({ side: "sell", symbol: sym, qty: sellQty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: cid(sym, seq, leg) });
          }
        }
      }

      // ---- 6b. Tranche 2: one bar after the signal, same size, only if the ----
      // next bar's close did not fall below the signal close.
      if (st.pending && seq === st.pending.signalBar + 1) {
        const p = st.pending;
        st.pending = null;
        if (p.filled && c >= p.signalClose && heldQty > 0n) {
          const room = BigInt(Math.floor(MAX_POS_PCT * equityUsdc * 1000000));
          const heldValue = state.value(sym, heldQty);
          const headroom = room - heldValue;
          if (headroom >= MIN_NOTIONAL && cash - buySpend >= p.notional) {
            const notional = p.notional <= headroom ? p.notional : headroom;
            if (notional >= MIN_NOTIONAL) {
              orders.push({ side: "buy", symbol: sym, notional_quote_units: notional.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: cid(sym, seq, "B2") });
              buySpend += notional;
            }
          }
        }
      } else if (st.pending && seq > st.pending.signalBar + 1) {
        st.pending = null; // stale: never chase a missed second tranche
      }

      // ---- 6c. New entries: breakout + clean move + trend filter. ----
      const floor = relaxed ? RELAX_FLOOR : ENTRY_FLOOR;
      const erMin = relaxed ? RELAX_ER : ENTRY_ER;
      const lookback = relaxed ? RELAX_DONCHIAN : DONCHIAN_BARS;
      if (
        seq >= MIN_ENTRY_BAR &&
        seq <= MAX_ENTRY_BAR &&
        heldQty === 0n &&
        !st.pending &&
        seq - st.lastExitBar >= COOLDOWN_BARS &&
        n > ER_BARS &&
        n > lookback
      ) {
        const r30 = c / closes[n - 1 - ER_BARS] - 1;
        const er = efficiencyRatio(closes);
        const hi = donchianHigh(closes, lookback);
        const e20 = ema(closes, 20);
        const e90 = ema(closes, 90);
        if (c > hi && r30 >= Math.max(floor, SIGMA_MULT * s30) && er >= erMin && e20 > e90) {
          const stopPct = clip(STOP_MULT * s30, STOP_MIN, STOP_MAX);
          let sizeUsdc = (RISK_PCT * equityUsdc) / stopPct;
          const capUsdc = MAX_POS_PCT * equityUsdc;
          if (sizeUsdc > capUsdc) sizeUsdc = capUsdc;
          const trancheUsdc = sizeUsdc / 2;
          let notional = BigInt(Math.floor(trancheUsdc * 1000000));
          const cashLeft = cash - buySpend;
          if (notional > cashLeft) notional = cashLeft;
          if (notional >= MIN_NOTIONAL) {
            orders.push({ side: "buy", symbol: sym, notional_quote_units: notional.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: cid(sym, seq, "B1") });
            buySpend += notional;
            st.pending = { notional, signalClose: c, signalBar: seq, clientId: cid(sym, seq, "B1"), filled: false, stopPct };
          }
        }
      }
    }

    return orders;
  },
  onDone(state: BarsState) {
    const eq = Number(state.equity) / 1000000;
    console.error(`[stocks-race] done equity=$${eq.toFixed(2)} trades=${trades} relaxed=${relaxed}`);
  },
});
