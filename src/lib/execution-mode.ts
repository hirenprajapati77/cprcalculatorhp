/**
 * Execution-mode and kill-switch safety controls.
 *
 * The platform is a SIGNAL / RESEARCH system. There is no broker order-routing code in this
 * repository (guarded by src/tests/unit/execution-safety.test.ts). The only externally visible
 * actions are Telegram alerts and database writes of shadow journal entries.
 *
 * Rules enforced here:
 *  1. The effective execution mode is ALWAYS 'SHADOW'. Any other configured value (e.g. LIVE)
 *     is reported as a configuration error and ignored — enabling live execution must be a
 *     reviewed code change with owner approval, never an environment flip.
 *  2. ALERTS_KILL_SWITCH=true (or 1/yes/on) stops every outbound Telegram alert immediately,
 *     checked at send time so an operator can silence alerts with an env change + restart.
 */
export type ExecutionMode = 'SHADOW';

export interface ExecutionModeResolution {
  mode: ExecutionMode;
  /** Raw configured value (trimmed, upper-cased) or null when unset. */
  requested: string | null;
  /** True when a non-SHADOW value was configured and ignored. */
  overridden: boolean;
}

export function resolveExecutionMode(raw: string | undefined | null): ExecutionModeResolution {
  const requested = raw && raw.trim() ? raw.trim().toUpperCase() : null;
  return {
    mode: 'SHADOW',
    requested,
    overridden: requested !== null && requested !== 'SHADOW',
  };
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export function isAlertsKillSwitchOn(raw: string | undefined | null = process.env.ALERTS_KILL_SWITCH): boolean {
  return typeof raw === 'string' && TRUTHY.has(raw.trim().toLowerCase());
}
