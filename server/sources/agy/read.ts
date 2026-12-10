// Local read-only reader for Antigravity (agy) data directories.
//
// Storage notes (verified locally):
// - `conversations/<uuid>.pb` is encrypted/opaque binary (NOT plain protobuf) and is intentionally not decoded.
// - `conversation_summaries.db` (SQLite, opened read-only with immutable=1 so it works safely over WSL /mnt/c)
//   provides conversation_id, title, preview, workspace_uris, status, project_id, not_fully_idle, killed, timestamps.
// - `../config/projects/<project_id>.json` maps project_id -> project name.
// - `brain/<uuid>/.system_generated/logs/transcript.jsonl` provides structured turns (USER_INPUT, PLANNER_RESPONSE,
//   GENERIC) with model, token usage, thinking, tool_calls, and text.
// - `brain/<uuid>/*.md` (task.md, implementation_plan.md, walkthrough.md) serves as fallback for older sessions
//   that do not have transcript.jsonl.
// - `presence/<uuid>.lock` indicates an actively open conversation in the Antigravity app/IDE.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { maskSecrets, truncate } from '../../../shared/activity';
import type { Activity, AgentStats, AgentStatus } from '../../../shared/types';
import { normalizeCwd } from '../../model/rooms';
import { isWsl, windowsPathToWsl } from '../../wsl';

const require = createRequire(import.meta.url);

export interface AgyConversationSummary {
  id: string;
  title?: string;
  preview?: string;
  cwd: string;
  projectName?: string;
  status: AgentStatus;
  active: boolean;
  locked: boolean;
  lastModifiedAt: number;
  createdAt: number;
  stepCount: number;
  transcriptPath?: string;
  brainDir?: string;
  host: 'wsl' | 'windows';
}

export interface AgyTurn {
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  model?: string;
  toolSummary?: string[];
  inputTokens?: number;
  outputTokens?: number;
}

export interface AgyTranscriptData {
  turns: AgyTurn[];
  activities: Activity[];
  stats: AgentStats;
  model?: string;
  lastPrompt?: string;
  lastAt?: number;
  firstAt?: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Active window (ms) for unlocked conversations to appear in the live office (30 min). */
export const AGY_ACTIVE_WINDOW_MS = 30 * 60_000;
/** Recently modified threshold (ms) for marking an active conversation as 'working'. */
export const AGY_WORKING_WINDOW_MS = 60_000;

/** Parse SQLite datetime string like "2026-12-10 04:10:24.6957015+00:00" or ISO string to epoch ms. */
export function parseAgyTime(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Nanoseconds in conversations_fts
    if (raw > 1e15) return Math.floor(raw / 1e6);
    return raw;
  }
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  // Normalize space separator and trim sub-millisecond fractional digits
  const iso = raw.trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

/** Normalize an Antigravity workspace URI or path to a unified room key (WSL + Windows). */
export function normalizeAgyPath(raw: string, onWsl: boolean = isWsl()): string {
  const norm = normalizeCwd(raw);
  return onWsl ? normalizeCwd(windowsPathToWsl(norm)) : norm;
}

/** Parse workspace_uris JSON array (e.g. `["file:///C:/Users/steph"]`) and return first normalized path. */
export function parseWorkspaceUris(raw: unknown, onWsl: boolean = isWsl()): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const arr = JSON.parse(raw) as unknown;
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string' && item.trim()) return normalizeAgyPath(item, onWsl);
      }
    }
  } catch {
    if (raw.startsWith('file://') || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
      return normalizeAgyPath(raw, onWsl);
    }
  }
  return undefined;
}

/** Read project id -> name map from sibling `../config/projects/*.json`. */
export function readAgyProjects(agyDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const projectsDir = join(dirname(agyDir), 'config', 'projects');
  let names: string[];
  try {
    names = readdirSync(projectsDir);
  } catch {
    return map;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const j = JSON.parse(readFileSync(join(projectsDir, name), 'utf8')) as { id?: unknown; name?: unknown };
      if (typeof j.id === 'string' && typeof j.name === 'string' && j.name.trim()) {
        map.set(j.id, j.name.trim());
      }
    } catch {
      // ignore malformed project file
    }
  }
  return map;
}

/**
 * Resolve a project name (e.g. "Indocasa") to a real local directory if one matches `knownPaths`
 * (like `HABBLAUD_FEED_CWD` or `/home/steve/projects/odoo/custom/Indocasa`).
 */
export function resolveProjectNameToPath(projectName: string | undefined, knownPaths: readonly string[]): string | undefined {
  if (!projectName) return undefined;
  const target = projectName.trim().toLowerCase();
  if (!target || target === 'cli project' || target === 'outside of project') return undefined;
  for (const p of knownPaths) {
    if (basename(p).toLowerCase() === target) return p;
  }
  return undefined;
}

interface SqliteRow {
  conversation_id: string;
  title?: string;
  preview?: string;
  step_count?: number;
  last_modified_time?: string;
  workspace_uris?: string;
  status?: string;
  project_id?: string;
  not_fully_idle?: number;
  killed?: number;
  last_user_input_time?: string;
}

/** Read rows from `conversation_summaries.db` using Node 22 built-in `node:sqlite` (read-only + immutable). */
export function readSummariesDb(agyDir: string): SqliteRow[] {
  const dbPath = join(agyDir, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return [];
  let DatabaseSync: new (path: string) => {
    prepare: (sql: string) => { all: () => unknown[] };
    close: () => void;
  };
  try {
    const mod = require('node:sqlite') as { DatabaseSync?: typeof DatabaseSync };
    if (!mod?.DatabaseSync) return [];
    DatabaseSync = mod.DatabaseSync;
  } catch {
    return [];
  }
  let db: InstanceType<typeof DatabaseSync> | undefined;
  try {
    db = new DatabaseSync(`file:${dbPath}?mode=ro&immutable=1`);
    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, project_id, not_fully_idle, killed, last_user_input_time
         FROM conversation_summaries
         ORDER BY last_modified_time DESC
         LIMIT 200`,
      )
      .all() as SqliteRow[];
    return rows;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/** List conversation UUIDs currently holding a lock in `presence/<uuid>.lock`. */
export function readPresenceLocks(agyDir: string): Set<string> {
  const locks = new Set<string>();
  try {
    for (const name of readdirSync(join(agyDir, 'presence'))) {
      if (!name.endsWith('.lock')) continue;
      const id = name.slice(0, -5);
      if (UUID_RE.test(id)) locks.add(id);
    }
  } catch {
    // presence dir may not exist
  }
  return locks;
}

/** Strip Antigravity XML wrapper tags (`<USER_REQUEST>...</USER_REQUEST>`) from user input text. */
export function cleanUserInput(raw: string): string {
  const m = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  const body = (m ? m[1] : raw).trim();
  return body.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '').trim();
}

/** Parse a `brain/<uuid>/.system_generated/logs/transcript.jsonl` file into turns, activities, and stats. */
export function parseAgyTranscript(filePath: string, agentIdPrefix: string): AgyTranscriptData {
  const stats: AgentStats = { toolCalls: 0, tokensIn: 0, tokensOut: 0, subagents: 0 };
  const turns: AgyTurn[] = [];
  const activities: Activity[] = [];
  let model: string | undefined;
  let lastPrompt: string | undefined;
  let firstAt: number | undefined;
  let lastAt: number | undefined;

  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return { turns, activities, stats };
  }

  let seq = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const at = parseAgyTime(obj.created_at) ?? Date.now();
    if (firstAt === undefined || at < firstAt) firstAt = at;
    if (lastAt === undefined || at > lastAt) lastAt = at;
    const ts = typeof obj.created_at === 'string' ? obj.created_at : new Date(at).toISOString();

    if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
      const cleaned = cleanUserInput(obj.content);
      if (cleaned) {
        const masked = maskSecrets(cleaned);
        lastPrompt = truncate(masked, 200);
        turns.push({ role: 'user', text: masked, timestamp: ts });
        activities.push({
          id: `${agentIdPrefix}#agy:${++seq}`,
          kind: 'prompt',
          icon: '💬',
          text: truncate(masked, 46),
          at,
        });
      }
      continue;
    }

    if (obj.type === 'PLANNER_RESPONSE') {
      if (typeof obj.model === 'string' && obj.model.trim()) model = obj.model.trim();
      const inTok = (typeof obj.input_tokens === 'number' ? obj.input_tokens : 0) +
        (typeof obj.cache_read_tokens === 'number' ? obj.cache_read_tokens : 0);
      const outTok = typeof obj.output_tokens === 'number' ? obj.output_tokens : 0;
      stats.tokensIn += inTok;
      stats.tokensOut += outTok;

      const toolSummaries: string[] = [];
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls as Array<Record<string, unknown>>) {
          if (!tc || typeof tc !== 'object') continue;
          const name = typeof tc.name === 'string' ? tc.name : 'tool';
          stats.toolCalls++;
          toolSummaries.push(name);
          activities.push({
            id: `${agentIdPrefix}#agy:${++seq}`,
            kind: name.includes('read') ? 'read' : name.includes('edit') || name.includes('write') ? 'edit' : name.includes('command') ? 'run' : 'other',
            icon: '🔧',
            text: truncate(`AGY: ${name}`, 46),
            tool: name,
            at,
          });
        }
      }

      const responseText =
        typeof obj.response === 'string' && obj.response.trim()
          ? obj.response.trim()
          : typeof obj.content === 'string' && obj.content.trim()
            ? obj.content.trim()
            : '';

      if (responseText || toolSummaries.length) {
        const parts: string[] = [];
        if (toolSummaries.length) parts.push(`[Tools: ${toolSummaries.join(', ')}]`);
        if (responseText) parts.push(maskSecrets(responseText));
        turns.push({
          role: 'assistant',
          text: parts.join('\n'),
          timestamp: ts,
          model,
          toolSummary: toolSummaries.length ? toolSummaries : undefined,
          inputTokens: inTok || undefined,
          outputTokens: outTok || undefined,
        });
        if (responseText) {
          activities.push({
            id: `${agentIdPrefix}#agy:${++seq}`,
            kind: 'respond',
            icon: '✨',
            text: truncate(maskSecrets(responseText), 46),
            at,
          });
        }
      }
    }
  }

  return { turns, activities, stats, model, lastPrompt, firstAt, lastAt };
}

/** Fallback: read markdown artifacts (`task.md`, `implementation_plan.md`, `walkthrough.md`) from `brain/<uuid>/`. */
export function readBrainMarkdown(brainDir: string): { title?: string; text: string } {
  const candidates = ['task.md', 'implementation_plan.md', 'walkthrough.md', 'handoff.md'];
  const chunks: string[] = [];
  let title: string | undefined;
  for (const name of candidates) {
    const p = join(brainDir, name);
    if (!existsSync(p)) continue;
    try {
      const content = readFileSync(p, 'utf8').trim();
      if (!content) continue;
      if (!title) {
        const h1 = /^#\s+(.+)$/m.exec(content);
        if (h1) title = h1[1].trim();
      }
      chunks.push(`## ${name}\n${maskSecrets(content)}`);
    } catch {
      // ignore
    }
  }
  return { title, text: chunks.join('\n\n') };
}

/**
 * Scan an Antigravity root directory and return all discovered conversations (from summaries DB + brain/).
 */
export function scanAgyDir(
  agyDir: string,
  opts: { host: 'wsl' | 'windows'; now: number; onWsl?: boolean; knownProjectPaths?: readonly string[] },
): AgyConversationSummary[] {
  const onWsl = opts.onWsl ?? isWsl();
  const projects = readAgyProjects(agyDir);
  const locks = readPresenceLocks(agyDir);
  const rows = readSummariesDb(agyDir);
  const knownPaths = opts.knownProjectPaths ?? [];
  const byId = new Map<string, AgyConversationSummary>();

  const brainRoot = join(agyDir, 'brain');

  for (const r of rows) {
    const id = r.conversation_id;
    if (!id || !UUID_RE.test(id)) continue;
    const brainDir = join(brainRoot, id);
    const hasBrain = existsSync(brainDir);
    const transcriptFile = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
    const transcriptPath = existsSync(transcriptFile) ? transcriptFile : undefined;

    let lastModifiedAt = parseAgyTime(r.last_modified_time) ?? 0;
    if (transcriptPath) {
      try {
        const st = statSync(transcriptPath);
        if (st.mtimeMs > lastModifiedAt) lastModifiedAt = st.mtimeMs;
      } catch {
        // ignore
      }
    }
    const createdAt = parseAgyTime(r.last_user_input_time) ?? lastModifiedAt;
    const projectName = r.project_id ? projects.get(r.project_id) : undefined;
    const uriCwd = parseWorkspaceUris(r.workspace_uris, onWsl);
    const resolvedProject = resolveProjectNameToPath(projectName, knownPaths);
    const cwd = uriCwd ?? resolvedProject ?? normalizeAgyPath(agyDir, onWsl);

    const locked = locks.has(id);
    const running = r.status === 'CASCADE_RUN_STATUS_RUNNING' || r.not_fully_idle === 1;
    const recentlyModified = opts.now - lastModifiedAt < AGY_WORKING_WINDOW_MS;
    const killed = r.killed === 1;
    const active = !killed && (locked || running || opts.now - lastModifiedAt < AGY_ACTIVE_WINDOW_MS);
    const status: AgentStatus = running || (locked && recentlyModified) ? 'working' : 'idle';

    byId.set(id, {
      id,
      title: r.title?.trim() || (r.preview ? truncate(maskSecrets(r.preview), 80) : undefined),
      preview: r.preview?.trim() ? truncate(maskSecrets(r.preview), 200) : undefined,
      cwd,
      projectName,
      status,
      active,
      locked,
      lastModifiedAt,
      createdAt,
      stepCount: typeof r.step_count === 'number' ? r.step_count : 0,
      transcriptPath,
      brainDir: hasBrain ? brainDir : undefined,
      host: opts.host,
    });
  }

  // Also scan brain/<uuid> dirs not present in conversation_summaries.db (e.g. WSL Antigravity without DB)
  let brainEntries: string[] = [];
  try {
    brainEntries = readdirSync(brainRoot);
  } catch {
    brainEntries = [];
  }
  for (const id of brainEntries) {
    if (!UUID_RE.test(id) || byId.has(id)) continue;
    const brainDir = join(brainRoot, id);
    let mtimeMs = 0;
    try {
      const st = statSync(brainDir);
      if (!st.isDirectory()) continue;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }
    const transcriptFile = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
    const transcriptPath = existsSync(transcriptFile) ? transcriptFile : undefined;
    if (transcriptPath) {
      try {
        mtimeMs = Math.max(mtimeMs, statSync(transcriptPath).mtimeMs);
      } catch {
        // ignore
      }
    }
    const md = readBrainMarkdown(brainDir);
    const locked = locks.has(id);
    const active = locked || opts.now - mtimeMs < AGY_ACTIVE_WINDOW_MS;
    const status: AgentStatus = locked && opts.now - mtimeMs < AGY_WORKING_WINDOW_MS ? 'working' : 'idle';
    byId.set(id, {
      id,
      title: md.title,
      cwd: normalizeAgyPath(agyDir, onWsl),
      status,
      active,
      locked,
      lastModifiedAt: mtimeMs,
      createdAt: mtimeMs,
      stepCount: 0,
      transcriptPath,
      brainDir,
      host: opts.host,
    });
  }

  return [...byId.values()].sort((a, b) => b.lastModifiedAt - a.lastModifiedAt);
}
