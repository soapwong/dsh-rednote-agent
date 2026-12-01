import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  DshCommandDefinition,
  DshCordisContext,
  DshLlmService,
  DshToolDefinition,
  DshWebRoute,
  GateStatus,
  RedNoteCard,
  RedNoteDetail,
} from '../src/types.js';
import type { RedNoteBrowserAdapter } from '../src/browser/rednote-session.js';
import { apply, name as pluginName } from '../src/index.js';
import { CSRF_HEADER, SETTINGS_API_PREFIX } from '../src/plugin/settings-transport.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Minimal 1x1 valid JPEG base64 stub for attachment projection tests
const TINY_JPEG_B64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

function createMockBrowser(options: { gate?: GateStatus } = {}): RedNoteBrowserAdapter & {
  setGate: (gate: GateStatus) => void;
  fillCalls: string[];
} {
  let gate: GateStatus = options.gate ?? { loginRequired: false, verificationRequired: false };
  let open = false;
  let currentNote: RedNoteDetail | null = null;
  const fillCalls: string[] = [];

  const mockCards: RedNoteCard[] = [
    {
      index: 0,
      noteId: '665a11112222333344445555',
      title: 'DeepSeek Harness 插件开发心得',
      author: '效率极客',
      likesText: '320',
      likesCount: 320,
      type: 'image',
      url: 'https://www.xiaohongshu.com/explore/665a11112222333344445555',
      source: 'search:DeepSeek',
    },
    {
      index: 1,
      noteId: '665a99998888777766665555',
      title: '广告推广：免费领课',
      author: '营销号',
      likesText: '999',
      likesCount: 999,
      type: 'image',
      url: 'https://www.xiaohongshu.com/explore/665a99998888777766665555',
      source: 'search:DeepSeek',
    },
  ];

  const makeDetail = (card: RedNoteCard): RedNoteDetail => ({
    noteId: card.noteId,
    url: card.url,
    title: card.title,
    description: '详细拆解了 Cordis 插件生命周期、工具注册与多模态图像附件处理方案，附目录结构图。',
    author: card.author,
    type: card.type,
    tags: ['DeepSeek', 'AI工程'],
    likesText: card.likesText,
    likesCount: card.likesCount,
    collectsText: '180',
    commentsText: '24',
    publishTimeText: '2026-12-01 10:00',
    imageUrls: ['https://example.com/1.jpg', 'https://example.com/2.jpg'],
    comments: [
      {
        commentId: 'c-101',
        author: '前端小李',
        content: '想看下 React 设置页是如何通过 connection.fetch 鉴权的！',
        likesText: '42',
        timeText: '1小时前',
      },
    ],
    observedAt: new Date().toISOString(),
    sourceChannel: card.source,
  });

  return {
    fillCalls,
    setGate(nextGate: GateStatus) {
      gate = nextGate;
    },
    isOpen: () => open,
    getCurrentNote: () => (currentNote ? structuredClone(currentNote) : null),
    async openBrowser() {
      open = true;
      return { opened: true, url: 'https://www.xiaohongshu.com/explore', gate, message: '已打开测试浏览器。' };
    },
    async getStatus() {
      return {
        browserOpen: open,
        url: open ? 'https://www.xiaohongshu.com/explore' : '',
        title: open ? '小红书' : '',
        gate,
        cachedCardsCount: mockCards.length,
        currentNote: currentNote
          ? {
              noteId: currentNote.noteId,
              title: currentNote.title,
              author: currentNote.author,
              type: currentNote.type,
              url: currentNote.url,
            }
          : null,
      };
    },
    async browseFeed({ channel = '推荐' } = {}) {
      open = true;
      return { channel, url: 'https://www.xiaohongshu.com/explore', gate, cards: gate.loginRequired ? [] : mockCards };
    },
    async searchNotes({ keyword }) {
      open = true;
      return { keyword, url: `https://www.xiaohongshu.com/search_result?keyword=${keyword}`, gate, cards: gate.loginRequired ? [] : mockCards };
    },
    async openNote({ index, url }) {
      open = true;
      if (gate.loginRequired || gate.verificationRequired) return { gate, note: null };
      const card =
        index !== undefined
          ? mockCards[index]
          : mockCards.find((c) => c.url === url) ?? mockCards[0];
      if (!card) return { gate, note: null };
      currentNote = makeDetail(card);
      return { gate, note: structuredClone(currentNote) };
    },
    async observeCurrentNote() {
      return {
        gate,
        note: currentNote ? structuredClone(currentNote) : null,
        frames:
          gate.loginRequired || gate.verificationRequired
            ? []
            : [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: '图文第1张', index: 1 }],
        observationSummary: '已采样 1 张图文画面。',
      };
    },
    async readComments() {
      return { gate, noteId: currentNote?.noteId ?? null, comments: currentNote?.comments ?? [] };
    },
    async browseCreator({ creatorUrl }) {
      return {
        gate,
        profile: {
          userId: '665a00001111222233334444',
          name: '效率极客',
          url: creatorUrl,
          bio: '专注 AI Agent 工具开发',
          followersText: '1.2万',
          likesAndCollectsText: '5.6万',
          notes: mockCards,
          observedAt: new Date().toISOString(),
        },
      };
    },
    async captureScreenshot() {
      return {
        url: 'https://www.xiaohongshu.com/explore',
        gate,
        frames: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: '截图', index: 1 }],
      };
    },
    async assistFillComment({ text }) {
      fillCalls.push(text);
      return {
        filled: true,
        submitted: false as const,
        gate,
        message: '已填入评论框（未发送）。',
      };
    },
    async close() {
      open = false;
    },
  };
}

describe('DSH RedNote Plugin E2E Integration', () => {
  it('registers 19 tools, /rednote-open command, settings transport, patrol pipeline, and frame privacy gates', async () => {
    const tmp = makeTempDir('rednote-e2e-');
    const mockBrowser = createMockBrowser();
    const registeredTools = new Map<string, DshToolDefinition>();
    const registeredCommands = new Map<string, DshCommandDefinition>();
    const webRoutes: DshWebRoute[] = [];
    const fetchHandlers = new Map<string, (req: Request) => Promise<Response>>();
    const effectCleanups: Array<() => void | Promise<void>> = [];
    let savedImageCount = 0;

    const mockLlm: DshLlmService = {
      listProviders: () => [
        { id: 'deepseek', name: 'DeepSeek' },
        { id: 'workbuddy', displayName: 'WorkBuddy' },
      ],
      listModels: (provider) => {
        // Real DSH host requires provider argument; throwing without it guards against regression
        if (!provider) throw new Error('provider argument is required by DSH llm.listModels(provider)');
        if (provider === 'deepseek') {
          return [{ id: 'deepseek-vl', name: 'DeepSeek Vision', provider: 'deepseek', inputModalities: ['text', 'image'] }];
        }
        if (provider === 'workbuddy') {
          return [{ id: 'wb-vision', displayName: 'WorkBuddy Vision', inputModalities: ['text', 'image'] }];
        }
        return [];
      },
      async resolveModelInfo() {
        return { id: 'deepseek-vl', provider: 'deepseek', inputModalities: ['text', 'image'] };
      },
      async *stream({ system }) {
        if (system?.includes('草稿撰写助手')) {
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              candidates: [
                { angle: '工程交流', text: '这篇关于 Cordis 生命周期的整理很扎实，特别是多通道鉴权部分非常清晰！' },
              ],
            }),
          };
        } else {
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              summary: '深度拆解 DeepSeek Harness 插件生命周期与多模态图像传输。',
              keyTakeaways: ['使用 Cordis 插件架构', '严格校验 CSRF 与登录门禁'],
              visualHighlights: ['首图展示完整目录架构图'],
              commentInsights: ['读者关注设置页鉴权实现'],
              personalReflection: '适合作为社区插件模板参考。',
              shouldArchive: true,
              relevanceScore: 92,
              suggestedTags: ['Cordis', '插件架构'],
            }),
          };
        }
        yield { type: 'usage', usage: { inputTokens: 210, outputTokens: 90, totalTokens: 300 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };

    const services: Record<string, unknown> = {
      llm: mockLlm,
      attachments: {
        async saveImages(images: Array<{ data: Buffer; mediaType: string }>) {
          savedImageCount += images.length;
          return images.map((_, i) => ({ attachmentId: `att-${savedImageCount}-${i}` }));
        },
      },
      commands: {
        register(cmd: DshCommandDefinition) {
          registeredCommands.set(cmd.name, cmd);
          return () => registeredCommands.delete(cmd.name);
        },
      },
      webServer: {
        register(route: DshWebRoute) {
          webRoutes.push(route);
          return () => {};
        },
      },
      connection: {
        fetch: {
          register(spec: { path: string; methods: string[]; fetch: (req: Request) => Promise<Response> }) {
            fetchHandlers.set(spec.path, spec.fetch);
            return () => fetchHandlers.delete(spec.path);
          },
        },
      },
    };

    const ctx: DshCordisContext = {
      tools: {
        register(tool) {
          registeredTools.set(tool.name, tool);
          return () => registeredTools.delete(tool.name);
        },
      },
      get: (service) => services[service],
      inject(deps, cb) {
        const sub: DshCordisContext = {
          ...ctx,
          commands: services.commands as DshCordisContext['commands'],
          webServer: services.webServer as DshCordisContext['webServer'],
          connection: services.connection as DshCordisContext['connection'],
          effect(fn) {
            const c = fn();
            if (c) effectCleanups.push(c);
          },
        };
        if (deps.every((d) => Boolean(services[d]))) cb(sub);
        return { dispose: () => {}, await: async () => {} };
      },
      effect(fn) {
        const c = fn();
        if (c) effectCleanups.push(c);
      },
    };

    try {
      assert.equal(pluginName, 'rednote-agent');
      await apply(ctx, {
        dataDir: tmp,
        browserFactory: () => mockBrowser,
        enableScheduler: false,
      });

      // Verify all 19 tools & /rednote-open command registered
      assert.equal(registeredTools.size, 19);
      assert.ok(registeredCommands.has('rednote-open'));
      assert.ok(fetchHandlers.has(`${SETTINGS_API_PREFIX}/state`));

      // Test /rednote-open command
      const openCmd = registeredCommands.get('rednote-open')!;
      const cmdRes = await openCmd.handler({ rawInput: '', attachments: [] });
      assert.equal(cmdRes.kind, 'success');

      // Test settings API CSRF enforcement via connection.fetch
      const stateFetch = fetchHandlers.get(`${SETTINGS_API_PREFIX}/state`)!;
      const stateRes = await stateFetch(new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/state`, { method: 'GET' }));
      assert.equal(stateRes.status, 200);
      const stateJson = (await stateRes.json()) as {
        token: string;
        modelCatalog: {
          providers: Array<{ id: string; name: string }>;
          models: Array<{ id: string; name: string; provider: string; supportsImages: boolean }>;
        };
      };
      assert.ok(stateJson.token.length >= 24);
      assert.equal(stateJson.modelCatalog.providers.length, 2);
      assert.equal(stateJson.modelCatalog.providers[1]?.name, 'WorkBuddy');
      assert.ok(
        stateJson.modelCatalog.models.some((m) => m.provider === 'workbuddy' && m.id === 'wb-vision' && m.supportsImages),
      );

      const updateFetch = fetchHandlers.get(`${SETTINGS_API_PREFIX}/settings/update`)!;
      // Missing CSRF token must be rejected with 403
      const unauthRes = await updateFetch(
        new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/settings/update`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ switches: { autoPatrol: true } }),
        }),
      );
      assert.equal(unauthRes.status, 403);

      // Valid CSRF updates switches, custom scope, and model route
      const authRes = await updateFetch(
        new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/settings/update`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [CSRF_HEADER]: stateJson.token },
          body: JSON.stringify({
            switches: { autoPatrol: true, structuredNotes: true, draftStudio: true, draftComment: true, draftShare: true },
            scope: {
              sources: ['search'],
              keywords: ['DeepSeek'],
              excludeKeywords: ['广告'],
              autoArchiveNotes: true,
              autoGenerateDrafts: true,
            },
            model: { provider: 'deepseek', model: 'deepseek-vl' },
          }),
        }),
      );
      assert.equal(authRes.status, 200);

      // Run scoped patrol via tool: excludes "广告" card, analyzes the valid card, archives Markdown, creates 2 drafts, updates report
      const patrolRunTool = registeredTools.get('rednote_patrol_run')!;
      const patrolOut = (await patrolRunTool.execute(
        { maxNotes: 5, ignoreWindow: true },
        { agent: { options: { provider: 'deepseek', model: 'deepseek-vl' } } },
      )) as { result: { run: { status: string; observedCount: number; archivedCount: number; draftsCreated: number; skippedCount: number } } };

      assert.equal(patrolOut.result.run.status, 'completed');
      assert.equal(patrolOut.result.run.observedCount, 1);
      assert.equal(patrolOut.result.run.skippedCount, 1); // "广告" card filtered out
      assert.equal(patrolOut.result.run.archivedCount, 1);
      assert.equal(patrolOut.result.run.draftsCreated, 2); // comment + share draft

      // Verify drafts exist and assistFillComment is blocked while switch is OFF
      const draftListTool = registeredTools.get('rednote_draft_list')!;
      const draftListOut = (await draftListTool.execute({ kind: 'comment' })) as {
        result: { drafts: Array<{ id: string; selectedText: string }> };
      };
      assert.equal(draftListOut.result.drafts.length, 1);
      const commentDraftId = draftListOut.result.drafts[0]!.id;

      const draftUpdateTool = registeredTools.get('rednote_draft_update')!;
      await assert.rejects(
        () => draftUpdateTool.execute({ draftId: commentDraftId, fillIntoComposer: true }),
        /人工确认辅助填入评论框/,
      );

      // Enable assistFillComment switch -> fills box WITHOUT submitting
      await updateFetch(
        new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/settings/update`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [CSRF_HEADER]: stateJson.token },
          body: JSON.stringify({ switches: { assistFillComment: true } }),
        }),
      );
      const fillOut = (await draftUpdateTool.execute({
        draftId: commentDraftId,
        fillIntoComposer: true,
      })) as { result: { assistFill: { filled: boolean; submitted: boolean } } };
      assert.equal(fillOut.result.assistFill.filled, true);
      assert.equal(fillOut.result.assistFill.submitted, false);
      assert.equal(mockBrowser.fillCalls.length, 1);

      // Verify login-gate suppresses screenshot frames from ever reaching attachments.saveImages
      const imagesBeforeGate = savedImageCount;
      mockBrowser.setGate({ loginRequired: true, verificationRequired: false, message: '请扫码登录' });
      const screenshotTool = registeredTools.get('rednote_screenshot')!;
      const gatedOut = (await screenshotTool.execute(
        {},
        { agent: { options: { provider: 'deepseek', model: 'deepseek-vl' } } },
      )) as { images: unknown[]; imageStatus: string };
      assert.equal(gatedOut.images.length, 0);
      assert.equal(savedImageCount, imagesBeforeGate);
      assert.ok(gatedOut.imageStatus.includes('登录或安全验证'));

      // Run diagnostics tool
      const diagTool = registeredTools.get('rednote_diagnostics')!;
      const diagOut = (await diagTool.execute({})) as { result: { report: { checks: unknown[] } } };
      assert.ok(diagOut.result.report.checks.length >= 6);
    } finally {
      for (const cleanup of effectCleanups.reverse()) {
        await cleanup();
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
