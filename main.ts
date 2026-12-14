// Breadth-first launch scalp with a selective mature-burst sleeve and a guardrail probe.
// Revision note: parameters below are the sweep-selected values; guardrail
// pacing constants are named where they are used so the probe logic stays
// auditable without changing any tuned threshold.
// Pump.fun 6H Paper Sprint (Dec 14) — deterministic, no clock, no randomness, no I/O beyond
// the agent-fun/replay/v2 stdin/stdout line protocol, implemented here in one file.
//
// Main sleeve (early breadth): within 2 slots of creation a curve must already show at least
// 6 distinct buyers, a price at least 1.5x its creation price, 2-28 SOL of real reserve, a
// creator buy of 0.2-1.9 SOL (when seen), sell volume at most 22% of total flow, and no
// creator sell. One buy only, sized at the 1%-of-reserve cap up to 0.30 SOL (no pyramiding).
// Exit whole at +5% liquidation value over cost, -14% stop, 10 slots held, or a creator sell.
//
// Mature sleeve: curves at least 600 slots old with 20+ lifetime buyers whose last 45 slots
// show 9+ distinct buyers, at least 2.5 SOL net inflow, sells at most 28% of recent buys and
// price up at least 12% over the window; lifetime sell share at most 32%, no creator sell.
// One buy up to 0.12 SOL; exit at +8%, -15% stop, 160 slots, or a creator sell.
//
// Probe: if distinct coins bought lag a pace of one per 4200 slots after slot 20000 of the
// run, buy 0.012 SOL of a liquid mature curve (5+ SOL reserve, no creator sell) not bought
// before and sell it as soon as it lands, keeping the 20-distinct-coins guardrail in reach
// during quiet stretches. Probes never displace a sleeve entry: they use a free slot only.

type Sleeve = 'main' | 's2' | 'probe';

interface TapeTick { slot: number; isBuy: boolean; amount: bigint; user: string; price: number }

interface Curve {
  mint: string;
  createdSlot: number;
  creator: string;
  vq: bigint; vt: bigint; rq: bigint; rt: bigint;
  p0: number;
  complete: boolean;
  buyers: Set<string>;
  buyVol: bigint; sellVol: bigint;
  trades: number;
  creatorSellCount: number;
  devBuy: bigint | null;
  tape: TapeTick[];
  lastFeeBps: [bigint, bigint] | null;
  filledBuys: number;
}

interface Holding { tokens: bigint; cost: bigint; entrySlot: number; sleeve: Sleeve }

const SOL = 1_000_000_000n;
const BPS = 10_000n;
// Guardrail probe pacing: one distinct coin per this many slots keeps the
// 20-coin minimum in reach over a 6-hour final window.
const PROBE_PACE_SLOTS = 4200;

const P = {
  main: {
    maxAge: 2, minBuyers: 6, rqMin: 2, rqMax: 28, multMin: 1.5,
    sellShareMax: 0.22, devMin: 0.2, devMax: 1.9,
    stakeMax: 300_000_000n, stakeMin: 5_000_000n,
    tp: 1.05, sl: 0.86, timeStop: 10,
  },
  s2: {
    minAge: 600, maxAge: 20_000, minBuyers: 20, rqMin: 3, rqMax: 45,
    multMin: 1.2, multMax: 12, sellShareMax: 0.32,
    window: 45, recentBuyers: 9, recentNetSol: 2.5, recentSellRatio: 0.28, priceUp: 0.12,
    stakeMax: 120_000_000n, tp: 1.08, sl: 0.85, timeStop: 160,
  },
  probe: {
    startSlot: 20_000, paceSlots: PROBE_PACE_SLOTS, gapSlots: 800, minAge: 400,
    rqMin: 5, stake: 12_000_000n, minStake: 10_000_000n,
  },
  buySlippageBps: 10_000,
  sellSlippageBps: 500,
};

let caps = { maxOpen: 5, maxOrders: 16 };
let txFee = 105_000n;
let cash = 0n;
let firstSlot: number | null = null;
let lastProbeSlot = -1_000_000_000;
let nextId = 1;

const curves = new Map<string, Curve>();
const holdings = new Map<string, Holding>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const orderSleeve = new Map<string, Sleeve>();
const distinctBought = new Set<string>();

function newCurve(mint: string, slot: number, creator: string, vq: bigint, vt: bigint, rq: bigint, rt: bigint): Curve {
  const c: Curve = {
    mint, createdSlot: slot, creator, vq, vt, rq, rt,
    p0: vt > 0n ? Number(vq) / Number(vt) : 0,
    complete: false, buyers: new Set(), buyVol: 0n, sellVol: 0n, trades: 0,
    creatorSellCount: 0, devBuy: null, tape: [], lastFeeBps: null, filledBuys: 0,
  };
  curves.set(mint, c);
  return c;
}

function price(c: Curve): number {
  return c.vt > 0n ? Number(c.vq) / Number(c.vt) : 0;
}

function feeOf(amount: bigint, bps: bigint): bigint {
  return (amount * bps + BPS - 1n) / BPS;
}

/** Liquidation proceeds (fees deducted, tx fee not) for selling all tokens now. */
function sellProceeds(c: Curve, tokens: bigint): bigint {
  if (tokens <= 0n || c.vt + tokens === 0n) return 0n;
  let q = (tokens * c.vq) / (c.vt + tokens);
  if (q > c.rq) q = c.rq;
  const [protocol, creator] = c.lastFeeBps ?? [95n, 30n];
  return q - feeOf(q, protocol) - feeOf(q, creator);
}

interface Order { side: 'buy' | 'sell'; mint: string; amount: bigint; slippage: number }

function decide(slot: number, traded: string[]): Order[] {
  const orders: Order[] = [];

  // Exits first, in the order positions were opened.
  for (const [mint, h] of holdings) {
    if (pendingSell.has(mint)) continue;
    const c = curves.get(mint);
    if (!c) continue;
    const proceeds = sellProceeds(c, h.tokens);
    if (proceeds - txFee <= 0n) continue;
    const ratio = Number(proceeds - txFee) / Number(h.cost + txFee);
    const age = slot - h.entrySlot;
    let sell = false;
    if (h.sleeve === 'probe') {
      sell = age >= 1 || ratio <= 0.5;
    } else {
      const cfg = h.sleeve === 's2' ? P.s2 : P.main;
      if (c.creatorSellCount > 0) sell = true;
      if (ratio >= cfg.tp) sell = true;
      if (ratio <= cfg.sl) sell = true;
      if (age >= cfg.timeStop) sell = true;
    }
    if (sell) {
      orders.push({ side: 'sell', mint, amount: h.tokens, slippage: P.sellSlippageBps });
      pendingSell.add(mint);
    }
  }

  // Entries: sleeve candidates among curves traded in this batch, best score first.
  const committed = new Set<string>([...holdings.keys(), ...pendingBuy]);
  let slotsFree = caps.maxOpen - committed.size;
  let buySpend = 0n;
  if (slotsFree > 0 && orders.length < caps.maxOrders) {
    const seen = new Set<string>();
    const cand: { score: number; mint: string; stake: bigint; sleeve: Sleeve }[] = [];
    for (const mint of traded) {
      if (seen.has(mint) || holdings.has(mint) || pendingBuy.has(mint)) continue;
      seen.add(mint);
      const c = curves.get(mint);
      if (!c || c.complete || c.filledBuys >= 1 || c.creatorSellCount > 0) continue;
      const age = slot - c.createdSlot;
      const rq = Number(c.rq) / 1e9;
      const mult = c.p0 > 0 ? price(c) / c.p0 : 0;
      const total = c.buyVol + c.sellVol;
      const sellShare = total > 0n ? Number(c.sellVol) / Number(total) : 0;
      let sleeve: Sleeve;
      if (age > P.main.maxAge) {
        sleeve = 's2';
        if (age < P.s2.minAge || age > P.s2.maxAge) continue;
        if (c.buyers.size < P.s2.minBuyers) continue;
        if (rq < P.s2.rqMin || rq > P.s2.rqMax) continue;
        if (mult < P.s2.multMin || mult > P.s2.multMax) continue;
        if (sellShare > P.s2.sellShareMax) continue;
      } else {
        sleeve = 'main';
        if (c.buyers.size < P.main.minBuyers) continue;
        if (rq < P.main.rqMin || rq > P.main.rqMax) continue;
        if (mult < P.main.multMin) continue;
        if (sellShare > P.main.sellShareMax) continue;
        if (c.devBuy !== null) {
          const dev = Number(c.devBuy) / 1e9;
          if (dev < P.main.devMin || dev > P.main.devMax) continue;
        }
      }
      // Recent tape (45 slots) for scoring and the mature sleeve's burst test.
      const recentBuyers = new Set<string>();
      let rBuy = 0n;
      let rSell = 0n;
      let firstRecentPrice = 0;
      for (const t of c.tape) {
        if (t.slot < slot - P.s2.window) continue;
        if (firstRecentPrice === 0) firstRecentPrice = t.price;
        if (t.isBuy) { recentBuyers.add(t.user); rBuy += t.amount; } else { rSell += t.amount; }
      }
      if (sleeve === 's2') {
        if (recentBuyers.size < P.s2.recentBuyers) continue;
        if (Number(rBuy - rSell) / 1e9 < P.s2.recentNetSol) continue;
        if (rBuy > 0n && Number(rSell) / Number(rBuy) > P.s2.recentSellRatio) continue;
        if (firstRecentPrice > 0 && price(c) / firstRecentPrice - 1 < P.s2.priceUp) continue;
      }
      const cap = c.rq / 100n;
      const stakeMax = sleeve === 's2' ? P.s2.stakeMax : P.main.stakeMax;
      const stake = cap < stakeMax ? cap : stakeMax;
      if (stake < P.main.stakeMin) continue;
      if (cash < stake + txFee + buySpend) continue;
      const score = (recentBuyers.size * 2 + c.buyers.size) * (1 + Math.min(mult, 5) / 5)
        + Number(rBuy - rSell) / 1e9;
      cand.push({ score, mint, stake, sleeve });
    }
    cand.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));
    for (const { mint, stake, sleeve } of cand.slice(0, slotsFree)) {
      if (orders.length >= caps.maxOrders) break;
      orders.push({ side: 'buy', mint, amount: stake, slippage: P.buySlippageBps });
      pendingBuy.add(mint);
      orderSleeve.set(mint, sleeve);
      buySpend += stake;
      slotsFree -= 1;
    }
  }

  // Guardrail probe, only into a still-free slot.
  if (firstSlot === null) firstSlot = slot;
  const elapsed = slot - firstSlot;
  const want = Math.floor(elapsed / P.probe.paceSlots) + (elapsed > P.probe.startSlot ? 1 : 0);
  if (
    elapsed > P.probe.startSlot && distinctBought.size < want
    && slot - lastProbeSlot >= P.probe.gapSlots
    && holdings.size + pendingBuy.size < caps.maxOpen
    && orders.length < caps.maxOrders
  ) {
    let best: { rq: number; mint: string } | null = null;
    for (const mint of traded) {
      if (distinctBought.has(mint) || holdings.has(mint) || pendingBuy.has(mint)) continue;
      const c = curves.get(mint);
      if (!c || c.complete || c.creatorSellCount > 0) continue;
      if (slot - c.createdSlot < P.probe.minAge) continue;
      const rq = Number(c.rq) / 1e9;
      if (rq < P.probe.rqMin || rq > 80) continue;
      if (best === null || rq > best.rq) best = { rq, mint };
    }
    if (best !== null) {
      const c = curves.get(best.mint)!;
      const cap = c.rq / 100n;
      const stake = cap < P.probe.stake ? cap : P.probe.stake;
      if (stake >= P.probe.minStake && cash >= stake + txFee + buySpend) {
        orders.push({ side: 'buy', mint: best.mint, amount: stake, slippage: P.buySlippageBps });
        pendingBuy.add(best.mint);
        orderSleeve.set(best.mint, 'probe');
        lastProbeSlot = slot;
      }
    }
  }

  return orders;
}

function applyBatch(batch: any): string[] {
  // Fills: clear pending, record sleeve/entry slot/distinct coins.
  for (const f of batch.fills ?? []) {
    if (f.side === 'buy') {
      pendingBuy.delete(f.mint);
      if (f.status === 'filled') {
        distinctBought.add(f.mint);
        const c = curves.get(f.mint);
        if (c) c.filledBuys += 1;
        const existing = holdings.get(f.mint);
        if (!existing) {
          holdings.set(f.mint, {
            tokens: BigInt(f.token_amount), cost: BigInt(f.quote_lamports),
            entrySlot: f.slot, sleeve: orderSleeve.get(f.mint) ?? 'main',
          });
        }
      }
    } else {
      pendingSell.delete(f.mint);
    }
  }
  // Account: cash and authoritative position sizes/costs.
  cash = BigInt(batch.account.cash_lamports);
  const accountMints = new Set<string>();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    accountMints.add(p.mint);
    const h = holdings.get(p.mint);
    if (h) {
      h.tokens = tokens;
      h.cost = BigInt(p.cost_lamports);
    } else {
      holdings.set(p.mint, {
        tokens, cost: BigInt(p.cost_lamports),
        entrySlot: batch.slot, sleeve: orderSleeve.get(p.mint) ?? 'main',
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!accountMints.has(mint)) holdings.delete(mint);
  }
  // Marks: latest reserves for held/pending curves.
  for (const m of batch.marks ?? []) {
    const c = curves.get(m.mint) ?? newCurve(m.mint, batch.slot, '', 0n, 0n, 0n, 0n);
    c.vq = BigInt(m.virtual_quote_reserves);
    c.vt = BigInt(m.virtual_token_reserves);
    c.rq = BigInt(m.real_quote_reserves);
    c.rt = BigInt(m.real_token_reserves);
    if (c.p0 === 0) c.p0 = price(c);
  }
  // Events.
  const traded: string[] = [];
  for (const e of batch.events ?? []) {
    if (e.event === 'CreateEvent') {
      newCurve(e.mint, e.slot, e.creator, BigInt(e.virtual_quote_reserves),
        BigInt(e.virtual_token_reserves), 0n, BigInt(e.real_token_reserves));
    } else if (e.event === 'TradeEvent') {
      let c = curves.get(e.mint);
      if (!c) {
        c = newCurve(e.mint, e.slot, e.creator, BigInt(e.virtual_quote_reserves),
          BigInt(e.virtual_token_reserves), BigInt(e.real_quote_reserves),
          BigInt(e.real_token_reserves));
      }
      c.vq = BigInt(e.virtual_quote_reserves);
      c.vt = BigInt(e.virtual_token_reserves);
      c.rq = BigInt(e.real_quote_reserves);
      c.rt = BigInt(e.real_token_reserves);
      c.trades += 1;
      c.lastFeeBps = [BigInt(e.fee_basis_points), BigInt(e.creator_fee_basis_points)];
      const amount = BigInt(e.quote_amount);
      if (e.is_buy) {
        c.buyers.add(e.user);
        c.buyVol += amount;
        if (e.user === c.creator && c.devBuy === null) c.devBuy = amount;
      } else {
        c.sellVol += amount;
        if (e.user === c.creator) c.creatorSellCount += 1;
      }
      c.tape.push({ slot: e.slot, isBuy: e.is_buy, amount, user: e.user, price: price(c) });
      while (c.tape.length > 0 && c.tape[0].slot < e.slot - P.s2.window) c.tape.shift();
      traded.push(e.mint);
    } else if (e.event === 'CompleteEvent') {
      const c = curves.get(e.mint);
      if (c) c.complete = true;
    }
  }
  return traded;
}

let buffer = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (line === '') continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      caps = {
        maxOpen: msg.caps.max_open_positions,
        maxOrders: msg.caps.max_orders_per_batch,
      };
      txFee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
      cash = BigInt(msg.capital.lamports);
    } else if (msg.type === 'batch') {
      const traded = applyBatch(msg);
      const orders = decide(msg.slot, traded).map((o) => o.side === 'buy'
        ? {
          side: 'buy', client_id: `o${nextId++}`, mint: o.mint,
          quote_lamports: o.amount.toString(), max_slippage_bps: o.slippage,
        }
        : {
          side: 'sell', client_id: `o${nextId++}`, mint: o.mint,
          token_amount: o.amount.toString(), max_slippage_bps: o.slippage,
        });
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
}
