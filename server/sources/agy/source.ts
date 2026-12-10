// Antigravity (agy) agent source and session history provider.
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { maskSecrets, truncate } from '../../../shared/activity';
import { tr } from '../../../shared/i18n';
import type { Provider, RecentSession, SourceInfo, TerminalEntry } from '../../../shared/types';
import type { DetectedAccount } from '../../accounts/detect';
import type { AccountsService } from '../../accounts/service';
import { errMsg, log } from '../../log';
import type { Office } from '../../model/office';
import type { AgentSource, HistoryProvider, HistoryResolveResult } from '../source';
import type { TerminalParser } from '../terminal';
import { detectAgyAccounts, discoverAgyDirs, isWindowsMountedAgyDir } from './accounts';
import {
  cleanUserInput,
  parseAgyTime,
  parseAgyTranscript,
  scanAgyDir,
  type AgyConversationSummary,
} from './read';

export const AGY_POLL_MS = 2_000;
const MAIN_ROLE = 'Antigravity';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Terminal parser for Antigravity `transcript.jsonl` files. */
export function createAgyTerminalParser(): TerminalParser {
  let seq = 0;
  return {
    push(line: string): TerminalEntry[] {
      if (!line.trim()) return [];
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return [];
      }
      const at = parseAgyTime(obj.created_at) ?? Date.now();
      const out: TerminalEntry[] = [];

      if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
        const cleaned = cleanUserInput(obj.content);
        if (cleaned) {
          out.push({
            id: `agy-u-${++seq}`,
            kind: 'user',
            at,
            text: truncate(maskSecrets(cleaned), 20_000),
          });
        }
        return out;
      }

      if (obj.type === 'PLANNER_RESPONSE') {
        if (typeof obj.thinking === 'string' && obj.thinking.trim()) {
          out.push({
            id: `agy-th-${++seq}`,
            kind: 'thinking',
            at,
            text: truncate(maskSecrets(obj.thinking.trim()), 8_000),
          });
        }
        if (Array.isArray(obj.tool_calls)) {
          for (const tc of obj.tool_calls as Array<Record<string, unknown>>) {
            if (!tc || typeof tc !== 'object') continue;
            const name = typeof tc.name === 'string' ? tc.name : 'tool';
            const args = tc.args ? JSON.stringify(tc.args) : '';
            out.push({
              id: `agy-tc-${++seq}`,
              kind: 'tool',
              at,
              tool: name,
              title: args ? `${name}(${truncate(maskSecrets(args), 80)})` : name,
              input: args ? truncate(maskSecrets(args), 2_000) : undefined,
            });
          }
        }
        const text =
          typeof obj.response === 'string' && obj.response.trim()
            ? obj.response.trim()
            : typeof obj.content === 'string' && obj.content.trim()
              ? obj.content.trim()
              : '';
        if (text) {
          out.push({
            id: `agy-a-${++seq}`,
            kind: 'assistant',
            at,
            text: truncate(maskSecrets(text), 20_000),
          });
        }
      }
      return out;
    },
  };
}

export interface AgySourceOptions {
  accounts: AccountsService;
  office: Office;
  dirs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  pollMs?: number;
  knownProjectPaths?: readonly string[];
}

interface AgyAccount {
  id: string;
  dir: string;
  host: 'wsl' | 'windows';
  sessions: number;
  ok: boolean;
  error?: string;
}

interface AgyTrack {
  agentId: string;
  accountId: string;
  summary: AgyConversationSummary;
  lastTranscriptMtime: number;
  inOffice: boolean;
}

export class AgySource implements AgentSource {
  readonly provider = 'agy' as const;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly knownProjectPaths: readonly string[];
  private accs: AgyAccount[] = [];
  private detected: DetectedAccount[] = [];
  private tracks = new Map<string, AgyTrack>();
  private allSummaries = new Map<string, AgyConversationSummary & { accountId: string; agyDir: string }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(private readonly opts: AgySourceOptions) {
    this.now = opts.now ?? Date.now;
    this.pollMs = opts.pollMs ?? AGY_POLL_MS;
    const env = opts.env ?? process.env;
    const home = opts.home ?? env.HOME ?? '';
    this.knownProjectPaths = opts.knownProjectPaths ?? defaultKnownProjectPaths(env, home);
    const dirs = opts.dirs ?? discoverAgyDirs(env, home);
    const taken = opts.accounts.allEntries();
    this.detected = detectAgyAccounts(dirs, {
      taken: { shorts: taken.map((e) => e.detected.short), colors: taken.map((e) => e.detected.color) },
    });
    const entries = opts.accounts.setProviderAccounts(
      'agy',
      dirs.map((dir, i) => ({ dir, detected: this.detected[i] })),
    );
    this.accs = entries.map((e) => ({
      id: e.id,
      dir: e.dir,
      host: isWindowsMountedAgyDir(e.dir) ? 'windows' : 'wsl',
      sessions: 0,
      ok: true,
    }));
  }

  start(): void {
    this.stopped = false;
    this.opts.office.beginBoot();
    try {
      this.poll();
    } finally {
      this.opts.office.endBoot();
    }
    this.timer = setInterval(() => this.safePoll(), this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  sources(): SourceInfo[] {
    return this.accs.map((a) => ({
      label: a.id,
      path: a.dir,
      provider: 'agy',
      sessions: a.sessions,
      ok: a.ok,
      ...(a.error ? { error: a.error } : {}),
    }));
  }

  transcriptPathOf(agentId: string): string | undefined {
    return this.tracks.get(agentId)?.summary.transcriptPath;
  }

  terminalParser(agentId: string): TerminalParser | undefined {
    return this.tracks.has(agentId) ? createAgyTerminalParser() : undefined;
  }

  /** All scanned Antigravity conversations (active + historical), for MCP / handoff / feed. */
  listAllConversations(): Array<AgyConversationSummary & { accountId: string; agyDir: string }> {
    return [...this.allSummaries.values()].sort((a, b) => b.lastModifiedAt - a.lastModifiedAt);
  }

  getConversation(id: string): (AgyConversationSummary & { accountId: string; agyDir: string }) | undefined {
    return this.allSummaries.get(id);
  }

  private safePoll(): void {
    if (this.stopped) return;
    try {
      this.poll();
    } catch (err) {
      log.warnOnce(`agy-poll:${errMsg(err)}`, `Antigravity: poll failed (${errMsg(err)}).`);
    }
  }

  poll(): void {
    const now = this.now();
    const seenActive = new Set<string>();
    const nextAll = new Map<string, AgyConversationSummary & { accountId: string; agyDir: string }>();

    for (const acc of this.accs) {
      let list: AgyConversationSummary[];
      try {
        list = scanAgyDir(acc.dir, {
          host: acc.host,
          now,
          knownProjectPaths: this.knownProjectPaths,
        });
        acc.ok = true;
        delete acc.error;
      } catch (err) {
        acc.ok = false;
        acc.error = errMsg(err);
        continue;
      }

      let activeCount = 0;
      for (const s of list) {
        if (!nextAll.has(s.id) || s.lastModifiedAt > nextAll.get(s.id)!.lastModifiedAt) {
          nextAll.set(s.id, { ...s, accountId: acc.id, agyDir: acc.dir });
        }
        if (!s.active) continue;
        activeCount++;
        const agentId = `${acc.id}:${s.id}`;
        seenActive.add(agentId);

        let track = this.tracks.get(agentId);
        if (!track) {
          track = { agentId, accountId: acc.id, summary: s, lastTranscriptMtime: 0, inOffice: false };
          this.tracks.set(agentId, track);
        } else {
          track.summary = s;
        }

        if (!track.inOffice) {
          this.opts.office.addMain({
            id: agentId,
            sessionId: s.id,
            account: acc.id,
            provider: 'agy',
            cwd: s.cwd,
            role: MAIN_ROLE,
            startedAt: s.createdAt || now,
            status: s.status,
          });
          track.inOffice = true;
        } else {
          this.opts.office.setStatus(agentId, s.status);
        }

        if (s.transcriptPath && s.lastModifiedAt > track.lastTranscriptMtime) {
          track.lastTranscriptMtime = s.lastModifiedAt;
          const parsed = parseAgyTranscript(s.transcriptPath, agentId);
          this.opts.office.applyTranscript(agentId, {
            title: s.title ?? parsed.lastPrompt,
            tasks: [],
            model: parsed.model,
            stats: parsed.stats,
            firstAt: parsed.firstAt ?? s.createdAt,
            lastAt: parsed.lastAt ?? s.lastModifiedAt,
          });
          const recent = parsed.activities.slice(-8);
          for (let i = 0; i < recent.length; i++) {
            this.opts.office.addActivity(agentId, recent[i], i === recent.length - 1);
          }
        } else if (s.title || s.preview) {
          this.opts.office.applyTranscript(agentId, {
            title: s.title ?? s.preview,
            tasks: [],
            stats: { toolCalls: 0, tokensIn: 0, tokensOut: 0, subagents: 0 },
            firstAt: s.createdAt,
            lastAt: s.lastModifiedAt,
          });
        }
      }
      acc.sessions = activeCount;
    }

    this.allSummaries = nextAll;

    for (const [agentId, track] of this.tracks) {
      if (seenActive.has(agentId)) continue;
      if (track.inOffice) this.opts.office.closeMain(agentId);
      this.tracks.delete(agentId);
    }
  }
}

/** History provider for Antigravity sessions (`/api/sessions/*`). */
export class AgyHistory implements HistoryProvider {
  readonly provider: Provider = 'agy';

  constructor(
    private readonly source: AgySource,
    private readonly openAgentOf: (account: string, sessionId: string) => string | undefined,
  ) {}

  hasAccount(account: string): boolean {
    return this.source.sources().some((s) => s.label === account);
  }

  async list(): Promise<RecentSession[]> {
    return this.source.listAllConversations().map((c) => {
      let size = 0;
      if (c.transcriptPath) {
        try {
          size = statSync(c.transcriptPath).size;
        } catch {
          // ignore
        }
      }
      return {
        account: c.accountId,
        provider: 'agy',
        sessionId: c.id,
        project: c.cwd,
        projectDir: c.cwd.replace(/[^a-zA-Z0-9]/g, '-'),
        title: c.title,
        firstAt: c.createdAt,
        lastAt: c.lastModifiedAt,
        size,
        open: !!this.openAgentOf(c.accountId, c.id),
        agentId: this.openAgentOf(c.accountId, c.id),
      };
    });
  }

  resolve(account: string, sessionId: string): HistoryResolveResult {
    if (!UUID_RE.test(sessionId)) return { status: 400, error: tr('id inválido') };
    const conv = this.source.getConversation(sessionId);
    if (!conv || conv.accountId !== account || !conv.transcriptPath || !existsSync(conv.transcriptPath)) {
      return { status: 404, error: tr('sessão não encontrada') };
    }
    return { path: conv.transcriptPath, createParser: createAgyTerminalParser };
  }
}

function defaultKnownProjectPaths(env: NodeJS.ProcessEnv, home: string): string[] {
  const out: string[] = [];
  const feedCwd = env.HABBLAUD_FEED_CWD?.trim();
  if (feedCwd) {
    for (const p of feedCwd.split(',').map((s) => s.trim()).filter(Boolean)) {
      out.push(p.replace(/^~(?=\/|$)/, home));
    }
  }
  const indocasa = join(home, 'projects', 'odoo', 'custom', 'Indocasa');
  if (!out.includes(indocasa) && existsSync(indocasa)) out.push(indocasa);
  return out;
}
