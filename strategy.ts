// Steady momentum-tape strategy tuned for hourly Sharpe (agent-fun/replay/v2): quick profit-taking, tight trailing, small probes.
//
// Idea: most bonding-curve launches are noise, but a curve whose recent tape shows steady,
// broadened buy inflow while its price presses against the window high tends to keep running
// for a while. We enter small on such curves, add only into strength, and exit on a hard stop,
// a trailing stop from the position's best value, a fading inflow, or a time limit.
//
// Guardrail pacing: the run must finish with round trips of >= 0.01 SOL on >= 20 distinct mints.
// When our own qualifying coins or fills lag the pace implied by elapsed block time, we open
// small probe round trips (buy then sell the whole fill) on liquid curves until back on pace.
//
// Deterministic: no clock, no Math.random; only the batch stream and state.hello.seed.

import type { Batch, Bot, BotState, Curve, OrderInput, Pubkey, TradeEventRecord } from './vendor/makefun-bot.ts';
import {
  cashBufferAllows,
  cooldownElapsed,
  entryQuotaAvailable,
  entryRiskAllows,
  hourlyPaceAllows,
  safeBuySize,
  varianceAdjustedStake,
} from './risk.ts';

export interface Params {
  window: number;            // entry tape window in slots
  minNetSol: number;         // net buy SOL over the window
  minBuys: number;           // buy trades over the window
  minBuyers: number;         // distinct buying wallets over the window
  minPriceUp: number;        // price now / window-start price - 1
  maxPriceUp: number;        // skip curves that already ran too far
  accel: number;             // newer-half net inflow / older-half net inflow (min)
  nearHigh: number;          // price now >= nearHigh * window high
  minRqSol: number;          // curve real SOL bounds at entry
  maxRqSol: number;
  minAge: number;            // slots since create before entry allowed
  stakeSol: number;          // total SOL per position
  initialSol: number;        // first buy
  addSol: number;            // each add
  addStep: number;           // price gain over last add price required to add
  maxAdds: number;
  buySlipBps: number;
  takeProfit: number;        // value/cost - 1 ceiling: sell the whole position
  stopLoss: number;          // value/cost - 1 floor
  trail: number;             // trailing stop fraction from best value
  trailArm: number;          // trailing arms above cost*(1+trailArm)
  fadeWindow: number;        // slots; exit when net inflow < -fadeNetSol
  fadeNetSol: number;
  maxHold: number;           // slots
  cooldown: number;          // slots after exit before re-entry
  maxEntries: number;        // entries per curve over the run
  maxMain: number;           // momentum positions open at once
  maxExposureSol: number;    // total cost at risk cap
  // guardrail pacing
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;          // SOL per probe buy (>= 0.01 so the round trip qualifies)
  probeSlipBps: number;
}

// Tuned on the kit dev window with the local grader; flat regions preferred over grid peaks.
export const PARAMS: Params = {
  window: 20,
  minNetSol: 8,
  minBuys: 4,
  minBuyers: 15,
  minPriceUp: 0.03,
  maxPriceUp: 1.2,
  accel: 1,
  nearHigh: 0.95,
  minRqSol: 2,
  maxRqSol: 60,
  minAge: 1500,
  stakeSol: 0.6,
  initialSol: 0.06,
  addSol: 0.02,
  addStep: 0,
  maxAdds: 0,
  buySlipBps: 1800,
  takeProfit: 0.025,
  stopLoss: 0.05,
  trail: 0.045,
  trailArm: 0.02,
  fadeWindow: 15,
  fadeNetSol: 0.2,
  maxHold: 360,
  cooldown: 100,
  maxEntries: 1,
  maxMain: 1,
  maxExposureSol: 3,
  targetCoins: 20,
  targetFills: 40,
  paceSecs: 14_400,
  probeSol: 0.012,
  probeSlipBps: 2000,
};

const SOL = 1e9;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  // probe round-trip state: 0 none, 1 buy sent, 2 sell sent
  probe: number;
}

interface Held {
  opened: number;
  bestValue: number;
  invested: number;
  adds: number;
  lastAddPrice: number;
  lastValue: number;
  sellsPending: boolean;
}

/** Close value of a held position in SOL (fees deducted), estimated from current curve reserves. */
function positionValue(st: BotState, mint: Pubkey, tokens: bigint): number {
  const c: Curve | undefined = st.curves.get(mint);
  if (!c || tokens <= 0n) return 0;
  // sell the tokens into the curve at current reserves; approximate with the constant-product
  // virtual curve minus the recorded fee stack (~1.25%).
  const outLamports = curveSellOut(c, tokens);
  return Number(outLamports) / SOL * 0.9875;
}

function curveSellOut(c: Curve, tokens: bigint): bigint {
  const vt = c.virtual_token_reserves;
  const vq = c.virtual_quote_reserves;
  const newVt = vt + tokens;
  // out = vq - vq*vt/(vt+tokens)
  const num = vq * tokens;
  const out = num / newVt;
  return vq > out ? vq - out : 0n;
}

export function createStrategy(p: Params = PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const myFills: { mint: Pubkey; buy: boolean }[] = [];
  const coinsTripped = new Set<Pubkey>(); // coins with a completed >=0.01 SOL round trip
  let firstSec: number | null = null;
  let lastSec = 0;
  let probesOpen = 0;
  const stats = { entriesSent: 0, entryFills: 0, exitFires: { tp: 0, sl: 0, trail: 0, fade: 0, time: 0 } as Record<string, number>, probesSent: 0 };
  const pendingSells = new Map<Pubkey, number>();

  function tapeOf(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (!t) {
      t = { created: null, trades: [], entries: 0, lastExit: -1, probe: 0 };
      tapes.set(mint, t);
    }
    return t;
  }

  function onTrade(st: BotState, ev: TradeEventRecord): void {
    const t = tapeOf(ev.mint);
    const price = Number(BigInt(ev.virtual_quote_reserves)) / Number(BigInt(ev.virtual_token_reserves));
    t.trades.push({ slot: ev.slot, buy: ev.is_buy, sol: Number(BigInt(ev.sol_amount)) / SOL, user: ev.user, price });
    const cutoff = st.slot - p.window;
    while (t.trades.length > 0 && t.trades[0].slot < cutoff) t.trades.shift();
  }

  function ownFillsPace(st: BotState): { coins: number; fills: number; wantCoins: number; wantFills: number } {
    const fills = myFills.length;
    const coins = coinsTripped.size;
    if (firstSec === null) return { coins, fills, wantCoins: 0, wantFills: 0 };
    const frac = Math.min(1, Math.max(0, (lastSec - firstSec) / p.paceSecs));
    return { coins, fills, wantCoins: Math.ceil(p.targetCoins * frac), wantFills: Math.ceil(p.targetFills * frac) };
  }

  return {
    onBatch(st, batch): OrderInput[] {
      const orders: OrderInput[] = [];

      // ingest events
      for (const ev of batch.events) {
        if (ev.event === 'TradeEvent') onTrade(st, ev as TradeEventRecord);
        else if (ev.event === 'CreateEvent') tapeOf((ev as any).mint).created = (ev as any).slot;
        else if (ev.event === 'CompleteEvent') {
          const mint = (ev as any).mint;
          const h = held.get(mint);
          if (h) held.delete(mint);
        }
      }
      // record our fills
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue;
        if (f.side === 'sell') pendingSells.set(f.mint, Math.max(0, (pendingSells.get(f.mint) ?? 0) - 1));
        myFills.push({ mint: f.mint, buy: f.side === 'buy' });
        const t = tapeOf(f.mint);
        if (f.side === 'buy' && f.status === 'filled' && t.probe === 1) t.probe = 2;
        else if (f.side === 'buy' && f.status === 'rejected' && t.probe === 1) { t.probe = 0; probesOpen--; }
        else if (f.side === 'sell' && f.status === 'filled' && t.probe === 2) {
          t.probe = 0;
          probesOpen--;
          coinsTripped.add(f.mint);
        }
        const h = held.get(f.mint);
        if (h && f.side === 'buy' && f.status === 'filled') h.invested += Number(BigInt(f.quote_lamports)) / SOL;
        if (h && f.side === 'sell' && f.status === 'filled') {
          const pos = st.positions.get(f.mint);
          if (!pos || pos.token_amount <= 0n) {
            held.delete(f.mint);
            tapeOf(f.mint).lastExit = st.slot;
            tapeOf(f.mint).entries++;
          } else {
            h.invested = Number(pos.cost_lamports) / SOL;
          }
        }
      }

      // reconcile: the harness counts every position with tokens as open, including dust left
      // after a sell; flatten anything we are not actively managing so slots never lock up.
      const sellAll = (mint: Pubkey, amount: bigint): void => {
        const n = pendingSells.get(mint) ?? 0;
        if (n > 0 || amount <= 0n) return;
        pendingSells.set(mint, 1);
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10000 });
      };
      for (const [mint, pos] of st.positions) {
        if (pos.token_amount <= 0n) continue;
        if (!held.has(mint)) sellAll(mint, pos.token_amount);
      }
      for (const [mint, h] of held) {
        const pos = st.positions.get(mint);
        if (!pos || pos.token_amount <= 0n) { held.delete(mint); continue; }
        if (h.sellsPending) sellAll(mint, pos.token_amount);
      }

      // bookkeeping on batch time
      for (const ev of batch.events) {
        const bt = (ev as any).block_time;
        if (typeof bt === 'number') {
          if (firstSec === null) firstSec = bt;
          lastSec = Math.max(lastSec, bt);
        }
      }

      const cash = Number(st.cash) / SOL;
      const totalCost = [...held.values()].reduce((a, h) => a + h.invested, 0);

      // ---- exits ----
      for (const [mint, h] of held) {
        const pos = st.positions.get(mint);
        if (!pos || pos.token_amount <= 0n) { held.delete(mint); continue; }
        const value = positionValue(st, mint, pos.token_amount);
        h.lastValue = value;
        if (value > h.bestValue) h.bestValue = value;
        const t = tapeOf(mint);
        const cost = h.invested;
        let exit = false;
        let why = '';
        if (cost > 0) {
          const ret = value / cost - 1;
          if (ret >= p.takeProfit) { exit = true; why = 'tp'; }
          if (ret < -p.stopLoss) { exit = true; why = why || 'sl'; }
          if (h.bestValue > cost * (1 + p.trailArm) && value < h.bestValue * (1 - p.trail)) { exit = true; why = why || 'trail'; }
        }
        // fading inflow
        {
          let net = 0;
          for (const tr of t.trades) if (tr.slot >= st.slot - p.fadeWindow) net += tr.buy ? tr.sol : -tr.sol;
          if (net < -p.fadeNetSol) { exit = true; why = why || 'fade'; }
        }
        if (st.slot - h.opened > p.maxHold) { exit = true; why = why || 'time'; }
        if (exit) {
          h.sellsPending = true;
          if (why) stats.exitFires[why] = (stats.exitFires[why] ?? 0) + 1;
          const pos2 = st.positions.get(mint);
          if (pos2) sellAll(mint, pos2.token_amount);
        }
      }

      // ---- guardrail pacing probes ----
      const pace = ownFillsPace(st);
       const behind = !hourlyPaceAllows({
         elapsedSeconds: firstSec === null ? 0 : lastSec - firstSec,
         paceSeconds: p.paceSecs,
         completedCoins: pace.coins,
         completedFills: pace.fills,
         targetCoins: p.targetCoins,
         targetFills: p.targetFills,
         reserveFills: probesOpen * 2,
       });
      if (behind && probesOpen < 3 && cash > p.probeSol * 4) {
        // pick a liquid seen curve we are not in
        for (const [mint, c] of st.curves) {
          if (held.has(mint) || tapeOf(mint).probe !== 0) continue;
          if (coinsTripped.has(mint)) continue;
          if (c.complete || c.real_quote_reserves < 5n * 1_000_000_000n) continue;
          if (c.created !== null && st.slot - c.created < 200) continue;
          tapeOf(mint).probe = 1;
          probesOpen++;
          stats.probesSent++;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.round(p.probeSol * SOL)), max_slippage_bps: p.probeSlipBps });
          break;
        }
      }

      // ---- entries ----
      const mainCount = held.size;
      const cands: { mint: Pubkey; score: number }[] = [];
      if (mainCount < p.maxMain && totalCost < p.maxExposureSol && cash > p.initialSol * 4) {
        for (const [mint, t] of tapes) {
          const c = st.curves.get(mint);
          if (!c || c.complete) continue;
          if (held.has(mint)) continue;
          if (t.created !== null && st.slot - t.created < p.minAge) continue;
          if (!cooldownElapsed(st.slot, t.lastExit, p.cooldown)) continue;
          if (!entryQuotaAvailable(t.entries, p.maxEntries)) continue;
          if (t.trades.length < p.minBuys) continue;
          const rq = Number(c.real_quote_reserves) / SOL;
          if (rq < p.minRqSol || rq > p.maxRqSol) continue;
          // window stats
          let net = 0, buys = 0, firstPrice = 0, high = 0, oldNet = 0, newNet = 0;
          const buyers = new Set<string>();
          const mid = st.slot - p.window / 2;
          for (const tr of t.trades) {
            if (tr.buy) { net += tr.sol; buys++; buyers.add(tr.user); if (tr.slot >= mid) newNet += tr.sol; else oldNet += tr.sol; }
            else net -= tr.sol;
            if (firstPrice === 0) firstPrice = tr.price;
            if (tr.price > high) high = tr.price;
          }
          const now = t.trades.length ? t.trades[t.trades.length - 1].price : 0;
          if (buys < p.minBuys || buyers.size < p.minBuyers) continue;
          if (net < p.minNetSol) continue;
          const up = firstPrice > 0 ? now / firstPrice - 1 : 0;
          if (up < p.minPriceUp || up > p.maxPriceUp) continue;
          if (oldNet > 0 && newNet / oldNet < p.accel) continue;
          if (high <= 0 || now < p.nearHigh * high) continue;
          const score = net + up * 5;
          cands.push({ mint, score });
        }
        cands.sort((a, b) => b.score - a.score);
        for (const c0 of cands) {
          if (held.size >= p.maxMain) break;
          if (held.has(c0.mint)) continue;
          const curve = st.curves.get(c0.mint);
          if (!curve) continue;
          const tape = tapeOf(c0.mint);
          const returns: number[] = [];
          for (let i = 1; i < tape.trades.length; i++) {
            const prior = tape.trades[i - 1].price;
            if (prior > 0) returns.push(tape.trades[i].price / prior - 1);
          }
          const desired = varianceAdjustedStake(p.initialSol, returns, 0.05, 0.5);
          if (!entryRiskAllows({
             currentSlot: st.slot,
             lastExitSlot: tapeOf(c0.mint).lastExit,
             cooldownSlots: p.cooldown,
             entries: tapeOf(c0.mint).entries,
             maxEntries: p.maxEntries,
             exposureSol: totalCost,
             maxExposureSol: p.maxExposureSol,
             requestedSol: desired,
           })) continue;
           const want = safeBuySize({
              desiredSol: desired,
             realReserveSol: Number(curve.real_quote_reserves) / SOL,
              reserveShareBps: 75,
             currentExposureSol: totalCost,
             maxExposureSol: p.maxExposureSol,
           });
           if (want < 0.005) continue;
           if (!cashBufferAllows(Number(st.cash) / SOL, want, 2)) break;
          held.set(c0.mint, { opened: st.slot, bestValue: 0, invested: 0, adds: 0, lastAddPrice: 0, lastValue: 0, sellsPending: false });
          stats.entriesSent++;
          orders.push({ side: 'buy', mint: c0.mint, quote_lamports: BigInt(Math.round(want * SOL)), max_slippage_bps: p.buySlipBps });
        }
      }
      // pyramid adds into strength (also capped per reply by the reserve share)
      if (totalCost < p.maxExposureSol) {
        for (const [mint, h] of held) {
          if (h.sellsPending || h.invested >= p.stakeSol || h.adds >= p.maxAdds) continue;
          const t = tapeOf(mint);
          const c = st.curves.get(mint);
          if (!c) continue;
          const now = t.trades.length ? t.trades[t.trades.length - 1].price : 0;
          if (h.lastAddPrice > 0 && now <= h.lastAddPrice * (1 + p.addStep)) continue;
          let net = 0;
          for (const tr of t.trades) net += tr.buy ? tr.sol : -tr.sol;
          if (net < p.minNetSol) continue;
            const returns: number[] = [];
            for (let i = 1; i < t.trades.length; i++) {
              const prior = t.trades[i - 1].price;
              if (prior > 0) returns.push(t.trades[i].price / prior - 1);
            }
            const desiredAdd = varianceAdjustedStake(p.addSol, returns, 0.05, 0.5);
            if (!entryRiskAllows({
              currentSlot: st.slot,
              lastExitSlot: t.lastExit,
              cooldownSlots: 0,
              entries: h.adds,
              maxEntries: p.maxAdds,
              exposureSol: totalCost,
              maxExposureSol: p.maxExposureSol,
              requestedSol: desiredAdd,
            })) continue;
            const add = Math.min(p.stakeSol - h.invested, safeBuySize({
              desiredSol: desiredAdd,
             realReserveSol: Number(c.real_quote_reserves) / SOL,
              reserveShareBps: 75,
             currentExposureSol: totalCost,
             maxExposureSol: p.maxExposureSol,
           }));
           if (add < 0.01 || !cashBufferAllows(Number(st.cash) / SOL, add, 2)) continue;
          h.lastAddPrice = now;
          h.adds++;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.round(add * SOL)), max_slippage_bps: p.buySlipBps });
        }
      }

      return orders;
    },
    onDone(st, done) {
      console.error(`[bot] fills=${myFills.length} coins=${coinsTripped.size} held=${held.size} exits pending=${[...held.values()].filter((h) => h.sellsPending).length} positions=${st.positions.size}`);
      for (const [m, h] of held) console.error(`[bot] held ${m} opened=${h.opened} invested=${h.invested.toFixed(4)} best=${h.bestValue.toFixed(4)} last=${h.lastValue.toFixed(4)}`);
    },
    stats,
  };
}
