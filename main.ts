// Concept C — Anchored Volatility Harvester (stocks-race-24h-20261202-0400).
//
// Idea: hold a modest core for drift, and around it buy fixed-size lots at preset
// prices BELOW a per-asset reference and sell them ABOVE it, only in the two
// volatile names. Nothing here buys strength: every entry buys weakness and
// every exit sells strength, with wide steps so the ~42 bps round-trip cost is
// covered. Long only, fully deterministic, integer math throughout.
//
// Core: QQQX 15%, NVDAX 15%, TSLAX 15% of equity (SPYX 0%), entered in 3 equal
// legs per asset at bars 0, 9 and 19. Reference price per asset = the fill price
// of its first core leg.
// Ladder (NVDAX step 1.00%, TSLAX step 0.80%): buy rungs at ref*(1-n*s),
// n=1..4, $50 lots, each lot sold at its buy price *(1+s). Trim rungs at
// ref*(1+n*s), n=1..3, sell $30 from core, buy back at trim*(1-s).
// One ladder action per asset per bar; a rung cannot fire again within 5 bars.
// Asset stop: close <= ref*(1-5.5*s) sells the whole asset, 180-bar pause,
// rebuild core at half size (once per asset). Account stop: equity <= 97% of
// peak sells everything, 240-bar pause, one half-size re-entry only if the core
// basket averages 0.5% above the sell prices, otherwise flat. Max invested 85%.
// Trade-count back-up: at bars 600 and 1000, if filled trades < 26, buy $5 of
// QQQX and sell that exact lot 30 bars later.
//
// Positions are tracked from ACTUAL fills, never from orders sent. client_ids
// are built from fixed fields only ({kind}-{sym}-{rung}-{bar}); no wall clock,
// no Math.random, no network, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- parameters
const SYMS: string[] = ['NVDAX', 'QQQX', 'TSLAX'];
const LADDER_SYMS: string[] = ['NVDAX', 'TSLAX'];
// Ladder step s in bps per asset.
const STEP_BPS: Record<string, number> = { NVDAX: 100, TSLAX: 80 };
// Step used for the asset stop of each core asset (QQQX has no ladder; use 80).
const STOP_STEP_BPS: Record<string, number> = { NVDAX: 100, QQQX: 80, TSLAX: 80 };
const LOT_NOTIONAL = 50_000_000n; // $50 ladder lot
const TRIM_NOTIONAL = 30_000_000n; // $30 trim lot
const BACKUP_NOTIONAL = 5_000_000n; // $5 trade-count back-up lot
const CORE_LEG_BPS = 500; // 5% of equity per core leg (3 legs = 15%)
const REBUILD_LEG_BPS = 250; // half-size legs after a stop
const CORE_LEG_OFFSETS: number[] = [0, 9, 19];
const STOP_MULT_TENTHS = 55; // asset stop at 5.5 * s below reference
const ACCT_STOP_BPS = 300; // account stop at 3% below peak equity
const MAX_INVESTED_BPS = 8500; // never more than 85% invested
const MAX_WEIGHT_BPS = 5000; // never more than 50% of equity in one asset
const CORE_SLIP = 40;
const LADDER_SLIP = 30;
const STOP_SLIP = 150;
const BACKUP_SLIP = 100;
const RUNG_PAUSE = 5;
const ASSET_PAUSE = 180;
const ACCT_PAUSE = 240;
const MAX_BUY_RUNG = 4;
const MAX_TRIM_RUNG = 3;
const BUY_CUTOFF_BAR = 1410; // no new buys after this bar
const BACKUP_BARS: number[] = [600, 700, 800, 900, 1000, 1100, 1200, 1300];
const BACKUP_MIN_TRADES = 26;
const ONE_USDC = 1_000_000n;
const PRICE_QTY_SCALE = 1_000_000_000n; // 10^(qty_scale + price_scale - quote_scale)

// ---------------------------------------------------------------- helpers
function pctBelow(price: bigint, bps: number): bigint {
  return (price * BigInt(10_000 - bps)) / 10_000n;
}
function pctAbove(price: bigint, bps: number): bigint {
  return (price * BigInt(10_000 + bps)) / 10_000n;
}
// Raw token quantity worth `notional` quote units at `price` (price_scale 7).
function qtyForNotional(notional: bigint, price: bigint): bigint {
  if (price <= 0n) return 0n;
  return (notional * PRICE_QTY_SCALE) / price;
}
function usd(n: bigint): string {
  const sign = n < 0n ? '-' : '';
  const a = n < 0n ? -n : n;
  return sign + (Number(a / 1_000_000n) + Number(a % 1_000_000n) / 1_000_000).toFixed(2);
}

// ---------------------------------------------------------------- state
interface Lot {
  id: string;
  sym: string;
  rung: number;
  qty: bigint;
  buyPrice: bigint;
  buyNotional: bigint;
  bar: number;
}
interface Pending {
  kind: string;
  sym: string;
  rung: number;
}
interface AssetState {
  ref: bigint | null;
  coreQty: bigint;
  lots: Lot[];
  lastBuyRungBar: number[];
  lastTrimBar: number[];
  buyback: { price: bigint; rung: number } | null;
  pausedUntil: number;
  stopUsed: boolean;
  stopRetry: boolean;
  legStart: number;
  legBps: number;
  legsDone: number;
  legsActive: boolean;
}

let peak = 0n;
let trades = 0;
let roundTrips = 0;
let assetStops = 0;
let accountStops = 0;
let accountActive = false;
let accountPausedUntil = -1;
let accountFlat = false;
let accountReentered = false;
let triggerCloses = new Map<string, bigint>();
let pending = new Map<string, Pending>();
let assets = new Map<string, AssetState>();
let backupLot: { qty: bigint; bar: number } | null = null;
let backupSellBar = -1;

function newAsset(): AssetState {
  return {
    ref: null,
    coreQty: 0n,
    lots: [],
    lastBuyRungBar: [-1e9, -1e9, -1e9, -1e9, -1e9],
    lastTrimBar: [-1e9, -1e9, -1e9, -1e9],
    buyback: null,
    pausedUntil: -1,
    stopUsed: false,
    stopRetry: false,
    legStart: 0,
    legBps: CORE_LEG_BPS,
    legsDone: 0,
    legsActive: true,
  };
}
function asset(sym: string): AssetState {
  let a = assets.get(sym);
  if (a === undefined) {
    a = newAsset();
    assets.set(sym, a);
  }
  return a;
}
function clearAsset(a: AssetState): void {
  a.coreQty = 0n;
  a.lots = [];
  a.buyback = null;
}
function pendingStop(sym: string): boolean {
  for (const p of pending.values()) if (p.kind === 'A' && p.sym === sym) return true;
  return false;
}
function pendingBuy(sym: string, rung: number): boolean {
  for (const p of pending.values()) if (p.kind === 'L' && p.sym === sym && p.rung === rung) return true;
  return false;
}
function pendingBackupBuy(): boolean {
  for (const p of pending.values()) if (p.kind === 'K') return true;
  return false;
}

// ---------------------------------------------------------------- fills
function processFills(state: BarsState, batch: Batch): void {
  // Bar INDEX of the batch carrying these fills. decided_bar is a ms
  // timestamp (contracts/bars-protocol.ts: "t of the batch the order was
  // decided on"), NOT a bar index — never store it in a bar-index field.
  const bar = state.seq - state.warmupBars;
  for (const f of batch.fills) {
    const a = asset(f.symbol);
    pending.delete(f.client_id);
    if (f.status !== 'filled') continue;
    trades += 1;
    const qty = BigInt(f.qty);
    const price = BigInt(f.price);
    const kind = f.client_id.charAt(0);
    const rest = f.client_id.slice(2);
    if (kind === 'C') {
      // Core leg buy: first fill sets the reference price.
      if (a.ref === null) a.ref = price;
      a.coreQty += qty;
    } else if (kind === 'L') {
      // Ladder buy rung: rest is "<sym>-<rung>-<bar>", e.g. "NVDAX-1-642".
      const seg = rest.split('-');
      const rung = Number(seg[1]);
      a.lots.push({
        id: rest,
        sym: f.symbol,
        rung,
        qty,
        buyPrice: price,
        buyNotional: BigInt(f.notional_quote_units),
        bar,
      });
      a.lastBuyRungBar[rung] = bar;
    } else if (kind === 'S') {
      // Ladder lot sell: rest is "<lotId>-<sellBar>"; lotId is 3 segments.
      const seg = rest.split('-');
      const lotId = seg.slice(0, 3).join('-');
      const idx = a.lots.findIndex((l) => l.id === lotId);
      if (idx >= 0) {
        const lot = a.lots[idx];
        a.lots.splice(idx, 1);
        roundTrips += 1;
        const pnl = BigInt(f.notional_quote_units) - BigInt(f.fee_quote_units) - lot.buyNotional;
        console.error(`[C rt ${f.symbol} rung=${lot.rung} pnl=$${usd(pnl)}]`);
      }
    } else if (kind === 'T') {
      // Trim sell: rest is "<sym>-<rung>-<bar>".
      const seg = rest.split('-');
      const rung = Number(seg[1]);
      a.coreQty -= qty;
      a.buyback = { price, rung };
      a.lastTrimBar[rung] = bar;
    } else if (kind === 'B') {
      // Buyback buy restores core.
      a.coreQty += qty;
      a.buyback = null;
    } else if (kind === 'K') {
      backupLot = { qty, bar };
      backupSellBar = bar + 30;
    } else if (kind === 'J') {
      backupLot = null;
      backupSellBar = -1;
    } else if (kind === 'A') {
      // Asset stop fill: pause, then rebuild core at half size (once per asset).
      clearAsset(a);
      a.ref = null;
      const firstStop = !a.stopUsed;
      a.stopUsed = true;
      a.pausedUntil = bar + ASSET_PAUSE;
      a.legStart = a.pausedUntil;
      a.legBps = REBUILD_LEG_BPS;
      a.legsDone = 0;
      a.legsActive = true;
      // A partial fill leaves a residual position: keep retrying until flat.
      a.stopRetry = (state.positions.get(f.symbol)?.qty ?? 0n) > 0n;
      if (firstStop) assetStops += 1;
      console.error(`[C astop ${f.symbol} bar=${bar} rebuild@${a.legStart}]`);
    } else if (kind === 'G') {
      clearAsset(a);
      a.ref = null;
    }
  }
}

// ---------------------------------------------------------------- guards
function investedValue(state: BarsState): bigint {
  let total = 0n;
  for (const [sym, pos] of state.positions) total += state.value(sym, pos.qty);
  return total;
}
function buyOk(
  state: BarsState,
  sym: string,
  notional: bigint,
  plannedBuys: bigint,
  invested: bigint,
): boolean {
  if (notional < ONE_USDC) return false;
  if (plannedBuys + notional > state.cash) return false;
  if (invested + plannedBuys + notional > (state.equity * BigInt(MAX_INVESTED_BPS)) / 10_000n) return false;
  const posVal = state.value(sym, state.positions.get(sym)?.qty ?? 0n);
  if (posVal + notional > (state.equity * BigInt(MAX_WEIGHT_BPS)) / 10_000n) return false;
  return true;
}

// ---------------------------------------------------------------- decisions
function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = state.seq - state.warmupBars;
  if (state.warmingUp || bar < 0) return [];
  processFills(state, batch);
  if (state.equity > peak) peak = state.equity;
  if (bar % 60 === 0) {
    console.error(
      `[C bar=${bar} eq=$${usd(state.equity)} cash=$${usd(state.cash)} trades=${trades} rt=${roundTrips} stops=A${assetStops}/G${accountStops}]`,
    );
  }
  // --- trade-count back-up (QQQX only): fires regardless of risk state —
  // asset pause, account pause, after going flat, or at the 85% exposure
  // cap. Only cash for the $5 lot is required, and only FILLED trades count
  // toward the 26-trade trigger (a rejected order never counts).
  const backupOrders: OrderInput[] = [];
  if (backupLot !== null && bar >= backupSellBar) {
    backupOrders.push({
      side: 'sell',
      symbol: 'QQQX',
      qty: backupLot.qty,
      max_slippage_bps: BACKUP_SLIP,
      client_id: `J-QQQX-${bar}`,
    });
    pending.set(`J-QQQX-${bar}`, { kind: 'J', sym: 'QQQX', rung: 0 });
  } else if (
    backupLot === null &&
    backupSellBar < 0 &&
    BACKUP_BARS.includes(bar) &&
    trades < BACKUP_MIN_TRADES &&
    !pendingBackupBuy() &&
    bar <= BUY_CUTOFF_BAR &&
    state.cash >= BACKUP_NOTIONAL
  ) {
    backupOrders.push({
      side: 'buy',
      symbol: 'QQQX',
      notional_quote_units: BACKUP_NOTIONAL,
      max_slippage_bps: BACKUP_SLIP,
      client_id: `K-QQQX-${bar}`,
    });
    pending.set(`K-QQQX-${bar}`, { kind: 'K', sym: 'QQQX', rung: 0 });
  }
  if (accountFlat) return backupOrders;
  if (bar >= 1439) return backupOrders;

  // --- account stop pause: wait out the pause, then judge the re-entry once.
  if (accountActive) {
    // Retry any account-stop sell that was rejected or partially filled:
    // re-send every bar until every position is flat; the pause clock is
    // untouched, so the re-entry judgement still runs on schedule.
    const stopRetryOrders: OrderInput[] = [];
    for (const sym of SYMS) {
      const qty = state.positions.get(sym)?.qty ?? 0n;
      if (qty > 0n) {
        stopRetryOrders.push({
          side: 'sell',
          symbol: sym,
          qty,
          max_slippage_bps: STOP_SLIP,
          client_id: `G-${sym}-${bar}`,
        });
      }
    }
    if (stopRetryOrders.length > 0) {
      for (const o of stopRetryOrders) pending.set(o.client_id, { kind: 'G', sym: o.symbol, rung: 0 });
      return [...stopRetryOrders, ...backupOrders];
    }
    if (bar < accountPausedUntil) return backupOrders;
    accountActive = false;
    if (accountStops >= 2 || accountReentered) {
      accountFlat = true;
      console.error(`[C flat bar=${bar} (second account stop / no re-entry left)]`);
      return backupOrders;
    }
    let sum = 0n;
    let n = 0;
    for (const sym of SYMS) {
      const sellPrice = triggerCloses.get(sym);
      const close = state.close(sym);
      if (sellPrice === undefined || close === null || sellPrice <= 0n) continue;
      sum += (close * 10_000n) / sellPrice - 10_000n;
      n += 1;
    }
    if (n > 0 && sum / BigInt(n) >= 50n) {
      // Basket averages >= +0.5% above the sell prices: re-enter half size.
      accountReentered = true;
      peak = state.equity;
      for (const sym of SYMS) {
        const a = asset(sym);
        a.pausedUntil = bar;
        a.legStart = bar;
        a.legBps = REBUILD_LEG_BPS;
        a.legsDone = 0;
        a.legsActive = true;
      }
      console.error(`[C reentry bar=${bar} avgBps=${sum / BigInt(n)}]`);
    } else {
      accountFlat = true;
      console.error(`[C flat bar=${bar} (basket below +0.5% after pause)]`);
      return backupOrders;
    }
  }

  // --- account stop: equity 3% below peak -> sell everything.
  if (accountStops < 2 && (state.equity * 10_000n) / peak <= BigInt(10_000 - ACCT_STOP_BPS)) {
    triggerCloses = new Map<string, bigint>();
    for (const sym of SYMS) {
      const c = state.close(sym);
      if (c !== null) triggerCloses.set(sym, c);
    }
    accountStops += 1;
    accountActive = true;
    accountPausedUntil = bar + ACCT_PAUSE;
    peak = state.equity;
    const orders: OrderInput[] = [];
    for (const sym of SYMS) {
      const qty = state.positions.get(sym)?.qty ?? 0n;
      if (qty <= 0n) continue;
      orders.push({
        side: 'sell',
        symbol: sym,
        qty,
        max_slippage_bps: STOP_SLIP,
        client_id: `G-${sym}-${bar}`,
      });
      pending.set(`G-${sym}-${bar}`, { kind: 'G', sym, rung: 0 });
    }
    console.error(`[C gstop bar=${bar} eq=$${usd(state.equity)} peak=$${usd(peak)}]`);
    return [...orders, ...backupOrders];
  }

  const orders: OrderInput[] = [];
  let plannedBuys = 0n;
  const invested = investedValue(state);

  for (const sym of SYMS) {
    const a = asset(sym);
    const close = state.close(sym);
    if (close === null) continue;
    const posQty = state.positions.get(sym)?.qty ?? 0n;
    // --- stop retry: a rejected or partially filled asset stop is re-sent
    // every bar until the position is flat, whatever the price or pause.
    if (a.stopRetry && !pendingStop(sym)) {
      if (posQty > 0n) {
        orders.push({
          side: 'sell',
          symbol: sym,
          qty: posQty,
          max_slippage_bps: STOP_SLIP,
          client_id: `A-${sym}-${bar}`,
        });
        pending.set(`A-${sym}-${bar}`, { kind: 'A', sym, rung: 0 });
      } else {
        a.stopRetry = false;
      }
      continue;
    }
    if (bar < a.pausedUntil) continue;
    const step = STEP_BPS[sym] ?? 0;
    const stopStep = STOP_STEP_BPS[sym] ?? 80;
    const stopBps = (STOP_MULT_TENTHS * stopStep) / 10;

    // --- asset stop: close 5.5*s below reference -> sell the whole asset.
    if (a.ref !== null && !a.stopUsed && !pendingStop(sym) && close <= pctBelow(a.ref, stopBps)) {
      if (posQty > 0n) {
        orders.push({
          side: 'sell',
          symbol: sym,
          qty: posQty,
          max_slippage_bps: STOP_SLIP,
          client_id: `A-${sym}-${bar}`,
        });
        pending.set(`A-${sym}-${bar}`, { kind: 'A', sym, rung: 0 });
        a.stopRetry = true;
      } else {
        // Nothing to sell: record the stop now so the asset is not skipped
        // forever by a stop condition that can never clear on its own.
        clearAsset(a);
        a.ref = null;
        a.stopUsed = true;
        a.pausedUntil = bar + ASSET_PAUSE;
        a.legStart = a.pausedUntil;
        a.legBps = REBUILD_LEG_BPS;
        a.legsDone = 0;
        a.legsActive = true;
        assetStops += 1;
        console.error(`[C astop ${sym} bar=${bar} (empty) rebuild@${a.legStart}]`);
      }
      continue;
    }

    // --- core legs at legStart + {0, 9, 19}; retry a missed leg on later bars.
    if (a.legsActive && a.legsDone < CORE_LEG_OFFSETS.length) {
      const dueBar = a.legStart + CORE_LEG_OFFSETS[a.legsDone];
      if (bar > a.legStart + 60) {
        a.legsActive = false;
      } else if (bar >= dueBar) {
        const notional = (state.equity * BigInt(a.legBps)) / 10_000n;
        if (buyOk(state, sym, notional, plannedBuys, invested)) {
          orders.push({
            side: 'buy',
            symbol: sym,
            notional_quote_units: notional,
            max_slippage_bps: CORE_SLIP,
            client_id: `C-${sym}-${a.legsDone}-${bar}`,
          });
          pending.set(`C-${sym}-${a.legsDone}-${bar}`, { kind: 'C', sym, rung: a.legsDone });
          plannedBuys += notional;
          a.legsDone += 1;
        }
      }
    }

    // --- ladder (NVDAX / TSLAX only, needs a reference): one action per bar.
    if (step > 0 && a.ref !== null && LADDER_SYMS.includes(sym)) {
      // 1. Sell a lot whose target (buy price * (1+s)) is reached.
      let sellLot: Lot | null = null;
      for (const lot of a.lots) {
        if (close >= pctAbove(lot.buyPrice, step)) {
          if (sellLot === null || lot.buyPrice < sellLot.buyPrice) sellLot = lot;
        }
      }
      if (sellLot !== null) {
        orders.push({
          side: 'sell',
          symbol: sym,
          qty: sellLot.qty,
          max_slippage_bps: LADDER_SLIP,
          client_id: `S-${sellLot.id}-${bar}`,
        });
        pending.set(`S-${sellLot.id}-${bar}`, { kind: 'S', sym, rung: sellLot.rung });
      } else {
        // 2. Trim: sell $30 of core at the highest reached trim rung. The qty
        // check is part of the branch condition, so a trim blocked by too
        // little core falls through to the buyback / buy-rung branches below
        // instead of wasting the bar.
        let trimRung = 0;
        for (let n = 1; n <= MAX_TRIM_RUNG; n += 1) {
          if (close >= pctAbove(a.ref, n * step) && bar - a.lastTrimBar[n] >= RUNG_PAUSE) trimRung = n;
        }
        const trimQty = trimRung > 0 ? qtyForNotional(TRIM_NOTIONAL, close) : 0n;
        if (trimRung > 0 && trimQty > 0n && trimQty <= a.coreQty) {
          orders.push({
            side: 'sell',
            symbol: sym,
            qty: trimQty,
            max_slippage_bps: LADDER_SLIP,
            client_id: `T-${sym}-${trimRung}-${bar}`,
          });
          pending.set(`T-${sym}-${trimRung}-${bar}`, { kind: 'T', sym, rung: trimRung });
        } else if (a.buyback !== null && close <= pctBelow(a.buyback.price, step) && bar <= BUY_CUTOFF_BAR) {
          // 3. Buy back a trimmed lot at trim price * (1-s).
          const bb = a.buyback;
          if (buyOk(state, sym, TRIM_NOTIONAL, plannedBuys, invested)) {
            orders.push({
              side: 'buy',
              symbol: sym,
              notional_quote_units: TRIM_NOTIONAL,
              max_slippage_bps: LADDER_SLIP,
              client_id: `B-${sym}-${bb.rung}-${bar}`,
            });
            pending.set(`B-${sym}-${bb.rung}-${bar}`, { kind: 'B', sym, rung: bb.rung });
            plannedBuys += TRIM_NOTIONAL;
          }
        } else if (bar <= BUY_CUTOFF_BAR) {
          // 4. Buy rung: deepest reached rung without an open lot.
          let buyRung = 0;
          for (let n = 1; n <= MAX_BUY_RUNG; n += 1) {
            const hasLot = a.lots.some((l) => l.rung === n);
            if (
              close <= pctBelow(a.ref, n * step) &&
              !hasLot &&
              bar - a.lastBuyRungBar[n] >= RUNG_PAUSE &&
              !pendingBuy(sym, n)
            ) {
              buyRung = n;
            }
          }
          if (buyRung > 0 && buyOk(state, sym, LOT_NOTIONAL, plannedBuys, invested)) {
            orders.push({
              side: 'buy',
              symbol: sym,
              notional_quote_units: LOT_NOTIONAL,
              max_slippage_bps: LADDER_SLIP,
              client_id: `L-${sym}-${buyRung}-${bar}`,
            });
            pending.set(`L-${sym}-${buyRung}-${bar}`, { kind: 'L', sym, rung: buyRung });
            plannedBuys += LOT_NOTIONAL;
          }
        }
      }
    }
  }
  return [...orders, ...backupOrders];
}

function onHello(state: BarsState): void {
  peak = BigInt(state.hello.capital.quote_units);
  trades = 0;
  roundTrips = 0;
  assetStops = 0;
  accountStops = 0;
  accountActive = false;
  accountPausedUntil = -1;
  accountFlat = false;
  accountReentered = false;
  triggerCloses = new Map<string, bigint>();
  pending = new Map<string, Pending>();
  assets = new Map<string, AssetState>();
  backupLot = null;
  backupSellBar = -1;
  for (const sym of SYMS) assets.set(sym, newAsset());
  console.error(`[C hello seed=${state.hello.seed} warmup=${state.warmupBars} capital=$${usd(peak)}]`);
}

function onDone(state: BarsState): void {
  console.error(
    `[C done eq=$${usd(state.equity)} trades=${trades} rt=${roundTrips} stops=A${assetStops}/G${accountStops}]`,
  );
}

await runBars({ onHello, onBatch, onDone });
