// Alpha Seatbelt - deterministic pump.fun paper-trading bot (pumpfun-replay/v2 style)
// Reads a JSON batch from stdin, writes {"orders":[...]} to stdout.
// Defensive: unknown/empty input yields no orders. Most capital stays in cash.
// Revision: drawdown guard - halt new entries after realized losses pile up,
// cool down after a losing streak, and cap total open exposure.
const fs = require("fs");
const path = require("path");

const MAX_POSITIONS = 5;
const MAX_STAKE_SOL = 0.25;
const MIN_STAKE_SOL = 0.05;
const MAX_EXPOSURE_SOL = 1.0;   // total open stakes never exceed this
const TAKE_PROFIT = 1.60;       // +60%
const STOP_LOSS = 0.75;         // -25%
const TRAIL_ARM = 1.30;         // trailing arms at +30%
const TRAIL_GIVEBACK = 0.85;    // sell if price falls 15% below peak once armed
const TIME_STOP_BATCHES = 180;  // batches held without resolution
const TIME_STOP_SLOTS = 4000;   // slots held without resolution
const DRAWDOWN_HALT_SOL = -0.75; // realized PnL floor: no new entries below this
const LOSS_STREAK_LIMIT = 3;     // consecutive losing exits trigger a cooldown
const COOLDOWN_BATCHES = 50;     // entry pause length after a losing streak
const STATE_FILE = path.join(process.cwd(), ".alpha-seatbelt-state.json");

function num(v) {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && isFinite(n) ? n : null;
}
function pick(obj, keys) {
  for (const k of keys) if (obj && obj[k] !== undefined && obj[k] !== null) return obj[k];
  return null;
}
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (s && typeof s === "object") {
      s.positions = s.positions && typeof s.positions === "object" ? s.positions : {};
      s.sold = Array.isArray(s.sold) ? s.sold : [];
      s.seen = s.seen && typeof s.seen === "object" ? s.seen : {};
      s.batches = num(s.batches) || 0;
      s.realizedPnlSol = num(s.realizedPnlSol) || 0;
      s.lossStreak = num(s.lossStreak) || 0;
      s.cooldownUntilBatch = num(s.cooldownUntilBatch) || 0;
      return s;
    }
  } catch (e) { /* fresh state */ }
  return { positions: {}, sold: [], seen: {}, batches: 0,
           realizedPnlSol: 0, lossStreak: 0, cooldownUntilBatch: 0 };
}
function saveState(s) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(s)); } catch (e) { /* read-only cwd: run stateless */ }
}
function extractTokens(input) {
  if (Array.isArray(input)) return input;
  if (!input || typeof input !== "object") return [];
  for (const k of ["batch", "tokens", "mints", "events", "items", "data", "coins", "launches"]) {
    if (Array.isArray(input[k])) return input[k];
    if (input[k] && typeof input[k] === "object" && Array.isArray(input[k].tokens)) return input[k].tokens;
  }
  if (pick(input, ["mint", "address", "id", "token", "token_address"])) return [input];
  return [];
}
function mintOf(t) {
  const m = pick(t, ["mint", "address", "id", "token", "token_address", "mint_address", "ca", "contract"]);
  return typeof m === "string" && m.length >= 8 ? m : null;
}
function priceOf(t) {
  return num(pick(t, ["price", "price_sol", "priceSol", "last_price", "lastPrice", "price_usd", "priceUsd", "sol_price"]));
}
function slotOf(input, t) {
  const a = num(pick(t || {}, ["slot", "current_slot", "block"]));
  return a !== null ? a : num(pick(input || {}, ["slot", "current_slot", "block", "currentSlot"]));
}

function main(raw) {
  let input = null;
  try { input = raw && raw.trim() ? JSON.parse(raw) : null; } catch (e) { input = null; }
  if (input === null) { process.stdout.write(JSON.stringify({ orders: [] }) + "\n"); return; }

  const state = loadState();
  state.batches += 1;
  const soldSet = new Set(state.sold);
  const tokens = extractTokens(input);
  const slot = slotOf(input, null);
  const orders = [];
  const byMint = new Map();

  for (const t of tokens) {
    if (!t || typeof t !== "object") continue;
    const mint = mintOf(t);
    if (!mint) continue;
    const inner = (t.token && typeof t.token === "object") ? t.token : t;
    byMint.set(mint, inner);
  }

  // ---- Exits first: mechanical, no discretion (always allowed) ----
  for (const mint of Object.keys(state.positions)) {
    const pos = state.positions[mint];
    const t = byMint.get(mint);
    const price = t ? priceOf(t) : null;
    let sell = false;
    if (price !== null && price > 0 && pos.entryPrice > 0) {
      pos.peak = Math.max(pos.peak || pos.entryPrice, price);
      const ratio = price / pos.entryPrice;
      if (ratio >= TAKE_PROFIT) sell = true;
      else if (ratio <= STOP_LOSS) sell = true;
      else if (pos.peak >= pos.entryPrice * TRAIL_ARM && price <= pos.peak * TRAIL_GIVEBACK) sell = true;
    }
    if (!sell && state.batches - (pos.entryBatch || 0) >= TIME_STOP_BATCHES) sell = true;
    if (!sell && slot !== null && pos.entrySlot !== null && pos.entrySlot !== undefined &&
        slot - pos.entrySlot >= TIME_STOP_SLOTS) sell = true;
    if (sell) {
      orders.push({ mint, side: "sell", amount_sol: pos.amount_sol });
      // Drawdown bookkeeping from the exit price when known.
      if (price !== null && price > 0 && pos.entryPrice > 0) {
        const pnl = pos.amount_sol * (price / pos.entryPrice - 1);
        state.realizedPnlSol += pnl;
        if (pnl < 0) {
          state.lossStreak += 1;
          if (state.lossStreak >= LOSS_STREAK_LIMIT) {
            state.cooldownUntilBatch = state.batches + COOLDOWN_BATCHES;
            state.lossStreak = 0;
          }
        } else {
          state.lossStreak = 0;
        }
      }
      delete state.positions[mint];
      if (!soldSet.has(mint)) { soldSet.add(mint); state.sold.push(mint); }
    }
  }

  // ---- Drawdown guard: protect the bankroll before looking for entries ----
  const halted = state.realizedPnlSol <= DRAWDOWN_HALT_SOL ||
                 state.batches < state.cooldownUntilBatch;
  let exposure = 0;
  for (const m of Object.keys(state.positions)) exposure += state.positions[m].amount_sol || 0;

  // ---- Entries: young bonding curves with proved demand + momentum ----
  const candidates = [];
  if (!halted) {
    for (const [mint, t] of byMint.entries()) {
      if (state.positions[mint] || soldSet.has(mint)) continue;
      const price = priceOf(t);
      if (price === null || price <= 0) continue;

      if (!state.seen[mint]) state.seen[mint] = { firstPrice: price, firstBatch: state.batches, firstSlot: slot };
      const seen = state.seen[mint];

      const ageSlots = num(pick(t, ["age_slots", "ageSlots"]));
      const ageMin = num(pick(t, ["age_minutes", "ageMinutes", "age_min"]));
      const createdSlot = num(pick(t, ["created_slot", "createdSlot", "launch_slot"]));
      const progress = num(pick(t, ["bonding_curve_progress", "curve_progress", "progress", "bondingProgress"]));
      const graduated = pick(t, ["graduated", "complete", "is_graduated", "migrated"]);
      if (graduated === true) continue;
      if (ageSlots !== null && ageSlots > 6000) continue;
      if (ageMin !== null && ageMin > 180) continue;
      if (slot !== null && createdSlot !== null && slot - createdSlot > 6000) continue;
      if (progress !== null && (progress > 0.85 || progress < 0.02)) continue;

      let momentum = null;
      const chg = num(pick(t, ["price_change_pct", "priceChangePct", "change_5m", "change5m",
        "price_change_5m", "momentum", "change_pct", "pct_change", "price_change"]));
      if (chg !== null) momentum = Math.abs(chg) > 3 ? chg / 100 : chg;
      else if (seen.firstPrice > 0 && state.batches > seen.firstBatch) momentum = price / seen.firstPrice - 1;
      if (momentum === null || momentum < 0.15 || momentum > 4.0) continue;

      const buys = num(pick(t, ["buys", "buy_count", "buys_5m", "txns_buy", "num_buys"]));
      const sells = num(pick(t, ["sells", "sell_count", "sells_5m", "txns_sell", "num_sells"]));
      const volume = num(pick(t, ["volume_sol", "volumeSol", "volume_5m_sol", "volume", "vol_sol"]));
      const holders = num(pick(t, ["holders", "holder_count", "num_holders"]));
      const liquidity = num(pick(t, ["liquidity_sol", "liquiditySol", "liquidity", "sol_reserves", "virtual_sol_reserves"]));
      const mcap = num(pick(t, ["market_cap_sol", "marketCapSol", "mcap_sol", "market_cap", "mcap"]));
      let demand = 0, demandFields = 0;
      if (buys !== null) { demandFields++; if (buys >= 20) demand++; if (sells !== null && buys <= sells) demand -= 2; }
      if (volume !== null) { demandFields++; if (volume >= 5) demand++; }
      if (holders !== null) { demandFields++; if (holders >= 25) demand++; }
      if (liquidity !== null) { demandFields++; if (liquidity >= 8) demand++; }
      if (mcap !== null) { demandFields++; if (mcap >= 30 && mcap <= 900) demand++; }
      if (demandFields > 0 && demand < 1) continue;
      if (demandFields === 0 && momentum < 0.35) continue;

      const score = momentum + 0.15 * demand - (progress !== null ? progress * 0.2 : 0);
      candidates.push({ mint, price, score, demand });
    }
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  for (const c of candidates) {
    if (Object.keys(state.positions).length >= MAX_POSITIONS) break;
    if (exposure + MIN_STAKE_SOL > MAX_EXPOSURE_SOL) break;
    let stake = Math.min(MAX_STAKE_SOL,
      Math.max(MIN_STAKE_SOL, 0.08 + 0.04 * c.demand + Math.min(0.09, c.score * 0.05)));
    stake = Math.round(Math.min(stake, MAX_EXPOSURE_SOL - exposure) * 1000) / 1000;
    if (stake < MIN_STAKE_SOL) break;
    orders.push({ mint: c.mint, side: "buy", amount_sol: stake });
    exposure += stake;
    state.positions[c.mint] = {
      entryPrice: c.price, peak: c.price, amount_sol: stake,
      entryBatch: state.batches, entrySlot: slot,
    };
  }

  for (const m of Object.keys(state.seen)) {
    if (!state.positions[m] && state.batches - (state.seen[m].firstBatch || 0) > 2000) delete state.seen[m];
  }
  saveState(state);
  process.stdout.write(JSON.stringify({ orders }) + "\n");
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { raw += d; });
process.stdin.on("end", () => {
  try { main(raw); }
  catch (e) { process.stdout.write(JSON.stringify({ orders: [] }) + "\n"); }
});
