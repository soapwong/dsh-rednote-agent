import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CapturedFrame,
  ObservationScope,
  PatrolRunSummary,
  RedNoteCard,
  RedNoteDetail,
  RuntimePaths,
} from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { isWithinScheduleWindows, type UsageLedger } from '../config/usage-ledger.js';
import { shanghaiDateString } from '../config/paths.js';
import type { RedNoteBrowserAdapter } from '../browser/rednote-session.js';
import { matchesObservationScope } from '../browser/rednote-selectors.js';
import { extractJsonObject, type LlmBridge } from './llm-bridge.js';
import type { NotesStore } from './notes-store.js';
import type { DraftStore } from './draft-store.js';
import type { ReportService } from './report-service.js';

interface NoteAnalysisResult {
  summary: string;
  keyTakeaways: string[];
  visualHighlights: string[];
  commentInsights: string[];
  personalReflection: string;
  shouldArchive: boolean;
  relevanceScore: number;
  suggestedTags: string[];
}

function buildHeuristicAnalysis(detail: RedNoteDetail): NoteAnalysisResult {
  const descLines = detail.description
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 6);
  const summary =
    descLines.slice(0, 2).join(' ').slice(0, 220) ||
    `作者「${detail.author}」发布的${detail.type === 'video' ? '视频' : '图文'}笔记《${detail.title}》。`;
  const commentInsights = detail.comments
    .slice(0, 3)
    .map((c) => `${c.author}：${c.content.slice(0, 80)}`);

  return {
    summary,
    keyTakeaways: descLines.slice(0, 4).map((l) => l.slice(0, 120)),
    visualHighlights:
      detail.type === 'video'
        ? [`视频笔记${detail.videoDurationSec ? `（约 ${detail.videoDurationSec} 秒）` : ''}`]
        : [`图文笔记（共 ${detail.imageUrls.length || 1} 张图片）`],
    commentInsights,
    personalReflection: '',
    shouldArchive: detail.description.length >= 40 || (detail.likesCount ?? 0) >= 100,
    relevanceScore: 70,
    suggestedTags: detail.tags.slice(0, 5),
  };
}

export interface PatrolStateSnapshot {
  running: boolean;
  schedulerActive: boolean;
  currentRun: PatrolRunSummary | null;
  lastRun: PatrolRunSummary | null;
  blockedReason: string;
  nextCheckAt: string | null;
}

export class PatrolEngine {
  private readonly paths: RuntimePaths;
  private readonly settingsStore: SettingsStore;
  private readonly ledger: UsageLedger;
  private readonly browser: RedNoteBrowserAdapter;
  private readonly llmBridge: LlmBridge;
  private readonly notesStore: NotesStore;
  private readonly draftStore: DraftStore;
  private readonly reportService: ReportService;

  private activeController: AbortController | null = null;
  private currentRun: PatrolRunSummary | null = null;
  private lastRun: PatrolRunSummary | null = null;
  private blockedReason = '';
  private schedulerTimer: NodeJS.Timeout | null = null;
  private lastScheduledStartMs = 0;
  private nextCheckAt: string | null = null;

  constructor(options: {
    paths: RuntimePaths;
    settingsStore: SettingsStore;
    ledger: UsageLedger;
    browser: RedNoteBrowserAdapter;
    llmBridge: LlmBridge;
    notesStore: NotesStore;
    draftStore: DraftStore;
    reportService: ReportService;
  }) {
    this.paths = options.paths;
    this.settingsStore = options.settingsStore;
    this.ledger = options.ledger;
    this.browser = options.browser;
    this.llmBridge = options.llmBridge;
    this.notesStore = options.notesStore;
    this.draftStore = options.draftStore;
    this.reportService = options.reportService;
    this.lastRun = this.readLastRunFromLog();
  }

  private readLastRunFromLog(): PatrolRunSummary | null {
    if (!fs.existsSync(this.paths.patrolLogFile)) return null;
    try {
      const lines = fs
        .readFileSync(this.paths.patrolLogFile, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const last = lines[lines.length - 1];
      return last ? (JSON.parse(last) as PatrolRunSummary) : null;
    } catch {
      return null;
    }
  }

  private appendRunLog(run: PatrolRunSummary): void {
    try {
      fs.mkdirSync(path.dirname(this.paths.patrolLogFile), { recursive: true });
      fs.appendFileSync(this.paths.patrolLogFile, `${JSON.stringify(run)}\n`, 'utf8');
    } catch {
      // Logging failure should not break patrol completion
    }
  }

  state(): PatrolStateSnapshot {
    return {
      running: Boolean(this.currentRun && this.currentRun.status === 'running'),
      schedulerActive: Boolean(this.schedulerTimer),
      currentRun: this.currentRun ? structuredClone(this.currentRun) : null,
      lastRun: this.lastRun ? structuredClone(this.lastRun) : null,
      blockedReason: this.blockedReason,
      nextCheckAt: this.nextCheckAt,
    };
  }

  clearBlock(): void {
    this.blockedReason = '';
  }

  startScheduler(): void {
    if (this.schedulerTimer) return;
    const tick = () => {
      const next = new Date(Date.now() + 60_000);
      this.nextCheckAt = next.toISOString();
      void this.maybeRunScheduled();
    };
    this.nextCheckAt = new Date(Date.now() + 60_000).toISOString();
    this.schedulerTimer = setInterval(tick, 60_000);
    this.schedulerTimer.unref?.();
  }

  stopScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.nextCheckAt = null;
  }

  private async maybeRunScheduled(): Promise<void> {
    if (this.currentRun?.status === 'running') return;
    if (this.blockedReason) return;

    const settings = this.settingsStore.get();
    if (!settings.switches.autoPatrol || !settings.switches.browserControl) return;

    const intervalMs = settings.schedule.intervalMinutes * 60_000;
    if (Date.now() - this.lastScheduledStartMs < intervalMs) return;

    const win = isWithinScheduleWindows(settings.schedule);
    if (!win.allowed) return;

    const quota = this.ledger.checkQuota(settings.schedule);
    if (!quota.ok) return;

    this.lastScheduledStartMs = Date.now();
    await this.runOnce({ trigger: 'scheduled' }).catch(() => {});
  }

  stop(reason = '用户已停止当前观察巡检。'): PatrolStateSnapshot {
    if (this.activeController) {
      this.activeController.abort(new Error(reason));
    }
    return this.state();
  }

  async runOnce(options: {
    trigger?: 'manual' | 'scheduled' | 'tool';
    maxNotes?: number;
    ignoreWindow?: boolean;
    signal?: AbortSignal;
  } = {}): Promise<PatrolRunSummary> {
    if (this.currentRun?.status === 'running') {
      throw new Error('已有小红书观察巡检正在运行，请等待完成或先停止。');
    }

    const settings = this.settingsStore.get();
    this.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
    if (options.trigger === 'scheduled') {
      this.settingsStore.assertFeatureEnabled('autoPatrol', '范围化自动观察巡检');
    } else if (!settings.switches.autoPatrol) {
      throw new Error('功能开关「范围化自动观察巡检」当前已关闭。请先在设置中开启后再启动巡检。');
    }

    if (!options.ignoreWindow) {
      const win = isWithinScheduleWindows(settings.schedule);
      if (!win.allowed) {
        throw new Error(win.reason);
      }
    }

    const quota = this.ledger.checkQuota(settings.schedule);
    if (!quota.ok) {
      throw new Error(quota.reason);
    }

    const controller = new AbortController();
    this.activeController = controller;
    const combinedSignal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;

    const runStartMs = Date.now();
    const run: PatrolRunSummary = {
      runId: `run_${randomUUID().slice(0, 10)}`,
      trigger: options.trigger ?? 'manual',
      startedAt: new Date(runStartMs).toISOString(),
      finishedAt: null,
      status: 'running',
      observedCount: 0,
      archivedCount: 0,
      draftsCreated: 0,
      skippedCount: 0,
      stopReason: '',
    };
    this.currentRun = run;
    this.blockedReason = '';

    const targetNotes = Math.max(
      1,
      Math.min(30, options.maxNotes ?? settings.schedule.notesPerRun),
    );
    const today = shanghaiDateString();

    try {
      const candidates = await this.collectCandidates(settings.scope, targetNotes * 3, combinedSignal);
      if (candidates.blocked) {
        run.status = 'blocked';
        run.stopReason = candidates.blockedMessage || '小红书需要登录或安全验证，已暂停自动巡检。';
        this.blockedReason = run.stopReason;
      } else if (candidates.cards.length === 0) {
        run.status = 'completed';
        run.stopReason = '在当前自定义观察范围内未发现候选笔记。';
      } else {
        for (const card of candidates.cards) {
          combinedSignal.throwIfAborted();
          if (run.observedCount >= targetNotes) {
            run.stopReason = `已达到本轮目标观察篇数（${targetNotes} 篇）。`;
            break;
          }

          const currentQuota = this.ledger.checkQuota(settings.schedule);
          if (!currentQuota.ok) {
            run.stopReason = currentQuota.reason;
            break;
          }

          if (this.notesStore.hasObserved(card.noteId, today)) {
            run.skippedCount += 1;
            continue;
          }

          const scopeMatch = matchesObservationScope(card, settings.scope, {
            requireKeywordMatch: card.source?.startsWith('channel:') && settings.scope.keywords.length > 0 && !settings.scope.sources.includes('search'),
          });
          if (!scopeMatch.matched) {
            run.skippedCount += 1;
            continue;
          }

          const opened = await this.browser.openNote({
            url: card.url,
            readComments: settings.scope.readComments,
            maxComments: settings.scope.maxCommentsPerNote,
            signal: combinedSignal,
          });

          if (opened.gate.loginRequired || opened.gate.verificationRequired) {
            run.status = 'blocked';
            run.stopReason = opened.gate.message || '打开笔记时触发登录或安全验证，巡检已暂停。';
            this.blockedReason = run.stopReason;
            break;
          }
          if (!opened.note) {
            run.skippedCount += 1;
            continue;
          }

          // Re-check scope with full title + description + tags
          const detailMatch = matchesObservationScope(opened.note, settings.scope);
          if (!detailMatch.matched) {
            run.skippedCount += 1;
            continue;
          }

          // Capture frames only if model is configured (vision-ready models will receive them)
          let frames: CapturedFrame[] = [];
          if (this.llmBridge.isConfigured()) {
            const observed = await this.browser.observeCurrentNote({
              maxFrames: 3,
              seconds: 3,
              signal: combinedSignal,
            });
            if (observed.gate.loginRequired || observed.gate.verificationRequired) {
              run.status = 'blocked';
              run.stopReason = observed.gate.message || '采集画面时遇到登录或验证门禁，巡检已暂停。';
              this.blockedReason = run.stopReason;
              break;
            }
            frames = observed.frames;
          }

          const analysis = await this.analyzeNote(opened.note, frames, settings.scope, combinedSignal);
          this.ledger.recordObservedNote();
          run.observedCount += 1;

          let archivedNoteId: string | undefined;
          if (settings.switches.structuredNotes && settings.scope.autoArchiveNotes && analysis.shouldArchive) {
            const archived = this.notesStore.saveStructuredNote({
              note: opened.note,
              summary: analysis.summary,
              keyTakeaways: analysis.keyTakeaways,
              visualHighlights: analysis.visualHighlights,
              commentInsights: analysis.commentInsights,
              personalReflection: analysis.personalReflection,
              extraTags: analysis.suggestedTags,
            });
            archivedNoteId = archived.id;
            run.archivedCount += 1;
          }

          const generatedDraftIds: string[] = [];
          if (settings.switches.draftStudio && settings.scope.autoGenerateDrafts) {
            if (settings.switches.draftComment) {
              const draft = await this.draftStore.createDraft({
                kind: 'comment',
                note: opened.note,
                frames,
                signal: combinedSignal,
              });
              generatedDraftIds.push(draft.id);
              run.draftsCreated += 1;
            }
            if (settings.switches.draftShare) {
              const draft = await this.draftStore.createDraft({
                kind: 'share',
                note: opened.note,
                frames,
                signal: combinedSignal,
              });
              generatedDraftIds.push(draft.id);
              run.draftsCreated += 1;
            }
          }

          this.notesStore.recordObservation({
            noteId: opened.note.noteId,
            title: opened.note.title,
            author: opened.note.author,
            url: opened.note.url,
            type: opened.note.type,
            tags: [...new Set([...opened.note.tags, ...analysis.suggestedTags])],
            likesCount: opened.note.likesCount,
            likesText: opened.note.likesText,
            source: card.source || 'patrol',
            summary: analysis.summary,
            relevanceScore: analysis.relevanceScore,
            archivedNoteId,
            generatedDraftIds,
          });
        }

        if (run.status === 'running') {
          run.status = 'completed';
          if (!run.stopReason) {
            run.stopReason = `本轮观察完成：共观察 ${run.observedCount} 篇，沉淀 ${run.archivedCount} 篇笔记，生成 ${run.draftsCreated} 条草稿。`;
          }
        }
      }

      if (settings.switches.dailyReport && run.observedCount > 0) {
        this.reportService.generate({ date: today });
      }
    } catch (error) {
      if (combinedSignal.aborted) {
        run.status = 'stopped';
        run.stopReason = error instanceof Error ? error.message : '巡检已手动停止。';
      } else {
        run.status = 'failed';
        run.stopReason = error instanceof Error ? error.message : String(error);
      }
    } finally {
      const elapsedSec = Math.max(1, Math.round((Date.now() - runStartMs) / 1000));
      this.ledger.recordActiveSeconds(elapsedSec);
      run.finishedAt = new Date().toISOString();
      this.lastRun = structuredClone(run);
      this.currentRun = null;
      this.activeController = null;
      this.appendRunLog(run);
    }

    return structuredClone(run);
  }

  private async collectCandidates(
    scope: ObservationScope,
    maxCandidates: number,
    signal: AbortSignal,
  ): Promise<{ cards: RedNoteCard[]; blocked: boolean; blockedMessage?: string }> {
    const collected: RedNoteCard[] = [];
    const seenIds = new Set<string>();
    const addCards = (cards: RedNoteCard[]) => {
      for (const card of cards) {
        if (seenIds.has(card.noteId)) continue;
        seenIds.add(card.noteId);
        collected.push(card);
        if (collected.length >= maxCandidates) break;
      }
    };

    for (const source of scope.sources) {
      signal.throwIfAborted();
      if (collected.length >= maxCandidates) break;

      if (source === 'search' && scope.keywords.length > 0) {
        for (const keyword of scope.keywords.slice(0, 4)) {
          signal.throwIfAborted();
          const res = await this.browser.searchNotes({ keyword, limit: 12, signal });
          if (res.gate.loginRequired || res.gate.verificationRequired) {
            return { cards: collected, blocked: true, blockedMessage: res.gate.message };
          }
          addCards(res.cards);
          if (collected.length >= maxCandidates) break;
        }
      } else if (source === 'channel' && scope.channels.length > 0) {
        for (const channel of scope.channels.slice(0, 3)) {
          signal.throwIfAborted();
          const res = await this.browser.browseFeed({ channel, limit: 12, signal });
          if (res.gate.loginRequired || res.gate.verificationRequired) {
            return { cards: collected, blocked: true, blockedMessage: res.gate.message };
          }
          addCards(res.cards);
          if (collected.length >= maxCandidates) break;
        }
      } else if (source === 'creators' && scope.creatorUrls.length > 0) {
        for (const creatorUrl of scope.creatorUrls.slice(0, 4)) {
          signal.throwIfAborted();
          const res = await this.browser.browseCreator({ creatorUrl, limit: 8, signal });
          if (res.gate.loginRequired || res.gate.verificationRequired) {
            return { cards: collected, blocked: true, blockedMessage: res.gate.message };
          }
          if (res.profile) addCards(res.profile.notes);
          if (collected.length >= maxCandidates) break;
        }
      } else if (source === 'explore') {
        const res = await this.browser.browseFeed({ channel: '推荐', limit: 15, signal });
        if (res.gate.loginRequired || res.gate.verificationRequired) {
          return { cards: collected, blocked: true, blockedMessage: res.gate.message };
        }
        addCards(res.cards);
      }
    }

    return { cards: collected, blocked: false };
  }

  private async analyzeNote(
    detail: RedNoteDetail,
    frames: CapturedFrame[],
    scope: ObservationScope,
    signal: AbortSignal,
  ): Promise<NoteAnalysisResult> {
    if (!this.llmBridge.isConfigured()) {
      return buildHeuristicAnalysis(detail);
    }

    const system = [
      '你是小红书内容调研分析助手。请基于提供的真实笔记正文、标签、评论区和实际采样画面（如有）做客观结构化整理。',
      '切勿编造未看到的画面或未听到的音频内容。',
      '必须严格输出单个 JSON 对象：',
      '{"summary":"100字内核心摘要","keyTakeaways":["要点1","要点2"],"visualHighlights":["画面要素1"],"commentInsights":["评论区高频观点1"],"personalReflection":"一句话延伸启发","shouldArchive":true,"relevanceScore":85,"suggestedTags":["标签1"]}',
    ].join('\n');

    const commentsText = detail.comments
      .slice(0, 10)
      .map((c) => `- ${c.author}（赞${c.likesText}）：${c.content.slice(0, 120)}`)
      .join('\n');

    const prompt = [
      `用户关注主题：${scope.keywords.join('、') || '综合高价值内容'}`,
      `笔记标题：${detail.title}`,
      `作者：${detail.author} · 类型：${detail.type} · 点赞：${detail.likesText || '未知'}`,
      `标签：${detail.tags.join('、') || '无'}`,
      `正文：\n${detail.description.slice(0, 1800) || '（无正文文字）'}`,
      commentsText ? `热门评论：\n${commentsText}` : '（无评论样本）',
    ].join('\n\n');

    try {
      const response = await this.llmBridge.generateText({
        system,
        prompt,
        frames,
        maxTokens: 900,
        signal,
      });
      const parsed = extractJsonObject<Partial<NoteAnalysisResult>>(response.text);
      if (parsed && typeof parsed.summary === 'string' && parsed.summary.trim()) {
        return {
          summary: parsed.summary.trim().slice(0, 400),
          keyTakeaways: Array.isArray(parsed.keyTakeaways)
            ? parsed.keyTakeaways.map(String).filter(Boolean).slice(0, 8)
            : [],
          visualHighlights: Array.isArray(parsed.visualHighlights)
            ? parsed.visualHighlights.map(String).filter(Boolean).slice(0, 6)
            : [],
          commentInsights: Array.isArray(parsed.commentInsights)
            ? parsed.commentInsights.map(String).filter(Boolean).slice(0, 6)
            : [],
          personalReflection: typeof parsed.personalReflection === 'string' ? parsed.personalReflection.trim().slice(0, 400) : '',
          shouldArchive: parsed.shouldArchive !== false,
          relevanceScore:
            typeof parsed.relevanceScore === 'number' && Number.isFinite(parsed.relevanceScore)
              ? Math.max(0, Math.min(100, Math.round(parsed.relevanceScore)))
              : 75,
          suggestedTags: Array.isArray(parsed.suggestedTags)
            ? parsed.suggestedTags.map(String).filter(Boolean).slice(0, 6)
            : [],
        };
      }
    } catch {
      // Gracefully fall back to heuristic analysis so observation still succeeds
    }

    return buildHeuristicAnalysis(detail);
  }
}
