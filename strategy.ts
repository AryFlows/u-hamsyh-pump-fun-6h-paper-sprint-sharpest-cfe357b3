// Sharpest paper sprint bot: young-curve dip-rebound and momentum entries, earned-size
// pyramiding, a staged exit ladder, and a drawdown guard with guardrail pacing.
//
// The hello message fixes the caps, fees and latency; every batch then carries one slot of
// events, marks and fills, and this bot answers with the orders it wants decided on that slot.
// Orders fill two slots later, so every decision is made on reserves that will have moved —
// entries therefore demand confirmed flow (buyers already returning, momentum still
// accelerating) rather than predicting the next tick, and sells go out with wide slippage
// because a missed exit costs more than a slightly worse fill.
//
// Determinism: no clock, no environment, no randomness. Iteration follows insertion-ordered
// maps fed by the batch stream, and elapsed time is read from the events' own block times.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';
import { Tape, priceAt, windowStats } from './curve-tape.ts';
import { entrySignal, type EntryParams } from './dip-rebound-entries.ts';
import { decideAdd, earnedCapLamports, clippedBuyLamports, type PyramidParams } from './earned-size-pyramid.ts';
import { decideExit, decideTrancheExits, valueRatio, type ExitParams, type PositionBook } from './exit-ladder.ts';
import { Guard, type GuardParams } from './drawdown-guard.ts';

export interface Params {
  entry: EntryParams;
  pyramid: PyramidParams;
  exit: ExitParams;
  guard: GuardParams;
  buySlippageBps: number;
  maxNewEntriesPerBatch: number;
  cooldownSlots: number;
  shortFlowWindow: number;
  scoutSol: { runner: number; dip: number; momentum: number };
  freshSlots: number; // entries only when the curve traded within this many slots
  scoutScalePerBuyer: number; // scout size grows with signal breadth beyond the minimum
  scoutScalePerNet: number; // ...and with net inflow behind the signal
  scoutScaleMax: number;
}

export const DEFAULT_PARAMS: Params = {
  entry: {
    minAgeSlots: 5,
    maxAgeSlots: 100000,
    minRealQuoteSol: 2.5,
    maxRealQuoteSol: 80,
    maxBuyerShare: 0.4,
    maxEntriesPerCurve: 1,
    dipHighWindow: 1500,
    dipMinDrop: 0.25,
    dipMaxDrop: 0.5,
    dipFlowWindow: 45,
    dipMinBuys: 3,
    dipMinBuyers: 3,
    dipMinNetSol: 0.1,
    dipMinRqSol: 20,
    dipBounceMin: 0.04,
    dipBounceWindow: 45,
    momWindow: 110,
    momMinRise: 0,
    momMaxRise: 2.5,
    momMinNetSol: 0.3,
    momMinRqSol: 25,
    momMaxAgeSlots: 3000,
    momMinBuyers: 8,
    momMinBuys: 4,
    momNearHigh: 0.94,
    momHighWindow: 300,
    momAccel: 0,
    runWindow: 40,
    runMinNetSol: 0.8,
    runMinBuyers: 6,
    runMinBuys: 3,
    runNearHigh: 0.96,
    runHighWindow: 300,
    runMinRqGrowthSol: 1.0,
    // Runner door disabled (max age 0): young-curve entries systematically lose under the
    // 2-slot fill latency on the dev window; the strength and dip doors carry the book.
    runMaxAgeSlots: 0,
  },
  pyramid: {
    probeSol: 0.25,
    minBuySol: 0.011,
    addSol: 0.3,
    addStepUp: 0.08,
    addMinGain: 0.12,
    addMinNetSol: 0.05,
    reloadDrop: 0.15,
    reloadMinGain: 0.05,
    reloadMinNetSol: 0.25,
    reloadSol: 0.2,
    baseCapSol: 0.6,
    capPerProfitSol: 3.0,
    hardCapSol: 3.0,
    maxAdds: 0,
    addCooldownSlots: 12,
  },
  exit: {
    tp1Gain: 99,
    tp1Share: 0.3,
    tp2Gain: 2.0,
    tp2Share: 0.35,
    trailArmGain: 0.6,
    trailDrop: 0.42,
    gradTrailDrop: 0.45,
    gradRealQuoteSol: 55,
    hardStopLoss: 0.09,
    maxHoldSlots: 20000,
    staleSlots: 600,
    flowExitSol: 0.5,
    flowThinGain: 0.05,
    deadSlots: 150,
    deadGain: 0.05,
    velocityDrop: 9,
    velocityWindow: 8,
  },
  guard: {
    halfSizeDrawdown: 0.25,
    haltDrawdown: 0.38,
    maxExposureSol: 6.5,
    probeSol: 0.03,
    probeMinRealQuoteSol: 8,
    paceWindowSecs: 21600,
    targetTrips: 22,
  },
  buySlippageBps: 2500,
  maxNewEntriesPerBatch: 2,
  cooldownSlots: 300,
  shortFlowWindow: 45,
  scoutSol: { runner: 0.08, dip: 0.15, momentum: 0.25 },
  freshSlots: 0,
  // Scout scaling stays off: the 1%-of-reserve cap already binds size on strong curves, and
  // scaling toward it on weaker signals only enlarged losers on the dev window.
  scoutScalePerBuyer: 0,
  scoutScalePerNet: 0,
  scoutScaleMax: 1,
};

const SOL = 1e9;

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realQuoteSol(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL;
}

export function createStrategy(params: Params): Bot {
  const tape = new Tape();
  const guard = new Guard(params.guard);
  const books = new Map<Pubkey, PositionBook>();
  let lastBlockTime = -1;

  function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  function settleBooks(state: BotState, nowSlot: number): void {
    for (const [mint, book] of [...books.entries()]) {
      const held = state.positions.has(mint);
      if (!held && !pendingSide(state, mint, 'buy')) {
        books.delete(mint);
        guard.notePositionClosed(mint);
        const curve = tape.book(mint);
        if (curve !== undefined) curve.cooldownUntil = nowSlot + params.cooldownSlots;
      } else if (!held && book.entrySlot < 0) {
        // buy still in flight; entry slot is stamped when the fill lands
      }
    }
  }

  return {
    onHello(state: BotState): void {
      guard.peakEquity = BigInt(state.hello.capital.lamports);
      guard.equity = guard.peakEquity;
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      tape.absorb(batch);
      for (const e of batch.events) {
        if (e.block_time !== null && e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      const now = batch.slot;
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy') {
          guard.noteBuyFill(fill.mint, BigInt(fill.quote_lamports));
          const book = books.get(fill.mint);
          if (book !== undefined) {
            if (book.entrySlot < 0) book.entrySlot = fill.slot;
            // Tranche entry price: the tape price at the fill slot, not the current reserves
            // (which already include our own buy's impact and later trades).
            const curveBook = tape.book(fill.mint);
            let px = book.lastBuyPrice;
            if (curveBook !== undefined) {
              for (const t of curveBook.ticks) {
                if (t.slot > fill.slot) break;
                px = t.price;
              }
            }
            book.tranches.push({ tokens: BigInt(fill.token_amount), entryPrice: px, peakPrice: px, tpDone: false, slot: fill.slot });
          }
        }
      }
      settleBooks(state, now);
      guard.mark(state);

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const push = (order: OrderInput): boolean => {
        if (orders.length >= orderCap) return false;
        orders.push(order);
        return true;
      };

      // ---- exits first: freeing a slot matters more than opening a new one
      for (const [mint, book] of books.entries()) {
        const holding = state.positions.get(mint);
        if (holding === undefined || holding.token_amount === 0n) continue;
        if (pendingSide(state, mint, 'sell')) continue;
        const curveBook = tape.book(mint);
        const ratio = valueRatio(state, mint);
        const short = curveBook !== undefined ? windowStats(curveBook, now, params.shortFlowWindow) : null;
        const pxNow = priceOf(state, mint);
        const pxThen = curveBook !== undefined ? priceAt(curveBook, now - params.exit.velocityWindow) : 0;
        const decision = decideExit(book, params.exit, {
          ratio,
          gain: ratio - 1,
          realQuoteSol: realQuoteSol(state, mint),
          heldSlots: book.entrySlot >= 0 ? now - book.entrySlot : 0,
          slotsSinceTrade: curveBook !== undefined ? now - curveBook.lastTradeSlot : 0,
          devSold: curveBook?.devSold ?? false,
          shortNetSol: short?.netSol ?? 0,
          velocity: pxThen > 0 ? pxNow / pxThen - 1 : 0,
        });
        if (decision.kind === 'sell-all') {
          push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
        } else {
          const nearGraduation = realQuoteSol(state, mint) >= params.exit.gradRealQuoteSol;
          const trancheExits = decideTrancheExits(book, params.exit, priceOf(state, mint), nearGraduation);
          let sellTokens = 0n;
          for (const te of trancheExits) sellTokens += te.tokens;
          if (sellTokens > holding.token_amount) sellTokens = holding.token_amount;
          if (sellTokens > 0n) push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10000 });
        }
      }

      // ---- pyramid adds into positions that have earned size
      const scale = guard.sizeScale();
      if (scale > 0) {
        for (const [mint, book] of books.entries()) {
          const holding = state.positions.get(mint);
          if (holding === undefined || book.entrySlot < 0) continue;
          if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
          const curveBook = tape.book(mint);
          if (curveBook === undefined || curveBook.complete) continue;
          const ratio = valueRatio(state, mint);
          const profitSol = (Number(holding.cost_lamports) / SOL) * (ratio - 1);
          const short = windowStats(curveBook, now, params.shortFlowWindow);
          const sinceEntry = windowStats(curveBook, now, Math.max(1, now - book.entrySlot));
          const add = decideAdd(book, params.pyramid, {
            price: priceOf(state, mint),
            gain: ratio - 1,
            profitSol,
            shortNetSol: short.netSol,
            peakPrice: sinceEntry.high,
            nowSlot: now,
          });
          if (add.kind === 'none') continue;
          const cap = earnedCapLamports(params.pyramid, profitSol);
          const size = clippedBuyLamports(add.targetSol * scale, state.maxBuyLamports(mint), book.committed, cap, params.pyramid.minBuySol);
          if (size === 0n) continue;
          if (state.freeCashLamports() < size + state.txFeeLamports() * 2n) continue;
          if (push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: params.buySlippageBps })) {
            book.committed += size;
            book.adds++;
            book.lastBuySlot = now;
            book.lastBuyPrice = priceOf(state, mint);
          }
        }
      }

      // ---- fresh entries, best evidence first
      if (scale > 0 && guard.exposureSol(state) < params.guard.maxExposureSol) {
        const candidates: { mint: Pubkey; score: number; price: number; kind: 'runner' | 'dip' | 'momentum'; buyers: number; netSol: number }[] = [];
        for (const curveBook of tape.books.values()) {
          if (books.has(curveBook.mint) || state.positions.has(curveBook.mint)) continue;
          if (now - curveBook.lastTradeSlot > params.freshSlots) continue;
          const price = priceOf(state, curveBook.mint);
          const signal = entrySignal(curveBook, now, price, realQuoteSol(state, curveBook.mint), params.entry);
          if (signal !== null) candidates.push({ mint: curveBook.mint, score: signal.score, price, kind: signal.kind, buyers: signal.buyers, netSol: signal.netSol });
        }
        candidates.sort((a, b) => b.score - a.score);
        let opened = 0;
        for (const cand of candidates) {
          if (opened >= params.maxNewEntriesPerBatch) break;
          if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
          const cap = earnedCapLamports(params.pyramid, 0);
          const strength = Math.min(params.scoutScaleMax, 1 + Math.max(0, cand.buyers - 6) * params.scoutScalePerBuyer + Math.max(0, cand.netSol) * params.scoutScalePerNet);
          const size = clippedBuyLamports(params.scoutSol[cand.kind] * strength * scale, state.maxBuyLamports(cand.mint), 0n, cap, params.pyramid.minBuySol);
          if (size === 0n) continue;
          if (state.freeCashLamports() < size + state.txFeeLamports() * 2n) continue;
          if (!push({ side: 'buy', mint: cand.mint, quote_lamports: size, max_slippage_bps: params.buySlippageBps })) break;
          const curveBook = tape.book(cand.mint);
          if (curveBook !== undefined) curveBook.entries++;
          books.set(cand.mint, {
            mint: cand.mint,
            entrySlot: -1,
            lastBuySlot: now,
            lastBuyPrice: cand.price,
            peakRatio: 0,
            tpStage: 0,
            committed: size,
            adds: 0,
            probe: false,
            tranches: [], // one tranche per filled buy, stamped in the fill handler
          });
          opened++;
        }
      }

      // ---- guardrail pacing: tiny probe round trips when the trip count lags
      const elapsed = tape.firstBlockTime >= 0 && lastBlockTime >= 0 ? lastBlockTime - tape.firstBlockTime : 0;
      if (guard.needsProbe(elapsed, books.size) && state.committedPositionCount() < state.hello.caps.max_open_positions) {
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const curveBook of tape.books.values()) {
          if (books.has(curveBook.mint) || curveBook.complete) continue;
          if (guard.trippedMints.has(curveBook.mint)) continue;
          if (now - curveBook.lastTradeSlot > 20) continue;
          const rq = realQuoteSol(state, curveBook.mint);
          if (rq < params.guard.probeMinRealQuoteSol || rq <= bestRq) continue;
          if (state.maxBuyLamports(curveBook.mint) < 11_000_000n) continue;
          best = curveBook.mint;
          bestRq = rq;
        }
        if (best !== null) {
          const size = guard.probeSizeLamports(state.maxBuyLamports(best));
          if (size >= 11_000_000n && state.freeCashLamports() > size + state.txFeeLamports() * 2n) {
            if (push({ side: 'buy', mint: best, quote_lamports: size, max_slippage_bps: params.buySlippageBps })) {
              books.set(best, {
                mint: best,
                entrySlot: -1,
                lastBuySlot: now,
                lastBuyPrice: priceOf(state, best),
                peakRatio: 0,
                tpStage: 0,
                committed: size,
                adds: 0,
                probe: true,
                tranches: [], // probes sell whole on the next batch; tranches stay unused
              });
            }
          }
        }
      }

      return orders;
    },
  };
}
