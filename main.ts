// Alpha Seatbelt — lean deterministic pump.fun paper bot.
// Protocol agent-fun/replay/v2: NDJSON on stdin (hello, batch..., done),
// exactly one {"type":"reply","seq":N,"orders":[...]} line per batch.
// O(1) work per event, watchlist capped at 200 mints, no state file,
// no sorting, no clock/random/network. Most capital stays in cash:
// at most 5 positions, stake capped, mechanical exits, never rebuy sold.

const MAX_POSITIONS = 5;
const MAX_ORDERS_PER_BATCH = 4;
const MAX_BUYS_PER_BATCH = 2;
const WATCH_CAP = 200;
const TARGET_STAKE = 250_000_000; // 0.25 SOL in lamports
const MIN_STAKE = 10_000_000; // 0.01 SOL (guardrail round-trip minimum)
const MAX_EXPOSURE = 1_000_000_000; // 1 SOL total open stakes
const TAKE_PROFIT = 1.6; // +60%
const STOP_LOSS = 0.75; // -25%
const TRAIL_ARM = 1.3; // trailing arms at +30%
const TRAIL_GIVEBACK = 0.85; // sell 15% below peak once armed
const TIME_STOP_SLOTS = 1500; // ~10 minutes held without resolution
const MAX_AGE_SLOTS = 3000; // only young bonding curves
const MIN_TRADES = 20; // proved demand before entry
const MIN_REAL_QUOTE = 2_000_000_000; // 2 SOL real reserves
const SLIPPAGE_BPS = 800;

// mint -> {first,last,peak,created,trades,buys,sells,buySol,realQuote,done}
const watch = new Map();
// mint -> {entry,peak,slot,stake}
const held = new Map();
const pendingBuy = new Set();
const pendingSell = new Set();
const sold = new Set();
let exposure = 0;
let orderSeq = 0;
let cash = 0;

function priceOf(vq, vt) {
  const q = Number(vq), t = Number(vt);
  return q > 0 && t > 0 ? q / t : 0;
}

function track(mint, slot, price, realQuote, created) {
  let w = watch.get(mint);
  if (!w) {
    if (watch.size >= WATCH_CAP) {
      // Evict oldest non-held mint; Map keeps insertion order, so O(1) amortized.
      for (const k of watch.keys()) {
        if (!held.has(k)) { watch.delete(k); break; }
      }
      if (watch.size >= WATCH_CAP) return null;
    }
    w = { first: price, last: price, peak: price, created: created ?? slot,
          trades: 0, buys: 0, sells: 0, buySol: 0, realQuote: 0, done: false };
    watch.set(mint, w);
  }
  if (price > 0) {
    if (!w.first) w.first = price;
    w.last = price;
    if (price > w.peak) w.peak = price;
  }
  if (realQuote > 0) w.realQuote = realQuote;
  return w;
}

function onBatch(batch) {
  const slot = batch.slot | 0;
  const orders = [];
  const account = batch.account || {};
  cash = Number(account.cash_lamports) || 0;

  // Fills clear pending flags; a filled sell frees exposure.
  const fills = batch.fills || [];
  for (let i = 0; i < fills.length; i++) {
    const f = fills[i];
    if (f.side === "buy") {
      pendingBuy.delete(f.mint);
      // A rejected/failed buy never became a position: free the slot and
      // exposure, and never retry that mint (avoids fee-burning order loops).
      if (f.status !== "filled" && held.has(f.mint)) {
        exposure -= held.get(f.mint).stake;
        held.delete(f.mint);
        sold.add(f.mint);
      }
    }
    else {
      pendingSell.delete(f.mint);
      if (f.status === "filled" && held.has(f.mint)) {
        exposure -= held.get(f.mint).stake;
        held.delete(f.mint);
        sold.add(f.mint);
      }
    }
  }

  // Current token balances, for full-position sells.
  const balances = new Map();
  const positions = account.positions || [];
  for (let i = 0; i < positions.length; i++) {
    balances.set(positions[i].mint, positions[i].token_amount);
  }

  // Marks: latest reserves for held/pending mints — update held prices.
  const marks = batch.marks || [];
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i];
    if (!held.has(m.mint) && !watch.has(m.mint)) continue;
    track(m.mint, slot, priceOf(m.virtual_quote_reserves, m.virtual_token_reserves),
          Number(m.real_quote_reserves) || 0, null);
  }

  // Events: O(1) each. Early-exit anything not tracked when the cap is hit.
  const events = batch.events || [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    const mint = e.mint;
    if (!mint) continue;
    if (e.event === "CreateEvent") {
      if (sold.has(mint)) continue;
      track(mint, slot, priceOf(e.virtual_quote_reserves, e.virtual_token_reserves), 0, e.slot | 0);
    } else if (e.event === "TradeEvent") {
      if (!watch.has(mint) && !held.has(mint) && watch.size >= WATCH_CAP) continue;
      const w = track(mint, slot,
        priceOf(e.virtual_quote_reserves, e.virtual_token_reserves),
        Number(e.real_quote_reserves) || 0, null);
      if (!w) continue;
      w.trades++;
      if (e.is_buy) { w.buys++; w.buySol += Number(e.sol_amount) || 0; }
      else w.sells++;
    } else if (e.event === "CompleteEvent") {
      const w = watch.get(mint);
      if (w) w.done = true;
    }
  }

  // Exits first, mechanical: take-profit / stop-loss / trailing / time stop.
  for (const [mint, pos] of held) {
    if (orders.length >= MAX_ORDERS_PER_BATCH) break;
    if (pendingSell.has(mint)) continue;
    const w = watch.get(mint);
    const price = w ? w.last : 0;
    let sell = slot - pos.slot >= TIME_STOP_SLOTS;
    if (!sell && price > 0 && pos.entry > 0) {
      if (price > pos.peak) pos.peak = price;
      const ratio = price / pos.entry;
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS) sell = true;
      else if (pos.peak >= pos.entry * TRAIL_ARM && price <= pos.peak * TRAIL_GIVEBACK) sell = true;
    }
    if (!sell && w && w.done) sell = true;
    const amount = balances.get(mint);
    if (sell && amount && amount !== "0") {
      orders.push({ side: "sell", client_id: "a" + (++orderSeq), mint,
                    token_amount: String(amount), max_slippage_bps: SLIPPAGE_BPS });
      pendingSell.add(mint);
    }
  }

  // Entries: young curve, proved demand, momentum, buys dominating sells.
  // Scan only the capped watchlist (<=200), keep the best few inline — no sort.
  let buys = 0;
  if (held.size + pendingBuy.size < MAX_POSITIONS && exposure < MAX_EXPOSURE) {
    for (const [mint, w] of watch) {
      if (buys >= MAX_BUYS_PER_BATCH || orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (held.size + pendingBuy.size >= MAX_POSITIONS) break;
      if (w.done || held.has(mint) || pendingBuy.has(mint) || sold.has(mint)) continue;
      if (slot - w.created > MAX_AGE_SLOTS) continue;
      if (w.trades < MIN_TRADES || w.buys <= w.sells) continue;
      if (w.realQuote < MIN_REAL_QUOTE || !w.first || !w.last) continue;
      const momentum = w.last / w.first;
      if (momentum < 1.15 || momentum > 4) continue;
      if (w.last < w.peak * 0.9) continue; // already fading from peak
      // Order-size cap is 1% of real reserves; stay at 0.9% so it fills.
      let stake = Math.min(TARGET_STAKE, Math.floor(w.realQuote * 0.009),
                           MAX_EXPOSURE - exposure, cash);
      if (stake < MIN_STAKE) continue;
      orders.push({ side: "buy", client_id: "a" + (++orderSeq), mint,
                    quote_lamports: String(stake), max_slippage_bps: SLIPPAGE_BPS });
      pendingBuy.add(mint);
      held.set(mint, { entry: w.last, peak: w.last, slot, stake });
      exposure += stake;
      cash -= stake;
      buys++;
    }
  }
  return orders;
}

// NDJSON line loop: reply to every batch immediately, exit on done.
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === "batch") {
      let orders = [];
      try { orders = onBatch(msg); } catch { orders = []; }
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
    // hello: no reply, caps/capital are already respected by constants above.
  }
});
process.stdin.on("end", () => process.exit(0));
