// Earned-size pyramiding. The first buy on a curve is a probe: small enough that being wrong is
// cheap. Size grows only when the position itself has earned it — the liquidation value stands
// above cost, price has stepped up since the last buy, and net SOL is still flowing in. A second
// add type reloads a dip inside a winning position: price knocked down from its peak while the
// position is still near breakeven and buyers are returning. The per-curve cost cap itself grows
// with the profit the curve has produced, so no single coin can dominate the book before it has
// paid for the privilege, and every buy stays inside the reply's 1%-of-real-reserve cap.

import type { PositionBook } from './exit-ladder.ts';

export interface PyramidParams {
  probeSol: number; // first buy target
  minBuySol: number; // smallest buy worth its tx fee
  addSol: number; // base add target
  addStepUp: number; // add into strength once price is this far above the last buy price
  addMinGain: number; // ...and value/cost - 1 is at least this
  addMinNetSol: number; // ...and short-window net flow is at least this
  reloadDrop: number; // dip reload once price is this far under the position's peak ratio price
  reloadMinGain: number; // reload only while gain is at least this (near breakeven or better)
  reloadMinNetSol: number;
  reloadSol: number;
  baseCapSol: number; // per-curve cost cap before any profit is earned
  capPerProfitSol: number; // cap grows by this multiple of the curve's current profit
  hardCapSol: number;
  maxAdds: number;
  addCooldownSlots: number;
}

export interface AddContext {
  price: number;
  gain: number; // value/cost - 1
  profitSol: number; // value - cost, SOL (may be negative)
  shortNetSol: number;
  peakPrice: number; // highest tick price since entry
  nowSlot: number;
}

/** Per-curve cost cap in lamports: base plus a multiple of profit already earned on this curve. */
export function earnedCapLamports(p: PyramidParams, profitSol: number): bigint {
  const earned = Math.max(0, profitSol) * p.capPerProfitSol;
  const capSol = Math.min(p.hardCapSol, p.baseCapSol + earned);
  return BigInt(Math.floor(capSol * 1e9));
}

/** Size of a buy in lamports: the target, clipped by the reply cap and the earned cost cap. */
export function clippedBuyLamports(targetSol: number, maxBuyLamports: bigint, committed: bigint, capLamports: bigint, minBuySol: number): bigint {
  const target = BigInt(Math.floor(targetSol * 1e9));
  const room = capLamports - committed;
  if (room <= 0n) return 0n;
  let size = target;
  if (size > maxBuyLamports) size = maxBuyLamports;
  if (size > room) size = room;
  const minBuy = BigInt(Math.floor(minBuySol * 1e9));
  return size >= minBuy ? size : 0n;
}

export type AddDecision = { kind: 'none' } | { kind: 'strength' | 'reload'; targetSol: number };

/** Whether this batch adds to the position, and how much it aims to spend. */
export function decideAdd(book: PositionBook, p: PyramidParams, ctx: AddContext): AddDecision {
  if (book.probe || book.adds >= p.maxAdds) return { kind: 'none' };
  if (ctx.nowSlot - book.lastBuySlot < p.addCooldownSlots) return { kind: 'none' };
  if (book.lastBuyPrice <= 0 || ctx.price <= 0) return { kind: 'none' };

  const steppedUp = ctx.price >= book.lastBuyPrice * (1 + p.addStepUp);
  if (steppedUp && ctx.gain >= p.addMinGain && ctx.shortNetSol >= p.addMinNetSol) {
    const earnedBoost = 1 + Math.max(0, ctx.profitSol);
    return { kind: 'strength', targetSol: p.addSol * Math.min(2.5, earnedBoost) };
  }

  const dipped = ctx.peakPrice > 0 && ctx.price <= ctx.peakPrice * (1 - p.reloadDrop);
  if (dipped && ctx.gain >= p.reloadMinGain && ctx.shortNetSol >= p.reloadMinNetSol) {
    return { kind: 'reload', targetSol: p.reloadSol };
  }
  return { kind: 'none' };
}
