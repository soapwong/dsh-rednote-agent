import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type {
  CapturedFrame,
  DraftCandidate,
  DraftItem,
  DraftKind,
  DraftStatus,
  DraftStyleSettings,
  RedNoteComment,
  RedNoteDetail,
} from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { writeFileAtomic } from '../config/paths.js';
import { extractJsonObject, type LlmBridge } from './llm-bridge.js';

interface DraftsFileSchema {
  items: DraftItem[];
}

export interface CreateDraftInput {
  kind: DraftKind;
  note: Pick<RedNoteDetail, 'noteId' | 'title' | 'author' | 'url' | 'description' | 'tags' | 'comments'>;
  targetComment?: Pick<RedNoteComment, 'commentId' | 'author' | 'content'>;
  shareAudience?: string;
  customInstruction?: string;
  explicitCandidates?: Array<{ text: string; angle?: string }>;
  frames?: CapturedFrame[];
  useModel?: boolean;
  signal?: AbortSignal;
}

const DRAFT_FEATURE_MAP: Record<DraftKind, { key: 'draftComment' | 'draftReply' | 'draftShare'; label: string }> = {
  comment: { key: 'draftComment', label: '生成评论草稿' },
  reply: { key: 'draftReply', label: '生成评论回复草稿' },
  share: { key: 'draftShare', label: '生成分享文案草稿' },
};

function sanitizeDraftText(text: string, maxLen = 600): string {
  return text.replace(/\r\n/g, '\n').trim().slice(0, maxLen);
}

function buildFallbackCandidates(input: CreateDraftInput, style: DraftStyleSettings): DraftCandidate[] {
  const title = input.note.title || '这篇笔记';
  const tagsHint = input.note.tags.slice(0, 3).map((t) => `#${t}`).join(' ');

  if (input.kind === 'comment') {
    return [
      {
        id: randomUUID().slice(0, 8),
        angle: '真诚反馈 + 细节追问',
        text: `这篇关于「${title}」的整理很实用，尤其是里面的具体做法很有参考价值。想请教一下，在实际落地时最容易踩坑的地方是哪一步？`,
      },
      {
        id: randomUUID().slice(0, 8),
        angle: '简短认同',
        text: `观点很清晰，先收藏起来慢慢对照着试一下，感谢分享！`,
      },
    ].slice(0, style.candidatesPerRequest);
  }

  if (input.kind === 'reply') {
    const snippet = input.targetComment?.content.slice(0, 40) || '你的评论';
    return [
      {
        id: randomUUID().slice(0, 8),
        angle: '补充回应',
        text: `很认同你提到的「${snippet}」，我结合笔记内容看下来也是类似感受，如果按场景拆分一下效果会更稳。`,
      },
    ];
  }

  const audience = input.shareAudience || style.defaultShareAudience;
  return [
    {
      id: randomUUID().slice(0, 8),
      angle: `面向「${audience}」的精选摘要`,
      text: `推荐一篇小红书笔记：《${title}》（作者：${input.note.author}）\n要点：${(input.note.description || '内容聚焦实操经验与案例拆解。').slice(0, 120)}${tagsHint ? `\n标签：${tagsHint}` : ''}\n原链接：${input.note.url}`,
    },
  ];
}

export class DraftStore {
  private readonly filePath: string;
  private readonly settingsStore: SettingsStore;
  private readonly llmBridge: LlmBridge;
  private items: DraftItem[];

  constructor(options: { filePath: string; settingsStore: SettingsStore; llmBridge: LlmBridge }) {
    this.filePath = options.filePath;
    this.settingsStore = options.settingsStore;
    this.llmBridge = options.llmBridge;
    this.items = this.load();
  }

  private load(): DraftItem[] {
    if (!fs.existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<DraftsFileSchema>;
      return Array.isArray(parsed.items) ? parsed.items : [];
    } catch {
      return [];
    }
  }

  private save(): void {
    if (this.items.length > 500) {
      this.items = this.items.slice(-500);
    }
    writeFileAtomic(this.filePath, JSON.stringify({ items: this.items }, null, 2));
  }

  list(options: { kind?: DraftKind; status?: DraftStatus; noteId?: string; limit?: number } = {}): DraftItem[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const filtered = this.items.filter((item) => {
      if (options.kind && item.kind !== options.kind) return false;
      if (options.status && item.status !== options.status) return false;
      if (options.noteId && item.noteId !== options.noteId) return false;
      return true;
    });
    return filtered
      .slice(-limit)
      .reverse()
      .map((item) => structuredClone(item));
  }

  getById(id: string): DraftItem | null {
    const found = this.items.find((item) => item.id === id);
    return found ? structuredClone(found) : null;
  }

  async createDraft(input: CreateDraftInput): Promise<DraftItem> {
    const feature = DRAFT_FEATURE_MAP[input.kind];
    this.settingsStore.assertFeatureEnabled(feature.key, feature.label);

    const settings = this.settingsStore.get();
    const style = settings.draftStyle;
    let candidates: DraftCandidate[] = [];
    let modelUsed: string | undefined;

    if (input.explicitCandidates && input.explicitCandidates.length > 0) {
      candidates = input.explicitCandidates
        .map((item, idx) => ({
          id: randomUUID().slice(0, 8),
          text: sanitizeDraftText(item.text),
          angle: (item.angle || `候选版本 ${idx + 1}`).trim().slice(0, 60),
        }))
        .filter((c) => c.text.length > 0);
    } else if (input.useModel !== false && this.llmBridge.isConfigured()) {
      const generated = await this.generateWithModel(input, style);
      candidates = generated.candidates;
      modelUsed = generated.modelKey;
    }

    if (candidates.length === 0) {
      candidates = buildFallbackCandidates(input, style);
    }

    const nowIso = new Date().toISOString();
    const draft: DraftItem = {
      id: `dr_${randomUUID().slice(0, 12)}`,
      kind: input.kind,
      status: 'pending',
      noteId: input.note.noteId,
      noteTitle: input.note.title || '(无标题笔记)',
      noteAuthor: input.note.author || '未知作者',
      noteUrl: input.note.url,
      targetCommentId: input.targetComment?.commentId,
      targetCommentAuthor: input.targetComment?.author,
      targetCommentSnippet: input.targetComment?.content.slice(0, 140),
      shareAudience: input.kind === 'share' ? (input.shareAudience || style.defaultShareAudience) : undefined,
      tone: style.tone,
      candidates,
      selectedText: candidates[0]?.text ?? '',
      createdAt: nowIso,
      updatedAt: nowIso,
      modelUsed,
    };

    this.items.push(draft);
    this.save();
    return structuredClone(draft);
  }

  private async generateWithModel(
    input: CreateDraftInput,
    style: DraftStyleSettings,
  ): Promise<{ candidates: DraftCandidate[]; modelKey?: string }> {
    const kindDesc =
      input.kind === 'comment'
        ? '小红书笔记的公开评论草稿（自然、克制、有信息增量，不含 @ 他人或广告链接，单条不超过 150 字）'
        : input.kind === 'reply'
          ? '针对指定评论的回复草稿（紧扣对方观点，礼貌自然，单条不超过 140 字）'
          : `面向「${input.shareAudience || style.defaultShareAudience}」的分享推荐文案草稿（概括笔记亮点、适用场景并附带原链接）`;

    const system = [
      '你是小红书内容观察与草稿撰写助手。你的输出仅供用户人工审核与参考，不会自动公开发布。',
      `目标语气：${style.tone}`,
      style.personaPrompt ? `表达风格参考：${style.personaPrompt}` : '',
      style.avoidPhrases.length > 0 ? `请避免使用以下套话：${style.avoidPhrases.join('、')}` : '',
      '必须严格输出单个 JSON 对象，格式为：{"candidates":[{"angle":"角度说明","text":"草稿正文"}]}。不要输出多余解释。',
    ]
      .filter(Boolean)
      .join('\n');

    const topComments = (input.note.comments ?? [])
      .slice(0, 5)
      .map((c) => `- ${c.author}: ${c.content.slice(0, 100)}`)
      .join('\n');

    const prompt = [
      `请生成 ${style.candidatesPerRequest} 个不同角度的${kindDesc}。`,
      `笔记标题：${input.note.title}`,
      `笔记作者：${input.note.author}`,
      `笔记链接：${input.note.url}`,
      `标签：${input.note.tags.join('、') || '无'}`,
      `正文摘要：${(input.note.description || '').slice(0, 1200)}`,
      topComments ? `评论区氛围参考：\n${topComments}` : '',
      input.targetComment
        ? `待回复的目标评论（${input.targetComment.author}）：${input.targetComment.content}`
        : '',
      input.customInstruction ? `额外要求：${input.customInstruction}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const response = await this.llmBridge.generateText({
        system,
        prompt,
        frames: input.frames,
        maxTokens: 700,
        signal: input.signal,
      });

      const parsed = extractJsonObject<{ candidates?: Array<{ angle?: string; text?: string }> }>(
        response.text,
      );
      if (parsed && Array.isArray(parsed.candidates)) {
        const candidates = parsed.candidates
          .map((item, idx) => ({
            id: randomUUID().slice(0, 8),
            angle: String(item.angle || `方案 ${idx + 1}`).trim().slice(0, 60),
            text: sanitizeDraftText(String(item.text || '')),
          }))
          .filter((item) => item.text.length > 0)
          .slice(0, 3);
        if (candidates.length > 0) {
          return { candidates, modelKey: response.modelKey };
        }
      }
      return {
        candidates: [
          {
            id: randomUUID().slice(0, 8),
            angle: '模型生成稿',
            text: sanitizeDraftText(response.text),
          },
        ],
        modelKey: response.modelKey,
      };
    } catch {
      return { candidates: [] };
    }
  }

  updateDraft(
    id: string,
    patch: { selectedText?: string; status?: DraftStatus; notes?: string },
  ): DraftItem {
    const idx = this.items.findIndex((item) => item.id === id);
    if (idx < 0) {
      throw new Error(`未找到草稿记录：${id}`);
    }
    const existing = this.items[idx]!;
    const updated: DraftItem = {
      ...existing,
      selectedText:
        typeof patch.selectedText === 'string' && patch.selectedText.trim()
          ? sanitizeDraftText(patch.selectedText)
          : existing.selectedText,
      status: patch.status ?? existing.status,
      notes: typeof patch.notes === 'string' ? patch.notes.trim().slice(0, 300) : existing.notes,
      updatedAt: new Date().toISOString(),
    };
    this.items[idx] = updated;
    this.save();
    return structuredClone(updated);
  }

  deleteDraft(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((item) => item.id !== id);
    if (this.items.length !== before) {
      this.save();
      return true;
    }
    return false;
  }
}
