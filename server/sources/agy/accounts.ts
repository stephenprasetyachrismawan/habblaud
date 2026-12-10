// Discovery and metadata for Antigravity (agy) accounts (WSL + Windows).
// Controlled by HABBLAUD_AGY=0 (disable) and HABBLAUD_AGY_DIRS (comma-separated override).
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ACCOUNT_COLORS, expandHome, type DetectedAccount } from '../../accounts/detect';
import { isWsl, WSL_MOUNTS } from '../../wsl';

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function listDirs(p: string): string[] {
  try {
    return readdirSync(p, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

function splitList(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** True if `p` looks like an Antigravity data dir (has brain/, conversations/, or conversation_summaries.db). */
export function isAgyDir(p: string): boolean {
  if (!isDir(p)) return false;
  return (
    isDir(join(p, 'brain')) ||
    isDir(join(p, 'conversations')) ||
    isDir(join(p, 'presence'))
  );
}

/**
 * Windows Antigravity dirs visible from WSL: `/mnt/<drive>/Users/<profile>/.gemini/antigravity`.
 */
export function discoverWindowsAgyDirs(env: NodeJS.ProcessEnv = process.env, mounts: string = WSL_MOUNTS): string[] {
  if (!isWsl(env)) return [];
  const found: string[] = [];
  for (const drive of listDirs(mounts).filter((name) => /^[a-z]$/.test(name))) {
    const users = join(mounts, drive, 'Users');
    for (const profile of listDirs(users)) {
      const p = join(users, profile, '.gemini', 'antigravity');
      if (isAgyDir(p)) found.push(p);
    }
  }
  return found.sort((a, b) => a.localeCompare(b));
}

/**
 * Discover Antigravity directories:
 * - `HABBLAUD_AGY_DIRS` (comma-separated) overrides auto-discovery.
 * - Otherwise: `$HOME/.gemini/antigravity` + (under WSL) `/mnt/<drive>/Users/<profile>/.gemini/antigravity`.
 */
export function discoverAgyDirs(
  env: NodeJS.ProcessEnv = process.env,
  home: string = env.HOME || homedir(),
  mounts: string = WSL_MOUNTS,
): string[] {
  const override = splitList(env.HABBLAUD_AGY_DIRS);
  if (override.length) {
    return [...new Set(override.map((p) => expandHome(p, home)).filter(isDir))];
  }
  const found: string[] = [];
  const local = join(home, '.gemini', 'antigravity');
  if (isAgyDir(local)) found.push(resolve(local));
  for (const w of discoverWindowsAgyDirs(env, mounts)) {
    const abs = resolve(w);
    if (!found.includes(abs)) found.push(abs);
  }
  return found;
}

/** Whether a directory is a Windows-mounted Antigravity dir (`/mnt/<drive>/...`). */
export function isWindowsMountedAgyDir(dir: string, mounts: string = WSL_MOUNTS): boolean {
  const prefix = mounts.replace(/\/+$/, '') + '/';
  return dir.startsWith(prefix) && /^\/[a-z]\//i.test(dir.slice(mounts.replace(/\/+$/, '').length));
}

export interface DetectAgyOptions {
  taken?: { shorts?: readonly string[]; colors?: readonly string[] };
  mounts?: string;
}

export function detectAgyAccounts(dirs: readonly string[], opts: DetectAgyOptions = {}): DetectedAccount[] {
  const mounts = opts.mounts ?? WSL_MOUNTS;
  const usedShorts = new Set((opts.taken?.shorts ?? []).map((s) => s.toUpperCase()));
  const usedColors = new Set(opts.taken?.colors ?? []);

  const pickColor = (i: number): string => {
    const free = ACCOUNT_COLORS.find((c) => !usedColors.has(c));
    const chosen = free ?? ACCOUNT_COLORS[(i + 3) % ACCOUNT_COLORS.length];
    usedColors.add(chosen);
    return chosen;
  };

  const pickShort = (preferred: string): string => {
    if (!usedShorts.has(preferred)) {
      usedShorts.add(preferred);
      return preferred;
    }
    for (const c of ['A', 'G', 'Y', 'W', 'L']) {
      if (!usedShorts.has(c)) {
        usedShorts.add(c);
        return c;
      }
    }
    return 'A';
  };

  return dirs.map((dir, i) => {
    const win = isWindowsMountedAgyDir(dir, mounts);
    const id = win ? 'agy-win' : 'agy-wsl';
    const name = dirs.length > 1 ? (win ? 'Antigravity (Windows)' : 'Antigravity (WSL)') : 'Antigravity';
    const short = pickShort(win ? 'AW' : 'AL');
    return {
      id,
      provider: 'agy',
      configDir: dir,
      short,
      name,
      color: pickColor(i),
    };
  });
}
