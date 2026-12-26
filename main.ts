// Solana hourly rotation bot: cash by default, two confirmed sleeves.
//
// The scored window is 72 hourly bars that do not exist yet when this is
// submitted, across FARTCOIN / JITOSOL / POPCAT / RAY / SOL / WETH / WIF,
// long only, at most 25% of equity in one name, $10,000 starting cash.
// Costs are 10 bps fee and 5 bps slippage per side plus constant-product
// pool impact, which grows with the square of trade size: at a $2,000
// ticket impact is roughly 15 bps, at $2,500 it is nearer 20. Position
// sizes below keep tickets in the cheaper region. Ranking is net PnL and
// a prize requires beating equal-weight buy-and-hold, so the bot is built
// around regime selection rather than prediction:
//
//   starter   The window opens cold, with no history to signal from. On
//             the first tradable bar the bot buys 3.5% of equity in every
//             name (24.5% invested). If the tape rallies from the open,
//             this captures a quarter of it while signals form; if it
//             falls, the loss is a quarter of buy-and-hold's. At the 6h
//             and 12h reviews the starter is sold unless a sleeve below
//             has confirmed or the tape is still rising, and its round
//             trip alone satisfies the minimum-trades guardrail.
//   rebound   Median 24h return below -5% with the median 3h return back
//             above -1%: a washout whose selling is easing. Buys the four
//             names scoring best on oversold depth plus 3h turn, each
//             divided by realised volatility, at 17% of equity. Held
//             through chop for up to 24h; exits on a +3% median gain, a
//             4.5% per-name trailing stop, a renewed basket crash
//             (median 3h below -1.8%), or the time stop.
//   trend     Median 12h return above +1%, median 6h positive, and at
//             least four of seven names above their 12-bar EMA; or a
//             breakout, median 6h above +1.2% with breadth five or more.
//             Holds the top four names by volatility-normalised blend of
//             6h, 12h and 24h momentum at 20% each. Exits when the median
//             6h return falls below -0.8% or breadth collapses to two.
//
// Turnover is rationed because a round trip costs about 60 bps all-in at
// these sizes: targets review every six bars, fresh entries from flat may
// trigger every three, a name trades only when it sits more than 4% of
// equity from its target, held names get a ranking bonus so near-ties do
// not rotate, sells settle one bar before the buys they fund, and a
// six-bar cooldown follows every full exit. A held name falling more
// than 4% in 6h is sold on its own, whatever the basket is doing.
//
// Everything is a pure function of bars already received: no clock, no
// randomness, no environment. Orders decided on a bar fill at the next
// bar's open under the harness's one-bar latency. Buy orders cap
// slippage at 500 bps so a gap cannot force a bad entry; sells are
// uncapped so exits always fill. The wire protocol is implemented
// directly: one JSON hello, then a reply per batch echoing its seq.

import { createInterface } from 'node:readline';

const CFG = {
  starterW: 0.035,
  topN: 4,
  trendW: 0.2,
  reboundW: 0.17,
  delta: 0.04,
  trail: 0.045,
  washoutR24: -0.05,
  washoutR3: -0.01,
  trendR12: 0.01,
  breakoutR6: 0.012,
  reboundHoldH: 24,
  reboundTakeProfit: 0.03,
  crashR3: -0.018,
  trendExitR6: -0.008,
  nameStopR6: -0.04,
  cooldownH: 6,
  incumbentBonus: 0.25,
  buySlipBps: 500,
  sellSlipBps: 10_000,
} as const;

type Sleeve = 'starter' | 'trend' | 'rebound';
type Order = Record<string, string | number>;

interface SymbolMeta { symbol: string; price_scale: number; qty_scale: number }
interface Hello {
  symbols: SymbolMeta[];
  warmup_bars?: number;
  capital: { quote_scale: number };
  caps: { max_orders_per_bar: number };
  fees: { min_notional_quote_units: string };
}
interface Batch {
  seq: number;
  bars: { symbol: string; c: string }[];
  fills: { status: string }[];
  account: {
    cash_quote_units: string;
    equity_quote_units: string;
    positions: { symbol: string; qty: string }[];
  };
}

const medianOf = (xs: number[]): number => {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

class Bot {
  private hello: Hello | null = null;
  private warmup = 0;
  private quoteScale = 6;
  private readonly meta = new Map<string, SymbolMeta>();
  private readonly closes = new Map<string, number[]>();
  private readonly peakValue = new Map<string, number>();
  private sleeve: Sleeve | null = null;
  private sleeveSince = -99;
  private cooldownUntil = -1;
  private queued: { target: Map<string, number>; sleeve: Sleeve } | null = null;
  private seq = 0;
  private fillsSeen = 0;
  private guardUsed = false;

  onHello(hello: Hello): void {
    this.hello = hello;
    this.warmup = hello.warmup_bars ?? 0;
    this.quoteScale = hello.capital.quote_scale;
    for (const s of hello.symbols) {
      this.meta.set(s.symbol, s);
      this.closes.set(s.symbol, []);
    }
  }

  private symbols(): string[] {
    return this.hello!.symbols.map((s) => s.symbol);
  }
  private history(symbol: string): number[] {
    return this.closes.get(symbol)!;
  }
  private lastClose(symbol: string): number {
    const c = this.history(symbol);
    return c[c.length - 1]!;
  }
  private change(symbol: string, hours: number): number {
    const c = this.history(symbol);
    return c[c.length - 1]! / c[Math.max(0, c.length - 1 - hours)]! - 1;
  }
  private volatility(symbol: string): number {
    const c = this.history(symbol);
    const from = Math.max(1, c.length - 24);
    const rets: number[] = [];
    for (let j = from; j < c.length; j++) rets.push(Math.log(c[j]! / c[j - 1]!));
    if (rets.length < 3) return 0.008;
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
    return Math.max(Math.sqrt(variance), 0.002);
  }
  private aboveEma(symbol: string): boolean {
    const c = this.history(symbol);
    const alpha = 2 / 13;
    let ema = c[0]!;
    for (let j = 1; j < c.length; j++) ema = alpha * c[j]! + (1 - alpha) * ema;
    return c[c.length - 1]! > ema;
  }

  /** Median return per horizon plus breadth, the regime summary. */
  private regime(): { med: Map<number, number>; breadth: number } {
    const med = new Map<number, number>();
    for (const h of [3, 6, 12, 24]) {
      med.set(h, medianOf(this.symbols().map((s) => this.change(s, h))));
    }
    return { med, breadth: this.symbols().filter((s) => this.aboveEma(s)).length };
  }

  /** The sleeve the tape currently justifies, with its target weights. */
  private wanted(rel: number, held: Set<string>):
    { target: Map<string, number>; sleeve: Sleeve } | null {
    const symbols = this.symbols();
    if (rel === 0) {
      return { target: new Map(symbols.map((s) => [s, CFG.starterW])), sleeve: 'starter' };
    }
    if (rel <= this.cooldownUntil) return null;
    const seen = this.history(symbols[0]!).length;
    const { med, breadth } = this.regime();
    const bonus = (s: string): number => (held.has(s) ? CFG.incumbentBonus : 0);

    if (seen >= 13 && med.get(24)! < CFG.washoutR24 && med.get(3)! > CFG.washoutR3) {
      const score = (s: string): number =>
        Math.min(-this.change(s, 24), 0.18) / (this.volatility(s) * 4.9) +
        this.change(s, 3) / (this.volatility(s) * 1.73) + bonus(s);
      const ranked = [...symbols].sort((a, b) => score(b) - score(a));
      return {
        target: new Map(ranked.slice(0, CFG.topN).map((s) => [s, CFG.reboundW])),
        sleeve: 'rebound',
      };
    }

    const confirmed = med.get(12)! > CFG.trendR12 && med.get(6)! > 0 && breadth >= 4;
    const breakout = med.get(6)! > CFG.breakoutR6 && breadth >= 5;
    if (seen >= 7 && (confirmed || breakout)) {
      const score = (s: string): number =>
        (0.4 * this.change(s, 6) + 0.4 * this.change(s, 12) + 0.2 * this.change(s, 24)) /
          (this.volatility(s) * 3.464) + bonus(s);
      const picks = [...symbols]
        .sort((a, b) => score(b) - score(a))
        .slice(0, CFG.topN)
        .filter((s) => score(s) > CFG.incumbentBonus);
      if (picks.length > 0) {
        return { target: new Map(picks.map((s) => [s, CFG.trendW])), sleeve: 'trend' };
      }
    }
    return null;
  }

  onBatch(batch: Batch): Order[] {
    for (const bar of batch.bars) this.history(bar.symbol)?.push(Number(BigInt(bar.c)));
    this.fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;
    const rel = batch.seq - this.warmup;
    if (rel < 0) return [];

    const equity = Number(BigInt(batch.account.equity_quote_units));
    const cash = Number(BigInt(batch.account.cash_quote_units));
    const held = new Map<string, { qty: string; value: number }>();
    for (const p of batch.account.positions) {
      const meta = this.meta.get(p.symbol)!;
      const value = Number(BigInt(p.qty)) * this.lastClose(p.symbol) *
        10 ** (this.quoteScale - meta.qty_scale - meta.price_scale);
      if (value > 0) held.set(p.symbol, { qty: p.qty, value });
    }
    const { med, breadth } = this.regime();
    const id = (): string => `o${++this.seq}`;
    const sell = (symbol: string, qty: string): Order => ({
      side: 'sell', client_id: id(), symbol, qty, max_slippage_bps: CFG.sellSlipBps,
    });
    const buysToward = (target: Map<string, number>): Order[] => {
      const orders: Order[] = [];
      let spendable = cash * 0.98;
      const floor = Math.max(
        Number(BigInt(this.hello!.fees.min_notional_quote_units)),
        50 * 10 ** this.quoteScale,
      );
      for (const [symbol, weight] of target) {
        const current = (held.get(symbol)?.value ?? 0) / equity;
        if (weight - current <= Math.min(CFG.delta, weight / 2)) continue;
        const notional = Math.min((weight - current) * equity, spendable);
        if (notional < floor) continue;
        spendable -= notional;
        orders.push({
          side: 'buy', client_id: id(), symbol,
          notional_quote_units: String(Math.floor(notional)),
          max_slippage_bps: CFG.buySlipBps,
        });
      }
      return orders;
    };

    // Buys that last bar's sells were funding.
    if (this.queued) {
      const { target, sleeve } = this.queued;
      this.queued = null;
      if (med.get(3)! < CFG.crashR3) return [];
      const orders = buysToward(target);
      if (orders.length > 0) {
        this.sleeve = sleeve;
        this.sleeveSince = rel;
        this.peakValue.clear();
      }
      return orders;
    }

    // Exits, checked every bar.
    if (held.size > 0 && rel > 0) {
      let exitAll = false;
      if (this.sleeve !== 'starter' && med.get(3)! < CFG.crashR3) exitAll = true;
      if (this.sleeve === 'trend' && rel - this.sleeveSince >= 3 &&
          (med.get(6)! < CFG.trendExitR6 || breadth <= 2)) exitAll = true;
      if (this.sleeve === 'rebound' && rel - this.sleeveSince >= CFG.reboundHoldH) exitAll = true;
      if (this.sleeve === 'rebound' && rel > this.sleeveSince) {
        const back = rel - this.sleeveSince;
        const gains = [...held.keys()].map((s) => {
          const c = this.history(s);
          return c[c.length - 1]! / c[Math.max(0, c.length - 1 - back)]! - 1;
        });
        if (gains.length > 0 && medianOf(gains) > CFG.reboundTakeProfit) exitAll = true;
      }
      const orders: Order[] = [];
      for (const [symbol, p] of held) {
        this.peakValue.set(symbol, Math.max(this.peakValue.get(symbol) ?? p.value, p.value));
        const trailed = p.value > 300 * 10 ** this.quoteScale &&
          p.value < this.peakValue.get(symbol)! * (1 - CFG.trail);
        const collapsing = this.sleeve !== 'starter' && this.change(symbol, 6) < CFG.nameStopR6;
        if (exitAll || trailed || collapsing) orders.push(sell(symbol, p.qty));
      }
      if (orders.length > 0) {
        if (exitAll) {
          this.sleeve = null;
          this.cooldownUntil = rel + CFG.cooldownH;
          this.peakValue.clear();
        }
        return orders;
      }
    }

    // Guardrail insurance if fills somehow never landed.
    if (rel === 54 && this.fillsSeen < 6 && !this.guardUsed) {
      this.guardUsed = true;
      return this.symbols().slice(0, 4).map((symbol) => ({
        side: 'buy', client_id: id(), symbol,
        notional_quote_units: String(60 * 10 ** this.quoteScale),
        max_slippage_bps: CFG.buySlipBps,
      }));
    }

    const review = rel === 0 || rel % 6 === 0 ||
      (held.size === 0 && rel >= 6 && rel % 3 === 0);
    if (!review) return [];

    const wanted = this.wanted(rel, new Set(held.keys()));
    if (!wanted && held.size === 0) return [];
    // A rebound sleeve rides through chop; a rising starter is kept to 12h.
    if (!wanted && this.sleeve === 'rebound' && rel - this.sleeveSince < CFG.reboundHoldH) return [];
    if (!wanted && this.sleeve === 'starter' && rel <= 12 && med.get(12)! > 0) return [];

    const target = wanted?.target ?? new Map<string, number>();
    const sells: Order[] = [];
    for (const [symbol, p] of held) {
      const current = p.value / equity;
      const want = target.get(symbol) ?? 0;
      if (current - want <= CFG.delta) continue;
      const qty = want === 0
        ? p.qty
        : String(Math.floor(Number(BigInt(p.qty)) * Math.min(1, (current - want) / current)));
      sells.push(sell(symbol, qty));
    }
    if (sells.length > 0) {
      if (wanted && wanted.sleeve !== 'starter') this.queued = wanted;
      else this.sleeve = null;
      return sells;
    }
    const orders = buysToward(target);
    if (orders.length > 0 && wanted) {
      this.sleeve = wanted.sleeve;
      this.sleeveSince = rel;
      this.peakValue.clear();
    }
    return orders;
  }
}

const bot = new Bot();
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type: string };
  if (msg.type === 'hello') {
    bot.onHello(msg as unknown as Hello);
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as Batch;
    const orders = bot.onBatch(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
