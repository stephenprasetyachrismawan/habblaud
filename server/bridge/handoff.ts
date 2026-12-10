// Cross-provider session reader and handoff service (Claude Code <-> Antigravity).
// - Local-only, zero external dependencies (Node crypto for deterministic UUID v5).
// - Masks secrets in all mirrored/returned text using shared/activity.maskSecrets.
// - Stamps every mirrored Claude JSONL record with `habblaudMirror` so Habblaud never re-imports it.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, openSync, closeSync, readSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { maskSecrets, truncate } from '../../shared/activity';
import type { Provider } from '../../shared/types';
import type { AccountsService } from '../accounts/service';
import type { Office } from '../model/office';
import { normalizeCwd } from '../model/rooms';
import { encodeCwd } from '../sources/watcher';
import { parseAgyTranscript, readBrainMarkdown, normalizeAgyPath } from '../sources/agy/read';
import type { AgySource } from '../sources/agy/source';
import type { SessionLookup } from '../sources/source';
import { isWsl, windowsPathToWsl } from '../wsl';

/** DNS/URL-style fixed namespace UUID for deterministic Habblaud v5 session IDs. */
const HABBLAUD_NAMESPACE = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';

/** RFC 4122 UUID v5 (SHA-1) using Node crypto only. */
export function uuidv5(name: string, namespace: string = HABBLAUD_NAMESPACE): string {
  const nsBytes = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(nsBytes).update(name, 'utf8').digest();
  hash[6] = (hash[6] & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Fast check: returns true if a JSONL file contains a `habblaudMirror` marker in its first 8 KB. */
export function isMirrorFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return false;
    return buf.subarray(0, n).toString('utf8').includes('"habblaudMirror"');
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export interface BridgeSessionSummary {
  id: string;
  agentId?: string;
  sessionId: string;
  provider: Provider;
  account: string;
  host: 'wsl' | 'windows';
  cwd: string;
  title?: string;
  status: string;
  open: boolean;
  lastAt: number;
}

export interface BridgeTurn {
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
}

export interface BridgeSessionDetail extends BridgeSessionSummary {
  mode: 'summary' | 'full';
  turnCount: number;
  turns: BridgeTurn[];
}

export interface HandoffResult {
  ok: true;
  from: Provider;
  to: 'claude' | 'agy';
  sourceId: string;
  targetId: string;
  path: string;
  cwd: string;
  resumeCommand?: string;
  note: string;
}

export interface BridgeServiceOptions {
  office: Office;
  accounts: AccountsService;
  history?: SessionLookup;
  agy?: AgySource;
  home: string;
  claudeVersion?: string;
}

/** Extract clean text turns from a Claude Code JSONL file (tool calls summarized as text, secrets masked). */
export function readClaudeJsonlTurns(filePath: string): { cwd?: string; turns: BridgeTurn[] } {
  const turns: BridgeTurn[] = [];
  let cwd: string | undefined;
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return { turns };
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!cwd && typeof rec.cwd === 'string' && rec.cwd.trim()) cwd = rec.cwd.trim();
    if ((rec.type !== 'user' && rec.type !== 'assistant') || rec.isSidechain === true || rec.isMeta === true) continue;
    const msg = rec.message as Record<string, unknown> | undefined;
    if (!msg) continue;
    const ts = typeof rec.timestamp === 'string' ? rec.timestamp : new Date().toISOString();
    const content = msg.content;
    const parts: string[] = [];
    const tools: string[] = [];

    if (typeof content === 'string') {
      const t = content.trim();
      if (t && !t.startsWith('<')) parts.push(maskSecrets(t));
    } else if (Array.isArray(content)) {
      for (const b of content as Array<Record<string, unknown>>) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string') {
          const t = b.text.trim();
          if (t && !t.startsWith('<')) parts.push(maskSecrets(t));
        } else if (b.type === 'tool_use' && typeof b.name === 'string') {
          tools.push(b.name);
        }
      }
    }
    if (tools.length) parts.unshift(`[Tools: ${tools.join(', ')}]`);
    const text = parts.join('\n').trim();
    if (!text) continue;
    turns.push({ role: rec.type === 'user' ? 'user' : 'assistant', text, timestamp: ts });
  }
  return { cwd, turns };
}

/** Build Claude Code JSONL lines from normalized turns, with real record shape and `habblaudMirror` marker. */
export function buildClaudeMirrorJsonl(opts: {
  sessionId: string;
  cwd: string;
  turns: readonly BridgeTurn[];
  from: 'agy' | 'claude';
  sourceId: string;
  host: 'wsl' | 'windows';
  title?: string;
  version?: string;
}): string {
  const version = opts.version ?? '2.1.341';
  const lines: string[] = [];
  const marker = { from: opts.from, id: opts.sourceId, host: opts.host };

  if (opts.title) {
    lines.push(
      JSON.stringify({
        type: 'custom-title',
        customTitle: truncate(maskSecrets(opts.title), 120),
        sessionId: opts.sessionId,
        habblaudMirror: marker,
      }),
    );
  }

  let parentUuid: string | null = null;
  for (let i = 0; i < opts.turns.length; i++) {
    const t = opts.turns[i];
    const uuid = uuidv5(`${opts.sessionId}:turn:${i}`);
    const safeText = maskSecrets(t.text);
    const base = {
      parentUuid,
      isSidechain: false,
      uuid,
      timestamp: t.timestamp || new Date().toISOString(),
      userType: 'external',
      entrypoint: 'cli',
      cwd: opts.cwd,
      sessionId: opts.sessionId,
      version,
      habblaudMirror: marker,
    };
    if (t.role === 'user') {
      lines.push(
        JSON.stringify({
          ...base,
          type: 'user',
          message: { role: 'user', content: safeText },
        }),
      );
    } else {
      lines.push(
        JSON.stringify({
          ...base,
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: safeText }],
            stop_reason: 'end_turn',
          },
        }),
      );
    }
    parentUuid = uuid;
  }

  return lines.join('\n') + (lines.length ? '\n' : '');
}

export class BridgeService {
  constructor(private readonly opts: BridgeServiceOptions) {}

  private hostOfDir(dir: string): 'wsl' | 'windows' {
    return /^\/mnt\/[a-z]\//i.test(dir) ? 'windows' : 'wsl';
  }

  async listSessions(filter: { provider?: string; cwd?: string } = {}): Promise<BridgeSessionSummary[]> {
    const out: BridgeSessionSummary[] = [];
    const seen = new Set<string>();
    const onWsl = isWsl();
    const normFilterCwd = filter.cwd ? normalizeAgyPath(filter.cwd, onWsl).toLowerCase() : undefined;

    // 1. Live agents from Office
    for (const a of this.opts.office.list()) {
      if (a.kind !== 'main' || a.status === 'offline' || a.status === 'done') continue;
      const provider: Provider = a.provider ?? 'claude';
      if (filter.provider && provider !== filter.provider) continue;
      const acc = this.opts.accounts.find(a.account);
      const cwd = normalizeAgyPath(this.opts.office.roomPath(a.roomId) ?? a.roomId, onWsl);
      if (normFilterCwd && !cwd.toLowerCase().includes(normFilterCwd)) continue;
      seen.add(`${provider}:${a.sessionId}`);
      out.push({
        id: a.sessionId,
        agentId: a.id,
        sessionId: a.sessionId,
        provider,
        account: a.account,
        host: acc ? this.hostOfDir(acc.dir) : 'wsl',
        cwd,
        title: a.title,
        status: a.status,
        open: true,
        lastAt: a.lastEventAt ?? a.startedAt,
      });
    }

    // 2. Historical sessions from HistorySet (Claude + AGY)
    if (this.opts.history) {
      const recent = await this.opts.history.list().catch(() => []);
      for (const r of recent) {
        const provider: Provider = r.provider ?? 'claude';
        if (filter.provider && provider !== filter.provider) continue;
        if (seen.has(`${provider}:${r.sessionId}`)) continue;
        const acc = this.opts.accounts.find(r.account);
        const cwd = normalizeAgyPath(r.project ?? r.projectDir, onWsl);
        if (normFilterCwd && !cwd.toLowerCase().includes(normFilterCwd)) continue;
        // Never expose mirrored files
        if (provider === 'claude') {
          const resolved = this.opts.history.resolve(r.account, r.sessionId);
          if ('path' in resolved && isMirrorFile(resolved.path)) continue;
        }
        seen.add(`${provider}:${r.sessionId}`);
        out.push({
          id: r.sessionId,
          agentId: r.agentId,
          sessionId: r.sessionId,
          provider,
          account: r.account,
          host: acc ? this.hostOfDir(acc.dir) : 'wsl',
          cwd,
          title: r.title,
          status: r.open ? 'idle' : 'closed',
          open: r.open,
          lastAt: r.lastAt,
        });
      }
    }

    return out.sort((a, b) => b.lastAt - a.lastAt);
  }

  async readSession(id: string, mode: 'summary' | 'full' = 'summary'): Promise<BridgeSessionDetail | undefined> {
    const all = await this.listSessions();
    const match = all.find((s) => s.id === id || s.agentId === id || `${s.account}:${s.sessionId}` === id);
    if (!match) return undefined;

    let turns: BridgeTurn[] = [];
    if (match.provider === 'agy') {
      const conv = this.opts.agy?.getConversation(match.sessionId);
      if (conv?.transcriptPath && existsSync(conv.transcriptPath)) {
        const parsed = parseAgyTranscript(conv.transcriptPath, match.agentId ?? match.id);
        turns = parsed.turns.map((t) => ({ role: t.role, text: t.text, timestamp: t.timestamp }));
      } else if (conv?.brainDir && existsSync(conv.brainDir)) {
        const md = readBrainMarkdown(conv.brainDir);
        if (md.text) {
          turns = [{ role: 'assistant', text: md.text, timestamp: new Date(conv.lastModifiedAt || Date.now()).toISOString() }];
        }
      }
    } else if (this.opts.history) {
      const resolved = this.opts.history.resolve(match.account, match.sessionId);
      if ('path' in resolved && existsSync(resolved.path)) {
        turns = readClaudeJsonlTurns(resolved.path).turns;
      }
    }

    const returnedTurns =
      mode === 'summary'
        ? turns.slice(-8).map((t) => ({ ...t, text: truncate(t.text, 600) }))
        : turns;

    return {
      ...match,
      mode,
      turnCount: turns.length,
      turns: returnedTurns,
    };
  }

  async handoff(id: string, to: 'claude' | 'agy', opts: { targetCwd?: string } = {}): Promise<HandoffResult | { error: string; status: number }> {
    const detail = await this.readSession(id, 'full');
    if (!detail) return { status: 404, error: `Session not found: ${id}` };
    if (!detail.turns.length) return { status: 400, error: `Session ${id} has no readable turns to hand off` };

    const cwd = opts.targetCwd ? normalizeAgyPath(opts.targetCwd) : detail.cwd;

    if (to === 'claude') {
      const targetId = uuidv5(`habblaud:${detail.provider}:${detail.sessionId}`);
      const claudeAccounts = this.opts.accounts.entries();
      // Pick WSL account for POSIX paths (e.g. /home/steve/projects/odoo/custom/Indocasa), Windows account for /mnt/<drive> paths
      const isWinPath = /^\/mnt\/[a-z]\//i.test(cwd) || /^[A-Za-z]:/.test(cwd);
      const targetAcc =
        claudeAccounts.find((a) => (isWinPath ? this.hostOfDir(a.dir) === 'windows' : this.hostOfDir(a.dir) === 'wsl')) ??
        claudeAccounts[0];
      if (!targetAcc) return { status: 409, error: 'No Claude Code account directory configured' };

      const claudeCwd = isWinPath && cwd.startsWith('/mnt/')
        ? `${cwd[5].toUpperCase()}:\\${cwd.slice(7).replace(/\//g, '\\')}`
        : cwd;
      const projDir = join(targetAcc.dir, 'projects', encodeCwd(claudeCwd));
      mkdirSync(projDir, { recursive: true });
      const outPath = join(projDir, `${targetId}.jsonl`);
      const jsonl = buildClaudeMirrorJsonl({
        sessionId: targetId,
        cwd: claudeCwd,
        turns: detail.turns,
        from: detail.provider === 'agy' ? 'agy' : 'claude',
        sourceId: detail.sessionId,
        host: detail.host,
        title: detail.title ? `[From AGY] ${detail.title}` : `[From AGY] ${detail.sessionId.slice(0, 8)}`,
        version: this.opts.claudeVersion,
      });
      writeFileSync(outPath, jsonl, 'utf8');
      return {
        ok: true,
        from: detail.provider,
        to: 'claude',
        sourceId: detail.sessionId,
        targetId,
        path: outPath,
        cwd: claudeCwd,
        resumeCommand: `claude --resume ${targetId}`,
        note: `Mirrored ${detail.turns.length} turns to Claude Code (${targetAcc.id}). Resume with: claude --resume ${targetId}`,
      };
    }

    // to === 'agy'
    const targetId = uuidv5(`habblaud:to-agy:${detail.provider}:${detail.sessionId}`);
    const agyAccounts = this.opts.accounts.entriesOf('agy');
    const targetAcc = agyAccounts.find((a) => a.dir.includes('/mnt/')) ?? agyAccounts[0];
    const agyBase = targetAcc?.dir ?? join(this.opts.home, '.gemini', 'antigravity');
    const brainDir = join(agyBase, 'brain', targetId);
    mkdirSync(brainDir, { recursive: true });
    const outPath = join(brainDir, 'handoff.md');

    const mdLines = [
      `# Handoff from ${detail.provider} (${detail.sessionId})`,
      '',
      `- **Source**: \`${detail.provider}\` (\`${detail.account}\`, ${detail.host})`,
      `- **Workspace**: \`${cwd}\``,
      `- **Title**: ${detail.title ?? '(untitled)'}`,
      `- **Turns**: ${detail.turns.length}`,
      `- **Mirrored at**: ${new Date().toISOString()}`,
      '',
      '---',
      '',
    ];
    for (const t of detail.turns) {
      mdLines.push(`### ${t.role === 'user' ? 'User' : 'Assistant'} (${t.timestamp})`);
      mdLines.push('');
      mdLines.push(maskSecrets(t.text));
      mdLines.push('');
    }
    writeFileSync(outPath, mdLines.join('\n'), 'utf8');

    return {
      ok: true,
      from: detail.provider,
      to: 'agy',
      sourceId: detail.sessionId,
      targetId,
      path: outPath,
      cwd,
      note: `Wrote handoff artifact to ${outPath}. In Antigravity, read this file or call habblaud-mcp read_session("${detail.sessionId}", "full").`,
    };
  }
}

export { normalizeCwd, windowsPathToWsl };
