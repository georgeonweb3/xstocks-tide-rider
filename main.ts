// Tide Rider — core-and-satellite bot for the 24h xStocks race.
//
// The harness (agent-fun/bars-replay/v1) sends a hello, then one batch
// per minute carrying that minute's bar for each of NVDAX, QQQX, SPYX
// and TSLAX, and expects one reply of orders per batch, echoing the
// batch seq. Orders decided on a bar fill at the next bar's open.
// The account starts at $1,000, long only, and a full-size round trip
// costs roughly 42 bps once the 10 bps fee, 5 bps slippage and pool
// impact are counted. Two bars decide whether the bot matters at all:
// it must finish the dev window in profit or it never races, and on
// the unseen race window it needs at least 20 filled trades with max
// drawdown at most 25% or it ranks below every compliant entry.
//
// Evidence from the prior stocks race shaped the design. The durable
// dev-board winners were dip accumulators holding a core beside
// sliced dip buys (28 trades, +$21.10; core-satellite, +$16.80),
// while high-churn bots bled $35-55 to fees and the 187-trade leader
// was fitted to that one window. A first draft with per-lot trailing
// exits and a trend-chasing leg lost $6.65 in backtest: the leg
// bought late strength and trailed out near cost, and per-lot stops
// fired into dips that average-cost banking would have ridden out.
// So this bot splits the work into three sleeves with narrow jobs:
//
// Core sleeve — earn the drift. Each name gets 21% of equity on the
// first tradable bar (84% invested, $160 left as working cash) and
// is then simply held behind a 180 bps trailing stop measured from
// its peak close. If a leg breaks, it exits to cash instead of
// bleeding. A stopped core may come back exactly once, at half size
// (10.5% of equity), and only when the recovery looks real: at
// least 240 bars after the stop, close at least 20 bps above the
// 60-bar EMA, the 30-bar return positive and the 240-bar return
// back above -150 bps, never after bar 1200. A gap-and-recover day
// is not watched from the sidelines; a slow bleed is not re-bought.
//
// Satellite lots — print the trades, harvest the dips. A $110 lot is
// bought when a name sits more than 55 bps under its 240-bar high
// while already reclaiming (30-bar return positive), with the
// 240-bar return above -100 bps so the buy is a dip, not a
// freefall. A regime gate adds a second lock: ordinary lots need
// the 240-bar return above -120 bps; the single exception is a
// half-size $55 deep lot when the close is at least 110 bps under
// the 60-bar EMA, for washouts that have already stretched. At most
// five lots per name, at least 30 bars apart, none after bar 1340,
// and a lot buy must leave $40 of cash untouched. Exits run off
// average cost tracked from the harness's own fills: at +110 bps
// over cost one lot is banked; at -130 bps the lots are cut back
// down to core size. Averaging into a dip therefore improves the
// bank price instead of triggering a stop.
//
// Pace probes — insure the trade bar. While filled trades trail a
// 26-trade pace across the 1,440-bar window, a $35 probe cycles on
// whichever of SPYX/QQQX has moved less over the last 60 bars,
// exiting at +30 bps, -30 bps or after 75 bars. A round trip costs
// about $0.12, so the 20-trade bar prints even in a flat window
// where no dip ever triggers. The $40 reserve above exists so a
// held lot can never starve these probes.
//
// There is deliberately no equity-wide halt. In stress backtests a
// flatten-and-stop guard locked in gap losses and then blocked the
// dip buys that recovered them; the per-name trailing stops and
// the regime gate already bound a bleed without that failure mode.
// A self-cap also keeps any name under 45% of equity, inside the
// harness's 50% position cap, and buys in one reply never spend
// more than the cash held when the reply is decided (sell proceeds
// never fund same-reply buys).
//
// All arithmetic is exact integer math on closes and fill prices,
// in basis points via cross-multiplication: no floats, no clock,
// no randomness, no network, no files. The same bars always
// produce the same orders, byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const TICKERS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Ticker = (typeof TICKERS)[number];

const BPS_DEN = 10000n;

// Core sleeve.
const CORE_WEIGHT_BPS = 2100n; // 21% of equity per name
const CORE_TRAIL_BPS = 9820n; // exit under 98.20% of the peak close
const REENTRY_WEIGHT_BPS = 1050n; // half size on the way back in
const REENTRY_EMA_BPS = 10020n; // close at least +20 bps over EMA60
const REENTRY_R240_BPS = 9850n; // 240-bar return above -150 bps
const CORE_COOLDOWN_BARS = 240;
const REENTRY_DEADLINE_BAR = 1200;

// Satellite lots.
const LOT_NOTIONAL = 110_000_000n; // $110
const DEEP_LOT_NOTIONAL = 55_000_000n; // $55
const PROBE_RESERVE = 40_000_000n; // $40 of cash lots may not touch
const DIP_BPS = 9945n; // under 99.45% of the 240-bar high
const GUARD_BPS = 9900n; // 240-bar return above -100 bps
const REGIME_BPS = 9880n; // 240-bar return above -120 bps
const DEEP_EMA_BPS = 9890n; // at or under 98.90% of EMA60
const LOT_TP_BPS = 10110n; // bank one lot at +110 bps over avg cost
const LOT_SL_BPS = 9870n; // cut lots to core at -130 bps under cost
const MAX_LOTS = 5;
const LOT_GAP_BARS = 30;
const LOT_DEADLINE_BAR = 1340;
const NAME_CAP_PCT = 45n; // self-cap, inside the harness 50%

// Lookbacks. EMA60 uses alpha 2/61 and is stored scaled x1000.
const LONG_BARS = 240;
const SHORT_BARS = 30;
const EMA_DEN = 61n;

// Pace probes.
const PROBE_NOTIONAL = 35_000_000n; // $35
const PROBE_TP_BPS = 10030n;
const PROBE_SL_BPS = 9970n;
const PROBE_MAX_BARS = 75;
const PACE_TRADES = 26n;
const WINDOW_BARS = 1440n;
const PROBE_FIRST_SEQ = 180;
const PROBE_LAST_SEQ = 1380;
const PROBE_CHECK_EVERY = 45;
const PROBE_POOL: Ticker[] = ['SPYX', 'QQQX'];

const SLIPPAGE_CAP_BPS = 300;

type BuyKind = 'core' | 'lot' | 'probe';

interface Ledger {
  closes: bigint[];
  ema60x1000: bigint | null;
  avgCost: bigint | null; // weighted average fill price while held
  units: bigint; // quantity tracked from fills (avg-cost weight)
  lots: number; // satellite lots currently held
  lastLotBar: number;
  peakClose: bigint | null; // high-water close since the leg opened
  coreSent: boolean; // opening core buy has gone out
  coreOpen: boolean; // core still alive (false after its stop)
  reentered: boolean; // one-shot core re-entry already used
  coreStoppedBar: number;
  buysInFlight: number; // buys sent, fill not yet reported
}

function freshLedger(): Ledger {
  return {
    closes: [],
    ema60x1000: null,
    avgCost: null,
    units: 0n,
    lots: 0,
    lastLotBar: -1_000_000_000,
    peakClose: null,
    coreSent: false,
    coreOpen: true,
    reentered: false,
    coreStoppedBar: -1_000_000_000,
    buysInFlight: 0,
  };
}

const ledgers = new Map<Ticker, Ledger>();
for (const t of TICKERS) ledgers.set(t, freshLedger());

const buyKinds = new Map<string, BuyKind>();
let orderSeq = 0;
let fillsSeen = 0;
let openProbe: { ticker: Ticker; units: bigint; entry: bigint; entryBar: number } | null = null;

function isTicker(s: string): s is Ticker {
  return (TICKERS as readonly string[]).includes(s);
}

/** Compare price with ref * bps/10000: -1 below, 0 equal, 1 above. */
function cmpBps(price: bigint, ref: bigint, bps: bigint): number {
  const lhs = price * BPS_DEN;
  const rhs = ref * bps;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

/** Same comparison with ref an EMA stored scaled x1000. */
function cmpEmaBps(price: bigint, emaX1000: bigint, bps: bigint): number {
  const lhs = price * 1000n * BPS_DEN;
  const rhs = emaX1000 * bps;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

/** Fold the fills a batch reports into the ledgers and the probe. */
function ingestFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (!isTicker(f.symbol)) continue;
    const led = ledgers.get(f.symbol)!;
    const kind = buyKinds.get(f.client_id);
    if (f.status !== 'filled') {
      if (kind !== undefined) {
        if (f.side === 'buy') led.buysInFlight = Math.max(0, led.buysInFlight - 1);
        buyKinds.delete(f.client_id);
      }
      continue;
    }
    fillsSeen += 1;
    const units = BigInt(f.qty);
    if (f.side === 'buy') {
      const price = BigInt(f.price);
      if (led.units > 0n && led.avgCost !== null) {
        led.avgCost = (led.avgCost * led.units + price * units) / (led.units + units);
      } else {
        led.avgCost = price;
      }
      led.units += units;
      if (kind !== undefined) {
        led.buysInFlight = Math.max(0, led.buysInFlight - 1);
        if (kind === 'probe') {
          openProbe = { ticker: f.symbol, units, entry: price, entryBar: batch.seq - 1 };
        }
        buyKinds.delete(f.client_id);
      }
    } else {
      led.units = units >= led.units ? 0n : led.units - units;
      if (openProbe !== null && openProbe.ticker === f.symbol) {
        openProbe.units = units >= openProbe.units ? 0n : openProbe.units - units;
        if (openProbe.units === 0n) openProbe = null;
      }
      if (led.units === 0n) {
        led.avgCost = null;
        led.lots = 0;
        led.peakClose = null;
      }
    }
  }
}

/**
 * One reply's order book. Buys draw down the cash held at decision
 * time and respect the harness weight room and minimum notional;
 * sells are clipped to the held quantity and never emit a partial
 * sale worth less than the minimum notional.
 */
class Desk {
  readonly orders: OrderInput[] = [];
  private spendable: bigint;
  private readonly minNotional: bigint;
  private readonly state: BarsState;

  constructor(state: BarsState) {
    this.state = state;
    this.spendable = state.cash;
    this.minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  }

  get cashLeft(): bigint {
    return this.spendable;
  }

  buy(ticker: Ticker, wanted: bigint, kind: BuyKind): boolean {
    const room = this.state.weightRoom(ticker);
    const amount = wanted < room ? wanted : room;
    if (amount < this.minNotional || amount > this.spendable) return false;
    orderSeq += 1;
    const id = `${kind}-${orderSeq}`;
    this.orders.push({
      side: 'buy',
      symbol: ticker,
      notional_quote_units: amount,
      max_slippage_bps: SLIPPAGE_CAP_BPS,
      client_id: id,
    });
    buyKinds.set(id, kind);
    ledgers.get(ticker)!.buysInFlight += 1;
    this.spendable -= amount;
    return true;
  }

  sell(ticker: Ticker, units: bigint): boolean {
    if (units <= 0n) return false;
    const pos = this.state.positions.get(ticker);
    if (pos === undefined || pos.qty === 0n) return false;
    const qty = units < pos.qty ? units : pos.qty;
    if (qty < pos.qty && this.state.value(ticker, qty) < this.minNotional) return false;
    orderSeq += 1;
    this.orders.push({
      side: 'sell',
      symbol: ticker,
      qty,
      max_slippage_bps: SLIPPAGE_CAP_BPS,
      client_id: `sell-${orderSeq}`,
    });
    return true;
  }
}

/**
 * Exit checks for a held leg, in priority order: bank a lot, cut
 * lots to core, then the core trailing stop. Returns true when a
 * check matched, meaning this bar is spent on the exit and no new
 * buy is considered for the name.
 */
function exitChecks(
  state: BarsState,
  desk: Desk,
  ticker: Ticker,
  led: Ledger,
  close: bigint,
  held: bigint,
  k: number,
): boolean {
  if (led.peakClose === null || close > led.peakClose) led.peakClose = close;
  const value = state.value(ticker, held);
  const cost = led.avgCost;

  if (led.lots > 0 && cost !== null && cmpBps(close, cost, LOT_TP_BPS) >= 0) {
    let units = value === 0n ? 0n : (held * LOT_NOTIONAL) / value;
    if (units * 2n > held) units = held / 2n;
    if (desk.sell(ticker, units)) led.lots -= 1;
    return true;
  }
  if (led.lots > 0 && cost !== null && cmpBps(close, cost, LOT_SL_BPS) <= 0) {
    const coreValue = led.coreOpen ? (state.equity * CORE_WEIGHT_BPS) / BPS_DEN : 0n;
    if (value > coreValue) {
      const keep = value === 0n ? 0n : (held * coreValue) / value;
      if (desk.sell(ticker, held - keep)) led.lots = 0;
    }
    return true;
  }
  if (led.coreOpen && led.peakClose !== null && cmpBps(close, led.peakClose, CORE_TRAIL_BPS) < 0) {
    if (desk.sell(ticker, held)) {
      led.coreOpen = false;
      led.peakClose = null;
      led.lots = 0;
      led.coreStoppedBar = k;
    }
    return true;
  }
  return false;
}

/** One-shot half-size core re-entry on an EMA60 reclaim. */
function maybeReenter(
  state: BarsState,
  desk: Desk,
  ticker: Ticker,
  led: Ledger,
  close: bigint,
  held: bigint,
  k: number,
  ago: (n: number) => bigint,
): boolean {
  if (led.coreOpen || led.reentered || held !== 0n) return false;
  if (k < LONG_BARS || k > REENTRY_DEADLINE_BAR) return false;
  if (k - led.coreStoppedBar < CORE_COOLDOWN_BARS) return false;
  if (led.ema60x1000 === null) return false;
  if (cmpEmaBps(close, led.ema60x1000, REENTRY_EMA_BPS) < 0) return false;
  if (close <= ago(SHORT_BARS)) return false;
  if (cmpBps(close, ago(LONG_BARS), REENTRY_R240_BPS) <= 0) return false;
  if (desk.buy(ticker, (state.equity * REENTRY_WEIGHT_BPS) / BPS_DEN, 'core')) {
    led.coreOpen = true;
    led.reentered = true;
    led.peakClose = close;
  }
  return true;
}

/** Satellite dip lot: ordinary slice, or the deep-lot exception. */
function maybeDipLot(
  state: BarsState,
  desk: Desk,
  ticker: Ticker,
  led: Ledger,
  close: bigint,
  held: bigint,
  k: number,
  ago: (n: number) => bigint,
): void {
  if (k < LONG_BARS || k > LOT_DEADLINE_BAR) return;
  if (k - led.lastLotBar < LOT_GAP_BARS) return;
  if (k - led.coreStoppedBar < CORE_COOLDOWN_BARS) return;
  if (led.lots + led.buysInFlight >= MAX_LOTS) return;
  if (close <= ago(SHORT_BARS)) return;

  let high = close;
  for (let i = k - LONG_BARS; i <= k; i++) {
    if (led.closes[i] > high) high = led.closes[i];
  }
  const valueNow = held === 0n ? 0n : state.value(ticker, held);
  if (valueNow * 100n >= state.equity * NAME_CAP_PCT) return;
  if (cmpBps(close, high, DIP_BPS) >= 0) return; // not 55 bps under the high

  const ref240 = ago(LONG_BARS);
  const ordinary = cmpBps(close, ref240, GUARD_BPS) > 0 && cmpBps(close, ref240, REGIME_BPS) > 0;
  if (ordinary) {
    if (desk.cashLeft >= LOT_NOTIONAL + PROBE_RESERVE && desk.buy(ticker, LOT_NOTIONAL, 'lot')) {
      led.lots += 1;
      led.lastLotBar = k;
    }
    return;
  }
  const deep = led.ema60x1000 !== null && cmpEmaBps(close, led.ema60x1000, DEEP_EMA_BPS) <= 0;
  if (deep && desk.cashLeft >= DEEP_LOT_NOTIONAL + PROBE_RESERVE && desk.buy(ticker, DEEP_LOT_NOTIONAL, 'lot')) {
    led.lots += 1;
    led.lastLotBar = k;
  }
}

/** Advance one name by one bar: history, core, exits, entries. */
function stepTicker(state: BarsState, batch: Batch, desk: Desk, ticker: Ticker): void {
  const led = ledgers.get(ticker)!;
  const bar = batch.bars.find((b) => b.symbol === ticker);
  if (bar === undefined) return;
  const close = BigInt(bar.c);
  led.closes.push(close);
  const k = led.closes.length - 1;
  led.ema60x1000 =
    led.ema60x1000 === null
      ? close * 1000n
      : led.ema60x1000 + ((close * 1000n - led.ema60x1000) * 2n) / EMA_DEN;
  const ago = (n: number): bigint => led.closes[k - n];

  if (!led.coreSent) {
    if (desk.buy(ticker, (state.equity * CORE_WEIGHT_BPS) / BPS_DEN, 'core')) led.coreSent = true;
    return;
  }
  const pos = state.positions.get(ticker);
  const held = pos === undefined ? 0n : pos.qty;
  if (held > 0n && exitChecks(state, desk, ticker, led, close, held, k)) return;
  if (maybeReenter(state, desk, ticker, led, close, held, k, ago)) return;
  maybeDipLot(state, desk, ticker, led, close, held, k, ago);
}

/** Service the open probe, then launch one if the pace trails. */
function probeStep(state: BarsState, desk: Desk): void {
  const seq = state.seq;
  if (openProbe !== null) {
    const led = ledgers.get(openProbe.ticker)!;
    if (led.closes.length > 0) {
      const close = led.closes[led.closes.length - 1];
      const done =
        cmpBps(close, openProbe.entry, PROBE_TP_BPS) >= 0 ||
        cmpBps(close, openProbe.entry, PROBE_SL_BPS) <= 0 ||
        seq - openProbe.entryBar >= PROBE_MAX_BARS;
      if (done && desk.sell(openProbe.ticker, openProbe.units)) openProbe = null;
    }
  }
  if (openProbe !== null) return;
  if (seq < PROBE_FIRST_SEQ || seq > PROBE_LAST_SEQ || seq % PROBE_CHECK_EVERY !== 0) return;
  if (BigInt(fillsSeen) * WINDOW_BARS >= PACE_TRADES * BigInt(seq)) return;

  // Calmer name first: smaller 60-bar move in bps of its own price,
  // compared cross-multiplied so no division rounds the ranking.
  const ranked = [...PROBE_POOL].sort((a, b) => {
    const move = (t: Ticker): { num: bigint; den: bigint } => {
      const c = ledgers.get(t)!.closes;
      if (c.length <= 60) return { num: 0n, den: 1n };
      const d = c[c.length - 1] - c[c.length - 61];
      return { num: d < 0n ? -d : d, den: c[c.length - 61] };
    };
    const ma = move(a);
    const mb = move(b);
    const lhs = ma.num * mb.den;
    const rhs = mb.num * ma.den;
    return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
  });
  for (const ticker of ranked) {
    const led = ledgers.get(ticker)!;
    if (led.closes.length === 0 || led.buysInFlight > 0) continue;
    const pos = state.positions.get(ticker);
    const v = pos === undefined ? 0n : state.value(ticker, pos.qty);
    if (v * 100n <= state.equity * NAME_CAP_PCT && desk.buy(ticker, PROBE_NOTIONAL, 'probe')) break;
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    ingestFills(batch);
    const desk = new Desk(state);
    for (const ticker of TICKERS) stepTicker(state, batch, desk, ticker);
    probeStep(state, desk);
    return desk.orders;
  },
});
