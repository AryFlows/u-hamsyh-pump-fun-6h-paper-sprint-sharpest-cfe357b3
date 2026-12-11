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
import { Tape, windowStats } from './curve-tape.ts';
import { entrySignal, type EntryParams } from './dip-rebound-entries.ts';
import { decideAdd, earnedCapLamports, clippedBuyLamports, type PyramidParams } from './earned-size-pyramid.ts';
import { decideExit, valueRatio, type ExitParams, type PositionBook } from './exit-ladder.ts';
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
}

export const DEFAULT_PARAMS: Params = {
  entry: {
    minAgeSlots: 15,
    maxAgeSlots: 6000,
    minRealQuoteSol: 2.5,
    maxRealQuoteSol: 72,
    maxBuyerShare: 0.55,
    maxEntriesPerCurve: 3,
    dipHighWindow: 1500,
    dipMinDrop: 0.16,
    dipMaxDrop: 0.55,
    dipFlowWindow: 45,
    dipMinBuys: 3,
    dipMinBuyers: 3,
    dipMinNetSol: 0.05,
    dipBounceMin: 0.03,
    dipBounceWindow: 60,
    momWindow: 70,
    momMinRise: 0.1,
    momMaxRise: 1.6,
    momMinNetSol: 0.7,
    momMinBuyers: 4,
    momMinBuys: 4,
    momNearHigh: 0.97,
    momAccel: 0.8,
  },
  pyramid: {
    probeSol: 0.14,
    minBuySol: 0.011,
    addSol: 0.16,
    addStepUp: 0.05,
    addMinGain: 0.06,
    addMinNetSol: 0.1,
    reloadDrop: 0.14,
    reloadMinGain: -0.04,
    reloadMinNetSol: 0.15,
    reloadSol: 0.1,
    baseCapSol: 0.45,
    capPerProfitSol: 2.0,
    hardCapSol: 1.6,
    maxAdds: 6,
    addCooldownSlots: 8,
  },
  exit: {
    tp1Gain: 0.28,
    tp1Share: 0.4,
    tp2Gain: 0.7,
    tp2Share: 0.45,
    trailArmGain: 0.16,
    trailDrop: 0.13,
    gradTrailDrop: 0.22,
    gradRealQuoteSol: 58,
    hardStopLoss: 0.13,
    maxHoldSlots: 1800,
    staleSlots: 300,
    flowExitSol: 0.6,
    flowThinGain: 0.08,
  },
  guard: {
    halfSizeDrawdown: 0.18,
    haltDrawdown: 0.3,
    maxExposureSol: 4.5,
    probeSol: 0.03,
    probeMinRealQuoteSol: 8,
    paceWindowSecs: 21600,
    targetTrips: 22,
  },
  buySlippageBps: 2500,
  maxNewEntriesPerBatch: 2,
  cooldownSlots: 250,
  shortFlowWindow: 45,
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
          if (book !== undefined && book.entrySlot < 0) book.entrySlot = fill.slot;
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
        const decision = decideExit(book, params.exit, {
          ratio,
          gain: ratio - 1,
          realQuoteSol: realQuoteSol(state, mint),
          heldSlots: book.entrySlot >= 0 ? now - book.entrySlot : 0,
          slotsSinceTrade: curveBook !== undefined ? now - curveBook.lastTradeSlot : 0,
          devSold: curveBook?.devSold ?? false,
          shortNetSol: short?.netSol ?? 0,
        });
        if (decision.kind === 'sell-all') {
          push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
        } else if (decision.kind === 'sell-part') {
          const part = (holding.token_amount * BigInt(Math.floor(decision.share * 1000))) / 1000n;
          if (part > 0n) push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10000 });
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
        const candidates: { mint: Pubkey; score: number; price: number }[] = [];
        for (const curveBook of tape.books.values()) {
          if (books.has(curveBook.mint) || state.positions.has(curveBook.mint)) continue;
          if (now - curveBook.lastTradeSlot > 25) continue;
          const price = priceOf(state, curveBook.mint);
          const signal = entrySignal(curveBook, now, price, realQuoteSol(state, curveBook.mint), params.entry);
          if (signal !== null) candidates.push({ mint: curveBook.mint, score: signal.score, price });
        }
        candidates.sort((a, b) => b.score - a.score);
        let opened = 0;
        for (const cand of candidates) {
          if (opened >= params.maxNewEntriesPerBatch) break;
          if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
          const cap = earnedCapLamports(params.pyramid, 0);
          const size = clippedBuyLamports(params.pyramid.probeSol * scale, state.maxBuyLamports(cand.mint), 0n, cap, params.pyramid.minBuySol);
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
              });
            }
          }
        }
      }

      return orders;
    },
  };
}
