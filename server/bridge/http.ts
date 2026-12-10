// Local-only HTTP routes for the Claude <-> Antigravity bridge and AGY inbox.
//   GET  /api/bridge/sessions?provider=&cwd=
//   GET  /api/bridge/sessions/:id?mode=summary|full
//   POST /api/bridge/handoff        { id, to: "claude" | "agy", targetCwd? }
//   POST /api/agy/inbox             { sessionId? }  (drains queued AGY messages)
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError, readJson, sendJson } from '../http/app';
import type { MessageRegistry } from '../messages/registry';
import type { BridgeService } from './handoff';

const SESSION_ITEM = /^\/api\/bridge\/sessions\/([^/]+)$/;

export function createBridgeRoutes(
  bridge: BridgeService,
  messages?: MessageRegistry,
): (req: IncomingMessage, res: ServerResponse, url: URL) => void {
  const fail = (res: ServerResponse, err: unknown) => {
    if (res.headersSent) return void res.destroy();
    if (err instanceof HttpError) sendJson(res, err.status, { error: err.message });
    else sendJson(res, 500, { error: 'internal error' });
  };

  return (req, res, url) => {
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path === '/api/agy/inbox') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      if (!messages) return sendJson(res, 403, { error: 'messages disabled' });
      readJson(req)
        .then((body) => {
          const b = (body && typeof body === 'object' ? body : {}) as { sessionId?: unknown };
          const sid = typeof b.sessionId === 'string' && b.sessionId.trim() ? b.sessionId.trim() : undefined;
          const items = messages.agyInbox(sid);
          sendJson(res, 200, { messages: items });
        })
        .catch((err) => fail(res, err));
      return;
    }

    if (path === '/api/bridge/sessions') {
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      const provider = url.searchParams.get('provider') || undefined;
      const cwd = url.searchParams.get('cwd') || undefined;
      bridge
        .listSessions({ provider, cwd })
        .then((sessions) => sendJson(res, 200, { sessions }), (err) => fail(res, err));
      return;
    }

    const m = SESSION_ITEM.exec(path);
    if (m) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      let id: string;
      try {
        id = decodeURIComponent(m[1]);
      } catch {
        return sendJson(res, 400, { error: 'invalid id' });
      }
      const mode = url.searchParams.get('mode') === 'full' ? 'full' : 'summary';
      bridge
        .readSession(id, mode)
        .then((detail) => {
          if (!detail) sendJson(res, 404, { error: 'session not found' });
          else sendJson(res, 200, detail);
        }, (err) => fail(res, err));
      return;
    }

    if (path === '/api/bridge/handoff') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      readJson(req)
        .then(async (body) => {
          const b = (body && typeof body === 'object' ? body : {}) as { id?: unknown; to?: unknown; targetCwd?: unknown };
          if (typeof b.id !== 'string' || !b.id.trim() || (b.to !== 'claude' && b.to !== 'agy')) {
            throw new HttpError(400, 'expected { id: string, to: "claude" | "agy", targetCwd?: string }');
          }
          const targetCwd = typeof b.targetCwd === 'string' && b.targetCwd.trim() ? b.targetCwd.trim() : undefined;
          const r = await bridge.handoff(b.id.trim(), b.to, { targetCwd });
          if ('error' in r) return sendJson(res, r.status, { error: r.error });
          sendJson(res, 200, r);
        })
        .catch((err) => fail(res, err));
      return;
    }

    sendJson(res, 404, { error: 'unknown bridge route' });
  };
}
