import type {
  CapturedFrame,
  DraftKind,
  DraftStatus,
  DshAttachmentsService,
  DshCordisContext,
  DshLlmService,
  DshToolDefinition,
  DshToolExecContext,
  GateStatus,
} from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { isWithinScheduleWindows, type UsageLedger } from '../config/usage-ledger.js';
import { shanghaiDateString } from '../config/paths.js';
import type { RedNoteBrowserAdapter } from '../browser/rednote-session.js';
import type { NotesStore } from '../services/notes-store.js';
import type { DraftStore } from '../services/draft-store.js';
import type { ReportService } from '../services/report-service.js';
import type { PatrolEngine } from '../services/patrol-engine.js';
import type { DiagnosticsService } from '../services/diagnostics-service.js';

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const VALID_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

interface FieldSpec {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  description?: string;
  enum?: string[];
  items?: { type: string };
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, FieldSpec>;
    required?: string[];
    additionalProperties: false;
  };
}

const emptyParams = (): ToolSpec['parameters'] => ({
  type: 'object',
  properties: {},
  additionalProperties: false,
});

export const REDNOTE_TOOL_SPECS: ToolSpec[] = [
  {
    name: 'rednote_open',
    description: '打开小红书（RedNote）专用持久化浏览器窗口，进入发现页。如出现登录或安全验证，交给用户手动完成。',
    parameters: emptyParams(),
  },
  {
    name: 'rednote_status',
    description: '读取小红书浏览器当前页面、登录/验证门禁状态、各功能开关、自定义观察范围、今日配额与巡检状态。',
    parameters: emptyParams(),
  },
  {
    name: 'rednote_browse_feed',
    description: '浏览小红书发现流或指定分类频道（如 推荐、科技数码、穿搭、美食、家居、旅行、职场、影视），返回结构化笔记卡片列表。',
    parameters: {
      type: 'object',
      properties: {
        channel: { type: 'string', maxLength: 40, description: '分类频道名称，默认「推荐」。' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: '返回卡片上限，默认 15，范围 1–30。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_search',
    description: '在小红书按关键词搜索笔记，返回可见笔记卡片列表（含标题、作者、类型、点赞与链接）。',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', minLength: 1, maxLength: 120, description: '搜索关键词，不能为空。' },
        sort: { type: 'string', enum: ['general', 'popular', 'latest'], description: '排序方式：general(综合)、popular(最热)、latest(最新)。' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: '返回卡片上限，默认 15。' },
      },
      required: ['keyword'],
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_open_note',
    description: '按上次列表索引（index）或小红书公开笔记 URL 打开笔记详情，读取正文、标签、互动数据与可选热门评论。',
    parameters: {
      type: 'object',
      properties: {
        index: { type: 'integer', minimum: 0, maximum: 100, description: '最近一次 browse/search/creator 返回的卡片索引。' },
        url: { type: 'string', maxLength: 600, description: '小红书笔记链接（https://www.xiaohongshu.com/explore/...）。' },
        readComments: { type: 'boolean', description: '是否同时读取可见评论，默认按配置决定。' },
        maxComments: { type: 'integer', minimum: 1, maximum: 50, description: '最多读取评论条数，默认 15。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_observe_note',
    description: '多模态视觉观察当前打开的小红书笔记：图文笔记采集多张轮播图，视频笔记按秒抽帧，仅向支持图像输入的 DSH 模型提供安全画面。',
    parameters: {
      type: 'object',
      properties: {
        maxFrames: { type: 'integer', minimum: 1, maximum: 6, description: '最多采样图片/帧数，默认 4，范围 1–6。' },
        seconds: { type: 'number', minimum: 1, maximum: 10, description: '视频观察秒数，默认 4，范围 1–10。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_read_comments',
    description: '滚动并读取当前打开小红书笔记的评论区观点与点赞信息。',
    parameters: {
      type: 'object',
      properties: {
        maxCount: { type: 'integer', minimum: 1, maximum: 50, description: '最多读取评论条数，默认 20。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_browse_creator',
    description: '打开并观察指定小红书博主主页的简介、粉丝数据及近期发布笔记列表。',
    parameters: {
      type: 'object',
      properties: {
        creatorUrl: { type: 'string', minLength: 1, maxLength: 300, description: '博主主页链接或 24 位用户 ID。' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: '读取近期笔记上限，默认 12。' },
      },
      required: ['creatorUrl'],
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_screenshot',
    description: '获取当前小红书浏览器页面的可见画面（遇到登录或安全验证画面会自动拦截不送入模型）。',
    parameters: emptyParams(),
  },
  {
    name: 'rednote_save_note',
    description: '将当前观察到的小红书笔记整理为结构化 Markdown 沉淀到本地知识库（受「结构化笔记沉淀」开关控制）。',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', minLength: 1, maxLength: 1200, description: '核心摘要。' },
        keyTakeaways: { type: 'array', items: { type: 'string' }, description: '关键要点列表。' },
        visualHighlights: { type: 'array', items: { type: 'string' }, description: '视觉画面拆解要点（仅记录真实观察到的内容）。' },
        commentInsights: { type: 'array', items: { type: 'string' }, description: '评论区高频观点或补充建议。' },
        personalReflection: { type: 'string', maxLength: 1200, description: '个人延伸思考或行动启发。' },
        extraTags: { type: 'array', items: { type: 'string' }, description: '额外自定义标签。' },
      },
      required: ['summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_list_notes',
    description: '检索或列出本地已沉淀的小红书结构化 Markdown 笔记索引。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 120, description: '可选检索关键词（匹配标题、作者、标签与要点）。' },
        date: { type: 'string', maxLength: 10, description: '可选按日期过滤（YYYY-MM-DD）。' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数上限，默认 20。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_draft_create',
    description: '基于当前观察到的小红书笔记生成评论草稿、评论回复草稿或分享文案草稿并存入草稿工坊（受对应功能开关控制，绝不自动公开发送）。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['comment', 'reply', 'share'], description: '草稿类型：comment(评论)、reply(回复评论)、share(分享文案)。' },
        targetCommentIndex: { type: 'integer', minimum: 0, maximum: 50, description: '当 kind=reply 时，可选当前笔记评论列表中的索引。' },
        targetCommentText: { type: 'string', maxLength: 400, description: '当 kind=reply 时，可直接传入目标评论正文片段。' },
        shareAudience: { type: 'string', maxLength: 100, description: '当 kind=share 时，指定分享对象/场景（如 团队群/朋友/个人备忘）。' },
        instruction: { type: 'string', maxLength: 400, description: '补充写作要求或角度偏好。' },
        draftText: { type: 'string', maxLength: 600, description: '如果主模型已拟好草稿正文，可直接传入存入草稿箱。' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_draft_list',
    description: '查看草稿工坊中已生成的评论、回复和分享文案草稿。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['comment', 'reply', 'share'], description: '按类型过滤。' },
        status: { type: 'string', enum: ['pending', 'copied', 'applied', 'dismissed'], description: '按状态过滤。' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数上限，默认 20。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_draft_update',
    description: '修改草稿正文或状态；若开启「人工确认辅助填入评论框」且显式传 fillIntoComposer=true，可将草稿填入当前笔记评论输入框（绝不自动发送）。',
    parameters: {
      type: 'object',
      properties: {
        draftId: { type: 'string', minLength: 1, maxLength: 80, description: '草稿 ID。' },
        selectedText: { type: 'string', maxLength: 600, description: '更新后的选定草稿正文。' },
        status: { type: 'string', enum: ['pending', 'copied', 'applied', 'dismissed'], description: '更新后的状态。' },
        fillIntoComposer: { type: 'boolean', description: '仅在用户明确要求且已开启「辅助填入评论框」开关时设为 true；只填入不发布。' },
      },
      required: ['draftId'],
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_patrol_status',
    description: '读取自动巡检开关、自定义观察范围、允许时段、今日配额与最近一轮巡检结果。',
    parameters: emptyParams(),
  },
  {
    name: 'rednote_patrol_run',
    description: '按当前自定义观察范围与配额立即执行一轮小红书内容观察巡检，按开关决定是否自动沉淀结构化笔记、生成草稿及更新观察日报。',
    parameters: {
      type: 'object',
      properties: {
        maxNotes: { type: 'integer', minimum: 1, maximum: 30, description: '本轮最多观察笔记篇数（默认采用设置中的单轮上限）。' },
        ignoreWindow: { type: 'boolean', description: '手动触发时是否忽略允许时段检查，默认 false。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_patrol_stop',
    description: '立即停止正在运行的小红书自动观察巡检任务。',
    parameters: emptyParams(),
  },
  {
    name: 'rednote_report_generate',
    description: '按本机留存的真实观察证据生成或刷新指定日期（默认今日北京时间）的小红书 Markdown 观察日报，不额外调用模型。',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', maxLength: 10, description: '日报日期 YYYY-MM-DD，默认今日。' },
        force: { type: 'boolean', description: '若日报曾被手工修改，是否强制覆盖重建，默认 false。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'rednote_diagnostics',
    description: '运行只读本机一键自检（数据目录、Edge/Chrome 浏览器、登录门禁、DSH 模型多模态能力、设置通信通道及巡检配额）。',
    parameters: emptyParams(),
  },
];

export const NATIVE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tool: { type: 'string' },
    result: { type: 'object', additionalProperties: true },
    images: { type: 'array', items: { type: 'object', additionalProperties: true } },
    imageStatus: { type: 'string' },
  },
  required: ['tool', 'result', 'images', 'imageStatus'],
};

function sanitizeSchemaForDsh(schema: ToolSpec['parameters']): Record<string, unknown> {
  return {
    type: schema.type,
    additionalProperties: schema.additionalProperties,
    ...(schema.required ? { required: schema.required } : {}),
    properties: Object.fromEntries(
      Object.entries(schema.properties).map(([key, spec]) => {
        const clean: Record<string, unknown> = { type: spec.type };
        if (spec.description) clean.description = spec.description;
        if (spec.enum) clean.enum = spec.enum;
        if (spec.items) clean.items = spec.items;
        return [key, clean];
      }),
    ),
  };
}

export function validateToolArgs(spec: ToolSpec, args: unknown): Record<string, unknown> {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('工具参数必须是 JSON 对象。');
  }
  const obj = args as Record<string, unknown>;
  for (const reqKey of spec.parameters.required ?? []) {
    if (!Object.hasOwn(obj, reqKey) || obj[reqKey] === undefined) {
      throw new TypeError(`缺少必填参数：${reqKey}`);
    }
  }
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    const field = spec.parameters.properties[key];
    if (!field) throw new TypeError(`不支持的参数：${key}`);

    if (field.type === 'integer') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        throw new TypeError(`参数 ${key} 必须是整数。`);
      }
    } else if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new TypeError(`参数 ${key} 必须是有效数字。`);
      }
    } else if (field.type === 'array') {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new TypeError(`参数 ${key} 必须是字符串数组。`);
      }
    } else if (typeof value !== field.type) {
      throw new TypeError(`参数 ${key} 类型错误，期望 ${field.type}。`);
    }

    if (typeof value === 'string') {
      if (field.minLength !== undefined && value.trim().length < field.minLength) {
        throw new RangeError(`参数 ${key} 不能为空。`);
      }
      if (field.maxLength !== undefined && [...value].length > field.maxLength) {
        throw new RangeError(`参数 ${key} 超过最大长度 ${field.maxLength}。`);
      }
      if (field.enum && !field.enum.includes(value)) {
        throw new TypeError(`参数 ${key} 必须是 ${field.enum.join(' / ')} 之一。`);
      }
    }
    if (typeof value === 'number') {
      if (field.minimum !== undefined && value < field.minimum) {
        throw new RangeError(`参数 ${key} 不能小于 ${field.minimum}。`);
      }
      if (field.maximum !== undefined && value > field.maximum) {
        throw new RangeError(`参数 ${key} 不能大于 ${field.maximum}。`);
      }
    }
  }
  if (spec.name === 'rednote_open_note' && obj.index === undefined && !obj.url) {
    throw new TypeError('打开笔记必须提供 index 或 url。');
  }
  if (typeof obj.date === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(obj.date)) {
    throw new TypeError('日期格式须为 YYYY-MM-DD。');
  }
  return obj;
}

function getOptionalService<T>(ctx: DshCordisContext, name: string): T | undefined {
  try {
    return (ctx.get?.(name) ?? (ctx as unknown as Record<string, unknown>)[name]) as T | undefined;
  } catch {
    return undefined;
  }
}

async function projectSafeFrames(
  ctx: DshCordisContext,
  exec: DshToolExecContext | undefined,
  gate: GateStatus | undefined,
  frames: CapturedFrame[],
): Promise<{ images: Array<Record<string, unknown>>; imageStatus: string }> {
  if (gate?.loginRequired || gate?.verificationRequired || frames.some((f) => f.sensitive)) {
    return {
      images: [],
      imageStatus: '检测到登录或安全验证界面，为保护隐私未将画面送入模型，请在专用浏览器手动处理。',
    };
  }
  if (frames.length === 0) {
    return { images: [], imageStatus: '本次操作未附带画面帧。' };
  }

  try {
    const decoded = frames.map((frame) => {
      if (!IMAGE_MIMES.has(frame.mimeType) || !frame.data || !VALID_BASE64.test(frame.data)) {
        throw new Error('画面编码或格式无效。');
      }
      return { data: Buffer.from(frame.data, 'base64'), mediaType: frame.mimeType };
    });

    const attachments = getOptionalService<DshAttachmentsService>(ctx, 'attachments');
    const llm = getOptionalService<DshLlmService>(ctx, 'llm');
    if (typeof attachments?.saveImages !== 'function') {
      throw new Error('当前 DSH 宿主未挂载图片附件存储。');
    }

    const headerCfg = exec?.agent?.session?.requestHeader?.()?.config;
    const provider = headerCfg?.provider ?? exec?.agent?.options?.provider;
    const model = headerCfg?.model ?? exec?.agent?.options?.model;
    if (provider && model && typeof llm?.resolveModelInfo === 'function') {
      const info = await llm.resolveModelInfo(provider, model, exec?.signal);
      if (info && !info.inputModalities?.includes('image')) {
        throw new Error(`当前会话模型 ${model} 未声明支持图像输入。`);
      }
    }

    exec?.signal?.throwIfAborted();
    const saved = await attachments.saveImages(decoded);
    if (!Array.isArray(saved) || saved.length !== decoded.length) {
      throw new Error('DSH 附件服务返回的图像引用不完整。');
    }
    return {
      images: saved as Array<Record<string, unknown>>,
      imageStatus: `已向模型提供 ${saved.length} 张小红书真实采样画面。`,
    };
  } catch (error) {
    if (exec?.signal?.aborted) throw error;
    return {
      images: [],
      imageStatus: `画面未送入模型（${error instanceof Error ? error.message : String(error)}）；仍可基于文字、标签和评论继续分析。`,
    };
  }
}

function renderNativeOutput(_args: Record<string, unknown>, value: unknown): Array<Record<string, unknown>> {
  const payload = value as {
    tool: string;
    result: Record<string, unknown>;
    images: Array<Record<string, unknown>>;
    imageStatus: string;
  };
  const blocks: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: JSON.stringify(
        {
          tool: payload.tool,
          ...payload.result,
          imageStatus: payload.imageStatus,
        },
        null,
        2,
      ),
    },
  ];
  for (const attachment of payload.images) {
    blocks.push({ type: 'image', attachment });
  }
  return blocks;
}

export interface ToolRegistryDeps {
  ctx: DshCordisContext;
  settingsStore: SettingsStore;
  ledger: UsageLedger;
  getBrowser: () => RedNoteBrowserAdapter;
  notesStore: NotesStore;
  draftStore: DraftStore;
  reportService: ReportService;
  patrolEngine: PatrolEngine;
  diagnosticsService: DiagnosticsService;
}

export function createRedNoteToolDefinitions(deps: ToolRegistryDeps): DshToolDefinition[] {
  return REDNOTE_TOOL_SPECS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: sanitizeSchemaForDsh(spec.parameters),
    timeoutMs: 90_000,
    output: {
      schema: NATIVE_OUTPUT_SCHEMA,
      render: renderNativeOutput,
    },
    async execute(rawArgs: Record<string, unknown>, exec?: DshToolExecContext) {
      const args = validateToolArgs(spec, rawArgs);
      exec?.signal?.throwIfAborted();
      const signal = exec?.signal;

      let result: Record<string, unknown> = {};
      let frames: CapturedFrame[] = [];
      let gate: GateStatus | undefined;

      switch (spec.name) {
        case 'rednote_open': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().openBrowser(signal);
          gate = res.gate;
          result = res;
          break;
        }
        case 'rednote_status': {
          const settings = deps.settingsStore.get();
          const browserStatus = await deps.getBrowser().getStatus(signal);
          const scheduleWin = isWithinScheduleWindows(settings.schedule);
          const quota = deps.ledger.checkQuota(settings.schedule);
          gate = browserStatus.gate;
          result = {
            browser: browserStatus,
            switches: settings.switches,
            scope: settings.scope,
            scheduleWindow: scheduleWin,
            quota,
            patrol: deps.patrolEngine.state(),
          };
          break;
        }
        case 'rednote_browse_feed': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().browseFeed({
            channel: args.channel as string | undefined,
            limit: args.limit as number | undefined,
            signal,
          });
          gate = res.gate;
          result = res;
          break;
        }
        case 'rednote_search': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().searchNotes({
            keyword: String(args.keyword),
            sort: args.sort as 'general' | 'popular' | 'latest' | undefined,
            limit: args.limit as number | undefined,
            signal,
          });
          gate = res.gate;
          result = res;
          break;
        }
        case 'rednote_open_note': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const scope = deps.settingsStore.get().scope;
          const res = await deps.getBrowser().openNote({
            index: args.index as number | undefined,
            url: args.url as string | undefined,
            readComments: (args.readComments as boolean | undefined) ?? scope.readComments,
            maxComments: (args.maxComments as number | undefined) ?? scope.maxCommentsPerNote,
            signal,
          });
          gate = res.gate;
          if (res.note) {
            deps.ledger.recordObservedNote();
            deps.notesStore.recordObservation({
              noteId: res.note.noteId,
              title: res.note.title,
              author: res.note.author,
              url: res.note.url,
              type: res.note.type,
              tags: res.note.tags,
              likesCount: res.note.likesCount,
              likesText: res.note.likesText,
              source: res.note.sourceChannel || 'manual',
              summary: res.note.description.slice(0, 180) || res.note.title,
            });
          }
          result = res;
          break;
        }
        case 'rednote_observe_note': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().observeCurrentNote({
            maxFrames: args.maxFrames as number | undefined,
            seconds: args.seconds as number | undefined,
            signal,
          });
          gate = res.gate;
          frames = res.frames;
          result = {
            gate: res.gate,
            note: res.note,
            observationSummary: res.observationSummary,
            frameCount: res.frames.length,
          };
          break;
        }
        case 'rednote_read_comments': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().readComments({
            maxCount: args.maxCount as number | undefined,
            signal,
          });
          gate = res.gate;
          result = res;
          break;
        }
        case 'rednote_browse_creator': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().browseCreator({
            creatorUrl: String(args.creatorUrl),
            limit: args.limit as number | undefined,
            signal,
          });
          gate = res.gate;
          result = res;
          break;
        }
        case 'rednote_screenshot': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().captureScreenshot(signal);
          gate = res.gate;
          frames = res.frames;
          result = { url: res.url, gate: res.gate };
          break;
        }
        case 'rednote_save_note': {
          deps.settingsStore.assertFeatureEnabled('structuredNotes', '结构化笔记沉淀');
          const current = deps.getBrowser().getCurrentNote();
          if (!current) {
            throw new Error('当前未打开任何小红书笔记，请先调用 rednote_open_note 打开目标笔记。');
          }
          const saved = deps.notesStore.saveStructuredNote({
            note: current,
            summary: String(args.summary),
            keyTakeaways: args.keyTakeaways as string[] | undefined,
            visualHighlights: args.visualHighlights as string[] | undefined,
            commentInsights: args.commentInsights as string[] | undefined,
            personalReflection: args.personalReflection as string | undefined,
            extraTags: args.extraTags as string[] | undefined,
          });
          result = { saved, message: `已沉淀结构化笔记到 ${saved.filePath}` };
          break;
        }
        case 'rednote_list_notes': {
          const notes = deps.notesStore.listStructuredNotes({
            query: args.query as string | undefined,
            date: args.date as string | undefined,
            limit: args.limit as number | undefined,
          });
          result = { count: notes.length, notes };
          break;
        }
        case 'rednote_draft_create': {
          const current = deps.getBrowser().getCurrentNote();
          if (!current) {
            throw new Error('当前未打开任何小红书笔记，请先调用 rednote_open_note 打开目标笔记再生成草稿。');
          }
          const kind = args.kind as DraftKind;
          let targetComment;
          if (kind === 'reply') {
            if (typeof args.targetCommentIndex === 'number' && current.comments[args.targetCommentIndex]) {
              targetComment = current.comments[args.targetCommentIndex];
            } else if (typeof args.targetCommentText === 'string' && args.targetCommentText.trim()) {
              targetComment = {
                commentId: 'custom',
                author: '评论用户',
                content: args.targetCommentText.trim(),
              };
            } else if (current.comments[0]) {
              targetComment = current.comments[0];
            }
          }
          const explicit =
            typeof args.draftText === 'string' && args.draftText.trim()
              ? [{ text: args.draftText.trim(), angle: '指定草稿' }]
              : undefined;
          const draft = await deps.draftStore.createDraft({
            kind,
            note: current,
            targetComment,
            shareAudience: args.shareAudience as string | undefined,
            customInstruction: args.instruction as string | undefined,
            explicitCandidates: explicit,
            signal,
          });
          result = {
            draft,
            notice: '草稿已保存到本地草稿工坊，未执行任何自动公开发送。',
          };
          break;
        }
        case 'rednote_draft_list': {
          const drafts = deps.draftStore.list({
            kind: args.kind as DraftKind | undefined,
            status: args.status as DraftStatus | undefined,
            limit: args.limit as number | undefined,
          });
          result = { count: drafts.length, drafts };
          break;
        }
        case 'rednote_draft_update': {
          const draftId = String(args.draftId);
          const updated = deps.draftStore.updateDraft(draftId, {
            selectedText: args.selectedText as string | undefined,
            status: args.status as DraftStatus | undefined,
          });
          let fillResult: Record<string, unknown> | undefined;
          if (args.fillIntoComposer === true) {
            deps.settingsStore.assertFeatureEnabled('assistFillComment', '人工确认辅助填入评论框');
            deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
            fillResult = await deps.getBrowser().assistFillComment({
              text: updated.selectedText,
              signal,
            });
          }
          result = { draft: updated, ...(fillResult ? { assistFill: fillResult } : {}) };
          break;
        }
        case 'rednote_patrol_status': {
          const settings = deps.settingsStore.get();
          result = {
            autoPatrolEnabled: settings.switches.autoPatrol,
            scope: settings.scope,
            schedule: settings.schedule,
            scheduleWindow: isWithinScheduleWindows(settings.schedule),
            quota: deps.ledger.checkQuota(settings.schedule),
            patrol: deps.patrolEngine.state(),
          };
          break;
        }
        case 'rednote_patrol_run': {
          const summary = await deps.patrolEngine.runOnce({
            trigger: 'tool',
            maxNotes: args.maxNotes as number | undefined,
            ignoreWindow: args.ignoreWindow === true,
            signal,
          });
          result = { run: summary };
          break;
        }
        case 'rednote_patrol_stop': {
          result = { patrol: deps.patrolEngine.stop('通过工具指令停止了小红书巡检。') };
          break;
        }
        case 'rednote_report_generate': {
          const generated = deps.reportService.generate({
            date: (args.date as string | undefined) || shanghaiDateString(),
            force: args.force === true,
          });
          result = generated;
          break;
        }
        case 'rednote_diagnostics': {
          const report = await deps.diagnosticsService.run(signal);
          result = { report };
          break;
        }
        default:
          throw new Error(`未知工具：${spec.name}`);
      }

      const projected = await projectSafeFrames(deps.ctx, exec, gate, frames);
      return {
        tool: spec.name,
        result: JSON.parse(JSON.stringify(result)),
        ...projected,
      };
    },
  }));
}
