import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DraftItem, ObservedNoteEntry, RuntimePaths, StructuredNoteRecord } from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import type { UsageLedger } from '../config/usage-ledger.js';
import { shanghaiDateString, writeFileAtomic } from '../config/paths.js';
import type { NotesStore } from './notes-store.js';
import type { DraftStore } from './draft-store.js';

const GENERATED_MARKER = /^<!-- rednote-agent-report sha256=([a-f0-9]{64}) -->\r?\n/;

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function buildReportBody(options: {
  date: string;
  observed: ObservedNoteEntry[];
  archived: StructuredNoteRecord[];
  drafts: DraftItem[];
  usage: { observedNotes: number; activeSeconds: number; modelRequests: number; totalTokens: number };
}): string {
  const { date, observed, archived, drafts, usage } = options;

  // Tag frequency breakdown
  const tagCounts = new Map<string, number>();
  for (const item of observed) {
    for (const tag of item.tags) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }
  const topTags = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12);

  const lines: string[] = [
    `# 小红书观察日报 · ${date}`,
    '',
    '## 概览',
    '',
    `- **观察日期（北京时间）**：${date}`,
    `- **观察笔记总数**：${observed.length} 篇（账本累计 ${usage.observedNotes} 篇）`,
    `- **沉淀结构化笔记**：${archived.length} 篇`,
    `- **生成草稿批次**：${drafts.length} 条（待处理 ${drafts.filter((d) => d.status === 'pending').length} 条）`,
    `- **活跃观察时长**：${Math.floor(usage.activeSeconds / 60)} 分 ${usage.activeSeconds % 60} 秒 · 模型调用 ${usage.modelRequests} 次（已报告 ${usage.totalTokens} Token）`,
    '',
  ];

  if (topTags.length > 0) {
    lines.push('## 高频主题与标签分布', '');
    lines.push(topTags.map(([tag, count]) => `- \`#${tag}\`：${count} 篇`).join('\n'));
    lines.push('');
  }

  lines.push('## 观察笔记清单', '');
  if (observed.length === 0) {
    lines.push('> 当日暂无观察记录。可手动浏览小红书或开启「自动巡检」按自定义范围收集。', '');
  } else {
    const sorted = [...observed].sort((a, b) => (b.likesCount ?? -1) - (a.likesCount ?? -1));
    for (const [idx, item] of sorted.entries()) {
      const kindLabel = item.type === 'video' ? '视频' : item.type === 'image' ? '图文' : '笔记';
      const likesPart = item.likesText ? ` · 赞 ${item.likesText}` : '';
      const archiveBadge = item.archivedNoteId ? ' · [已沉淀结构化笔记]' : '';
      lines.push(
        `${idx + 1}. **[${item.title}](${item.url})**（${kindLabel} · 作者：${item.author}${likesPart}${archiveBadge}）`,
      );
      if (item.summary) {
        lines.push(`   - 摘要：${item.summary}`);
      }
      if (item.tags.length > 0) {
        lines.push(`   - 标签：${item.tags.slice(0, 6).map((t) => `#${t}`).join(' ')}`);
      }
    }
    lines.push('');
  }

  if (archived.length > 0) {
    lines.push('## 已沉淀结构化笔记', '');
    for (const note of archived) {
      lines.push(`- **${note.title}**（${note.author}）→ \`${note.filePath}\``);
      if (note.keyTakeaways[0]) {
        lines.push(`  - 核心要点：${note.keyTakeaways[0]}`);
      }
    }
    lines.push('');
  }

  if (drafts.length > 0) {
    lines.push('## 草稿工坊汇总', '');
    const kindNames: Record<DraftItem['kind'], string> = {
      comment: '评论草稿',
      reply: '回复草稿',
      share: '分享文案',
    };
    for (const draft of drafts) {
      lines.push(
        `- [${kindNames[draft.kind]} · ${draft.status}] 《${draft.noteTitle}》：${draft.selectedText.replace(/\n+/g, ' ').slice(0, 110)}`,
      );
    }
    lines.push('');
  }

  lines.push('---', '_由 DeepSeek Harness 插件 `dsh-rednote-agent` 基于本机真实观察证据自动汇总，不含未核实外发动作。_', '');
  return lines.join('\n');
}

export class ReportService {
  private readonly paths: RuntimePaths;
  private readonly settingsStore: SettingsStore;
  private readonly notesStore: NotesStore;
  private readonly draftStore: DraftStore;
  private readonly ledger: UsageLedger;

  constructor(options: {
    paths: RuntimePaths;
    settingsStore: SettingsStore;
    notesStore: NotesStore;
    draftStore: DraftStore;
    ledger: UsageLedger;
  }) {
    this.paths = options.paths;
    this.settingsStore = options.settingsStore;
    this.notesStore = options.notesStore;
    this.draftStore = options.draftStore;
    this.ledger = options.ledger;
  }

  private reportPath(date: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error(`日报日期格式须为 YYYY-MM-DD：${date}`);
    }
    return path.join(this.paths.reportsDir, `${date}.md`);
  }

  listAvailableDates(): string[] {
    if (!fs.existsSync(this.paths.reportsDir)) return [];
    return fs
      .readdirSync(this.paths.reportsDir)
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
      .map((name) => name.slice(0, 10))
      .sort()
      .reverse();
  }

  read(date: string = shanghaiDateString()): {
    date: string;
    exists: boolean;
    filePath: string;
    markdown: string;
  } {
    const filePath = this.reportPath(date);
    if (!fs.existsSync(filePath)) {
      return { date, exists: false, filePath, markdown: '' };
    }
    return {
      date,
      exists: true,
      filePath,
      markdown: fs.readFileSync(filePath, 'utf8'),
    };
  }

  generate(options: { date?: string; force?: boolean } = {}): {
    date: string;
    filePath: string;
    markdown: string;
    updated: boolean;
    conflict: boolean;
    message: string;
  } {
    this.settingsStore.assertFeatureEnabled('dailyReport', '每日观察简报');
    const date = options.date || shanghaiDateString();
    const filePath = this.reportPath(date);

    const observed = this.notesStore.listObservedByDate(date);
    const archived = this.notesStore.listStructuredNotes({ date, limit: 100 });
    const drafts = this.draftStore
      .list({ limit: 200 })
      .filter((item) => shanghaiDateString(new Date(item.createdAt)) === date);
    const usage = this.ledger.getDay(date);

    const body = buildReportBody({ date, observed, archived, drafts, usage });
    const digest = sha256(body);
    const fullContent = `<!-- rednote-agent-report sha256=${digest} -->\n${body}`;

    if (fs.existsSync(filePath) && !options.force) {
      const existing = fs.readFileSync(filePath, 'utf8');
      if (existing === fullContent) {
        return {
          date,
          filePath,
          markdown: body,
          updated: false,
          conflict: false,
          message: `日报 ${date} 已是最新内容。`,
        };
      }
      const markerMatch = GENERATED_MARKER.exec(existing);
      const existingBody = markerMatch ? existing.slice(markerMatch[0].length) : existing;
      if (!markerMatch || sha256(existingBody) !== markerMatch[1]) {
        return {
          date,
          filePath,
          markdown: existing,
          updated: false,
          conflict: true,
          message: `检测到 ${date} 日报已被手动编辑，为防止覆盖已保留原文件；如需重建请显式指定 force=true。`,
        };
      }
    }

    writeFileAtomic(filePath, fullContent);
    return {
      date,
      filePath,
      markdown: body,
      updated: true,
      conflict: false,
      message: `已生成 ${date} 小红书观察日报（涵盖 ${observed.length} 篇观察记录、${archived.length} 篇结构化笔记、${drafts.length} 条草稿）。`,
    };
  }
}
