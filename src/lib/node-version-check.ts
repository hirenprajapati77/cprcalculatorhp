/** Minimum Node major version the project supports (package.json "engines": ">=22"). */
export const MIN_NODE_MAJOR = 22;

/**
 * Warning text when the running Node is older than MIN_NODE_MAJOR, else null. Node 20 reached end of life in
 * April 2026 (no more security fixes), and yahoo-finance2 already warns on it (seen in the 2026-12-31 log).
 */
export function nodeVersionWarning(version: string = process.version): string | null {
  const major = Number(/^v?(\d+)/.exec(version)?.[1]);
  if (!Number.isFinite(major) || major >= MIN_NODE_MAJOR) return null;
  return (
    `[Startup] WARNING: running Node ${version}; this project requires Node >= ${MIN_NODE_MAJOR}. ` +
    `Node ${major} no longer receives security fixes. Plan an upgrade on a non-trading day.`
  );
}
