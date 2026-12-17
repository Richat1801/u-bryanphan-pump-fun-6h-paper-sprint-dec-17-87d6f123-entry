// Second Dip — a deterministic pump.fun paper-trading bot (agent-fun/replay/v2).
//
// The hello line opens the run, each batch line carries one slot of chain
// events plus fills and the account, and every batch is answered with one
// reply line of orders echoing the batch seq. No clock, no randomness and
// no network: the same batches always produce byte-identical replies.
//
// Strategy: ignore the launch spike. A coin only becomes interesting after
// it has run hard, pulled back 30-55% from its peak, and started bouncing
// off its recent low with fresh buy flow dominating sell flow and a broad
// base of distinct buyers. That "second dip" is where momentum has a
// second chance instead of a first frenzy. One round trip per coin, at
// most five open positions, small loss-throttled stakes, and exits that
// bank a +45% pop, trail a winner, or cut a loser at -12%. A looser
// filler lane opens when the distinct-coin pace falls behind, so the
// 20-coin guardrail is protected even in a short 6h final window.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;

// ---- entry gates (main lane) -------------------------------------------
const MIN_BUYERS = 28; // distinct buyers seen on the curve
const MIN_TRADES = 60; // total trades seen on the curve
const MIN_RESERVE_SOL = 5; // real SOL reserve still in the curve
const DIP_MIN = 0.3; // price at least 30% below the peak ...
const DIP_MAX = 0.55; // ... but no more than 55% below it
const MIN_BOUNCE = 0.12; // at least 12% off the recent low
const MIN_FLOW_RATIO = 2; // recent buy SOL >= 2x recent sell SOL
const MIN_PEAK_MULT = 2.4; // peak at least 2.4x the launch price
const MIN_PRICE_MULT = 1.35; // still at least 1.35x launch after the dip
const HUGE_SELL_SOL = 0.8; // a recent sell this big vetoes entry

// ---- filler lane (protects the 20-coin guardrail in a 6h final) -------
const FILLER_AFTER_SLOTS = 14_000; // only once the window is well along
const FILLER_MIN_BUYERS = 12;
const FILLER_MIN_TRADES = 25;
const FILLER_MIN_RESERVE_SOL = 2.5;
const FILLER_DIP_MIN = 0.15;
const FILLER_DIP_MAX = 0.65;
const FILLER_MIN_BOUNCE = 0.06;
const FILLER_MIN_FLOW_RATIO = 1.2;
const FILLER_MIN_PEAK_MULT = 1.6;
const FILLER_MIN_PRICE_MULT = 1.05;
const FILLER_STAKE_SOL = 0.02; // filler round trips are guardrail-sized
const GUARDRAIL_COINS = 20;

// ---- sizing and exits ----------------------------------------------------
const STAKE_SOL = 0.07; // normal stake
const STAKE_THROTTLED_SOL = 0.04; // stake while realized PnL is negative
const MIN_BUY_SOL = 0.015; // comfortably above the 0.01 SOL round-trip bar
const TAKE_PROFIT = 1.45; // sell everything at +45%
const TRAIL_ARM = 1.25; // trailing stop arms at +25% ...
const TRAIL_GIVEBACK = 0.83; // ... and fires after a 17% giveback from peak
const HARD_STOP = 0.88; // cut at -12%
const TIME_STOP_SLOTS = 4_500; // stale position: out after ~30m of slots
const TIME_STOP_RATIO = 1.02; // ... unless it is clearly working
const RESERVE_COLLAPSE = 0.4; // reserve under 40% of entry reserve: out
const BUY_SLIPPAGE_BPS = 2_500;
const SELL_SLIPPAGE_BPS = 10_000; // exits must fill
const FLOW_WINDOW = 40; // recent trades counted for buy/sell flow
const RECENT_SELL_WINDOW = 20; // trades scanned for a huge sell

interface FlowTick {
  buySol: number;
  sellSol: number;
}

interface Coin {
  mint: string;
  launchPrice: number; // lamports per token unit at creation
  price: number; // latest lamports per token unit
  peakPrice: number;
  lowSincePeak: number; // lowest price since the current peak was set
  reserveSol: number; // real SOL reserve, latest
  trades: number;
  buyers: Set<string>;
  flow: FlowTick[]; // last FLOW_WINDOW trades, oldest first
  recentSells: number[]; // SOL size of the last RECENT_SELL_WINDOW sells
  complete: boolean;
  attempted: boolean; // a buy was ordered (one round trip per coin)
  failures: number; // failed/rejected buys, capped retries
}

interface Holding {
  mint: string;
  tokens: number;
  costSol: number;
  entrySlot: number;
  entryReserveSol: number;
  peakRatio: number;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const pendingBuys = new Map<string, string>(); // client_id -> mint
const pendingSells = new Map<string, string>(); // client_id -> mint
const tradedCoins = new Set<string>(); // mints with a filled buy >= bar
let orderSeq = 0;
let startSlot = -1;
let realizedPnlSol = 0;
let maxOpenPositions = 5;
let maxOrdersPerBatch = 16;
let maxOrderBps = 100;
let txFeeSol = 0.000105;

function priceOf(virtualSol: string, virtualTokens: string): number {
  const sol = Number(virtualSol);
  const tokens = Number(virtualTokens);
  if (!(sol > 0) || !(tokens > 0)) return 0;
  return sol / tokens;
}

function getCoin(mint: string): Coin {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = {
      mint,
      launchPrice: 0,
      price: 0,
      peakPrice: 0,
      lowSincePeak: 0,
      reserveSol: 0,
      trades: 0,
      buyers: new Set<string>(),
      flow: [],
      recentSells: [],
      complete: false,
      attempted: false,
      failures: 0,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function notePrice(coin: Coin, price: number): void {
  if (!(price > 0)) return;
  coin.price = price;
  if (coin.launchPrice === 0) coin.launchPrice = price;
  if (price > coin.peakPrice) {
    coin.peakPrice = price;
    coin.lowSincePeak = price;
  } else if (coin.lowSincePeak === 0 || price < coin.lowSincePeak) {
    coin.lowSincePeak = price;
  }
}

function flowTotals(coin: Coin): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (const tick of coin.flow) {
    buy += tick.buySol;
    sell += tick.sellSol;
  }
  return { buy, sell };
}

interface Gates {
  buyers: number;
  trades: number;
  reserve: number;
  dipMin: number;
  dipMax: number;
  bounce: number;
  flowRatio: number;
  peakMult: number;
  priceMult: number;
}

const MAIN_GATES: Gates = {
  buyers: MIN_BUYERS,
  trades: MIN_TRADES,
  reserve: MIN_RESERVE_SOL,
  dipMin: DIP_MIN,
  dipMax: DIP_MAX,
  bounce: MIN_BOUNCE,
  flowRatio: MIN_FLOW_RATIO,
  peakMult: MIN_PEAK_MULT,
  priceMult: MIN_PRICE_MULT,
};

const FILLER_GATES: Gates = {
  buyers: FILLER_MIN_BUYERS,
  trades: FILLER_MIN_TRADES,
  reserve: FILLER_MIN_RESERVE_SOL,
  dipMin: FILLER_DIP_MIN,
  dipMax: FILLER_DIP_MAX,
  bounce: FILLER_MIN_BOUNCE,
  flowRatio: FILLER_MIN_FLOW_RATIO,
  peakMult: FILLER_MIN_PEAK_MULT,
  priceMult: FILLER_MIN_PRICE_MULT,
};

// Returns a ranking score when the coin passes every gate, else -1.
// Higher is a cleaner second dip: deeper bounce, stronger flow.
function entryScore(coin: Coin, gates: Gates): number {
  if (coin.complete || coin.attempted || coin.failures >= 2) return -1;
  if (holdings.has(coin.mint)) return -1;
  if (coin.price <= 0 || coin.launchPrice <= 0 || coin.peakPrice <= 0) return -1;
  if (coin.buyers.size < gates.buyers) return -1;
  if (coin.trades < gates.trades) return -1;
  if (coin.reserveSol < gates.reserve) return -1;
  const dip = 1 - coin.price / coin.peakPrice;
  if (dip < gates.dipMin || dip > gates.dipMax) return -1;
  if (coin.lowSincePeak <= 0) return -1;
  const bounce = coin.price / coin.lowSincePeak - 1;
  if (bounce < gates.bounce) return -1;
  if (coin.peakPrice < gates.peakMult * coin.launchPrice) return -1;
  if (coin.price < gates.priceMult * coin.launchPrice) return -1;
  for (const size of coin.recentSells) {
    if (size >= HUGE_SELL_SOL) return -1;
  }
  const flow = flowTotals(coin);
  if (flow.buy < gates.flowRatio * Math.max(flow.sell, 0.000_001)) return -1;
  if (flow.buy < 0.5) return -1; // flow must be real money, not dust
  const flowRatio = flow.buy / Math.max(flow.sell, 0.01);
  return bounce * 2 + Math.min(flowRatio, 6) * 0.25 + dip;
}

function handleFills(fills: any[], slot: number): void {
  for (const fill of fills) {
    const id = String(fill.client_id ?? '');
    if (pendingBuys.has(id)) {
      const mint = pendingBuys.get(id) as string;
      pendingBuys.delete(id);
      const coin = getCoin(mint);
      if (fill.status === 'filled') {
        const spentSol = Number(fill.quote_lamports ?? '0') / LAMPORTS;
        if (spentSol >= 0.01) tradedCoins.add(mint);
        holdings.set(mint, {
          mint,
          tokens: Number(fill.token_amount ?? '0'),
          costSol: spentSol,
          entrySlot: slot,
          entryReserveSol: coin.reserveSol,
          peakRatio: 1,
        });
      } else {
        // Rejected or failed: nothing traded, allow a later retry.
        coin.attempted = false;
        coin.failures += 1;
      }
    } else if (pendingSells.has(id)) {
      const mint = pendingSells.get(id) as string;
      pendingSells.delete(id);
      if (fill.status === 'filled') {
        const holding = holdings.get(mint);
        const receivedSol = Number(fill.quote_lamports ?? '0') / LAMPORTS;
        if (holding !== undefined) realizedPnlSol += receivedSol - holding.costSol;
        holdings.delete(mint);
      }
      // A failed sell keeps the holding; the exit check retries next batch.
    } else if (id.startsWith('_')) {
      // Harness close (curve completed, flatten, write-off): position gone.
      const holding = holdings.get(String(fill.mint ?? ''));
      if (holding !== undefined) {
        const receivedSol = Number(fill.quote_lamports ?? '0') / LAMPORTS;
        realizedPnlSol += receivedSol - holding.costSol;
        holdings.delete(holding.mint);
      }
    }
  }
}

function syncAccount(account: any): void {
  if (account === undefined || account === null) return;
  const positions: any[] = Array.isArray(account.positions) ? account.positions : [];
  const seen = new Set<string>();
  for (const position of positions) {
    const mint = String(position.mint ?? '');
    seen.add(mint);
    const tokens = Number(position.token_amount ?? '0');
    const costSol = Number(position.cost_lamports ?? '0') / LAMPORTS;
    const existing = holdings.get(mint);
    if (existing === undefined) {
      const coin = getCoin(mint);
      holdings.set(mint, {
        mint,
        tokens,
        costSol,
        entrySlot: startSlot < 0 ? 0 : startSlot,
        entryReserveSol: coin.reserveSol,
        peakRatio: 1,
      });
    } else {
      existing.tokens = tokens;
      if (costSol > 0) existing.costSol = costSol;
    }
  }
  // Drop holdings the account no longer shows and no sell is pending for.
  const pendingSellMints = new Set(pendingSells.values());
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint) && !pendingSellMints.has(mint) && pendingBuys.size === 0) {
      holdings.delete(mint);
    }
  }
}

function exitOrders(slot: number, budget: number): Order[] {
  const orders: Order[] = [];
  const pendingSellMints = new Set(pendingSells.values());
  const mints = [...holdings.keys()].sort();
  for (const mint of mints) {
    if (orders.length >= budget) break;
    if (pendingSellMints.has(mint)) continue;
    const holding = holdings.get(mint) as Holding;
    const coin = coins.get(mint);
    if (coin === undefined || coin.price <= 0 || holding.tokens <= 0 || holding.costSol <= 0) {
      continue;
    }
    const ratio = (coin.price * holding.tokens) / (holding.costSol * LAMPORTS);
    if (ratio > holding.peakRatio) holding.peakRatio = ratio;
    const heldSlots = slot - holding.entrySlot;
    const reserveCollapsed =
      holding.entryReserveSol > 0 && coin.reserveSol < RESERVE_COLLAPSE * holding.entryReserveSol;
    const shouldExit =
      ratio >= TAKE_PROFIT ||
      ratio <= HARD_STOP ||
      (holding.peakRatio >= TRAIL_ARM && ratio <= holding.peakRatio * TRAIL_GIVEBACK) ||
      reserveCollapsed ||
      (heldSlots >= TIME_STOP_SLOTS && ratio < TIME_STOP_RATIO) ||
      heldSlots >= TIME_STOP_SLOTS * 2;
    if (!shouldExit) continue;
    orderSeq += 1;
    const id = `s${orderSeq}`;
    pendingSells.set(id, mint);
    orders.push({
      side: 'sell',
      client_id: id,
      mint,
      token_amount: String(Math.floor(holding.tokens)),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }
  return orders;
}

function entryOrders(
  touched: Set<string>,
  slot: number,
  cashSol: number,
  budget: number,
): Order[] {
  const orders: Order[] = [];
  let slotsFree = maxOpenPositions - holdings.size - pendingBuys.size;
  if (slotsFree <= 0 || budget <= 0) return orders;

  // Filler lane opens only when the guardrail pace is behind: after
  // FILLER_AFTER_SLOTS the bot should already be well on its way to
  // GUARDRAIL_COINS distinct round trips for the 6h final window.
  const elapsed = startSlot < 0 ? 0 : slot - startSlot;
  const paceTarget = Math.min(GUARDRAIL_COINS + 4, Math.floor(elapsed / 1_200));
  const fillerOpen =
    elapsed >= FILLER_AFTER_SLOTS && tradedCoins.size + pendingBuys.size < paceTarget;

  const scored: { coin: Coin; score: number; filler: boolean }[] = [];
  for (const mint of touched) {
    const coin = coins.get(mint);
    if (coin === undefined) continue;
    let score = entryScore(coin, MAIN_GATES);
    let filler = false;
    let passed = score >= 0;
    if (!passed && fillerOpen) {
      const fillerScore = entryScore(coin, FILLER_GATES);
      if (fillerScore >= 0) {
        score = fillerScore - 10; // main lane first
        filler = true;
        passed = true;
      }
    }
    if (passed) scored.push({ coin, score, filler });
  }
  scored.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));

  let cash = cashSol;
  const stake = realizedPnlSol < 0 ? STAKE_THROTTLED_SOL : STAKE_SOL;
  for (const { coin, filler } of scored) {
    if (orders.length >= budget || slotsFree <= 0) break;
    // The reply cap: buys on one mint may spend at most maxOrderBps of
    // its real reserve. Stay just under it so the order is not refused.
    const capSol = (coin.reserveSol * maxOrderBps) / 10_000;
    const laneStake = filler ? FILLER_STAKE_SOL : stake;
    const amountSol = Math.min(laneStake, capSol * 0.95);
    if (amountSol < MIN_BUY_SOL) continue;
    if (cash < amountSol + txFeeSol) continue;
    orderSeq += 1;
    const id = `b${orderSeq}`;
    pendingBuys.set(id, coin.mint);
    coin.attempted = true;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: coin.mint,
      quote_lamports: String(Math.floor(amountSol * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    cash -= amountSol + txFeeSol;
    slotsFree -= 1;
  }
  return orders;
}

function onBatch(batch: any): Order[] {
  const slot = Number(batch.slot ?? 0);
  if (startSlot < 0) startSlot = slot;
  handleFills(Array.isArray(batch.fills) ? batch.fills : [], slot);

  const touched = new Set<string>();
  const events: any[] = Array.isArray(batch.events) ? batch.events : [];
  for (const event of events) {
    const mint = String(event.mint ?? '');
    if (mint === '') continue;
    const coin = getCoin(mint);
    touched.add(mint);
    if (event.event === 'CreateEvent') {
      notePrice(coin, priceOf(event.virtual_sol_reserves, event.virtual_token_reserves));
    } else if (event.event === 'TradeEvent') {
      notePrice(coin, priceOf(event.virtual_sol_reserves, event.virtual_token_reserves));
      coin.reserveSol = Number(event.real_sol_reserves ?? '0') / LAMPORTS;
      coin.trades += 1;
      const solAmount = Number(event.sol_amount ?? '0') / LAMPORTS;
      if (event.is_buy) {
        if (typeof event.user === 'string') coin.buyers.add(event.user);
        coin.flow.push({ buySol: solAmount, sellSol: 0 });
      } else {
        coin.flow.push({ buySol: 0, sellSol: solAmount });
        coin.recentSells.push(solAmount);
        if (coin.recentSells.length > RECENT_SELL_WINDOW) coin.recentSells.shift();
      }
      if (coin.flow.length > FLOW_WINDOW) coin.flow.shift();
    } else if (event.event === 'CompleteEvent') {
      coin.complete = true;
    }
  }
  const marks: any[] = Array.isArray(batch.marks) ? batch.marks : [];
  for (const mark of marks) {
    const mint = String(mark.mint ?? '');
    if (mint === '') continue;
    const coin = getCoin(mint);
    notePrice(coin, priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves));
    coin.reserveSol = Number(mark.real_quote_reserves ?? '0') / LAMPORTS;
  }

  syncAccount(batch.account);
  const cashSol = Number(batch.account?.cash_lamports ?? '0') / LAMPORTS;

  const sells = exitOrders(slot, maxOrdersPerBatch);
  const buys = entryOrders(touched, slot, cashSol, maxOrdersPerBatch - sells.length);
  return [...sells, ...buys];
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const trimmed = line.trim();
  if (trimmed === '') continue;
  let message: any;
  try {
    message = JSON.parse(trimmed);
  } catch {
    continue;
  }
  if (message.type === 'hello') {
    const caps = message.caps ?? {};
    if (typeof caps.max_open_positions === 'number') maxOpenPositions = caps.max_open_positions;
    if (typeof caps.max_orders_per_batch === 'number') maxOrdersPerBatch = caps.max_orders_per_batch;
    if (typeof caps.max_order_bps_of_real_reserve === 'number') {
      maxOrderBps = caps.max_order_bps_of_real_reserve;
    }
    const fees = message.fees ?? {};
    const base = Number(fees.base_fee_lamports ?? '5000');
    const priority = Number(fees.priority_fee_lamports ?? '100000');
    if (base + priority > 0) txFeeSol = (base + priority) / LAMPORTS;
  } else if (message.type === 'batch') {
    const orders = onBatch(message);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: message.seq, orders })}\n`);
  } else if (message.type === 'done') {
    break;
  }
}
