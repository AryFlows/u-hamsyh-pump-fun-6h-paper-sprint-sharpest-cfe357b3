// Exit ladder: positions leave in stages, never on one hope. A first slice banks profit early, a
// second slice banks more, and the remainder rides under a trailing stop that only arms once the
// trade has proven itself. Underneath sit a hard stop on liquidation value, a staleness exit for
// curves that stopped trading, a time stop, and an instant exit when the creator sells. Curves
// close to graduation get a wider trail and no time stop: completion itself closes the position
// at the curve's final reserves.

import type { BotState, Pubkey } from './vendor/makefun-bot.ts';

export interface ExitParams {
  tp1Gain: number; // sell tp1Share once value/cost - 1 reaches this
  tp1Share: number;
  tp2Gain: number; // sell tp2Share of what remains once gain reaches this
  tp2Share: number;
  trailArmGain: number; // trailing stop arms at this gain
  trailDrop: number; // exit when value falls this far under its peak ratio
  gradTrailDrop: number; // wider trail near graduation
  gradRealQuoteSol: number; // real SOL reserve that counts as near graduation
  hardStopLoss: number; // exit when value <= cost * (1 - this)
  maxHoldSlots: number;
  staleSlots: number; // exit when no trade for this many slots
  flowExitSol: number; // exit when short-window net flow is below -this and gain is thin
  flowThinGain: number;
  deadSlots: number; // exit when held this long without reaching deadGain (frees the slot)
  deadGain: number;
  velocityDrop: number; // exit when price fell this far within velocityWindow slots
  velocityWindow: number;
}

export interface Tranche {
  tokens: bigint;
  entryPrice: number; // marginal curve price when the buy filled
  peakPrice: number;
  tpDone: boolean;
  slot: number;
}

export interface PositionBook {
  mint: Pubkey;
  entrySlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  peakRatio: number;
  tpStage: number; // 0 none, 1 first slice sold, 2 second slice sold
  committed: bigint; // lamports sent in buys (filled or not)
  adds: number;
  probe: boolean;
  tranches: Tranche[];
}

const BPS_DEN = 10_000n;

/** Lamports a full sale of the holding would net right now, curve fees and tx fee included. */
export function liquidationLamports(state: BotState, mint: Pubkey): bigint {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined || holding.token_amount === 0n) return 0n;
  const t = holding.token_amount;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt === 0n || vq === 0n) return 0n;
  let q = (t * vq) / (vt + t);
  if (q > curve.real_quote_reserves) q = curve.real_quote_reserves;
  const feeBps = BigInt(state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback);
  const fee = (q * feeBps + BPS_DEN - 1n) / BPS_DEN;
  const net = q - fee - state.txFeeLamports();
  return net > 0n ? net : 0n;
}

/** Liquidation value over cost; 1 means breakeven before the exit tx fee is already counted. */
export function valueRatio(state: BotState, mint: Pubkey): number {
  const holding = state.positions.get(mint);
  if (holding === undefined || holding.cost_lamports === 0n) return 0;
  return Number(liquidationLamports(state, mint)) / Number(holding.cost_lamports);
}

export type ExitDecision =
  | { kind: 'hold' }
  | { kind: 'sell-all'; why: string }
  | { kind: 'sell-part'; share: number; why: string };

export interface ExitContext {
  ratio: number;
  gain: number;
  realQuoteSol: number;
  heldSlots: number;
  slotsSinceTrade: number;
  devSold: boolean;
  shortNetSol: number;
  velocity: number; // price change over the velocity window (fraction, negative = falling)
}

/** Position-level exits: the whole holding leaves at once. Tranche exits run separately. */
export function decideExit(book: PositionBook, p: ExitParams, ctx: ExitContext): ExitDecision {
  if (ctx.ratio > book.peakRatio) book.peakRatio = ctx.ratio;
  if (book.probe) return { kind: 'sell-all', why: 'probe round trip' };
  if (ctx.devSold) return { kind: 'sell-all', why: 'creator sold' };
  if (ctx.slotsSinceTrade >= p.staleSlots) return { kind: 'sell-all', why: 'stale curve' };
  const nearGraduation = ctx.realQuoteSol >= p.gradRealQuoteSol;
  if (ctx.velocity <= -p.velocityDrop && ctx.gain < p.flowThinGain) {
    return { kind: 'sell-all', why: 'falling fast' };
  }
  if (ctx.shortNetSol < -p.flowExitSol && ctx.gain < p.flowThinGain) {
    return { kind: 'sell-all', why: 'flow turned' };
  }
  if (!nearGraduation && ctx.heldSlots >= p.deadSlots && ctx.gain < p.deadGain) {
    return { kind: 'sell-all', why: 'dead money' };
  }
  if (!nearGraduation && ctx.heldSlots >= p.maxHoldSlots && ctx.gain < p.trailArmGain) {
    return { kind: 'sell-all', why: 'time stop' };
  }
  return { kind: 'hold' };
}

export interface TrancheExit {
  tokens: bigint;
  why: string;
}

/**
 * Per-tranche exits. Each buy keeps its own stop and trail measured from its own fill price,
 * so a pyramid add near a local top cannot drag the blended cost basis into the scout's stop
 * and convert a winner into a loser. Prices are marginal curve prices; the stop and trail
 * fractions sit a little inside the value-ratio equivalents to cover round-trip fees.
 */
export function decideTrancheExits(book: PositionBook, p: ExitParams, price: number, nearGraduation: boolean): TrancheExit[] {
  const exits: TrancheExit[] = [];
  if (price <= 0) return exits;
  for (const tr of book.tranches) {
    if (tr.tokens === 0n || tr.entryPrice <= 0) continue;
    if (price > tr.peakPrice) tr.peakPrice = price;
    const ratio = price / tr.entryPrice;
    if (ratio <= 1 - p.hardStopLoss) {
      exits.push({ tokens: tr.tokens, why: 'tranche stop' });
      tr.tokens = 0n;
      continue;
    }
    if (!tr.tpDone && ratio - 1 >= p.tp1Gain) {
      const part = (tr.tokens * BigInt(Math.floor(p.tp1Share * 1000))) / 1000n;
      if (part > 0n) {
        exits.push({ tokens: part, why: 'tranche take-profit' });
        tr.tokens -= part;
        tr.tpDone = true;
        continue;
      }
    }
    const peakRatio = tr.peakPrice / tr.entryPrice;
    if (peakRatio >= 1 + p.trailArmGain) {
      const drop = nearGraduation ? p.gradTrailDrop : p.trailDrop;
      if (price <= tr.peakPrice * (1 - drop)) {
        exits.push({ tokens: tr.tokens, why: 'tranche trail' });
        tr.tokens = 0n;
      }
    }
  }
  return exits;
}
