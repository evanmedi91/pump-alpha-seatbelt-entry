// Alpha Seatbelt: Ride the Curve, Keep the Cash -- deterministic paper-trading bot for pumpfun-replay/v2.
// Waits for a young bonding curve to prove demand (price well above
// first sight, enough trades, healthy real SOL reserves, not rolled
// over from its peak), then rides it with a small capped stake while
// most of the 10 SOL stays in cash. Exits are mechanical: take
// profit, stop loss, trailing stop after a gain, time stop, and a
// reserve-drain bail. Never rebuys a sold mint. No clock, no
// environment, no randomness; ties broken by mint string.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const MIN_RESERVE = 3 * SOL, MAX_RESERVE = 60 * SOL;
const MIN_MOM = 1.4, MAX_MOM = 4.0, MAX_PULLBACK = 0.93;
const MIN_TRADES = 10, MAX_AGE = 6000;
const STAKE = 0.25 * SOL, MIN_BUY = SOL / 50;
const MAX_POS = 5;
const TP = 1.6, SL = 0.75, TRAIL = 0.82, TRAIL_ARM = 1.25;
const TIME_STOP = 3000;

const first = new Map(), peak = new Map(), entry = new Map(), sold = new Set();
const price = (c) => c.virtual_token_reserves > 0n
  ? Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves) : 0;

await runBot({
  onBatch(state) {
    const orders = [];
    const pendingSell = new Set(), pendingBuy = new Set();
    for (const p of state.pending.values())
      (p.order.side === 'sell' ? pendingSell : pendingBuy).add(p.order.mint);
    for (const c of state.curves.values()) {
      const p = price(c);
      if (!first.has(c.mint)) first.set(c.mint, p);
      if (p > (peak.get(c.mint) ?? 0)) peak.set(c.mint, p);
    }
    // exits first
    for (const [mint, hold] of [...state.positions.entries()].sort()) {
      const c = state.curves.get(mint);
      if (!c || c.complete || pendingSell.has(mint)) continue;
      const p = price(c), e = entry.get(mint);
      if (!e) { entry.set(mint, { p, slot: state.slot, peak: p }); continue; }
      if (p > e.peak) e.peak = p;
      const ratio = e.p > 0 ? p / e.p : 1;
      const bail = ratio >= TP || ratio <= SL
        || (ratio >= TRAIL_ARM && p <= e.peak * TRAIL)
        || state.slot - e.slot >= TIME_STOP
        || Number(c.real_quote_reserves) < 1.5 * SOL;
      if (bail) {
        orders.push({ side: 'sell', mint, token_amount: hold.token_amount, max_slippage_bps: 3000 });
        sold.add(mint); entry.delete(mint);
      }
    }
    // entries
    let slots = MAX_POS - state.committedPositionCount();
    let cash = Number(state.freeCashLamports());
    if (slots > 0 && cash > STAKE) {
      const cands = [];
      for (const c of state.curves.values()) {
        if (c.complete || sold.has(c.mint) || state.positions.has(c.mint) || pendingBuy.has(c.mint)) continue;
        const reserve = Number(c.real_quote_reserves);
        if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) continue;
        if (c.trades < MIN_TRADES) continue;
        if (c.created_slot !== null && state.slot - c.created_slot > MAX_AGE) continue;
        const p = price(c), f = first.get(c.mint) ?? p;
        if (f <= 0) continue;
        const mom = p / f;
        if (mom < MIN_MOM || mom > MAX_MOM) continue;
        if (p < (peak.get(c.mint) ?? p) * MAX_PULLBACK) continue;
        cands.push({ mint: c.mint, mom, p });
      }
      cands.sort((a, b) => b.mom - a.mom || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (slots <= 0 || cash <= STAKE) break;
        const cap = Number(state.maxBuyLamports(cand.mint));
        const amount = Math.floor(Math.min(STAKE, cap, cash - SOL / 10));
        if (amount < MIN_BUY) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(amount), max_slippage_bps: 1500 });
        entry.set(cand.mint, { p: cand.p, slot: state.slot, peak: cand.p });
        slots--; cash -= amount;
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
