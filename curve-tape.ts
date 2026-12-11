// Per-curve tape: every TradeEvent the harness delivers is folded into a small rolling record so
// the entry logic can ask slot-window questions (recent high, net flow, distinct buyers) without
// rescanning raw events. Prices are the marginal curve price, virtual quote over virtual tokens,
// read from the post-trade reserves each event carries.

import type { Batch, Pubkey } from './vendor/makefun-bot.ts';

export interface Tick {
  slot: number;
  price: number;
  realQuote: number; // SOL
  buy: boolean;
  sol: number;
  user: Pubkey;
}

export interface CurveBook {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  ticks: Tick[];
  devSold: boolean;
  devBuySol: number;
  lastTradeSlot: number;
  complete: boolean;
  entries: number;
  cooldownUntil: number;
}

const LAMPORTS = 1e9;
const KEEP_SLOTS = 4000;

export class Tape {
  readonly books = new Map<Pubkey, CurveBook>();
  firstSlot = -1;
  firstBlockTime = -1;

  absorb(batch: Batch): void {
    if (this.firstSlot < 0) this.firstSlot = batch.slot;
    for (const e of batch.events) {
      if (this.firstBlockTime < 0 && e.block_time !== null) this.firstBlockTime = e.block_time;
      if (e.event === 'CreateEvent') {
        if (!this.books.has(e.mint)) {
          this.books.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            ticks: [],
            devSold: false,
            devBuySol: 0,
            lastTradeSlot: e.slot,
            complete: false,
            entries: 0,
            cooldownUntil: 0,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let book = this.books.get(e.mint);
        if (book === undefined) {
          book = {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            ticks: [],
            devSold: false,
            devBuySol: 0,
            lastTradeSlot: e.slot,
            complete: false,
            entries: 0,
            cooldownUntil: 0,
          };
          this.books.set(e.mint, book);
        }
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        book.ticks.push({
          slot: e.slot,
          price: vt > 0 ? vq / vt : 0,
          realQuote: Number(BigInt(e.real_quote_reserves)) / LAMPORTS,
          buy: e.is_buy,
          sol,
          user: e.user,
        });
        book.lastTradeSlot = e.slot;
        if (e.user === book.creator) {
          if (e.is_buy) book.devBuySol += sol;
          else book.devSold = true;
        }
        const cutoff = e.slot - KEEP_SLOTS;
        while (book.ticks.length > 0 && book.ticks[0]!.slot < cutoff) book.ticks.shift();
      } else {
        const book = this.books.get(e.mint);
        if (book !== undefined) book.complete = true;
      }
    }
  }

  book(mint: Pubkey): CurveBook | undefined {
    return this.books.get(mint);
  }
}

export interface WindowStats {
  trades: number;
  buys: number;
  netSol: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  topBuyerShare: number;
  high: number;
  low: number;
  firstPrice: number;
  lastPrice: number;
  lastIsBuy: boolean;
  biggestSellSol: number;
  netOlderHalf: number;
  netNewerHalf: number;
}

/** Stats over ticks with slot >= nowSlot - windowSlots. */
export function windowStats(book: CurveBook, nowSlot: number, windowSlots: number): WindowStats {
  const from = nowSlot - windowSlots;
  const mid = nowSlot - windowSlots / 2;
  let trades = 0;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let high = 0;
  let low = Number.POSITIVE_INFINITY;
  let firstPrice = 0;
  let lastPrice = 0;
  let lastIsBuy = false;
  let biggestSellSol = 0;
  let netOlderHalf = 0;
  let netNewerHalf = 0;
  const buyerSol = new Map<Pubkey, number>();
  for (const t of book.ticks) {
    if (t.slot < from) continue;
    if (trades === 0) firstPrice = t.price;
    trades++;
    lastPrice = t.price;
    lastIsBuy = t.buy;
    if (t.price > high) high = t.price;
    if (t.price < low) low = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    if (t.slot < mid) netOlderHalf += signed;
    else netNewerHalf += signed;
    if (t.buy) {
      buys++;
      buySol += t.sol;
      buyerSol.set(t.user, (buyerSol.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
      if (t.sol > biggestSellSol) biggestSellSol = t.sol;
    }
  }
  let top = 0;
  for (const v of buyerSol.values()) if (v > top) top = v;
  return {
    trades,
    buys,
    netSol: buySol - sellSol,
    buySol,
    sellSol,
    buyers: buyerSol.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    high,
    low: low === Number.POSITIVE_INFINITY ? 0 : low,
    firstPrice,
    lastPrice,
    lastIsBuy,
    biggestSellSol,
    netOlderHalf,
    netNewerHalf,
  };
}

/** Price of the last tick at or before targetSlot, or 0 when the tape starts later. */
export function priceAt(book: CurveBook, targetSlot: number): number {
  let price = 0;
  for (const t of book.ticks) {
    if (t.slot > targetSlot) break;
    price = t.price;
  }
  return price;
}

/** Lowest tick price inside the last windowSlots. */
export function recentLow(book: CurveBook, nowSlot: number, windowSlots: number): number {
  let low = Number.POSITIVE_INFINITY;
  for (const t of book.ticks) {
    if (t.slot < nowSlot - windowSlots) continue;
    if (t.price < low) low = t.price;
  }
  return low === Number.POSITIVE_INFINITY ? 0 : low;
}
