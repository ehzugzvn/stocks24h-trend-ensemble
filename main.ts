import { runBars } from "./vendor/makefun-bars.ts";

// Sunsteps-style selective trend ensemble for tokenized stocks.
// Hour-scale trend capture only: round-trip cost is ~33-41bp, so the bot
// trades rarely, sizes large, builds in tranches, and lets a trailing stop
// harvest trend episodes. A small pacer sleeve keeps the trade count
// qualified without spamming.
const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"];
const WARMUP = 180;
const LOOK = 60;
const ENTRY_THR = 0.002;
const TRAIL = 0.01;
const COOLDOWN = 45;
const TRANCHE_GAP = 25;
const MAX_SLIP = 400;

const closes = new Map<string, number[]>();
for (const s of SYMBOLS) closes.set(s, []);
let seq = -1;
let filledTrades = 0;
let active: string | null = null;
let activeKind: "trend" | "dip" | "probe" = "trend";
let tranches = 0;
let lastTrancheSeq = -999;
let peak = 0;
let entryPrice = 0;
let entrySeq = -999;
let cooldownUntil = -1;
let lastProbeSeq = -999;

function priceOf(state: any, symbol: string): number {
  const bar = state.latest.get(symbol);
  if (!bar) return 0;
  const meta = state.symbols.get(symbol);
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function ret(symbol: string, look: number): number {
  const h = closes.get(symbol)!;
  if (h.length <= look) return 0;
  const past = h[h.length - 1 - look];
  return past > 0 ? h[h.length - 1] / past - 1 : 0;
}

function volBps(symbol: string, look: number): number {
  const h = closes.get(symbol)!;
  if (h.length <= look) return 0;
  const rets: number[] = [];
  for (let i = h.length - look; i < h.length; i++) {
    if (h[i - 1] > 0) rets.push(h[i] / h[i - 1] - 1);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance) * 10000;
}

function trailingHigh(symbol: string, look: number): number {
  const h = closes.get(symbol)!;
  return Math.max(...h.slice(-look));
}

function positionValue(state: any, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos) return 0;
  return Number(state.value(symbol, pos.qty)) / 1e6;
}

function buyOrder(state: any, symbol: string, dollars: number): any {
  const room = Number(state.weightRoom(symbol)) / 1e6;
  const cash = Number(state.cash) / 1e6;
  const spend = Math.min(dollars, room, cash * 0.995);
  if (spend < 5) return null;
  return {
    side: "buy",
    symbol,
    notional_quote_units: BigInt(Math.floor(spend * 1e6)),
    max_slippage_bps: MAX_SLIP,
  };
}

function sellAll(state: any, symbol: string): any {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty <= 0n) return null;
  return { side: "sell", symbol, qty: pos.qty, max_slippage_bps: MAX_SLIP };
}

await runBars({
  onBatch(state: any, batch: any) {
    seq = batch.seq;
    for (const fill of batch.fills || []) {
      if (fill.status === "filled") filledTrades += 1;
    }
    for (const bar of batch.bars || []) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta || !closes.has(bar.symbol)) continue;
      closes.get(bar.symbol)!.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
    }
    const orders: any[] = [];
    if (state.warmingUp || seq < WARMUP) return orders;
    const equity = Number(state.equity) / 1e6;
    const brake = equity < 940;

    // Manage the active position first: trailing stop / dip take-profit /
    // probe time exit. The harness auto-flattens at the end; never flatten here.
    if (active) {
      const px = priceOf(state, active);
      if (px > peak) peak = px;
      const held = positionValue(state, active);
      const trail = brake ? TRAIL * 0.6 : TRAIL;
      let exit = false;
      if (held <= 0) {
        active = null;
        tranches = 0;
      } else if (activeKind === "trend") {
        if (px <= peak * (1 - trail)) exit = true;
        if (seq - entrySeq > 600) exit = true;
      } else if (activeKind === "dip") {
        if (entryPrice > 0 && px >= entryPrice * 1.007) exit = true;
        if (px <= peak * (1 - trail)) exit = true;
        if (seq - entrySeq > 240) exit = true;
      } else {
        if (entryPrice > 0 && (px >= entryPrice * 1.0035 || px <= entryPrice * 0.995)) exit = true;
        if (seq - entrySeq > 45) exit = true;
      }
      if (exit && active) {
        const sell = sellAll(state, active);
        if (sell) orders.push(sell);
        active = null;
        tranches = 0;
        cooldownUntil = seq + COOLDOWN;
        return orders;
      }
      // Build trend position in tranches while the trend persists.
      if (active && activeKind === "trend" && tranches < 3 && seq - lastTrancheSeq >= TRANCHE_GAP && !brake) {
        const target = volBps(active, LOOK) > 12 ? 0.36 : 0.48;
        if (ret(active, LOOK) > ENTRY_THR * 0.5 && held < equity * target) {
          const order = buyOrder(state, active, equity * (target / 3));
          if (order) {
            orders.push(order);
            tranches += 1;
            lastTrancheSeq = seq;
          }
        }
      }
      return orders;
    }

    if (seq < cooldownUntil || brake) return orders;

    // Rank assets by 60-minute relative strength.
    const ranked = SYMBOLS
      .map((s) => ({ s, r: ret(s, LOOK), v: volBps(s, LOOK) }))
      .sort((a, b) => b.r - a.r);
    const best = ranked[0];
    const breadth = ranked.filter((x) => x.r > 0).length;

    if (best.r > ENTRY_THR && breadth >= 2) {
      const target = best.v > 12 ? 0.36 : 0.48;
      const order = buyOrder(state, best.s, equity * (target / 3));
      if (order) {
        orders.push(order);
        active = best.s;
        activeKind = "trend";
        tranches = 1;
        lastTrancheSeq = seq;
        entrySeq = seq;
        entryPrice = priceOf(state, best.s);
        peak = entryPrice;
      }
      return orders;
    }

    // Dip sleeve when breadth is weak: buy a controlled dip in a name whose
    // longer trend is not collapsing.
    if (breadth <= 1) {
      for (const s of SYMBOLS) {
        const px = priceOf(state, s);
        const high = trailingHigh(s, 120);
        if (px > 0 && high > 0 && px <= high * 0.992 && ret(s, 240) > -0.01) {
          const order = buyOrder(state, s, equity * 0.24);
          if (order) {
            orders.push(order);
            active = s;
            activeKind = "dip";
            tranches = 1;
            lastTrancheSeq = seq;
            entrySeq = seq;
            entryPrice = px;
            peak = px;
          }
          return orders;
        }
      }
    }

    // Qualification pacer: small economic probes on the strongest name when
    // the projected trade count risks falling below the 20-trade bar.
    const remaining = 1440 - seq;
    const projected = filledTrades + Math.floor(remaining / 90);
    if (seq > 720 && projected < 22 && seq - lastProbeSeq >= 60 && best.r > -0.001) {
      const order = buyOrder(state, best.s, 80);
      if (order) {
        orders.push(order);
        active = best.s;
        activeKind = "probe";
        tranches = 1;
        lastTrancheSeq = seq;
        lastProbeSeq = seq;
        entrySeq = seq;
        entryPrice = priceOf(state, best.s);
        peak = entryPrice;
      }
    }
    return orders;
  },
});
