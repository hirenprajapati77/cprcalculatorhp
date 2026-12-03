/**
 * Black-Scholes (European, no dividends) pricing, delta and implied volatility.
 *
 * Used to turn an underlying stop-loss/target into option prices consistently with the contract's
 * own implied volatility and remaining time, instead of a fixed delta per ITM depth. NSE stock
 * options are European-style since 2011, so the European model applies; index options are European.
 */
export type OptionKind = 'CE' | 'PE';

/** Annualised risk-free rate (approx. Indian 91-day T-bill). Effect over a few days is negligible. */
export const RISK_FREE_RATE = 0.06;

/** Complementary error function (Numerical Recipes erfcc; fractional error < 1.2e-7 everywhere). */
export function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277))))))))
    );
  return x >= 0 ? r : 2 - r;
}

/** Standard normal CDF: N(x) = ½·erfc(−x/√2). */
export function normCdf(x: number): number {
  return 0.5 * erfc(-x / Math.SQRT2);
}

function d1d2(S: number, K: number, T: number, r: number, sigma: number): [number, number] {
  const v = sigma * Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / v;
  return [d1, d1 - v];
}

export function bsPrice(kind: OptionKind, S: number, K: number, T: number, r: number, sigma: number): number {
  if (!(S > 0 && K > 0)) return NaN;
  if (T <= 0 || sigma <= 0) return Math.max(0, kind === 'CE' ? S - K : K - S);
  const [d1, d2] = d1d2(S, K, T, r, sigma);
  const df = Math.exp(-r * T);
  return kind === 'CE' ? S * normCdf(d1) - K * df * normCdf(d2) : K * df * normCdf(-d2) - S * normCdf(-d1);
}

/** Delta: CE in (0,1), PE in (−1,0). */
export function bsDelta(kind: OptionKind, S: number, K: number, T: number, r: number, sigma: number): number {
  if (T <= 0 || sigma <= 0) return kind === 'CE' ? (S > K ? 1 : 0) : S < K ? -1 : 0;
  const [d1] = d1d2(S, K, T, r, sigma);
  return kind === 'CE' ? normCdf(d1) : normCdf(d1) - 1;
}

/**
 * Implied volatility by bisection on [0.5%, 500%]. Returns null when the price is outside the
 * no-arbitrage band (below discounted intrinsic, or above the upper bound) or inputs are invalid.
 */
export function impliedVol(kind: OptionKind, price: number, S: number, K: number, T: number, r: number): number | null {
  if (!(price > 0 && S > 0 && K > 0 && T > 0)) return null;
  const lo0 = 0.005, hi0 = 5;
  const pLo = bsPrice(kind, S, K, T, r, lo0);
  const pHi = bsPrice(kind, S, K, T, r, hi0);
  if (price < pLo - 1e-6 || price > pHi + 1e-6) return null;
  let lo = lo0, hi = hi0;
  for (let i = 0; i < 100; i++) {
    const mid = 0.5 * (lo + hi);
    if (bsPrice(kind, S, K, T, r, mid) > price) hi = mid;
    else lo = mid;
    if (hi - lo < 1e-7) break;
  }
  return 0.5 * (lo + hi);
}

/** Calendar-day year fraction between two YYYY-MM-DD dates (UTC), minimum one hour. */
export function yearFraction(fromIso: string, toDate: Date): number {
  const [y, m, d] = fromIso.split('-').map(Number);
  const from = Date.UTC(y!, m! - 1, d!);
  const days = (toDate.getTime() - from) / 86_400_000;
  return Math.max(days, 1 / 24) / 365;
}
