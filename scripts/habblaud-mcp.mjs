#!/usr/bin/env node
// habblaud-mcp: local-only stdio MCP server bridging Claude Code and Antigravity (agy) via Habblaud.
// Network: strictly http://127.0.0.1:<HABBLAUD_PORT or 4747> (no external hosts).
// Zero external dependencies (Node >= 22 built-in fetch + readline).

import { createInterface } from 'node:readline';

const PORT = (() => {
  const n = Number.parseInt(process.env.HABBLAUD_PORT ?? '', 10);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 4747;
})();
const BASE = `http://127.0.0.1:${PORT}`;

const TOOLS = [
  {
    name: 'list_sessions',
    description: 'List active and recent Claude Code and Antigravity (agy) sessions across Windows and WSL.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['claude', 'agy', 'codex', 'grok', 'opencode'], description: 'Optional provider filter' },
        cwd: { type: 'string', description: 'Optional workspace folder substring filter' },
      },
    },
  },
  {
    name: 'read_session',
    description: 'Read a Claude Code or Antigravity session transcript (secrets masked, tool steps summarized).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Session UUID, agentId, or account:sessionId' },
        mode: { type: 'string', enum: ['summary', 'full'], default: 'summary', description: 'summary (recent turns) or full transcript' },
      },
      required: ['id'],
    },
  },
  {
    name: 'send_message',
    description: 'Send a message to an active Claude Code or Antigravity session through Habblaud.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Agent ID or session UUID of the target session' },
        text: { type: 'string', description: 'Message text to deliver' },
      },
      required: ['id', 'text'],
    },
  },
  {
    name: 'habblaud_inbox',
    description: 'Fetch and acknowledge any messages queued in Habblaud for the calling Antigravity agent.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Optional Antigravity conversation UUID to filter by' },
      },
    },
  },
  {
    name: 'handoff',
    description: 'Copy a session from Antigravity to Claude Code (resumable via claude --resume) or from Claude Code to Antigravity (handoff.md artifact).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Source session UUID or agentId' },
        to: { type: 'string', enum: ['claude', 'agy'], description: 'Target provider' },
        target_cwd: { type: 'string', description: 'Optional override for target workspace directory' },
      },
      required: ['id', 'to'],
    },
  },
];

async function apiFetch(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: {
      Accept: 'application/json',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers ?? {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const err = (json && typeof json.error === 'string' ? json.error : `HTTP ${res.status}`);
    throw new Error(err);
  }
  return json;
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'list_sessions': {
      const qs = new URLSearchParams();
      if (typeof args.provider === 'string' && args.provider) qs.set('provider', args.provider);
      if (typeof args.cwd === 'string' && args.cwd) qs.set('cwd', args.cwd);
      const q = qs.toString();
      return await apiFetch(`/api/bridge/sessions${q ? `?${q}` : ''}`);
    }
    case 'read_session': {
      if (typeof args.id !== 'string' || !args.id.trim()) throw new Error('id is required');
      const mode = args.mode === 'full' ? 'full' : 'summary';
      return await apiFetch(`/api/bridge/sessions/${encodeURIComponent(args.id.trim())}?mode=${mode}`);
    }
    case 'send_message': {
      if (typeof args.id !== 'string' || !args.id.trim()) throw new Error('id is required');
      if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('text is required');
      let agentId = args.id.trim();
      // Allow passing a bare sessionId by resolving it to the live agentId
      if (!agentId.includes(':')) {
        const { sessions } = await apiFetch('/api/bridge/sessions');
        const found = (sessions ?? []).find((s) => s.open && (s.sessionId === agentId || s.id === agentId));
        if (found?.agentId) agentId = found.agentId;
      }
      return await apiFetch('/api/messages', {
        method: 'POST',
        body: JSON.stringify({ agentId, text: args.text }),
      });
    }
    case 'habblaud_inbox': {
      const body = typeof args.session_id === 'string' && args.session_id.trim() ? { sessionId: args.session_id.trim() } : {};
      return await apiFetch('/api/agy/inbox', {
        method: 'POST',
        body: JSON.stringify(body),
      });
    }
    case 'handoff': {
      if (typeof args.id !== 'string' || !args.id.trim()) throw new Error('id is required');
      if (args.to !== 'claude' && args.to !== 'agy') throw new Error('to must be "claude" or "agy"');
      const body = { id: args.id.trim(), to: args.to };
      if (typeof args.target_cwd === 'string' && args.target_cwd.trim()) body.targetCwd = args.target_cwd.trim();
      return await apiFetch('/api/bridge/handoff', {
        method: 'POST',
        body: JSON.stringify(body),
      });
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function writeMsg(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req) {
  const { id, method, params } = req;
  if (method === 'initialize') {
    return writeMsg({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'habblaud-mcp', version: '1.0.0' },
      },
    });
  }
  if (method === 'notifications/initialized' || id === undefined) {
    return;
  }
  if (method === 'ping') {
    return writeMsg({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'tools/list') {
    return writeMsg({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  }
  if (method === 'tools/call') {
    const toolName = params?.name;
    const toolArgs = params?.arguments ?? {};
    try {
      const data = await callTool(toolName, toolArgs);
      return writeMsg({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        },
      });
    } catch (err) {
      return writeMsg({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        },
      });
    }
  }
  return writeMsg({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  try {
    const req = JSON.parse(line);
    void handleRequest(req);
  } catch {
    // ignore malformed JSON-RPC lines
  }
});
