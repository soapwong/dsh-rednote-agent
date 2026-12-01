import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  DraftKind,
  DraftStatus,
  DshConnectionService,
  DshCordisContext,
  DshCordisFiber,
  DshWebRoute,
} from '../types.js';
import type { SettingsPatch, SettingsStore } from '../config/settings-store.js';
import { isWithinScheduleWindows, type UsageLedger } from '../config/usage-ledger.js';
import { shanghaiDateString } from '../config/paths.js';
import type { RedNoteBrowserAdapter } from '../browser/rednote-session.js';
import type { LlmBridge } from '../services/llm-bridge.js';
import type { NotesStore } from '../services/notes-store.js';
import type { DraftStore } from '../services/draft-store.js';
import type { ReportService } from '../services/report-service.js';
import type { PatrolEngine } from '../services/patrol-engine.js';
import type { DiagnosticsService } from '../services/diagnostics-service.js';

export const SETTINGS_API_PREFIX = '/api/rednote-agent';
export const SETTINGS_RPC_CHANNEL = '/rednote-settings';
export const CSRF_HEADER = 'x-rednote-csrf-token';
const MAX_BODY_BYTES = 262_144;

const GET_ROUTES = new Set(['/state', '/notes/read', '/reports/read']);
const POST_ROUTES = new Set([
  '/settings/update',
  '/models/refresh',
  '/browser/open',
  '/patrol/run',
  '/patrol/stop',
  '/patrol/clear-block',
  '/drafts/generate',
  '/drafts/update',
  '/drafts/delete',
  '/drafts/assist-fill',
  '/reports/generate',
  '/diagnostics',
]);

export interface SettingsApiDeps {
  settingsStore: SettingsStore;
  ledger: UsageLedger;
  getBrowser: () => RedNoteBrowserAdapter;
  llmBridge: LlmBridge;
  notesStore: NotesStore;
  draftStore: DraftStore;
  reportService: ReportService;
  patrolEngine: PatrolEngine;
  diagnosticsService: DiagnosticsService;
}

export interface ApiDispatchOutcome {
  status: number;
  body: Record<string, unknown>;
}

export class SettingsApiController {
  private readonly deps: SettingsApiDeps;
  private readonly csrfToken = randomBytes(24).toString('hex');

  constructor(deps: SettingsApiDeps) {
    this.deps = deps;
  }

  getCsrfToken(): string {
    return this.csrfToken;
  }

  private verifyCsrf(token: string | null | undefined): boolean {
    return typeof token === 'string' && token.length > 0 && token === this.csrfToken;
  }

  async dispatch(options: {
    method: 'GET' | 'POST';
    pathWithQuery: string;
    body?: Record<string, unknown>;
    token?: string | null;
    signal?: AbortSignal;
  }): Promise<ApiDispatchOutcome> {
    const parsedUrl = new URL(options.pathWithQuery, 'http://localhost');
    const pathname = parsedUrl.pathname;

    if (options.method === 'GET' && !GET_ROUTES.has(pathname)) {
      return { status: 404, body: { error: `未知的只读设置接口：${pathname}` } };
    }
    if (options.method === 'POST' && !POST_ROUTES.has(pathname)) {
      return { status: 404, body: { error: `未知的写入设置接口：${pathname}` } };
    }
    if (options.method === 'POST' && !this.verifyCsrf(options.token)) {
      return { status: 403, body: { error: '设置会话令牌无效，请先刷新状态后重试。' } };
    }

    const input = options.body ?? {};
    const signal = options.signal;

    try {
      if (options.method === 'GET' && pathname === '/state') {
        const settings = this.deps.settingsStore.get();
        const [browserStatus, modelCatalog] = await Promise.all([
          this.deps.getBrowser().getStatus(signal),
          this.deps.llmBridge.getCatalog(signal),
        ]);
        const today = shanghaiDateString();
        return {
          status: 200,
          body: {
            token: this.csrfToken,
            today,
            settings,
            browser: browserStatus,
            modelCatalog,
            patrol: this.deps.patrolEngine.state(),
            scheduleWindow: isWithinScheduleWindows(settings.schedule),
            quota: this.deps.ledger.checkQuota(settings.schedule),
            usage: {
              today: this.deps.ledger.today(),
              inFlight: this.deps.ledger.inFlight(),
            },
            notes: this.deps.notesStore.listStructuredNotes({ limit: 40 }),
            observedToday: this.deps.notesStore.listObservedByDate(today),
            drafts: this.deps.draftStore.list({ limit: 60 }),
            reports: {
              today,
              availableDates: this.deps.reportService.listAvailableDates(),
            },
          },
        };
      }

      if (options.method === 'GET' && pathname === '/notes/read') {
        const id = parsedUrl.searchParams.get('id') || '';
        if (!id) return { status: 400, body: { error: '缺少笔记 id 参数。' } };
        const found = this.deps.notesStore.readStructuredNoteContent(id);
        if (!found) return { status: 404, body: { error: `未找到结构化笔记：${id}` } };
        return { status: 200, body: found };
      }

      if (options.method === 'GET' && pathname === '/reports/read') {
        const date = parsedUrl.searchParams.get('date') || shanghaiDateString();
        const report = this.deps.reportService.read(date);
        return { status: 200, body: report };
      }

      if (pathname === '/settings/update') {
        const updated = this.deps.settingsStore.update(input as SettingsPatch);
        return { status: 200, body: { settings: updated } };
      }

      if (pathname === '/models/refresh') {
        const modelCatalog = await this.deps.llmBridge.getCatalog(signal, { force: true });
        return { status: 200, body: { modelCatalog } };
      }

      if (pathname === '/browser/open') {
        this.deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
        const opened = await this.deps.getBrowser().openBrowser(signal);
        return { status: 200, body: opened };
      }

      if (pathname === '/patrol/run') {
        const maxNotes = typeof input.maxNotes === 'number' ? input.maxNotes : undefined;
        const ignoreWindow = input.ignoreWindow === true;
        const run = await this.deps.patrolEngine.runOnce({
          trigger: 'manual',
          maxNotes,
          ignoreWindow,
          signal,
        });
        return { status: 200, body: { run } };
      }

      if (pathname === '/patrol/stop') {
        return { status: 200, body: { patrol: this.deps.patrolEngine.stop() } };
      }

      if (pathname === '/patrol/clear-block') {
        this.deps.patrolEngine.clearBlock();
        return { status: 200, body: { patrol: this.deps.patrolEngine.state() } };
      }

      if (pathname === '/drafts/generate') {
        const kind = String(input.kind || 'comment') as DraftKind;
        if (!['comment', 'reply', 'share'].includes(kind)) {
          return { status: 400, body: { error: '无效的草稿类型。' } };
        }
        const current = this.deps.getBrowser().getCurrentNote();
        if (!current) {
          return { status: 400, body: { error: '当前浏览器未打开小红书笔记，请先浏览并打开一篇笔记。' } };
        }
        const draft = await this.deps.draftStore.createDraft({
          kind,
          note: current,
          targetComment:
            kind === 'reply' && typeof input.targetCommentText === 'string' && input.targetCommentText.trim()
              ? { commentId: 'ui', author: '评论用户', content: input.targetCommentText.trim() }
              : kind === 'reply'
                ? current.comments[0]
                : undefined,
          shareAudience: typeof input.shareAudience === 'string' ? input.shareAudience : undefined,
          customInstruction: typeof input.instruction === 'string' ? input.instruction : undefined,
          signal,
        });
        return { status: 200, body: { draft } };
      }

      if (pathname === '/drafts/update') {
        const id = String(input.id || '');
        if (!id) return { status: 400, body: { error: '缺少草稿 id。' } };
        const updated = this.deps.draftStore.updateDraft(id, {
          selectedText: typeof input.selectedText === 'string' ? input.selectedText : undefined,
          status: typeof input.status === 'string' ? (input.status as DraftStatus) : undefined,
          notes: typeof input.notes === 'string' ? input.notes : undefined,
        });
        return { status: 200, body: { draft: updated } };
      }

      if (pathname === '/drafts/delete') {
        const id = String(input.id || '');
        if (!id) return { status: 400, body: { error: '缺少草稿 id。' } };
        return { status: 200, body: { deleted: this.deps.draftStore.deleteDraft(id) } };
      }

      if (pathname === '/drafts/assist-fill') {
        this.deps.settingsStore.assertFeatureEnabled('assistFillComment', '人工确认辅助填入评论框');
        this.deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
        const id = String(input.id || '');
        const draft = this.deps.draftStore.getById(id);
        if (!draft) return { status: 404, body: { error: `未找到草稿：${id}` } };
        const text = typeof input.text === 'string' && input.text.trim() ? input.text.trim() : draft.selectedText;
        const fillResult = await this.deps.getBrowser().assistFillComment({ text, signal });
        if (fillResult.filled) {
          this.deps.draftStore.updateDraft(id, { status: 'applied', selectedText: text });
        }
        return { status: 200, body: fillResult };
      }

      if (pathname === '/reports/generate') {
        const date = typeof input.date === 'string' && input.date ? input.date : shanghaiDateString();
        const generated = this.deps.reportService.generate({ date, force: input.force === true });
        return { status: 200, body: generated };
      }

      if (pathname === '/diagnostics') {
        const report = await this.deps.diagnosticsService.run(signal);
        return { status: 200, body: { report } };
      }

      return { status: 404, body: { error: '接口不存在。' } };
    } catch (error) {
      return {
        status: 400,
        body: { error: error instanceof Error ? error.message : String(error) },
      };
    }
  }
}

function isAllowedOrigin(requestOrigin: string | undefined, requestHost: string | undefined): boolean {
  if (!requestOrigin) return true;
  try {
    const parsed = new URL(requestOrigin);
    if (['dsh-app:', 'dsh:'].includes(parsed.protocol) && parsed.hostname === 'app') return true;
    if (['http:', 'https:'].includes(parsed.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
      if (!requestHost) return true;
      return parsed.host === requestHost || ['localhost', '127.0.0.1', '[::1]'].includes(requestHost.split(':')[0] || '');
    }
    return false;
  } catch {
    return false;
  }
}

async function readNodeRequestJson(req: IncomingMessage): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: '请求体过大。' };
    }
    chunks.push(buf);
  }
  if (total === 0) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: '请求体必须是 JSON 对象。' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: '无法解析 JSON 请求体。' };
  }
}

export function createWebServerRoute(controller: SettingsApiController): DshWebRoute {
  return {
    kind: 'prefix',
    path: SETTINGS_API_PREFIX,
    async handler(req: IncomingMessage, res: ServerResponse) {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
      const secFetch = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'] : '';
      if (!isAllowedOrigin(origin, host) || secFetch === 'cross-site') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '拒绝跨来源访问设置接口。' }));
        return;
      }

      const method = req.method === 'POST' ? 'POST' : req.method === 'GET' ? 'GET' : null;
      if (!method) {
        res.writeHead(405, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '不支持的 HTTP 方法。' }));
        return;
      }

      const rawUrl = req.url || '';
      const subPath = rawUrl.startsWith(SETTINGS_API_PREFIX) ? rawUrl.slice(SETTINGS_API_PREFIX.length) : rawUrl;
      let body: Record<string, unknown> | undefined;
      if (method === 'POST') {
        const parsed = await readNodeRequestJson(req);
        if (!parsed.ok) {
          res.writeHead(parsed.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: parsed.error }));
          return;
        }
        body = parsed.value;
      }

      const tokenHeader = req.headers[CSRF_HEADER];
      const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
      const outcome = await controller.dispatch({
        method,
        pathWithQuery: subPath || '/',
        body,
        token,
      });

      res.writeHead(outcome.status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify(outcome.body));
    },
  };
}

export function createConnectionFetchHandler(controller: SettingsApiController): (request: Request) => Promise<Response> {
  return async (request: Request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${SETTINGS_API_PREFIX}/`)) {
      return Response.json({ error: '设置地址不存在。' }, { status: 404 });
    }
    const local = ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    const desktop = ['dsh-app:', 'dsh:'].includes(url.protocol) && url.hostname === 'app';
    const origin = request.headers.get('origin') ?? undefined;
    if ((!local && !desktop) || !isAllowedOrigin(origin, url.host)) {
      return Response.json({ error: '拒绝跨来源访问设置接口。' }, { status: 403 });
    }

    const method = request.method === 'POST' ? 'POST' : request.method === 'GET' ? 'GET' : null;
    if (!method) {
      return Response.json({ error: '不支持的 HTTP 方法。' }, { status: 405 });
    }

    let body: Record<string, unknown> | undefined;
    if (method === 'POST') {
      const text = await request.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
        return Response.json({ error: '请求体过大。' }, { status: 413 });
      }
      if (text.trim()) {
        try {
          const parsed = JSON.parse(text);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return Response.json({ error: '请求体必须是 JSON 对象。' }, { status: 400 });
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return Response.json({ error: '无法解析 JSON 请求体。' }, { status: 400 });
        }
      } else {
        body = {};
      }
    }

    const outcome = await controller.dispatch({
      method,
      pathWithQuery: url.pathname.slice(SETTINGS_API_PREFIX.length) + url.search,
      body,
      token: request.headers.get(CSRF_HEADER),
      signal: request.signal,
    });
    return Response.json(outcome.body, {
      status: outcome.status,
      headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    });
  };
}

export function createRpcWebRoute(connection: DshConnectionService, controller: SettingsApiController): DshWebRoute {
  return {
    kind: 'prefix',
    path: SETTINGS_RPC_CHANNEL,
    async handler(req: IncomingMessage, res: ServerResponse) {
      const admission =
        typeof connection.admit === 'function'
          ? connection.admit(req)
          : { rejection: connection.requestRejection?.(req) };
      if (admission.rejection !== undefined) {
        res.writeHead(admission.rejection);
        res.end('unauthorized');
        return;
      }
      if (admission.peer?.principal && admission.peer.principal.kind !== 'owner') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '只允许宿主所有者访问设置。' }));
        return;
      }
      if (req.method !== 'POST' || (req.url || '').split('?')[0] !== `${SETTINGS_RPC_CHANNEL}/request`) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const parsed = await readNodeRequestJson(req);
      if (!parsed.ok) {
        res.writeHead(parsed.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: parsed.error }));
        return;
      }
      const msg = parsed.value;
      const payload = (msg.payload ?? {}) as { path?: string; input?: Record<string, unknown>; token?: string };
      if (msg.type !== 'client-request' || msg.method !== 'request' || typeof msg.rpcId !== 'string') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 RPC 请求。' }));
        return;
      }
      const outcome = await controller.dispatch({
        method: payload.input !== undefined ? 'POST' : 'GET',
        pathWithQuery: String(payload.path || '/state'),
        body: payload.input,
        token: payload.token,
      });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify({ type: 'server-response', rpcId: msg.rpcId, result: { ok: true, value: outcome } }));
    },
  };
}

export function bindSettingsTransport(
  ctx: DshCordisContext,
  controller: SettingsApiController,
): {
  status: () => { webServer: boolean; connectionFetch: boolean; connectionRpc: boolean };
  dispose: () => Promise<void>;
  ready: () => Promise<void>;
} {
  const fibers: DshCordisFiber[] = [];
  const state = { webServer: false, connectionFetch: false, connectionRpc: false };

  if (typeof ctx.inject === 'function') {
    fibers.push(
      ctx.inject(['webServer'], (owner) => {
        if (!owner.webServer?.register) return;
        state.webServer = true;
        owner.effect?.(() => owner.webServer!.register(createWebServerRoute(controller)));
      }),
    );

    fibers.push(
      ctx.inject(['connection'], (owner) => {
        const fetchReg = owner.connection?.fetch?.register;
        if (typeof fetchReg !== 'function') return;
        state.connectionFetch = true;
        const handler = createConnectionFetchHandler(controller);
        const disposers: Array<(() => void) | void> = [];
        for (const p of GET_ROUTES) {
          disposers.push(fetchReg({ path: SETTINGS_API_PREFIX + p, methods: ['GET'], requestBody: 'buffered', fetch: handler }));
        }
        for (const p of POST_ROUTES) {
          disposers.push(fetchReg({ path: SETTINGS_API_PREFIX + p, methods: ['POST'], requestBody: 'buffered', fetch: handler }));
        }
        owner.effect?.(() => () => {
          for (const d of disposers) d?.();
        });
      }),
    );

    fibers.push(
      ctx.inject(['connection', 'webServer'], (owner) => {
        if (!owner.connection || !owner.webServer?.register) return;
        state.connectionRpc = true;
        owner.effect?.(() => owner.webServer!.register(createRpcWebRoute(owner.connection!, controller)));
      }),
    );
  }

  return {
    status: () => ({ ...state }),
    async ready() {
      const has = (service: string): boolean => {
        try {
          return Boolean(ctx.get?.(service));
        } catch {
          return false;
        }
      };
      if (has('webServer')) await fibers[0]?.await?.();
      if (has('connection')) await fibers[1]?.await?.();
      if (has('connection') && has('webServer')) await fibers[2]?.await?.();
    },
    async dispose() {
      await Promise.all(fibers.map((f) => f.dispose()));
    },
  };
}
