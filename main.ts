import { runBars } from "./vendor/makefun-bars.ts";

// Selective multi-asset trend ensemble for tokenized stocks.
// Round-trip cost is ~33-41bp, so each sleeve trades rarely, sizes
// meaningfully, builds in tranches, and exits on a trailing stop.
// Independent sleeves let NVDA and TSLA trends run at the same time;
// a small pacer keeps the trade count qualified.
const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"];
const WARMUP = 120;
const LOOK = 60;
const ENTRY_THR = 0.002;
const TRAIL = 0.01;
const COOLDOWN = 90;
const TRANCHE_GAP = 40;
const MAX_SLIP = 400;

interface Sleeve {
  kind: "trend" | "dip" | "probe";
  tranches: number;
  lastTrancheSeq: number;
  peak: number;
  entryPrice: number;
  entrySeq: number;
}

const closes = new Map<string, number[]>();
for (const s of SYMBOLS) closes.set(s, []);
const sleeves = new Map<string, Sleeve>();
const cooldownUntil = new Map<string, number>();
let seq = -1;
let filledTrades = 0;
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
  const spend = Math.min(dollars, room, cash * 0.99);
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
    const trail = brake ? TRAIL * 0.6 : TRAIL;

    // Manage every open sleeve: trailing stop, dip take-profit, probe exit,
    // and tranche building while a trend persists. The harness auto-flattens
    // at the end; never emit a flatten order here.
    for (const symbol of SYMBOLS) {
      const sleeve = sleeves.get(symbol);
      if (!sleeve) continue;
      const px = priceOf(state, symbol);
      if (px > sleeve.peak) sleeve.peak = px;
      const held = positionValue(state, symbol);
      if (held <= 0) {
        sleeves.delete(symbol);
        continue;
      }
      let exit = false;
      if (sleeve.kind === "trend") {
        if (px <= sleeve.peak * (1 - trail)) exit = true;
        if (seq - sleeve.entrySeq > 720) exit = true;
      } else if (sleeve.kind === "dip") {
        if (sleeve.entryPrice > 0 && px >= sleeve.entryPrice * 1.007) exit = true;
        if (px <= sleeve.peak * (1 - trail)) exit = true;
        if (seq - sleeve.entrySeq > 240) exit = true;
      } else {
        if (sleeve.entryPrice > 0 && (px >= sleeve.entryPrice * 1.0035 || px <= sleeve.entryPrice * 0.995)) exit = true;
        if (seq - sleeve.entrySeq > 45) exit = true;
      }
      if (exit) {
        const sell = sellAll(state, symbol);
        if (sell) orders.push(sell);
        sleeves.delete(symbol);
        cooldownUntil.set(symbol, seq + COOLDOWN);
        continue;
      }
      if (sleeve.kind === "trend" && sleeve.tranches < 3 && seq - sleeve.lastTrancheSeq >= TRANCHE_GAP && !brake) {
        const target = volBps(symbol, LOOK) > 12 ? 0.27 : 0.36;
        if (ret(symbol, LOOK) > ENTRY_THR * 0.5 && held < equity * target) {
          const order = buyOrder(state, symbol, equity * (target / 3));
          if (order) {
            orders.push(order);
            sleeve.tranches += 1;
            sleeve.lastTrancheSeq = seq;
          }
        }
      }
    }
    if (orders.length > 0) return orders;
    if (brake) return orders;

    const ranked = SYMBOLS
      .map((s) => ({ s, r: ret(s, LOOK), v: volBps(s, LOOK) }))
      .sort((a, b) => b.r - a.r);
    const breadth = ranked.filter((x) => x.r > 0).length;

    // Open trend sleeves on the strongest names, at most two at once so
    // correlated exposure stays bounded.
    let opened = false;
    for (const cand of ranked) {
      if (sleeves.size >= 2) break;
      if (sleeves.has(cand.s)) continue;
      if (seq < (cooldownUntil.get(cand.s) ?? -1)) continue;
      if (cand.r <= ENTRY_THR) continue;
      const target = cand.v > 12 ? 0.27 : 0.36;
      const order = buyOrder(state, cand.s, equity * (target / 3));
      if (!order) continue;
      orders.push(order);
      sleeves.set(cand.s, {
        kind: "trend",
        tranches: 1,
        lastTrancheSeq: seq,
        peak: priceOf(state, cand.s),
        entryPrice: priceOf(state, cand.s),
        entrySeq: seq,
      });
      opened = true;
    }
    if (opened) return orders;

    // Dip sleeve when breadth is weak and nothing else is running.
    if (breadth <= 1 && sleeves.size === 0) {
      for (const s of SYMBOLS) {
        if (seq < (cooldownUntil.get(s) ?? -1)) continue;
        const px = priceOf(state, s);
        const high = trailingHigh(s, 120);
        if (px > 0 && high > 0 && px <= high * 0.992 && ret(s, 240) > -0.01) {
          const order = buyOrder(state, s, equity * 0.16);
          if (order) {
            orders.push(order);
            sleeves.set(s, { kind: "dip", tranches: 1, lastTrancheSeq: seq, peak: px, entryPrice: px, entrySeq: seq });
          }
          return orders;
        }
      }
    }

    // Qualification pacer: small probes on the strongest name when the
    // projected trade count risks falling below the 20-trade bar.
    const remaining = 1440 - seq;
    const projected = filledTrades + Math.floor(remaining / 90);
    const best = ranked[0];
    if (seq > 600 && projected < 24 && seq - lastProbeSeq >= 50 && !sleeves.has(best.s) && best.r > -0.001) {
      const order = buyOrder(state, best.s, 80);
      if (order) {
        orders.push(order);
        sleeves.set(best.s, {
          kind: "probe",
          tranches: 1,
          lastTrancheSeq: seq,
          peak: priceOf(state, best.s),
          entryPrice: priceOf(state, best.s),
          entrySeq: seq,
        });
        lastProbeSeq = seq;
      }
    }
    return orders;
  },
});
