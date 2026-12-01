import fs from 'node:fs';
import path from 'node:path';
import type {
  NoteMediaType,
  ObservedNoteEntry,
  RedNoteDetail,
  RuntimePaths,
  StructuredNoteRecord,
} from '../types.js';
import { shanghaiDateString, writeFileAtomic } from '../config/paths.js';

interface SeenStoreFile {
  observed: ObservedNoteEntry[];
  archived: StructuredNoteRecord[];
}

function sanitizeFileSlug(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || `note_${Date.now()}`;
}

function escapeYaml(value: string): string {
  return JSON.stringify(value.replace(/\r?\n/g, ' ').trim());
}

export function renderStructuredNoteMarkdown(record: StructuredNoteRecord): string {
  const lines: string[] = [
    '---',
    `note_id: ${escapeYaml(record.noteId)}`,
    `title: ${escapeYaml(record.title)}`,
    `author: ${escapeYaml(record.author)}`,
    `type: ${escapeYaml(record.type)}`,
    `url: ${escapeYaml(record.url)}`,
    `date: ${escapeYaml(record.date)}`,
    `saved_at: ${escapeYaml(record.savedAt)}`,
    ...(record.sourceChannel ? [`source: ${escapeYaml(record.sourceChannel)}`] : []),
    ...(record.likesCount !== null ? [`likes: ${record.likesCount}`] : []),
    `tags: [${record.tags.map((t) => escapeYaml(t)).join(', ')}]`,
    '---',
    '',
    `# ${record.title}`,
    '',
    `- **作者**：${record.author}`,
    `- **形态**：${record.type === 'video' ? '视频笔记' : record.type === 'image' ? '图文笔记' : '未知'}`,
    `- **原链接**：${record.url}`,
    ...(record.likesCount !== null ? [`- **观察时点赞**：${record.likesCount}`] : []),
    ...(record.tags.length > 0 ? [`- **标签**：${record.tags.map((t) => `#${t}`).join(' ')}`] : []),
    '',
    '## 核心摘要',
    '',
    record.summary || '（暂无摘要）',
    '',
    '## 关键要点',
    '',
    ...(record.keyTakeaways.length > 0
      ? record.keyTakeaways.map((item) => `- ${item}`)
      : ['- （待补充）']),
    '',
  ];

  if (record.visualHighlights.length > 0) {
    lines.push('## 视觉画面拆解', '');
    for (const item of record.visualHighlights) {
      lines.push(`- ${item}`);
    }
    lines.push('');
  }

  if (record.commentInsights.length > 0) {
    lines.push('## 评论区观点洞察', '');
    for (const item of record.commentInsights) {
      lines.push(`- ${item}`);
    }
    lines.push('');
  }

  if (record.personalReflection.trim()) {
    lines.push('## 延伸思考 / 行动启发', '', record.personalReflection.trim(), '');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export interface SaveStructuredNoteInput {
  note: Pick<RedNoteDetail, 'noteId' | 'title' | 'author' | 'url' | 'type' | 'tags' | 'likesCount' | 'sourceChannel'>;
  summary: string;
  keyTakeaways?: string[];
  visualHighlights?: string[];
  commentInsights?: string[];
  personalReflection?: string;
  extraTags?: string[];
  now?: Date;
}

export class NotesStore {
  private readonly paths: RuntimePaths;
  private data: SeenStoreFile;

  constructor(paths: RuntimePaths) {
    this.paths = paths;
    this.data = this.load();
  }

  private load(): SeenStoreFile {
    if (!fs.existsSync(this.paths.seenFile)) {
      return { observed: [], archived: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.paths.seenFile, 'utf8')) as Partial<SeenStoreFile>;
      return {
        observed: Array.isArray(parsed.observed) ? parsed.observed : [],
        archived: Array.isArray(parsed.archived) ? parsed.archived : [],
      };
    } catch {
      return { observed: [], archived: [] };
    }
  }

  private save(): void {
    // Retain up to 1500 recent observed entries
    if (this.data.observed.length > 1500) {
      this.data.observed = this.data.observed.slice(-1500);
    }
    writeFileAtomic(this.paths.seenFile, JSON.stringify(this.data, null, 2));
  }

  hasObserved(noteId: string, withinDate?: string): boolean {
    return this.data.observed.some(
      (item) => item.noteId === noteId && (!withinDate || item.date === withinDate),
    );
  }

  recordObservation(input: {
    noteId: string;
    title: string;
    author: string;
    url: string;
    type: NoteMediaType;
    tags?: string[];
    likesCount?: number | null;
    likesText?: string;
    source: string;
    summary: string;
    relevanceScore?: number;
    archivedNoteId?: string;
    generatedDraftIds?: string[];
    now?: Date;
  }): ObservedNoteEntry {
    const now = input.now ?? new Date();
    const date = shanghaiDateString(now);
    const existingIdx = this.data.observed.findIndex(
      (item) => item.noteId === input.noteId && item.date === date,
    );

    const entry: ObservedNoteEntry = {
      noteId: input.noteId,
      title: input.title || '(无标题笔记)',
      author: input.author || '未知作者',
      url: input.url,
      type: input.type,
      tags: [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))],
      likesCount: input.likesCount ?? null,
      likesText: input.likesText ?? (input.likesCount !== undefined && input.likesCount !== null ? String(input.likesCount) : ''),
      source: input.source,
      summary: input.summary.trim(),
      relevanceScore: input.relevanceScore,
      observedAt: now.toISOString(),
      date,
      archivedNoteId: input.archivedNoteId ?? (existingIdx >= 0 ? this.data.observed[existingIdx]?.archivedNoteId : undefined),
      generatedDraftIds: [
        ...new Set([
          ...(existingIdx >= 0 ? this.data.observed[existingIdx]?.generatedDraftIds ?? [] : []),
          ...(input.generatedDraftIds ?? []),
        ]),
      ],
    };

    if (existingIdx >= 0) {
      this.data.observed[existingIdx] = entry;
    } else {
      this.data.observed.push(entry);
    }
    this.save();
    return structuredClone(entry);
  }

  listObservedByDate(date: string): ObservedNoteEntry[] {
    return this.data.observed
      .filter((item) => item.date === date)
      .map((item) => structuredClone(item));
  }

  listRecentObserved(limit = 30): ObservedNoteEntry[] {
    return this.data.observed
      .slice(-Math.max(1, limit))
      .reverse()
      .map((item) => structuredClone(item));
  }

  saveStructuredNote(input: SaveStructuredNoteInput): StructuredNoteRecord {
    const now = input.now ?? new Date();
    const date = shanghaiDateString(now);
    const mergedTags = [
      ...new Set([
        ...(input.note.tags ?? []),
        ...(input.extraTags ?? []),
      ].map((t) => t.trim().replace(/^#/, '')).filter(Boolean)),
    ];

    const existing = this.data.archived.find((r) => r.noteId === input.note.noteId);
    const slug = sanitizeFileSlug(input.note.noteId);
    const filePath = existing?.filePath || path.join(this.paths.notesDir, date, `${slug}.md`);

    const record: StructuredNoteRecord = {
      id: existing?.id || `sn_${slug}`,
      noteId: input.note.noteId,
      date: existing?.date || date,
      title: input.note.title || '(无标题笔记)',
      author: input.note.author || '未知作者',
      url: input.note.url,
      type: input.note.type,
      tags: mergedTags,
      summary: input.summary.trim(),
      keyTakeaways: (input.keyTakeaways ?? []).map((s) => s.trim()).filter(Boolean),
      visualHighlights: (input.visualHighlights ?? []).map((s) => s.trim()).filter(Boolean),
      commentInsights: (input.commentInsights ?? []).map((s) => s.trim()).filter(Boolean),
      personalReflection: (input.personalReflection ?? '').trim(),
      filePath,
      savedAt: now.toISOString(),
      sourceChannel: input.note.sourceChannel,
      likesCount: input.note.likesCount ?? null,
    };

    const markdown = renderStructuredNoteMarkdown(record);
    writeFileAtomic(filePath, markdown);

    const idx = this.data.archived.findIndex((r) => r.noteId === record.noteId);
    if (idx >= 0) {
      this.data.archived[idx] = record;
    } else {
      this.data.archived.push(record);
    }

    // Link back to observation record if observed today
    for (const obs of this.data.observed) {
      if (obs.noteId === record.noteId) {
        obs.archivedNoteId = record.id;
      }
    }

    this.save();
    return structuredClone(record);
  }

  listStructuredNotes(options: { query?: string; date?: string; limit?: number } = {}): StructuredNoteRecord[] {
    const limit = Math.max(1, Math.min(100, options.limit ?? 30));
    const q = options.query?.trim().toLowerCase() || '';
    const filtered = this.data.archived.filter((item) => {
      if (options.date && item.date !== options.date) return false;
      if (!q) return true;
      const hay = [
        item.title,
        item.author,
        item.summary,
        ...item.tags,
        ...item.keyTakeaways,
        ...item.commentInsights,
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
    return filtered
      .slice(-limit)
      .reverse()
      .map((item) => structuredClone(item));
  }

  readStructuredNoteContent(noteIdOrRecordId: string): { record: StructuredNoteRecord; markdown: string } | null {
    const record = this.data.archived.find(
      (r) => r.id === noteIdOrRecordId || r.noteId === noteIdOrRecordId,
    );
    if (!record) return null;
    const markdown = fs.existsSync(record.filePath)
      ? fs.readFileSync(record.filePath, 'utf8')
      : renderStructuredNoteMarkdown(record);
    return { record: structuredClone(record), markdown };
  }
}
