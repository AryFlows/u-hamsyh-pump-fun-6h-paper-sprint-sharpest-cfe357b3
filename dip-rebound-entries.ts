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
  dipMinRqSol: number; // dip-rebound only on curves already holding this much real SOL
  dipBounceMin: number; // price at least this far above the recent low (reload confirmed)
  dipBounceWindow: number;
  // momentum door
  momWindow: number;
  momMinRise: number; // price now over price at window start, minus 1
  momMaxRise: number;
  momMinNetSol: number;
  momMinRqSol: number; // established-strength door needs at least this real SOL reserve
  momMaxAgeSlots: number; // ...on a curve no older than this (young, but already proven)
  momMinBuyers: number;
  momMinBuys: number;
  momNearHigh: number; // price at least this share of the wide-window high
  momHighWindow: number; // wide window for the near-high test
  momAccel: number; // newer-half net at least this multiple of older-half net (when older > 0)
  // runner door: a young curve whose real reserve is climbing fast on broad buying
  runWindow: number;
  runMinNetSol: number;
  runMinBuyers: number;
  runMinBuys: number;
  runNearHigh: number;
  runHighWindow: number;
  runMinRqGrowthSol: number; // real SOL gained over runWindow
  runMaxAgeSlots: number;
}

export interface EntrySignal {
  kind: 'dip' | 'momentum' | 'runner';
  price: number;
  realQuoteSol: number;
  score: number; // higher = stronger evidence; used to rank candidates inside one batch
  buyers: number; // distinct buyers behind the signal (drives scout sizing)
  netSol: number; // net SOL inflow behind the signal (drives scout sizing)
}

/** Real SOL reserve of the last tick at or before targetSlot (0 when the tape starts later). */
function realQuoteAt(book: CurveBook, targetSlot: number): number {
  let rq = 0;
  for (const t of book.ticks) {
    if (t.slot > targetSlot) break;
    rq = t.realQuote;
  }
  return rq;
}

function runnerSignal(book: CurveBook, nowSlot: number, price: number, realQuoteSol: number, p: EntryParams): EntrySignal | null {
  if (nowSlot - book.createdSlot > p.runMaxAgeSlots) return null;
  const flow = windowStats(book, nowSlot, p.runWindow);
  if (flow.netSol < p.runMinNetSol || flow.buyers < p.runMinBuyers || flow.buys < p.runMinBuys) return null;
  if (flow.topBuyerShare > p.maxBuyerShare) return null;
  const wide = windowStats(book, nowSlot, p.runHighWindow);
  if (wide.high <= 0 || price < wide.high * p.runNearHigh) return null;
  const growth = realQuoteSol - realQuoteAt(book, nowSlot - p.runWindow);
  if (growth < p.runMinRqGrowthSol) return null;
  const score = flow.netSol + growth + flow.buyers * 0.25 + realQuoteSol * 0.01;
  return { kind: 'runner', price, realQuoteSol, score, buyers: flow.buyers, netSol: flow.netSol };
}

export function entrySignal(book: CurveBook, nowSlot: number, price: number, realQuoteSol: number, p: EntryParams): EntrySignal | null {
  if (book.complete || book.devSold) return null;
  const age = nowSlot - book.createdSlot;
  if (age < p.minAgeSlots || age > p.maxAgeSlots) return null;
  if (book.entries >= p.maxEntriesPerCurve) return null;
  if (nowSlot < book.cooldownUntil) return null;
  if (realQuoteSol < p.minRealQuoteSol || realQuoteSol > p.maxRealQuoteSol) return null;
  if (price <= 0) return null;

  const runner = runnerSignal(book, nowSlot, price, realQuoteSol, p);
  if (runner !== null) return runner;
  const dip = dipSignal(book, nowSlot, price, realQuoteSol, p);
  if (dip !== null) return dip;
  return momentumSignal(book, nowSlot, price, realQuoteSol, p);
}

function dipSignal(book: CurveBook, nowSlot: number, price: number, realQuoteSol: number, p: EntryParams): EntrySignal | null {
  if (realQuoteSol < p.dipMinRqSol) return null;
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
  return { kind: 'dip', price, realQuoteSol, score, buyers: flow.buyers, netSol: flow.netSol };
}

function momentumSignal(book: CurveBook, nowSlot: number, price: number, realQuoteSol: number, p: EntryParams): EntrySignal | null {
  // Established-strength door: the curve already holds serious real SOL, price sits near its
  // wider-window high, and short-window flow is broadly positive. Strength at this reserve
  // level is what the dev window rewards; strength on a thin curve is mostly noise.
  if (realQuoteSol < p.momMinRqSol) return null;
  if (nowSlot - book.createdSlot > p.momMaxAgeSlots) return null;
  const flow = windowStats(book, nowSlot, p.momWindow);
  if (flow.trades < 4) return null;
  if (flow.netSol < p.momMinNetSol || flow.buyers < p.momMinBuyers || flow.buys < p.momMinBuys) return null;
  if (flow.topBuyerShare > p.maxBuyerShare) return null;
  const wide = windowStats(book, nowSlot, p.momHighWindow);
  if (wide.high <= 0 || price < wide.high * p.momNearHigh) return null;
  const startPrice = priceAt(book, nowSlot - p.momWindow);
  const rise = startPrice > 0 ? price / startPrice - 1 : 0;
  if (rise > p.momMaxRise) return null;
  const score = flow.netSol + flow.buyers * 0.2 + realQuoteSol * 0.02;
  return { kind: 'momentum', price, realQuoteSol, score, buyers: flow.buyers, netSol: flow.netSol };
}
