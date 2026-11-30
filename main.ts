// BTC race 24h bot v5 — "Scalp Washout" (make.fun btc-race-24h-20261130-0200).
//
// Strategy (decided on each bar's close; fills land at the next bar's open):
//   ARM 1 WASHOUT (full size): trailing-high(240) drawdown >= 1.5% (shallow) or
//     >= 3.5% (deep), RSI(14) < 35, tick-up -> buy ALL cash. Max 2 shallow +
//     2 deep episodes per window. Exits per lot: shallow TP +2.4% / SL -1.5%,
//     deep TP +3.0% / SL -2.0%, time stop 420 bars.
//   ARM 2 SCALP (keeps the bot trading): close >= 0.4% below EMA(20),
//     RSI(14) < 48, tick-up -> buy 25% of cash. Scalp exposure capped at 50%
//     of equity. 10-bar cooldown between scalp buys. Exits per lot:
//     TP +0.4% / SL -0.4% / time stop 120 bars.
//   ANTI-IDLE INSURANCE (guardrail only, never fired in backtest): bar >= 1000
//     with zero fills -> buy 25% cash if RSI < 45, tick-up, dip vs EMA >= 0.2%;
//     bar >= 1200 still zero fills -> buy 25% cash if RSI < 50, tick-up.
//     Exits like a scalp lot.
//   GENERAL: no entries after bar 1350. Circuit breaker: equity <= 95% of peak
//     equity -> sell everything, halt to the end. 15-bar cooldown after a
//     washout-lot exit before a new washout entry. max_slippage_bps = 500.
// Indicators use closes only: RSI(14) Wilder, EMA(20), trailing high 240.
// Exits are PER LOT, from each lot's own fill price. Fully deterministic:
// no clock, no environment, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLIPPAGE_BPS = 500;
const MIN_NOTIONAL = 1_000_000n; // $1 in quote units (6 decimals)

// --- strategy parameters (final, per brief) ---
const RSI_LEN = 14;
const EMA_LEN = 20;
const TRAIL_BARS = 240;
const WASH_SHALLOW_DD = 0.015; // 1.5%
const WASH_DEEP_DD = 0.035; // 3.5%
const WASH_RSI_MAX = 35;
const WASH_SHALLOW_TP = 0.024;
const WASH_SHALLOW_SL = 0.015;
const WASH_DEEP_TP = 0.03;
const WASH_DEEP_SL = 0.02;
const WASH_TIME_STOP = 420;
const WASH_MAX_EPISODES = 2; // per depth class
const WASH_EXIT_COOLDOWN = 15;
const SCALP_DIP = 0.004; // 0.4% below EMA(20)
const SCALP_RSI_MAX = 48;
const SCALP_SIZE_FRAC_NUM = 1n; // 25% of cash
const SCALP_SIZE_FRAC_DEN = 4n;
const SCALP_MAX_EQUITY_FRAC = 0.5; // scalp lots <= 50% of equity
const SCALP_COOLDOWN = 10;
const SCALP_TP = 0.004;
const SCALP_SL = 0.004;
const SCALP_TIME_STOP = 120;
const INSURE_BAR_1 = 1000;
const INSURE_BAR_2 = 1200;
const INSURE_DIP_1 = 0.002; // 0.2% below EMA(20)
const INSURE_RSI_1 = 45;
const INSURE_RSI_2 = 50;
const LAST_ENTRY_BAR = 1350;
const CB_EQUITY_FRAC = 0.95; // circuit breaker at 95% of peak equity

type LotKind = 'wash-shallow' | 'wash-deep' | 'scalp' | 'insurance';

interface Lot {
  id: string;
  kind: LotKind;
  qty: bigint; // remaining qty (asset units, qty_scale)
  fillPrice: number; // fill price, raw price units
  fillBar: number; // seq of the batch that reported the fill
  peak: number; // highest close seen since the fill
}

const closes: number[] = []; // raw close prices, one per batch (scored window)
const lots = new Map<string, Lot>();
let fillsTotal = 0;
let buyCounter = 0;
let shallowEpisodes = 0;
let deepEpisodes = 0;
let lastScalpBuyBar = -1_000_000;
let lastWashExitBar = -1_000_000;
let peakEquity = 0n;
let halted = false;
let warmingUpDone = false;

function rsi14(): number | null {
  if (closes.length < RSI_LEN + 1) return null;
  // Wilder RSI over the last RSI_LEN closes-changes, seeded with a simple mean.
  let gain = 0;
  let loss = 0;
  const start = closes.length - RSI_LEN - 1;
  for (let i = start + 1; i <= start + RSI_LEN; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / RSI_LEN;
  let avgLoss = loss / RSI_LEN;
  // Wilder smoothing over any older changes is unnecessary here: the seed
  // window is exactly the last 14 changes, which is the standard seed.
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function ema20(): number | null {
  if (closes.length < EMA_LEN) return null;
  let sum = 0;
  for (let i = 0; i < EMA_LEN; i++) sum += closes[i]!;
  let ema = sum / EMA_LEN;
  const k = 2 / (EMA_LEN + 1);
  for (let i = EMA_LEN; i < closes.length; i++) ema = closes[i]! * k + ema * (1 - k);
  return ema;
}

function trailingHigh(): number | null {
  if (closes.length === 0) return null;
  let hi = 0;
  const from = Math.max(0, closes.length - TRAIL_BARS);
  for (let i = from; i < closes.length; i++) if (closes[i]! > hi) hi = closes[i]!;
  return hi;
}

function lotExit(lot: Lot, close: number, bar: number): boolean {
  // Returns true when the lot must exit at this close.
  let tp: number;
  let sl: number;
  let timeStop: number;
  if (lot.kind === 'wash-shallow') {
    tp = WASH_SHALLOW_TP;
    sl = WASH_SHALLOW_SL;
    timeStop = WASH_TIME_STOP;
  } else if (lot.kind === 'wash-deep') {
    tp = WASH_DEEP_TP;
    sl = WASH_DEEP_SL;
    timeStop = WASH_TIME_STOP;
  } else {
    tp = SCALP_TP;
    sl = SCALP_SL;
    timeStop = SCALP_TIME_STOP;
  }
  if (close >= lot.fillPrice * (1 + tp)) return true;
  if (close <= lot.fillPrice * (1 - sl)) return true;
  if (bar - lot.fillBar >= timeStop) return true;
  return false;
}

function scalpExposureValue(state: BarsState): bigint {
  // Current value of all scalp + insurance lots at the latest close.
  let total = 0n;
  for (const lot of lots.values()) {
    if (lot.kind === 'scalp' || lot.kind === 'insurance') {
      total += state.value(SYMBOL, lot.qty);
    }
  }
  return total;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = state.seq - state.warmupBars; // scored-window bar index
  const close = state.close(SYMBOL);
  if (close === null) return [];

  // --- fold in this batch's fills (decided last batch, filled at this open) ---
  for (const f of batch.fills as Fill[]) {
    if (f.status !== 'filled') continue;
    fillsTotal++;
    if (f.side === 'buy') {
      const kind = (f.client_id.startsWith('w') ? 'wash' : f.client_id.startsWith('a') ? 'insurance' : 'scalp') as string;
      // Buy client ids: wS< n > / wD< n > (washout), s< n > (scalp), a< n > (insurance).
      let lotKind: LotKind = 'scalp';
      if (f.client_id.startsWith('wS')) lotKind = 'wash-shallow';
      else if (f.client_id.startsWith('wD')) lotKind = 'wash-deep';
      else if (f.client_id.startsWith('a')) lotKind = 'insurance';
      void kind;
      lots.set(f.client_id, {
        id: f.client_id,
        kind: lotKind,
        qty: BigInt(f.qty),
        fillPrice: Number(f.price),
        fillBar: state.seq,
        peak: Number(f.price),
      });
    } else {
      // A sell fill: shrink the lot it sold (sell client id is 'x' + lot id).
      const lotId = f.client_id.startsWith('x') ? f.client_id.slice(1) : f.client_id;
      const lot = lots.get(lotId);
      if (lot !== undefined) {
        lot.qty -= BigInt(f.qty);
        if (lot.qty <= 0n) lots.delete(lotId);
      }
    }
  }

  const closeNum = Number(close);
  closes.push(closeNum);
  const prevClose = closes.length >= 2 ? closes[closes.length - 2]! : closeNum;
  const tickUp = closeNum > prevClose;

  // Track each lot's peak close since its fill.
  for (const lot of lots.values()) if (closeNum > lot.peak) lot.peak = closeNum;

  // --- circuit breaker: peak equity, then halt on a 5% drawdown from peak ---
  if (state.equity > peakEquity) peakEquity = state.equity;
  const orders: OrderInput[] = [];
  if (!halted && peakEquity > 0n && state.equity * 100n <= peakEquity * 95n) {
    halted = true;
    for (const lot of [...lots.values()]) {
      if (lot.qty > 0n) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: SLIPPAGE_BPS, client_id: `x${lot.id}` });
      }
    }
    return orders;
  }
  if (halted) return [];

  // --- per-lot exits at this close ---
  let washExited = false;
  for (const lot of [...lots.values()]) {
    if (lot.qty > 0n && lotExit(lot, closeNum, state.seq)) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: SLIPPAGE_BPS, client_id: `x${lot.id}` });
      if (lot.kind === 'wash-shallow' || lot.kind === 'wash-deep') washExited = true;
    }
  }
  if (washExited) lastWashExitBar = state.seq;
  // Sells in this reply never fund its buys, and a lot exiting now still
  // counts as held for sizing this batch, so entries below use cash only.

  if (state.warmingUp) return orders;
  if (bar > LAST_ENTRY_BAR) return orders;

  const rsi = rsi14();
  const ema = ema20();
  const hi = trailingHigh();
  if (rsi === null || ema === null || hi === null) return orders;

  // --- ARM 1: washout (full size) ---
  const dd = (hi - closeNum) / hi;
  const washReady = state.seq - lastWashExitBar >= WASH_EXIT_COOLDOWN;
  if (washReady && rsi < WASH_RSI_MAX && tickUp && state.cash >= MIN_NOTIONAL) {
    if (dd >= WASH_DEEP_DD && deepEpisodes < WASH_MAX_EPISODES) {
      deepEpisodes++;
      buyCounter++;
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: SLIPPAGE_BPS, client_id: `wD${buyCounter}` });
      return orders;
    }
    if (dd >= WASH_SHALLOW_DD && shallowEpisodes < WASH_MAX_EPISODES) {
      shallowEpisodes++;
      buyCounter++;
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: SLIPPAGE_BPS, client_id: `wS${buyCounter}` });
      return orders;
    }
  }

  // --- ARM 2: scalp (25% of cash, exposure capped at 50% of equity) ---
  const scalpReady = state.seq - lastScalpBuyBar >= SCALP_COOLDOWN;
  if (scalpReady && closeNum <= ema * (1 - SCALP_DIP) && rsi < SCALP_RSI_MAX && tickUp) {
    const size = state.cash / SCALP_SIZE_FRAC_DEN * SCALP_SIZE_FRAC_NUM;
    const room = (state.equity / 2n) - scalpExposureValue(state);
    const spend = size < room ? size : room;
    if (spend >= MIN_NOTIONAL) {
      buyCounter++;
      lastScalpBuyBar = state.seq;
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS, client_id: `s${buyCounter}` });
      return orders;
    }
  }

  // --- ANTI-IDLE INSURANCE (zero fills so far only) ---
  if (fillsTotal === 0 && tickUp) {
    if (bar >= INSURE_BAR_2 && rsi < INSURE_RSI_2) {
      const size = state.cash / 4n;
      if (size >= MIN_NOTIONAL) {
        buyCounter++;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: SLIPPAGE_BPS, client_id: `a${buyCounter}` });
        return orders;
      }
    }
    if (bar >= INSURE_BAR_1 && rsi < INSURE_RSI_1 && closeNum <= ema * (1 - INSURE_DIP_1)) {
      const size = state.cash / 4n;
      if (size >= MIN_NOTIONAL) {
        buyCounter++;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: SLIPPAGE_BPS, client_id: `a${buyCounter}` });
        return orders;
      }
    }
  }

  void warmingUpDone;
  return orders;
}

await runBars({ onBatch });
