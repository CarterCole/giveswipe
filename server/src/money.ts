// Donors think in cents; Lightning settles in sats. Convert only at the edges
// (top-up quote, payout) and always round in the platform's favor so the pool
// wallet can never be overdrawn by rounding.

const SATS_PER_BTC = 100_000_000;

export function centsToSatsFloor(cents: number, btcUsd: number): number {
  return Math.floor((cents / 100 / btcUsd) * SATS_PER_BTC);
}

export function centsToSatsCeil(cents: number, btcUsd: number): number {
  return Math.ceil((cents / 100 / btcUsd) * SATS_PER_BTC);
}

export const formatCents = (cents: number) => `$${(cents / 100).toFixed(2)}`;
