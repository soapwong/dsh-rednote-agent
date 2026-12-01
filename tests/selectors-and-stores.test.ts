import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRuntimeDirectories, resolveRuntimePaths } from '../src/config/paths.js';
import { SettingsStore } from '../src/config/settings-store.js';
import { UsageLedger } from '../src/config/usage-ledger.js';
import {
  extractNoteIdFromUrl,
  matchesObservationScope,
  normalizeCreatorUrl,
  parseCommentsApiPayload,
  parseCountText,
  parseFeedOrSearchApiPayload,
} from '../src/browser/rednote-selectors.js';
import { LlmBridge } from '../src/services/llm-bridge.js';
import { NotesStore } from '../src/services/notes-store.js';
import { DraftStore } from '../src/services/draft-store.js';
import { ReportService } from '../src/services/report-service.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('RedNote Selectors & Parsers', () => {
  it('parses Chinese count strings, URLs, and scope filters accurately', () => {
    assert.equal(parseCountText('1.2万'), 12000);
    assert.equal(parseCountText('3.5千'), 3500);
    assert.equal(parseCountText('486'), 486);
    assert.equal(parseCountText('2w+'), 20000);
    assert.equal(
      extractNoteIdFromUrl('https://www.xiaohongshu.com/explore/665a1b2c3d4e5f67890abcde?xsec_token=abc'),
      '665a1b2c3d4e5f67890abcde',
    );
    assert.equal(
      normalizeCreatorUrl('665a1b2c3d4e5f67890abcde'),
      'https://www.xiaohongshu.com/user/profile/665a1b2c3d4e5f67890abcde',
    );

    const scope = {
      noteTypes: 'image' as const,
      minLikes: 100,
      excludeKeywords: ['广告', '互粉'],
      keywords: ['效率', 'AI'],
    };

    assert.equal(
      matchesObservationScope({ title: 'AI 效率工作流整理', type: 'image', likesCount: 260 }, scope, { requireKeywordMatch: true }).matched,
      true,
    );
    assert.equal(
      matchesObservationScope({ title: 'AI 效率工作流广告', type: 'image', likesCount: 260 }, scope).matched,
      false,
    );
    assert.equal(
      matchesObservationScope({ title: 'AI 效率视频教程', type: 'video', likesCount: 500 }, scope).matched,
      false,
    );
    assert.equal(
      matchesObservationScope({ title: 'AI 效率小记', type: 'image', likesCount: 20 }, scope).matched,
      false,
    );
  });

  it('parses passive feed and comment JSON payloads', () => {
    const cards = parseFeedOrSearchApiPayload(
      {
        data: {
          items: [
            {
              id: '665a1b2c3d4e5f67890abcde',
              xsec_token: 'tok123',
              note_card: {
                display_title: '桌面效率改造清单',
                type: 'normal',
                user: { nickname: '极客阿明', user_id: 'u001' },
                interact_info: { liked_count: '1.5万' },
              },
            },
          ],
        },
      },
      'search:桌面',
    );
    assert.equal(cards.length, 1);
    assert.equal(cards[0]?.likesCount, 15000);
    assert.equal(cards[0]?.type, 'image');
    assert.ok(cards[0]?.url.includes('xsec_token=tok123'));

    const comments = parseCommentsApiPayload({
      data: {
        comments: [
          {
            id: 'cm1',
            content: '这个显示器支架确实稳，求型号！',
            like_count: 88,
            user_info: { nickname: '小王' },
          },
        ],
      },
    });
    assert.equal(comments.length, 1);
    assert.equal(comments[0]?.author, '小王');
  });
});

describe('NotesStore, DraftStore & ReportService', () => {
  it('saves structured Markdown notes, manages drafts, and protects manually edited reports', async () => {
    const tmp = makeTempDir('rednote-stores-');
    try {
      const paths = resolveRuntimePaths(tmp);
      ensureRuntimeDirectories(paths);
      const settingsStore = new SettingsStore(paths.settingsFile);
      const ledger = new UsageLedger(paths.ledgerFile);
      const llmBridge = new LlmBridge({
        getLlm: () => undefined,
        getAttachments: () => undefined,
        settingsStore,
        ledger,
      });
      const notesStore = new NotesStore(paths);
      const draftStore = new DraftStore({ filePath: paths.draftsFile, settingsStore, llmBridge });
      const reportService = new ReportService({ paths, settingsStore, notesStore, draftStore, ledger });

      const fixedDate = new Date('2026-12-01T05:00:00Z'); // 2026-12-01 13:00 Shanghai
      const sampleNote = {
        noteId: '665a1b2c3d4e5f67890abcde',
        title: 'AI 知识库搭建实录',
        author: '笔记建筑师',
        url: 'https://www.xiaohongshu.com/explore/665a1b2c3d4e5f67890abcde',
        type: 'image' as const,
        tags: ['AI', '知识管理'],
        likesCount: 520,
        likesText: '520',
        description: '分享如何通过本地 Markdown + 标签体系建立长期复用的个人知识库。',
        comments: [{ commentId: 'c1', author: '路人甲', content: '请问用什么同步工具？', likesText: '12', timeText: '' }],
        sourceChannel: 'search:AI',
      };

      notesStore.recordObservation({
        ...sampleNote,
        source: 'search:AI',
        summary: '本地 Markdown 知识库最佳实践。',
        now: fixedDate,
      });

      const archived = notesStore.saveStructuredNote({
        note: sampleNote,
        summary: '一套以 Markdown 文件为核心的可迁移知识库工作流。',
        keyTakeaways: ['统一 YAML Frontmatter 元数据', '每日定时回顾与提炼'],
        visualHighlights: ['首图展示清晰的目录结构截图'],
        commentInsights: ['读者高度关注跨设备同步方案'],
        personalReflection: '可以接入 DeepSeek Harness 自动归档。',
        now: fixedDate,
      });

      assert.ok(fs.existsSync(archived.filePath));
      const readBack = notesStore.readStructuredNoteContent(archived.id);
      assert.ok(readBack?.markdown.includes('## 核心摘要'));
      assert.ok(readBack?.markdown.includes('统一 YAML Frontmatter 元数据'));

      // Create comment & share drafts (falls back cleanly when no LLM configured)
      const commentDraft = await draftStore.createDraft({ kind: 'comment', note: sampleNote });
      assert.equal(commentDraft.kind, 'comment');
      assert.equal(commentDraft.status, 'pending');
      assert.ok(commentDraft.selectedText.length > 0);

      const updatedDraft = draftStore.updateDraft(commentDraft.id, { status: 'copied' });
      assert.equal(updatedDraft.status, 'copied');

      // Generate daily report
      const gen1 = reportService.generate({ date: '2026-12-01' });
      assert.equal(gen1.updated, true);
      assert.equal(gen1.conflict, false);
      assert.ok(gen1.markdown.includes('AI 知识库搭建实录'));

      // Idempotent second run
      const gen2 = reportService.generate({ date: '2026-12-01' });
      assert.equal(gen2.updated, false);
      assert.equal(gen2.conflict, false);

      // Manual edit protection
      fs.appendFileSync(gen1.filePath, '\n\n## 我的手工批注\n这是我亲自写的内容。\n', 'utf8');
      const gen3 = reportService.generate({ date: '2026-12-01' });
      assert.equal(gen3.conflict, true);
      assert.equal(gen3.updated, false);

      // Explicit force rebuild works
      const gen4 = reportService.generate({ date: '2026-12-01', force: true });
      assert.equal(gen4.conflict, false);
      assert.equal(gen4.updated, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
