// Donors think in cents; Lightning settles in sats. Convert only at the edges
// (top-up quote, payout) and always round in the platform's favor so the pool
// wallet can never be overdrawn by rounding.

// One cent is 1,000,000 / btcUsd sats. Multiply before dividing, and allow a
// hair of float error before rounding, so $1 at $100k/BTC is 1000 sats and not
// 1001 (100 / 100 / 100000 * 1e8 is 1000.0000000000001 in floating point).
const SATS_PER_CENT_BTCUSD = 1_000_000;
const EPS = 1e-9;

export function centsToSatsFloor(cents: number, btcUsd: number): number {
  return Math.floor((cents * SATS_PER_CENT_BTCUSD) / btcUsd + EPS);
}

export function centsToSatsCeil(cents: number, btcUsd: number): number {
  return Math.ceil((cents * SATS_PER_CENT_BTCUSD) / btcUsd - EPS);
}

/** Cents to credit for sats the pool actually received. Floor: never credit more than arrived. */
export function satsToCentsFloor(sats: number, btcUsd: number): number {
  return Math.floor((sats * btcUsd) / SATS_PER_CENT_BTCUSD + EPS);
}

export const formatCents = (cents: number) => `$${(cents / 100).toFixed(2)}`;
