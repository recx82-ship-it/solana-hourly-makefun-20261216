// Solana hourly bars sprint (bars-replay/v1): long-only trend/momentum rotation
// over the 72 scored hourly bars, built to beat the equal-weight buy-and-hold
// baseline rather than to track it.
//
// Idea: buy-and-hold is fully invested in all seven assets from the first bar,
// so beating it needs asymmetry — be concentrated (up to the 25% weight cap)
// in the strongest names when the tape is rising, and be mostly in cash when it
// is falling, since a flat book beats a falling baseline for free. Round-trip
// costs are ~30 bps (10 fee + 5 slippage each way, plus pool impact), so the
// bot trades on multi-hour momentum, not single-bar noise, and uses hysteresis
// (a stickiness bonus for held names, minimum rebalance sizes, cooldowns) to
// avoid churn. Exits are deliberately patient: tight stops whipsaw hourly
// crypto, so the stop is wide and rotation happens on a 12-bar cadence.
//
// Per symbol, from closes only (no lookahead; orders fill at the next open):
//   score = vol-normalised blend of 6h/12h/24h returns + EMA(6)/EMA(18) trend.
// Entry needs positive 12h momentum, a rising fast EMA, and no vertical chase.
// Exposure scales with market breadth; weights are volatility-aware and capped.
// Exits run every bar: a wide volatility-scaled stop-loss, a trailing
// take-profit once a position is well in profit, and trend-break/collapse
// exits. With no warm-up history the bot starts from a diversified starter
// book instead of sitting in cash through a possible opening rally. A
// small-probe safeguard guarantees the 8-trade guardrail even in a tape too
// weak to hold, and no new buys are opened in the last bars of the window.

import { runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

const MAX_POSITIONS = 5; // fewer than the 7-asset universe, so rotation matters
const REBALANCE_EVERY = 12; // bars between entry/rebalance decisions
const MIN_TRADE_GAP = 0.05; // only resize when >5% of equity away from target
const BUY_SLIPPAGE_BPS = 80; // refuse to chase a gap at the next open
const SELL_SLIPPAGE_BPS = 150;
const STOP_SLIPPAGE_BPS = 300; // exits matter more than price
const PROBE_WEIGHT = 0.02; // guardrail probe size, fraction of equity

interface Features {
  symbol: string;
  price: number;
  ret3: number;
  ret6: number;
  ret12: number;
  ret24: number;
  emaFast: number;
  emaSlow: number;
  vol: number; // stdev of hourly log returns, floored
  score: number;
  qualifies: boolean;
  holdable: boolean;
}

const closes = new Map<string, number[]>();
const peaks = new Map<string, number>(); // best close since a position was held
const cooldownUntil = new Map<string, number>(); // scored bar index
let ordersSent = 0;
let pendingTopUp = false; // sells were sent; re-check buys once proceeds land
let started = false;

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i++) acc = values[i] * k + acc * (1 - k);
  return acc;
}

function features(state: BarsState, symbol: string): Features | null {
  const series = closes.get(symbol) ?? [];
  const clean = series.filter((v) => Number.isFinite(v) && v > 0);
  if (clean.length === 0 || state.close(symbol) === null) return null;
  const price = clean[clean.length - 1];
  const ret = (bars: number) => {
    const back = clean[Math.max(0, clean.length - 1 - bars)];
    return back > 0 ? price / back - 1 : 0;
  };
  const rets: number[] = [];
  for (let i = Math.max(1, clean.length - 24); i < clean.length; i++) {
    rets.push(Math.log(clean[i] / clean[i - 1]));
  }
  const mean = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const variance = rets.length
    ? rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length
    : 0;
  const vol = Math.max(0.0015, Math.sqrt(variance));
  const emaFast = ema(clean, 6);
  const emaSlow = ema(clean, 18);
  const ret3 = ret(3);
  const ret6 = ret(6);
  const ret12 = ret(12);
  const ret24 = ret(24);
  const momentum = 0.25 * ret6 + 0.35 * ret12 + 0.4 * ret24;
  const trend = Math.max(-1, Math.min(1, (emaFast / emaSlow - 1) / (2 * vol)));
  const score = momentum / (vol * Math.sqrt(12)) + 0.35 * trend;
  const notVertical = ret3 < Math.max(0.02, 5 * vol);
  const qualifies =
    clean.length >= 7 &&
    emaFast > emaSlow * 0.998 &&
    (ret12 > 0.006 || (ret6 > 0.008 && ret12 > 0.002)) &&
    notVertical &&
    ret24 > -0.005;
  const holdable = emaFast > emaSlow * 0.998 && ret12 > -0.006 && score > 0;
  return { symbol, price, ret3, ret6, ret12, ret24, emaFast, emaSlow, vol, score, qualifies, holdable };
}

/** Average entry price (USDC per unit) of a held position, fees included. */
function entryPrice(state: BarsState, symbol: string): number | null {
  const pos = state.positions.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!pos || !meta || pos.qty === 0n) return null;
  return (Number(pos.cost) / Number(pos.qty)) * 10 ** (meta.qty_scale - state.hello.capital.quote_scale);
}

function sellAll(state: BarsState, symbol: string, slippageBps: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  ordersSent++;
  peaks.delete(symbol);
  return { side: "sell", symbol, qty: pos.qty, max_slippage_bps: slippageBps };
}

await runBars({
  onBatch(state, batch) {
    // Record this bar's closes (carry the last close over a missing bar).
    const barBySymbol = new Map(batch.bars.map((b) => [b.symbol, b]));
    for (const { symbol, price_scale } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const bar = barBySymbol.get(symbol);
      if (bar) series.push(Number(BigInt(bar.c)) / 10 ** price_scale);
      else if (series.length) series.push(series[series.length - 1]);
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];

    const scored = batch.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const all = state.hello.symbols
      .map((s) => features(state, s.symbol))
      .filter((f): f is Features => f !== null);
    const bySymbol = new Map(all.map((f) => [f.symbol, f]));
    const orders: OrderInput[] = [];

    // --- Exits, checked every bar -------------------------------------------
    for (const symbol of [...state.positions.keys()]) {
      const f = bySymbol.get(symbol);
      const entry = entryPrice(state, symbol);
      if (!f || entry === null) continue;
      const peak = Math.max(peaks.get(symbol) ?? f.price, f.price);
      peaks.set(symbol, peak);
      const pnl = f.price / entry - 1;
      const stopLoss = pnl < -Math.max(0.035, 4 * f.vol);
      const trailing =
        peak / entry - 1 > 0.06 && f.price < peak * (1 - Math.max(0.025, 3 * f.vol));
      const trendBreak =
        (closes.get(symbol) ?? []).length >= 13 && f.emaFast < f.emaSlow * 0.99 && f.ret6 < -0.015;
      const collapse = f.ret12 < -0.04 && f.ret3 < 0;
      if (stopLoss || trailing || trendBreak || collapse) {
        const order = sellAll(state, symbol, stopLoss || collapse ? STOP_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS);
        if (order) {
          orders.push(order);
          cooldownUntil.set(symbol, scored + (trailing ? 6 : 12));
          pendingTopUp = true;
        }
      }
    }
    const exited = new Set(orders.map((o) => o.symbol));

    // --- Guardrail probes: never finish under the 8-trade minimum ----------
    // Only when the tape gave us nothing to hold; tiny SOL round-trips cost a
    // few bps of the probe, not of the book.
    const probeSymbol = bySymbol.has("SOL") ? "SOL" : all[0]?.symbol;
    const onlyProbeHeld =
      state.positions.size === 0 ||
      (state.positions.size === 1 && probeSymbol !== undefined && state.positions.has(probeSymbol));
    if (ordersSent < 8 && scored >= 54 && onlyProbeHeld) {
      const probe = probeSymbol;
      if (probe && !exited.has(probe)) {
        const held = state.positions.get(probe);
        if (held && held.qty > 0n) {
          const order = sellAll(state, probe, SELL_SLIPPAGE_BPS);
          if (order) orders.push(order);
        } else {
          const notional = BigInt(Math.floor(equity * PROBE_WEIGHT));
          if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && notional < state.cash) {
            ordersSent++;
            orders.push({ side: "buy", symbol: probe, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
          }
        }
        return orders;
      }
    }

    // --- Entries / rebalance --------------------------------------------------
    const firstBar = !started;
    started = true;
    const due = firstBar || pendingTopUp || scored % REBALANCE_EVERY === 0;
    if (!due) return orders;
    pendingTopUp = false;

    const historyBars = Math.max(0, ...all.map((f) => (closes.get(f.symbol) ?? []).length));
    const targets = new Map<string, number>(); // symbol -> target weight

    if (historyBars < 7 && firstBar) {
      // No warm-up history to judge by: start as a diversified book (like the
      // baseline) and let the rotation take over as bars arrive, instead of
      // sitting in cash through a possible opening rally.
      const priced = all.slice(0, state.hello.caps.max_open_positions);
      for (const f of priced) targets.set(f.symbol, 0.42 / Math.max(1, priced.length));
    } else {
      const breadth = all.length
        ? all.filter((f) => f.emaFast > f.emaSlow).length / all.length
        : 0;
      const sortedRet12 = [...all].map((f) => f.ret12).sort((a, b) => a - b);
      const medianRet12 = sortedRet12.length ? sortedRet12[Math.floor(sortedRet12.length / 2)] : 0;

      // Held names get a stickiness bonus so near-ties don't churn the book.
      const ranked = [...all]
        .filter((f) => (cooldownUntil.get(f.symbol) ?? -1) <= scored && !exited.has(f.symbol))
        .map((f) => ({ f, rank: f.score + (state.positions.has(f.symbol) ? 0.45 : 0) }))
        .sort((a, b) => b.rank - a.rank);
      const chosen = ranked
        .filter(({ f }) => (f.qualifies && f.score > 0.45) || (state.positions.has(f.symbol) && f.holdable))
        .slice(0, MAX_POSITIONS)
        .map(({ f }) => f);

      let exposure = 0;
      if (chosen.length > 0) {
        if (breadth >= 0.57 && medianRet12 > 0) exposure = 0.98;
        else if (breadth >= 0.43 && medianRet12 > -0.004) exposure = 0.85;
        else if (chosen[0].score > 1.2) exposure = 0.6; // lone strong name in a weak tape
        else exposure = 0.4;
        // Never promise more than the weight cap allows the chosen names to hold.
        exposure = Math.min(exposure, chosen.length * (state.hello.caps.max_weight_bps / 10_000) * 0.98);
      }

      if (exposure > 0) {
        // Volatility-aware weights: calmer names carry more, stronger scores a
        // little more, nobody past the cap.
        const raw = chosen.map((f) => {
          const volPart = Math.max(0.6, Math.min(1.6, 0.012 / f.vol));
          const scorePart = 0.7 + 0.3 * Math.max(0, Math.min(2, f.score));
          return { symbol: f.symbol, weight: volPart * scorePart };
        });
        const cap = (state.hello.caps.max_weight_bps / 10_000) * 0.98;
        let remaining = exposure;
        let pool = [...raw];
        while (pool.length > 0 && remaining > 0) {
          const total = pool.reduce((a, r) => a + r.weight, 0);
          const capped = pool.filter((r) => (remaining * r.weight) / total > cap);
          if (capped.length === 0) {
            for (const r of pool) targets.set(r.symbol, (remaining * r.weight) / total);
            break;
          }
          for (const r of capped) {
            targets.set(r.symbol, cap);
            remaining -= cap;
          }
          pool = pool.filter((r) => !capped.includes(r));
        }
      }
    }

    // Sell held names the target no longer wants (exits above already ran).
    for (const symbol of [...state.positions.keys()]) {
      if (exited.has(symbol) || targets.has(symbol)) continue;
      const order = sellAll(state, symbol, SELL_SLIPPAGE_BPS);
      if (order) {
        orders.push(order);
        cooldownUntil.set(symbol, scored + 12); // no flip-flopping back in
        pendingTopUp = true; // proceeds fund buys next bar
      }
    }

    // Buy toward target weights with the cash actually on hand.
    let cashLeft = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const rankedTargets = [...targets.entries()].sort((a, b) => b[1] - a[1]);
    for (const [symbol, weight] of rankedTargets) {
      if (scored >= 68) break; // too late to earn back round-trip costs
      if (exited.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      const currentValue = pos ? Number(state.value(symbol, pos.qty)) : 0;
      const gap = weight * equity - currentValue;
      if (gap < MIN_TRADE_GAP * equity) continue;
      let notional = BigInt(Math.floor(Math.min(gap, Number(cashLeft) * 0.995)));
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      // Keep pool impact small relative to the expected move.
      const impact = state.impactBps(symbol, notional);
      if (impact !== null && impact > 40n && impact > 0n) {
        notional = (notional * 40n) / impact;
      }
      if (notional < minNotional || notional <= 0n) continue;
      ordersSent++;
      cashLeft -= notional;
      if (!peaks.has(symbol)) {
        const f = bySymbol.get(symbol);
        if (f) peaks.set(symbol, f.price);
      }
      orders.push({ side: "buy", symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
