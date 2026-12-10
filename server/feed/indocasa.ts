// Assistant feed (Phase 6): incrementally mirrors ONLY Indocasa sessions from:
//   - WSL Claude Code (~/.claude/projects/...)
//   - Windows + WSL Antigravity (agy)
// into a Windows Claude projects folder (`C:\Users\steph\.claude\projects\habblaud-feed-Indocasa\`)
// in the exact JSONL format accepted by cowork-common/assistant/harvest.py.
//
// Windows Claude sessions are NOT copied (the Assistant already reads them directly).
// Every mirrored record carries `habblaudMirror` so Habblaud never re-imports it, and masks secrets.
// Controlled by HABBLAUD_FEED=0 (disable), HABBLAUD_FEED_CWD (allow-list, default ~/projects/odoo/custom/Indocasa),
// and HABBLAUD_FEED_DIR (output directory override).
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AccountsService } from '../accounts/service';
import {
  buildClaudeMirrorJsonl,
  isMirrorFile,
  readClaudeJsonlTurns,
  uuidv5,
} from '../bridge/handoff';
import { errMsg, log } from '../log';
import { normalizeAgyPath, parseAgyTranscript, readBrainMarkdown } from '../sources/agy/read';
import type { AgySource } from '../sources/agy/source';
import { isWsl, WSL_MOUNTS } from '../wsl';

export const FEED_FOLDER_NAME = 'habblaud-feed-Indocasa';
export const FEED_SYNC_MS = 10_000;

/** Strict allow-list check: returns true ONLY if `cwd` equals an allowed root or is a subfolder of it. */
export function isAllowedFeedCwd(cwd: string, allowList: readonly string[], onWsl: boolean = isWsl()): boolean {
  if (!cwd || !allowList.length) return false;
  const norm = normalizeAgyPath(cwd, onWsl).replace(/\/+$/, '');
  for (const allowed of allowList) {
    const base = normalizeAgyPath(allowed, onWsl).replace(/\/+$/, '');
    if (!base) continue;
    if (norm === base || norm.startsWith(`${base}/`)) return true;
  }
  return false;
}

/** Resolve default Windows feed directory when running on WSL. */
export function resolveFeedDir(env: NodeJS.ProcessEnv, home: string, mounts: string = WSL_MOUNTS): string | undefined {
  const explicit = env.HABBLAUD_FEED_DIR?.trim();
  if (explicit) return explicit.replace(/^~(?=\/|$)/, home);
  if (isWsl(env)) {
    const usersDir = join(mounts, 'c', 'Users');
    try {
      for (const profile of readdirSync(usersDir)) {
        const claudeProjects = join(usersDir, profile, '.claude', 'projects');
        if (existsSync(claudeProjects)) {
          return join(claudeProjects, FEED_FOLDER_NAME);
        }
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

export function resolveFeedAllowList(env: NodeJS.ProcessEnv, home: string): string[] {
  const raw = env.HABBLAUD_FEED_CWD?.trim();
  if (raw) {
    return raw
      .split(',')
      .map((s) => s.trim().replace(/^~(?=\/|$)/, home))
      .filter(Boolean);
  }
  return [join(home, 'projects', 'odoo', 'custom', 'Indocasa')];
}

export interface IndocasaFeedOptions {
  enabled: boolean;
  feedDir?: string;
  allowList: readonly string[];
  accounts: AccountsService;
  agy?: AgySource;
  syncMs?: number;
  onWsl?: boolean;
}

export interface FeedSyncStats {
  written: number;
  skipped: number;
  totalTracked: number;
}

export class IndocasaFeed {
  private seen = new Map<string, { mtimeMs: number; size: number }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly onWsl: boolean;

  constructor(private readonly opts: IndocasaFeedOptions) {
    this.onWsl = opts.onWsl ?? isWsl();
  }

  get dir(): string | undefined {
    return this.opts.feedDir;
  }

  start(): void {
    if (!this.opts.enabled || !this.opts.feedDir) return;
    this.safeSync();
    this.timer = setInterval(() => this.safeSync(), this.opts.syncMs ?? FEED_SYNC_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private safeSync(): void {
    try {
      this.sync();
    } catch (err) {
      log.warnOnce(`feed-sync:${errMsg(err)}`, `Indocasa feed sync failed: ${errMsg(err)}`);
    }
  }

  /** Run one incremental sync pass. Public for unit tests. */
  sync(): FeedSyncStats {
    if (!this.opts.enabled || !this.opts.feedDir || !this.opts.allowList.length) {
      return { written: 0, skipped: 0, totalTracked: this.seen.size };
    }
    let written = 0;
    let skipped = 0;

    // 1. WSL Claude sessions ONLY (skip /mnt/<drive>/... because Windows Assistant already reads Windows Claude directly)
    for (const acc of this.opts.accounts.entries()) {
      if (/^\/mnt\/[a-z]\//i.test(acc.dir)) continue;
      const projectsRoot = join(acc.dir, 'projects');
      let folders: string[];
      try {
        folders = readdirSync(projectsRoot);
      } catch {
        continue;
      }
      for (const folder of folders) {
        if (folder === FEED_FOLDER_NAME) continue;
        const folderPath = join(projectsRoot, folder);
        let files: string[];
        try {
          files = readdirSync(folderPath);
        } catch {
          continue;
        }
        for (const name of files) {
          if (!name.endsWith('.jsonl')) continue;
          const filePath = join(folderPath, name);
          let st;
          try {
            st = statSync(filePath);
            if (!st.isFile()) continue;
          } catch {
            continue;
          }
          const prev = this.seen.get(filePath);
          if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
            skipped++;
            continue;
          }
          if (isMirrorFile(filePath)) {
            this.seen.set(filePath, { mtimeMs: st.mtimeMs, size: st.size });
            skipped++;
            continue;
          }
          const { cwd, turns } = readClaudeJsonlTurns(filePath);
          if (!cwd || !isAllowedFeedCwd(cwd, this.opts.allowList, this.onWsl) || !turns.length) {
            this.seen.set(filePath, { mtimeMs: st.mtimeMs, size: st.size });
            skipped++;
            continue;
          }
          const sourceId = basename(name, '.jsonl');
          const feedId = uuidv5(`habblaud:feed:claude:${sourceId}`);
          mkdirSync(this.opts.feedDir, { recursive: true });
          const jsonl = buildClaudeMirrorJsonl({
            sessionId: feedId,
            cwd: normalizeAgyPath(cwd, this.onWsl),
            turns,
            from: 'claude',
            sourceId,
            host: 'wsl',
          });
          writeFileSync(join(this.opts.feedDir, `${feedId}.jsonl`), jsonl, 'utf8');
          this.seen.set(filePath, { mtimeMs: st.mtimeMs, size: st.size });
          written++;
        }
      }
    }

    // 2. Windows + WSL Antigravity sessions matching allow-list
    if (this.opts.agy) {
      for (const conv of this.opts.agy.listAllConversations()) {
        if (!isAllowedFeedCwd(conv.cwd, this.opts.allowList, this.onWsl)) {
          skipped++;
          continue;
        }
        const key = `agy:${conv.id}`;
        const prev = this.seen.get(key);
        if (prev && prev.mtimeMs === conv.lastModifiedAt && prev.size === conv.stepCount) {
          skipped++;
          continue;
        }
        let turns = conv.transcriptPath && existsSync(conv.transcriptPath)
          ? parseAgyTranscript(conv.transcriptPath, key).turns.map((t) => ({ role: t.role, text: t.text, timestamp: t.timestamp }))
          : [];
        if (!turns.length && conv.brainDir && existsSync(conv.brainDir)) {
          const md = readBrainMarkdown(conv.brainDir);
          if (md.text) {
            turns = [{ role: 'assistant', text: md.text, timestamp: new Date(conv.lastModifiedAt || Date.now()).toISOString() }];
          }
        }
        if (!turns.length) {
          this.seen.set(key, { mtimeMs: conv.lastModifiedAt, size: conv.stepCount });
          skipped++;
          continue;
        }
        const feedId = uuidv5(`habblaud:feed:agy:${conv.id}`);
        mkdirSync(this.opts.feedDir, { recursive: true });
        const jsonl = buildClaudeMirrorJsonl({
          sessionId: feedId,
          cwd: normalizeAgyPath(conv.cwd, this.onWsl),
          turns,
          from: 'agy',
          sourceId: conv.id,
          host: conv.host,
          title: conv.title,
        });
        writeFileSync(join(this.opts.feedDir, `${feedId}.jsonl`), jsonl, 'utf8');
        this.seen.set(key, { mtimeMs: conv.lastModifiedAt, size: conv.stepCount });
        written++;
      }
    }

    return { written, skipped, totalTracked: this.seen.size };
  }
}
