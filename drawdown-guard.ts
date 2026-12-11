// Drawdown guard and guardrail pacing. Equity is marked every batch as cash plus the
// liquidation value of open positions; the guard watches the fall from the equity peak and
// throttles new risk long before the 50% guardrail is in sight: half size past the first
// threshold, no fresh entries past the second. Separately, the guard counts finished round
// trips of at least 0.01 SOL on distinct coins and keeps that count on pace for the 20-coin
// guardrail with tiny probe round trips on liquid curves when the main strategy is behind —
// probes are sized to cost a few thousandths of a SOL in fees, never to chase profit.

import type { BotState, Pubkey } from './vendor/makefun-bot.ts';
import { liquidationLamports } from './exit-ladder.ts';

export interface GuardParams {
  halfSizeDrawdown: number;
  haltDrawdown: number;
  maxExposureSol: number; // total cost across open positions
  probeSol: number;
  probeMinRealQuoteSol: number;
  paceWindowSecs: number; // assumed scoring window length for pacing (final is 6h)
  targetTrips: number;
}

export class Guard {
  peakEquity = 0n;
  equity = 0n;
  drawdown = 0;
  /** Distinct mints with a finished round trip whose buys reached 0.01 SOL. */
  readonly trippedMints = new Set<Pubkey>();
  private readonly boughtLamports = new Map<Pubkey, bigint>();

  private readonly p: GuardParams;

  constructor(p: GuardParams) {
    this.p = p;
  }

  mark(state: BotState): void {
    let equity = state.cash;
    for (const mint of state.positions.keys()) equity += liquidationLamports(state, mint);
    this.equity = equity;
    if (equity > this.peakEquity) this.peakEquity = equity;
    this.drawdown = this.peakEquity > 0n ? Number(this.peakEquity - equity) / Number(this.peakEquity) : 0;
  }

  /** Multiplier on fresh entry sizes: 1 normally, 0.5 in a drawdown, 0 when halted. */
  sizeScale(): number {
    if (this.drawdown >= this.p.haltDrawdown) return 0;
    if (this.drawdown >= this.p.halfSizeDrawdown) return 0.5;
    return 1;
  }

  exposureSol(state: BotState): number {
    let total = 0n;
    for (const h of state.positions.values()) total += h.cost_lamports;
    return Number(total) / 1e9;
  }

  noteBuyFill(mint: Pubkey, lamports: bigint): void {
    this.boughtLamports.set(mint, (this.boughtLamports.get(mint) ?? 0n) + lamports);
  }

  notePositionClosed(mint: Pubkey): void {
    const bought = this.boughtLamports.get(mint) ?? 0n;
    if (bought >= 10_000_000n) this.trippedMints.add(mint);
    this.boughtLamports.delete(mint);
  }

  /**
   * True when finished trips plus currently open positions lag the pace the 20-coin guardrail
   * needs. Elapsed time comes from event block times (the batches' own data), never a clock.
   */
  needsProbe(elapsedSecs: number, openCount: number): boolean {
    const done = this.trippedMints.size + openCount;
    if (done >= this.p.targetTrips) return false;
    const expected = (elapsedSecs / this.p.paceWindowSecs) * this.p.targetTrips;
    return done < expected - 1;
  }

  probeSizeLamports(maxBuyLamports: bigint): bigint {
    const target = BigInt(Math.floor(this.p.probeSol * 1e9));
    return target < maxBuyLamports ? target : maxBuyLamports;
  }
}
