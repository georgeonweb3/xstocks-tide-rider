// Tide Rider: a three-sleeve bot for the 24-hour xStocks race.
//
// The replay harness (agent-fun/bars-replay/v1) opens with a hello,
// then delivers one batch per minute holding that minute's bar for
// NVDAX, QQQX, SPYX and TSLAX. Each batch gets exactly one reply of
// orders echoing its seq, and an order decided on a bar fills at the
// next bar's open. The paper account starts at $1,000, long only.
// A full round trip costs about 42 bps all-in (10 bps fee, 5 bps
// slippage, pool impact), which punishes churn hard. Two bars decide
// whether this bot matters: it must finish the dev window in profit
// to race at all, and on the unseen race window it needs 20+ filled
// trades with max drawdown of 25% or less.
//
// Why three sleeves: in the earlier stocks race the durable dev-board
// winners paired a held core with sliced dip buys, while high-turnover
// bots bled $35-55 into fees and the 187-trade leader was fitted to a
// single window. An early draft here lost $6.65 in backtest by chasing
// late strength with a trend leg and stopping each lot on its own;
// average-cost banking rode those dips out instead. So each sleeve
// below has one narrow job.
//
// Core — collect the drift. Every name starts at 21% of equity on its
// first tradable bar (84% invested, $160 of working cash) and is held
// behind a 160 bps trailing stop under its peak close. A leg that
// breaks goes to cash rather than bleeding. It may return exactly
// once, at half size (10.5% of equity), after a 240-bar cooldown, and
// only on evidence of recovery: close at least 20 bps above the
// 60-bar EMA, a positive 30-bar return, a 240-bar return above
// -150 bps, and never after bar 1200. A gap-and-recover day is not
// watched from the sidelines; a slow bleed is not re-bought.
//
// Satellites — print trades and harvest dips. A $110 slice is bought
// when a name sits more than 55 bps below its 240-bar high while
// already turning up (30-bar return positive) with the 240-bar return
// above -100 bps, so the buy is a dip rather than a freefall. A regime
// gate adds a second lock: ordinary slices need the 240-bar return
// above -120 bps; the lone exception is a half-size $55 deep slice
// when the close is at least 110 bps under the 60-bar EMA, reserved
// for washouts that have already stretched. Caps: five slices per
// name, 30 bars between buys, nothing after bar 1340, a 45% self-cap
// per name (inside the harness 50% limit), and every slice buy must
// leave $40 of cash untouched for the probes. Exits run off average
// cost tracked from the harness's own fills: at +110 bps over cost
// one slice is banked; at -130 bps the slices are cut back to core
// size. Averaging into a dip therefore improves the bank price
// instead of tripping a stop.
//
// Probes — insure the trade count. While filled trades trail a
// 26-trade pace across the 1,440-bar window, a $35 probe cycles on
// whichever of SPYX/QQQX has moved less over 60 bars, exiting at
// +30 bps, -30 bps or after 75 bars. A round trip costs roughly
// $0.12, so the 20-trade bar prints even in a flat window where no
// dip ever triggers.
//
// There is deliberately no equity-wide halt: in stress backtests a
// flatten-and-stop guard locked in gap losses and then blocked the
// dip buys that recovered them. The per-name trailing stops and the
// regime gate bound a bleed without that failure mode. Buys in one
// reply never spend more than the cash held when the reply is
// decided; sell proceeds never fund same-reply buys.
//
// Everything is exact BigInt arithmetic in basis points via
// cross-multiplication: no floats, no clock, no randomness, no
// network, no files. Identical bars always yield identical orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type SymbolName = (typeof SYMBOLS)[number];

const DEN = 10000n;
const SLIPPAGE_BPS = 300;

// Core parameters.
const CORE_BPS = 2100n; // 21% of equity per name
const TRAIL_BPS = 9840n; // exit below 98.40% of peak close (-160 bps)
const REENTRY_BPS = 1050n; // half-size re-entry
const REENTRY_EMA_BPS = 10020n; // close >= EMA60 + 20 bps
const REENTRY_R240_BPS = 9850n; // 240-bar return above -150 bps
const COOLDOWN = 240;
const REENTRY_LAST_BAR = 1200;

// Satellite parameters.
const SLICE = 110_000_000n; // $110
const DEEP_SLICE = 55_000_000n; // $55
const CASH_RESERVE = 40_000_000n; // $40 slices may not touch
const DIP_BPS = 9945n; // below 99.45% of the 240-bar high
const GUARD_BPS = 9900n; // 240-bar return above -100 bps
const REGIME_BPS = 9880n; // 240-bar return above -120 bps
const DEEP_EMA_BPS = 9890n; // at or below 98.90% of EMA60
const BANK_BPS = 10110n; // bank one slice at +110 bps over avg cost
const CUT_BPS = 9870n; // cut slices to core at -130 bps under cost
const MAX_SLICES = 5;
const SLICE_GAP = 30;
const SLICE_LAST_BAR = 1340;
const NAME_CAP = 45n; // percent of equity, self-imposed

// Lookbacks. EMA60 uses alpha 2/61, stored scaled by 1000.
const LONG = 240;
const SHORT = 30;
const EMA_DEN = 61n;

// Probe parameters.
const PROBE_SIZE = 35_000_000n; // $35
const PROBE_UP_BPS = 10030n;
const PROBE_DOWN_BPS = 9970n;
const PROBE_HOLD = 75;
const PACE = 26n;
const WINDOW = 1440n;
const PROBE_FROM = 180;
const PROBE_UNTIL = 1380;
const PROBE_EVERY = 45;
const PROBE_NAMES: SymbolName[] = ['SPYX', 'QQQX'];

type BuyTag = 'core' | 'lot' | 'probe';

interface NameState {
  history: bigint[];
  emaX1000: bigint | null;
  avgCost: bigint | null;
  heldUnits: bigint;
  slices: number;
  lastSliceBar: number;
  peak: bigint | null;
  coreSent: boolean;
  coreAlive: boolean;
  reentryUsed: boolean;
  stoppedAt: number;
  pendingBuys: number;
}

function newNameState(): NameState {
  return {
    history: [],
    emaX1000: null,
    avgCost: null,
    heldUnits: 0n,
    slices: 0,
    lastSliceBar: -1_000_000_000,
    peak: null,
    coreSent: false,
    coreAlive: true,
    reentryUsed: false,
    stoppedAt: -1_000_000_000,
    pendingBuys: 0,
  };
}

const book = new Map<SymbolName, NameState>();
for (const s of SYMBOLS) book.set(s, newNameState());

const pendingTags = new Map<string, BuyTag>();
let nextId = 0;
let filledCount = 0;
let probe: { symbol: SymbolName; units: bigint; entryPrice: bigint; entryBar: number } | null = null;

function known(s: string): s is SymbolName {
  return (SYMBOLS as readonly string[]).includes(s);
}

/** Sign of (price - ref * bps/10000): -1, 0 or 1. */
function vsBps(price: bigint, ref: bigint, bps: bigint): number {
  const left = price * DEN;
  const right = ref * bps;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Same test with the reference an EMA stored scaled by 1000. */
function vsEmaBps(price: bigint, emaX1000: bigint, bps: bigint): number {
  const left = price * 1000n * DEN;
  const right = emaX1000 * bps;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Fold reported fills into per-name state and the open probe. */
function absorbFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (!known(fill.symbol)) continue;
    const st = book.get(fill.symbol)!;
    const tag = pendingTags.get(fill.client_id);
    if (fill.status !== 'filled') {
      if (tag !== undefined) {
        if (fill.side === 'buy') st.pendingBuys = Math.max(0, st.pendingBuys - 1);
        pendingTags.delete(fill.client_id);
      }
      continue;
    }
    filledCount += 1;
    const qty = BigInt(fill.qty);
    if (fill.side === 'buy') {
      const px = BigInt(fill.price);
      st.avgCost =
        st.heldUnits > 0n && st.avgCost !== null
          ? (st.avgCost * st.heldUnits + px * qty) / (st.heldUnits + qty)
          : px;
      st.heldUnits += qty;
      if (tag !== undefined) {
        st.pendingBuys = Math.max(0, st.pendingBuys - 1);
        if (tag === 'probe') {
          probe = { symbol: fill.symbol, units: qty, entryPrice: px, entryBar: batch.seq - 1 };
        }
        pendingTags.delete(fill.client_id);
      }
    } else {
      st.heldUnits = qty >= st.heldUnits ? 0n : st.heldUnits - qty;
      if (probe !== null && probe.symbol === fill.symbol) {
        probe.units = qty >= probe.units ? 0n : probe.units - qty;
        if (probe.units === 0n) probe = null;
      }
      if (st.heldUnits === 0n) {
        st.avgCost = null;
        st.slices = 0;
        st.peak = null;
      }
    }
  }
}

/**
 * Accumulates one reply. Buys draw only on cash held at decision
 * time, respect the harness weight room and the minimum notional;
 * sells clip to the held quantity and skip partial sales worth
 * less than the minimum notional.
 */
class Reply {
  readonly orders: OrderInput[] = [];
  private cash: bigint;
  private readonly floor: bigint;
  private readonly state: BarsState;

  constructor(state: BarsState) {
    this.state = state;
    this.cash = state.cash;
    this.floor = BigInt(state.hello.fees.min_notional_quote_units);
  }

  get cashRemaining(): bigint {
    return this.cash;
  }

  buy(symbol: SymbolName, want: bigint, tag: BuyTag): boolean {
    const room = this.state.weightRoom(symbol);
    const amount = want < room ? want : room;
    if (amount < this.floor || amount > this.cash) return false;
    nextId += 1;
    const id = `${tag}-${nextId}`;
    this.orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: amount,
      max_slippage_bps: SLIPPAGE_BPS,
      client_id: id,
    });
    pendingTags.set(id, tag);
    book.get(symbol)!.pendingBuys += 1;
    this.cash -= amount;
    return true;
  }

  sell(symbol: SymbolName, units: bigint): boolean {
    if (units <= 0n) return false;
    const pos = this.state.positions.get(symbol);
    if (pos === undefined || pos.qty === 0n) return false;
    const qty = units < pos.qty ? units : pos.qty;
    if (qty < pos.qty && this.state.value(symbol, qty) < this.floor) return false;
    nextId += 1;
    this.orders.push({
      side: 'sell',
      symbol,
      qty,
      max_slippage_bps: SLIPPAGE_BPS,
      client_id: `sell-${nextId}`,
    });
    return true;
  }
}

/**
 * Exit ladder for a held name, in order: bank one slice, cut slices
 * back to core size, then the core trailing stop. True means an exit
 * rule matched and this bar is spent — no fresh buy for the name.
 */
function runExits(
  state: BarsState,
  reply: Reply,
  symbol: SymbolName,
  st: NameState,
  close: bigint,
  held: bigint,
  barIndex: number,
): boolean {
  if (st.peak === null || close > st.peak) st.peak = close;
  const worth = state.value(symbol, held);
  const cost = st.avgCost;

  if (st.slices > 0 && cost !== null && vsBps(close, cost, BANK_BPS) >= 0) {
    let units = worth === 0n ? 0n : (held * SLICE) / worth;
    if (units * 2n > held) units = held / 2n;
    if (reply.sell(symbol, units)) st.slices -= 1;
    return true;
  }
  if (st.slices > 0 && cost !== null && vsBps(close, cost, CUT_BPS) <= 0) {
    const coreWorth = st.coreAlive ? (state.equity * CORE_BPS) / DEN : 0n;
    if (worth > coreWorth) {
      const keep = worth === 0n ? 0n : (held * coreWorth) / worth;
      if (reply.sell(symbol, held - keep)) st.slices = 0;
    }
    return true;
  }
  if (st.coreAlive && st.peak !== null && vsBps(close, st.peak, TRAIL_BPS) < 0) {
    if (reply.sell(symbol, held)) {
      st.coreAlive = false;
      st.peak = null;
      st.slices = 0;
      st.stoppedAt = barIndex;
    }
    return true;
  }
  return false;
}

/** The one permitted half-size core re-entry, on an EMA60 reclaim. */
function tryReentry(
  state: BarsState,
  reply: Reply,
  symbol: SymbolName,
  st: NameState,
  close: bigint,
  held: bigint,
  barIndex: number,
  back: (n: number) => bigint,
): boolean {
  if (st.coreAlive || st.reentryUsed || held !== 0n) return false;
  if (barIndex < LONG || barIndex > REENTRY_LAST_BAR) return false;
  if (barIndex - st.stoppedAt < COOLDOWN) return false;
  if (st.emaX1000 === null) return false;
  if (vsEmaBps(close, st.emaX1000, REENTRY_EMA_BPS) < 0) return false;
  if (close <= back(SHORT)) return false;
  if (vsBps(close, back(LONG), REENTRY_R240_BPS) <= 0) return false;
  if (reply.buy(symbol, (state.equity * REENTRY_BPS) / DEN, 'core')) {
    st.coreAlive = true;
    st.reentryUsed = true;
    st.peak = close;
  }
  return true;
}

/** Satellite dip slice: the ordinary route, or the deep exception. */
function trySlice(
  state: BarsState,
  reply: Reply,
  symbol: SymbolName,
  st: NameState,
  close: bigint,
  held: bigint,
  barIndex: number,
  back: (n: number) => bigint,
): void {
  if (barIndex < LONG || barIndex > SLICE_LAST_BAR) return;
  if (barIndex - st.lastSliceBar < SLICE_GAP) return;
  if (barIndex - st.stoppedAt < COOLDOWN) return;
  if (st.slices + st.pendingBuys >= MAX_SLICES) return;
  if (close <= back(SHORT)) return;

  let high = close;
  for (let i = barIndex - LONG; i <= barIndex; i++) {
    if (st.history[i] > high) high = st.history[i];
  }
  const worthNow = held === 0n ? 0n : state.value(symbol, held);
  if (worthNow * 100n >= state.equity * NAME_CAP) return;
  if (vsBps(close, high, DIP_BPS) >= 0) return; // not 55 bps under the high

  const ref240 = back(LONG);
  const ordinary = vsBps(close, ref240, GUARD_BPS) > 0 && vsBps(close, ref240, REGIME_BPS) > 0;
  if (ordinary) {
    if (reply.cashRemaining >= SLICE + CASH_RESERVE && reply.buy(symbol, SLICE, 'lot')) {
      st.slices += 1;
      st.lastSliceBar = barIndex;
    }
    return;
  }
  const deep = st.emaX1000 !== null && vsEmaBps(close, st.emaX1000, DEEP_EMA_BPS) <= 0;
  if (deep && reply.cashRemaining >= DEEP_SLICE + CASH_RESERVE && reply.buy(symbol, DEEP_SLICE, 'lot')) {
    st.slices += 1;
    st.lastSliceBar = barIndex;
  }
}

/** Advance one name by one bar: history, core, exits, entries. */
function advance(state: BarsState, batch: Batch, reply: Reply, symbol: SymbolName): void {
  const st = book.get(symbol)!;
  const bar = batch.bars.find((b) => b.symbol === symbol);
  if (bar === undefined) return;
  const close = BigInt(bar.c);
  st.history.push(close);
  const k = st.history.length - 1;
  st.emaX1000 =
    st.emaX1000 === null ? close * 1000n : st.emaX1000 + ((close * 1000n - st.emaX1000) * 2n) / EMA_DEN;
  const back = (n: number): bigint => st.history[k - n];

  if (!st.coreSent) {
    if (reply.buy(symbol, (state.equity * CORE_BPS) / DEN, 'core')) st.coreSent = true;
    return;
  }
  const pos = state.positions.get(symbol);
  const held = pos === undefined ? 0n : pos.qty;
  if (held > 0n && runExits(state, reply, symbol, st, close, held, k)) return;
  if (tryReentry(state, reply, symbol, st, close, held, k, back)) return;
  trySlice(state, reply, symbol, st, close, held, k, back);
}

/** Close out the open probe if due; launch one while pace trails. */
function probeCycle(state: BarsState, reply: Reply): void {
  const seq = state.seq;
  if (probe !== null) {
    const st = book.get(probe.symbol)!;
    if (st.history.length > 0) {
      const close = st.history[st.history.length - 1];
      const finished =
        vsBps(close, probe.entryPrice, PROBE_UP_BPS) >= 0 ||
        vsBps(close, probe.entryPrice, PROBE_DOWN_BPS) <= 0 ||
        seq - probe.entryBar >= PROBE_HOLD;
      if (finished && reply.sell(probe.symbol, probe.units)) probe = null;
    }
  }
  if (probe !== null) return;
  if (seq < PROBE_FROM || seq > PROBE_UNTIL || seq % PROBE_EVERY !== 0) return;
  if (BigInt(filledCount) * WINDOW >= PACE * BigInt(seq)) return;

  // Calmer name first: smaller 60-bar move in bps of its own price,
  // ranked by cross-multiplication so no division rounds the order.
  const ranked = [...PROBE_NAMES].sort((a, b) => {
    const move = (t: SymbolName): { num: bigint; den: bigint } => {
      const h = book.get(t)!.history;
      if (h.length <= 60) return { num: 0n, den: 1n };
      const d = h[h.length - 1] - h[h.length - 61];
      return { num: d < 0n ? -d : d, den: h[h.length - 61] };
    };
    const ma = move(a);
    const mb = move(b);
    const left = ma.num * mb.den;
    const right = mb.num * ma.den;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const symbol of ranked) {
    const st = book.get(symbol)!;
    if (st.history.length === 0 || st.pendingBuys > 0) continue;
    const pos = state.positions.get(symbol);
    const worth = pos === undefined ? 0n : state.value(symbol, pos.qty);
    if (worth * 100n <= state.equity * NAME_CAP && reply.buy(symbol, PROBE_SIZE, 'probe')) break;
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    absorbFills(batch);
    const reply = new Reply(state);
    for (const symbol of SYMBOLS) advance(state, batch, reply, symbol);
    probeCycle(state, reply);
    return reply.orders;
  },
});
