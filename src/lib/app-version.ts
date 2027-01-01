import fs from 'node:fs';
import path from 'node:path';

function readTrimmed(file: string): string | null {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    return text || null;
  } catch {
    return null;
  }
}

/**
 * Version label for the startup banner: APP_VERSION if set, else "<package version> (build <id>)" read from the
 * server's own directory, else "unknown". Never throws.
 */
export function resolveAppVersion(explicit?: string | null, dir: string = process.cwd()): string {
  if (explicit && explicit.trim()) return explicit.trim();
  let pkgVersion = process.env.npm_package_version || null;
  if (!pkgVersion) {
    const raw = readTrimmed(path.join(dir, 'package.json'));
    if (raw) {
      try {
        const v = (JSON.parse(raw) as { version?: unknown }).version;
        if (typeof v === 'string' && v) pkgVersion = v;
      } catch {
        /* ignore malformed package.json */
      }
    }
  }
  const buildId = readTrimmed(path.join(dir, '.next', 'BUILD_ID'));
  if (pkgVersion && buildId) return `${pkgVersion} (build ${buildId})`;
  return pkgVersion ?? (buildId ? `build ${buildId}` : 'unknown');
}
