// Tide Rider — a core-and-satellite bot for the 24h tokenized stock race
// (NVDAX, QQQX, SPYX, TSLAX against USDC, 1-minute bars).
//
// Why this shape. The race bar needs at least 20 filled trades with max
// drawdown at most 25%, a full-size round trip pays about 42 bps in fees,
// slippage and impact, and only a bot that made money on the dev window
// races at all. On the prior stocks race's dev board the durable winners
// were dip accumulators in slices beside a held core (28 trades, +$21.10;
// core-satellite 20 trades, +$16.80), while churn-heavy house bots lost
// $35-55 to fees and the 187-trade dev leader was fitted to that window.
// A first design with per-lot trailing exits and a trend leg lost money
// in backtest (-$6.65 on that window): the leg bought late strength and
// trailed out at cost, and per-lot stops fired into dips that average-cost
// banking rode through. So the jobs are split two ways, with guards:
//
//   Core (earns the drift): 21% of equity in each stock from the first
//   tradable bar, held behind a per-stock 180 bps trailing stop from the
//   peak close. A broken leg exits to cash; it may re-enter once, at
//   half size, only after a 240-bar cooldown and a reclaim of the 60-bar
//   EMA with the 240-bar return back above -150 bps, so a gap-and-
//   recover day is not watched from the sidelines while a slow bleed
//   is not re-bought. The 21% weight leaves $160 of the $1,000 start
//   as working cash: one $110 satellite slice plus the probe reserve.
//
//   Satellites (print the trades, harvest the dips): $110 slices bought
//   when a stock sits more than 55 bps below its 240-bar high with the
//   30-bar return positive and the 240-bar return above -100 bps (a dip,
//   not a freefall). One slice is banked at +110 bps over average cost;
//   at -130 bps the satellites are stopped down to core size. Average
//   cost is tracked from the harness's own fills, so entries compare
//   the latest close with what the position actually cost, and averaging
//   into a dip improves the bank price instead of stopping out.
//
// Guards. A regime gate pauses ordinary slices while the 240-bar return
// is under -120 bps (only a half-size deep slice, 110 bps under the
// 60-bar EMA, may still buy), so the bot stops averaging into leg two
// of a selloff. Satellite buys must leave a $40 cash reserve untouched,
// so a held slice can never starve the trade-count probes. There is
// deliberately no equity-wide halt: in backtest a flatten-and-stop
// guard locked in gap losses and blocked the dip buys that recovered
// them, while the per-stock trailing stops and the regime gate already
// bound the bleed. Pace probes insure the trade
// bar: while filled trades trail a 26-trade pace for the window, a $35
// probe cycles on the calmer of SPYX/QQQX, out at +-30 bps or after 75
// bars, so 20 trades print even in a flat window.
//
// Every decision is exact integer arithmetic on closes and fill prices:
// no floats, no clock, no randomness, no network, no files. The only
// inputs are the hello and batch messages (hello, batch, orders, bar)
// the harness sends, so two runs on the same bars produce the same
// orders byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

/** Core weight per stock, bps of equity (21% x 4 = 84% invested). */
const CORE_BPS = 2100n;
/** Core trailing stop: sell under 98.2% of the peak close (-180 bps). */
const CORE_TRAIL_BPS = 9820n;
/** Bars a stock's satellites cool down after its core stops out. */
const CORE_COOLDOWN = 240;
/** Core re-entry: half size, EMA60 reclaim +20 bps, r240 above -150. */
const REENTRY_BPS = 1050n;
const REENTRY_EMA_BPS = 10020n;
const REENTRY_R240_BPS = 9850n;
const REENTRY_LAST_BAR = 1200;

/** Dip trigger: close under 99.45% of the 240-bar high (-55 bps). */
const DIP_BPS = 9945n;
/** Freefall guard: 240-bar return above -100 bps for ordinary slices. */
const GUARD_BPS = 9900n;
/** Regime gate: ordinary slices need the 240-bar return above -120 bps. */
const REGIME_BPS = 9880n;
/** Deep slice (regime exception): close at or under 98.9% of EMA60. */
const DEEP_BPS = 9890n;
/** Satellite take-profit: bank one slice at +110 bps over average cost. */
const TP_BPS = 10110n;
/** Satellite stop: sell down to core size at -130 bps under cost. */
const SL_BPS = 9870n;
/** Slice size ($110), deep slice ($55), probe reserve ($40). */
const SLICE_NOTIONAL = 110_000_000n;
const DEEP_NOTIONAL = 55_000_000n;
const RESERVE = 40_000_000n;
/** Most satellite slices per stock; bars between slice buys. */
const MAX_SLICES = 5;
const SAT_GAP = 30;
/** Washout lookback for the dip high and the guards. */
const LOOKBACK = 240;
/** Short momentum lookback: must be positive to buy a dip. */
const SHORT_BARS = 30;
/** No satellite buys after this bar index. */
const SAT_LAST_BAR = 1340;

/** Pace probes: $35, +-30 bps exits, 75-bar TTL, 26-trade pace target. */
const PROBE_NOTIONAL = 35_000_000n;
const PROBE_TP_BPS = 10030n;
const PROBE_SL_BPS = 9970n;
const PROBE_TTL = 75;
const PACE_TARGET = 26n;
const PROBE_SYMBOLS: Sym[] = ['SPYX', 'QQQX'];
/** Self-cap: satellites never take a stock past 45% of equity. */
const ASSET_CAP_PCT = 45n;
/** Max slippage the replay may charge (round trip costs ~42 bps). */
const MAX_SLIPPAGE_BPS = 300;

interface SymState {
  closes: bigint[];
  /** 60-bar EMA scaled x1000 for integer precision; null until seeded. */
  ema60: bigint | null;
  /** Weighted average fill price (raw price units); null while flat. */
  avgPrice: bigint | null;
  /** Quantity tracked from fills, for the average-cost weight. */
  trackedQty: bigint;
  /** Satellite slices currently held (core not counted). */
  slices: number;
  /** Bar index of the last satellite buy decision. */
  lastBuyBar: number;
  /** Peak close since the position opened; null while flat. */
  peak: bigint | null;
  /** Whether the bar-0 core buy has been sent. */
  coreBought: boolean;
  /** Whether the core is still alive (false after its trailing stop). */
  coreAlive: boolean;
  /** Whether the one-shot core re-entry has been used. */
  coreReentered: boolean;
  /** Bar index of the core stop-out (satellite cooldown anchor). */
  coreStopBar: number;
  /** Buys sent but not yet answered by a fill. */
  pendingBuys: number;
}

const book = new Map<Sym, SymState>();
for (const s of SYMBOLS) {
  book.set(s, {
    closes: [],
    ema60: null,
    avgPrice: null,
    trackedQty: 0n,
    slices: 0,
    lastBuyBar: -1_000_000_000,
    peak: null,
    coreBought: false,
    coreAlive: true,
    coreReentered: false,
    coreStopBar: -1_000_000_000,
    pendingBuys: 0,
  });
}

/** client_id -> what a buy fill of it means (probe tracking). */
const pendingKind = new Map<string, 'core' | 'lot' | 'probe'>();
let nextId = 1;
let filledTrades = 0;
let probe: { symbol: Sym; qty: bigint; entryPrice: bigint; entryBar: number } | null = null;

function isSym(x: string): x is Sym {
  return (SYMBOLS as readonly string[]).includes(x);
}

/** Fold this batch's fills into the average-cost book and the probe. */
function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (!isSym(f.symbol)) continue;
    const st = book.get(f.symbol)!;
    const kind = pendingKind.get(f.client_id);
    if (f.status !== 'filled') {
      if (kind !== undefined && f.side === 'buy') st.pendingBuys = Math.max(0, st.pendingBuys - 1);
      if (kind !== undefined) pendingKind.delete(f.client_id);
      continue;
    }
    filledTrades++;
    const qty = BigInt(f.qty);
    if (f.side === 'buy') {
      const price = BigInt(f.price);
      if (st.trackedQty > 0n && st.avgPrice !== null) {
        st.avgPrice = (st.avgPrice * st.trackedQty + price * qty) / (st.trackedQty + qty);
      } else {
        st.avgPrice = price;
      }
      st.trackedQty += qty;
      if (kind !== undefined) {
        st.pendingBuys = Math.max(0, st.pendingBuys - 1);
        if (kind === 'probe') {
          probe = { symbol: f.symbol, qty, entryPrice: price, entryBar: batch.seq - 1 };
        }
        pendingKind.delete(f.client_id);
      }
    } else {
      st.trackedQty = qty >= st.trackedQty ? 0n : st.trackedQty - qty;
      if (probe !== null && probe.symbol === f.symbol) {
        probe.qty = qty >= probe.qty ? 0n : probe.qty - qty;
        if (probe.qty === 0n) probe = null;
      }
      if (st.trackedQty === 0n) {
        st.avgPrice = null;
        st.slices = 0;
        st.peak = null;
      }
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    applyFills(batch);
    const seq = state.seq;

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    // Buys in one reply may together spend at most the cash held now.
    let spendable = state.cash;

    const buy = (symbol: Sym, notional: bigint, kind: 'core' | 'lot' | 'probe'): boolean => {
      const room = state.weightRoom(symbol);
      const amt = notional < room ? notional : room;
      if (amt < minNotional || amt > spendable) return false;
      const id = `${kind}-${nextId++}`;
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      pendingKind.set(id, kind);
      book.get(symbol)!.pendingBuys++;
      spendable -= amt;
      return true;
    };
    const sell = (symbol: Sym, qty: bigint, slip: number = MAX_SLIPPAGE_BPS): boolean => {
      if (qty <= 0n) return false;
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n) return false;
      const q = qty < held.qty ? qty : held.qty;
      if (q > 0n && q < held.qty && state.value(symbol, q) < minNotional) return false;
      orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: slip, client_id: `sell-${nextId++}` });
      return true;
    };

    for (const symbol of SYMBOLS) {
      const st = book.get(symbol)!;
      const bar = batch.bars.find((b) => b.symbol === symbol);
      if (bar === undefined) continue;
      const close = BigInt(bar.c);
      st.closes.push(close);
      const k = st.closes.length - 1;
      // EMA60 (scaled x1000): alpha = 2/61.
      if (st.ema60 === null) st.ema60 = close * 1000n;
      else st.ema60 = st.ema60 + ((close * 1000n - st.ema60) * 2n) / 61n;
      const ago = (n: number): bigint => st.closes[k - n];

      // Core: 21% of equity on the first tradable bar, then hold.
      if (!st.coreBought) {
        if (buy(symbol, (state.equity * CORE_BPS) / 10000n, 'core')) st.coreBought = true;
        continue;
      }

      const held = state.positions.get(symbol);
      const heldQty = held === undefined ? 0n : held.qty;
      if (heldQty > 0n) {
        if (st.peak === null) st.peak = close;
        if (close > st.peak) st.peak = close;
        const value = state.value(symbol, heldQty);
        const avg = st.avgPrice;

        // Satellite take-profit: bank one slice at +110 bps over cost.
        if (st.slices > 0 && avg !== null && close * 10000n >= avg * TP_BPS) {
          let qty = value === 0n ? 0n : (heldQty * SLICE_NOTIONAL) / value;
          if (qty * 2n > heldQty) qty = heldQty / 2n;
          if (sell(symbol, qty)) st.slices -= 1;
          continue;
        }
        // Satellite stop: sell down to core size at -130 bps under cost.
        if (st.slices > 0 && avg !== null && close * 10000n <= avg * SL_BPS) {
          const coreValue = st.coreAlive ? (state.equity * CORE_BPS) / 10000n : 0n;
          if (value > coreValue) {
            const keepQty = value === 0n ? 0n : (heldQty * coreValue) / value;
            if (sell(symbol, heldQty - keepQty)) st.slices = 0;
          }
          continue;
        }
        // Core trailing stop: the leg is broken, go to cash for good.
        if (st.coreAlive && close * 10000n < st.peak * CORE_TRAIL_BPS) {
          if (sell(symbol, heldQty)) {
            st.coreAlive = false;
            st.peak = null;
            st.slices = 0;
            st.coreStopBar = k;
          }
          continue;
        }
      }

      // One-shot core re-entry: EMA60 reclaim after the cooldown, with
      // the 240-bar return back above -150 bps (a recovery, not a bleed).
      if (
        !st.coreAlive &&
        !st.coreReentered &&
        heldQty === 0n &&
        k >= LOOKBACK &&
        k <= REENTRY_LAST_BAR &&
        k - st.coreStopBar >= CORE_COOLDOWN &&
        st.ema60 !== null &&
        close * 1000n * 10000n >= st.ema60 * REENTRY_EMA_BPS &&
        close > ago(SHORT_BARS) &&
        close * 10000n > ago(LOOKBACK) * REENTRY_R240_BPS
      ) {
        if (buy(symbol, (state.equity * REENTRY_BPS) / 10000n, 'core')) {
          st.coreAlive = true;
          st.coreReentered = true;
          st.peak = close;
        }
        continue;
      }

      // Satellite dip buy: deep under the 240-bar high, reclaiming,
      // guarded, regime-gated, and never starving the probe reserve.
      if (
        k >= LOOKBACK &&
        k <= SAT_LAST_BAR &&
        k - st.lastBuyBar >= SAT_GAP &&
        k - st.coreStopBar >= CORE_COOLDOWN &&
        st.slices + st.pendingBuys < MAX_SLICES &&
        close > ago(SHORT_BARS)
      ) {
        let hi = close;
        for (let i = k - LOOKBACK; i <= k; i++) {
          if (st.closes[i] > hi) hi = st.closes[i];
        }
        const valueNow = heldQty === 0n ? 0n : state.value(symbol, heldQty);
        const room = valueNow * 100n < state.equity * ASSET_CAP_PCT;
        const dip = close * 10000n < hi * DIP_BPS;
        const ordinary =
          dip && close * 10000n > ago(LOOKBACK) * GUARD_BPS && close * 10000n > ago(LOOKBACK) * REGIME_BPS;
        const deep = dip && st.ema60 !== null && close * 1000n * 10000n <= st.ema60 * DEEP_BPS;
        if (room && ordinary && spendable >= SLICE_NOTIONAL + RESERVE && buy(symbol, SLICE_NOTIONAL, 'lot')) {
          st.slices += 1;
          st.lastBuyBar = k;
        } else if (room && !ordinary && deep && spendable >= DEEP_NOTIONAL + RESERVE && buy(symbol, DEEP_NOTIONAL, 'lot')) {
          st.slices += 1;
          st.lastBuyBar = k;
        }
      }
    }

    // Pace probes: insure the 20-trade bar at ~$0.12 a round trip.
    if (probe !== null) {
      const st = book.get(probe.symbol)!;
      if (st.closes.length > 0) {
        const close = st.closes[st.closes.length - 1];
        const exit =
          close * 10000n >= probe.entryPrice * PROBE_TP_BPS ||
          close * 10000n <= probe.entryPrice * PROBE_SL_BPS ||
          seq - probe.entryBar >= PROBE_TTL;
        if (exit && sell(probe.symbol, probe.qty)) probe = null;
      }
    }
    if (probe === null && seq >= 180 && seq <= 1380 && seq % 45 === 0) {
      if (BigInt(filledTrades) * 1440n < PACE_TARGET * BigInt(seq)) {
        // Calmer pool first: smaller absolute 60-bar move.
        const ranked = [...PROBE_SYMBOLS].sort((a, b) => {
          const ca = book.get(a)!.closes;
          const cb = book.get(b)!.closes;
          const ma = ca.length > 60 ? ca[ca.length - 1] - ca[ca.length - 61] : 0n;
          const mb = cb.length > 60 ? cb[cb.length - 1] - cb[cb.length - 61] : 0n;
          const aa = ma < 0n ? -ma : ma;
          const ab = mb < 0n ? -mb : mb;
          return aa < ab ? -1 : aa > ab ? 1 : 0;
        });
        for (const symbol of ranked) {
          const st = book.get(symbol)!;
          if (st.closes.length === 0 || st.pendingBuys > 0) continue;
          const held = state.positions.get(symbol);
          const v = held === undefined ? 0n : state.value(symbol, held.qty);
          if (v * 100n <= state.equity * ASSET_CAP_PCT && buy(symbol, PROBE_NOTIONAL, 'probe')) break;
        }
      }
    }

    return orders;
  },
});
