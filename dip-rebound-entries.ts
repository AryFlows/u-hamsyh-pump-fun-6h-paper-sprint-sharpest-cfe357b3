// Entry signals. Two doors into a young curve, both demanding evidence that other buyers are
// real and still present:
//
// 1. Dip-rebound: the curve ran, a whale sell knocked it well under its recent high, and buyers
//    have already started lifting it off the low. We join the reload, not the falling knife.
// 2. Momentum: price is climbing through its window high on accelerating net inflow from several
//    distinct wallets. We join strength that is still accelerating, not strength that peaked.
//
// Both doors reject one-wallet wash (a single buyer dominating window buy SOL), curves whose
// creator already sold, curves too thin to size into under the 1%-of-reserve order cap, and
// curves that already ran so far that the remaining curve upside is mostly spent.

import type { CurveBook } from './curve-tape.ts';
import { priceAt, recentLow, windowStats } from './curve-tape.ts';

export interface EntryParams {
  minAgeSlots: number;
  maxAgeSlots: number; // first entries only on curves younger than this
  minRealQuoteSol: number;
  maxRealQuoteSol: number;
  maxBuyerShare: number;
  maxEntriesPerCurve: number;
  // dip-rebound door
  dipHighWindow: number;
  dipMinDrop: number; // price at least this far under the window high
  dipMaxDrop: number; // ...but not further (a collapse, not a dip)
  dipFlowWindow: number;
  dipMinBuys: number;
  dipMinBuyers: number;
  dipMinNetSol: number;
  dipBounceMin: number; // price at least this far above the recent low (reload confirmed)
  dipBounceWindow: number;
  // momentum door
  momWindow: number;
  momMinRise: number; // price now over price at window start, minus 1
  momMaxRise: number;
  momMinNetSol: number;
  momMinBuyers: number;
  momMinBuys: number;
  momNearHigh: number; // price at least this share of the window high
  momAccel: number; // newer-half net at least this multiple of older-half net (when older > 0)
}

export interface EntrySignal {
  kind: 'dip' | 'momentum';
  price: number;
  realQuoteSol: number;
  score: number; // higher = stronger evidence; used to rank candidates inside one batch
}

export function entrySignal(book: CurveBook, nowSlot: number, price: number, realQuoteSol: number, p: EntryParams): EntrySignal | null {
  if (book.complete || book.devSold) return null;
  const age = nowSlot - book.createdSlot;
  if (age < p.minAgeSlots || age > p.maxAgeSlots) return null;
  if (book.entries >= p.maxEntriesPerCurve) return null;
  if (nowSlot < book.cooldownUntil) return null;
  if (realQuoteSol < p.minRealQuoteSol || realQuoteSol > p.maxRealQuoteSol) return null;
  if (price <= 0) return null;

  const dip = dipSignal(book, nowSlot, price, realQuoteSol, p);
  if (dip !== null) return dip;
  return momentumSignal(book, nowSlot, price, realQuoteSol, p);
}

function dipSignal(book: CurveBook, nowSlot: number, price: number, realQuoteSol: number, p: EntryParams): EntrySignal | null {
  const wide = windowStats(book, nowSlot, p.dipHighWindow);
  if (wide.high <= 0 || wide.trades < 6) return null;
  const drop = 1 - price / wide.high;
  if (drop < p.dipMinDrop || drop > p.dipMaxDrop) return null;
  const flow = windowStats(book, nowSlot, p.dipFlowWindow);
  if (flow.buys < p.dipMinBuys || flow.buyers < p.dipMinBuyers) return null;
  if (flow.netSol < p.dipMinNetSol) return null;
  if (!flow.lastIsBuy) return null;
  if (flow.topBuyerShare > p.maxBuyerShare) return null;
  const low = recentLow(book, nowSlot, p.dipBounceWindow);
  if (low <= 0 || price < low * (1 + p.dipBounceMin)) return null;
  const score = flow.netSol + flow.buyers * 0.2 + (drop - p.dipMinDrop) * 2 + realQuoteSol * 0.01;
  return { kind: 'dip', price, realQuoteSol, score };
}

function momentumSignal(book: CurveBook, nowSlot: number, price: number, realQuoteSol: number, p: EntryParams): EntrySignal | null {
  const w = windowStats(book, nowSlot, p.momWindow);
  if (w.trades < 5 || w.high <= 0) return null;
  const startPrice = priceAt(book, nowSlot - p.momWindow);
  if (startPrice <= 0) return null;
  const rise = price / startPrice - 1;
  if (rise < p.momMinRise || rise > p.momMaxRise) return null;
  if (price < w.high * p.momNearHigh) return null;
  if (w.netSol < p.momMinNetSol || w.buyers < p.momMinBuyers || w.buys < p.momMinBuys) return null;
  if (w.topBuyerShare > p.maxBuyerShare) return null;
  if (w.netOlderHalf > 0 && w.netNewerHalf < w.netOlderHalf * p.momAccel) return null;
  if (w.netNewerHalf <= 0) return null;
  const score = w.netSol + w.buyers * 0.2 + rise + realQuoteSol * 0.01;
  return { kind: 'momentum', price, realQuoteSol, score };
}
