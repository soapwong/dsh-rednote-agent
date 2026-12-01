import { chromium, type BrowserContext, type Page, type Response } from 'playwright-core';
import type {
  CapturedFrame,
  CreatorProfile,
  GateStatus,
  RedNoteCard,
  RedNoteComment,
  RedNoteDetail,
  RuntimePaths,
} from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { detectBrowserExecutable } from './browser-finder.js';
import {
  buildSearchUrl,
  extractCreatorIdFromUrl,
  extractHashtagsFromText,
  extractNoteIdFromUrl,
  isValidRedNoteUrl,
  mergeComments,
  normalizeCreatorUrl,
  parseCommentsApiPayload,
  parseCountText,
  parseFeedOrSearchApiPayload,
  parseNoteDetailApiPayload,
  REDNOTE_CHANNEL_ALIASES,
  REDNOTE_EXPLORE_URL,
  REDNOTE_ORIGIN,
} from './rednote-selectors.js';

const LOGIN_TEXT_REGEX = /扫码登录|手机号登录|登录后查看|立即登录|小红书\s*APP\s*扫一扫/;
const CAPTCHA_TEXT_REGEX = /安全验证|拖动滑块|请完成验证|点击图中|访问受限|操作过于频繁/;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('操作已取消。'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('操作已取消。'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface RedNoteBrowserAdapter {
  isOpen(): boolean;
  openBrowser(signal?: AbortSignal): Promise<{ opened: boolean; url: string; gate: GateStatus; message: string }>;
  getStatus(signal?: AbortSignal): Promise<{
    browserOpen: boolean;
    url: string;
    title: string;
    gate: GateStatus;
    cachedCardsCount: number;
    currentNote: Pick<RedNoteDetail, 'noteId' | 'title' | 'author' | 'type' | 'url'> | null;
  }>;
  browseFeed(options?: { channel?: string; limit?: number; signal?: AbortSignal }): Promise<{
    channel: string;
    url: string;
    gate: GateStatus;
    cards: RedNoteCard[];
  }>;
  searchNotes(options: {
    keyword: string;
    sort?: 'general' | 'popular' | 'latest';
    limit?: number;
    signal?: AbortSignal;
  }): Promise<{
    keyword: string;
    url: string;
    gate: GateStatus;
    cards: RedNoteCard[];
  }>;
  openNote(options: {
    index?: number;
    url?: string;
    readComments?: boolean;
    maxComments?: number;
    signal?: AbortSignal;
  }): Promise<{
    gate: GateStatus;
    note: RedNoteDetail | null;
  }>;
  observeCurrentNote(options?: {
    maxFrames?: number;
    seconds?: number;
    signal?: AbortSignal;
  }): Promise<{
    gate: GateStatus;
    note: RedNoteDetail | null;
    frames: CapturedFrame[];
    observationSummary: string;
  }>;
  readComments(options?: {
    maxCount?: number;
    signal?: AbortSignal;
  }): Promise<{
    gate: GateStatus;
    noteId: string | null;
    comments: RedNoteComment[];
  }>;
  browseCreator(options: {
    creatorUrl: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<{
    gate: GateStatus;
    profile: CreatorProfile | null;
  }>;
  captureScreenshot(signal?: AbortSignal): Promise<{
    url: string;
    gate: GateStatus;
    frames: CapturedFrame[];
  }>;
  assistFillComment(options: {
    text: string;
    signal?: AbortSignal;
  }): Promise<{
    filled: boolean;
    submitted: false;
    gate: GateStatus;
    message: string;
  }>;
  getCurrentNote(): RedNoteDetail | null;
  close(): Promise<void>;
}

export class RedNoteSession implements RedNoteBrowserAdapter {
  private readonly paths: RuntimePaths;
  private readonly settingsStore: SettingsStore;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private actionChain: Promise<void> = Promise.resolve();

  private cachedCards: RedNoteCard[] = [];
  private currentNote: RedNoteDetail | null = null;
  private capturedFeedCards: RedNoteCard[] = [];
  private capturedNoteDetails = new Map<string, Partial<RedNoteDetail>>();
  private capturedCommentsByNote = new Map<string, RedNoteComment[]>();

  constructor(paths: RuntimePaths, settingsStore: SettingsStore) {
    this.paths = paths;
    this.settingsStore = settingsStore;
  }

  isOpen(): boolean {
    return Boolean(this.context && this.page && !this.page.isClosed());
  }

  getCurrentNote(): RedNoteDetail | null {
    return this.currentNote ? structuredClone(this.currentNote) : null;
  }

  private async withLock<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const previous = this.actionChain;
    let release!: () => void;
    this.actionChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      signal?.throwIfAborted();
      return await task();
    } finally {
      release();
    }
  }

  private attachPassiveListeners(page: Page): void {
    page.on('response', (response: Response) => {
      void this.capturePassiveResponse(response);
    });
  }

  private async capturePassiveResponse(response: Response): Promise<void> {
    try {
      const url = response.url();
      if (!url.includes('/api/sns/web/')) return;
      if (response.status() !== 200) return;
      const contentType = response.headers()['content-type'] || '';
      if (!contentType.includes('application/json')) return;
      const payload = await response.json().catch(() => null);
      if (!payload) return;

      if (url.includes('/homefeed') || url.includes('/search/notes')) {
        const source = url.includes('/search/notes') ? 'search' : 'explore';
        const cards = parseFeedOrSearchApiPayload(payload, source);
        if (cards.length > 0) {
          this.capturedFeedCards = cards;
        }
      } else if (url.includes('/v1/feed')) {
        const parsed = parseNoteDetailApiPayload(payload, this.page?.url() || REDNOTE_EXPLORE_URL);
        if (parsed?.noteId) {
          this.capturedNoteDetails.set(parsed.noteId, parsed);
        }
      } else if (url.includes('/comment/page')) {
        const parsedComments = parseCommentsApiPayload(payload);
        if (parsedComments.length > 0) {
          const urlObj = new URL(url);
          const noteId = urlObj.searchParams.get('note_id') || this.currentNote?.noteId || 'active';
          const existing = this.capturedCommentsByNote.get(noteId) ?? [];
          this.capturedCommentsByNote.set(noteId, mergeComments(existing, parsedComments, 60));
        }
      }
    } catch {
      // Passive observer never disrupts browsing
    }
  }

  private async ensurePage(signal?: AbortSignal): Promise<Page> {
    signal?.throwIfAborted();
    if (this.context && this.page && !this.page.isClosed()) {
      return this.page;
    }

    const settings = this.settingsStore.get();
    const detected = detectBrowserExecutable(settings.browser.executablePath);
    if (!detected) {
      throw new Error(
        '未找到可用的 Microsoft Edge 或 Google Chrome 浏览器。请安装 Edge/Chrome，或在「设置 → 小红书工作台 → 诊断与用量」中指定浏览器路径。',
      );
    }

    const args = ['--disable-infobars'];
    if (settings.schedule.silentWindow) {
      args.push('--mute-audio');
    }

    this.context = await chromium.launchPersistentContext(this.paths.browserProfileDir, {
      executablePath: detected.executablePath,
      headless: false,
      viewport: {
        width: settings.browser.viewportWidth,
        height: settings.browser.viewportHeight,
      },
      args,
    });

    this.context.on('close', () => {
      this.context = null;
      this.page = null;
    });

    const pages = this.context.pages();
    const page = pages[0] ?? (await this.context.newPage());
    this.attachPassiveListeners(page);
    this.page = page;
    return page;
  }

  private async inspectGate(page: Page): Promise<GateStatus> {
    try {
      const probe = await page.evaluate(() => {
        const isVisible = (el: Element | null): boolean => {
          if (!el) return false;
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const modalSelectors = [
          '.login-modal',
          '[class*="login-container"]',
          '[class*="LoginModal"]',
          '.captcha-container',
          '[id*="captcha"]',
          '[class*="captcha"]',
          '.reds-modal',
        ];
        const modalTexts: string[] = [];
        for (const selector of modalSelectors) {
          for (const el of document.querySelectorAll(selector)) {
            if (isVisible(el)) {
              modalTexts.push((el.textContent || '').slice(0, 300));
            }
          }
        }
        const bodySample = (document.body?.innerText || '').slice(0, 1200);
        return {
          url: window.location.href,
          modalText: modalTexts.join('\n'),
          bodySample,
        };
      });

      const combined = `${probe.modalText}\n${probe.bodySample}`;
      const verificationRequired =
        /captcha|verify|security/i.test(probe.url) || CAPTCHA_TEXT_REGEX.test(combined);
      const loginRequired =
        /\/login\b/i.test(probe.url) ||
        LOGIN_TEXT_REGEX.test(probe.modalText) ||
        (LOGIN_TEXT_REGEX.test(probe.bodySample) && !probe.url.includes('/explore/'));

      if (verificationRequired) {
        return {
          loginRequired,
          verificationRequired: true,
          message: '小红书页面出现安全验证，请在专用浏览器窗口手动完成后重试。',
        };
      }
      if (loginRequired) {
        return {
          loginRequired: true,
          verificationRequired: false,
          message: '小红书当前需要登录，请在专用浏览器窗口扫码或手动登录后继续。',
        };
      }
      return { loginRequired: false, verificationRequired: false };
    } catch {
      return { loginRequired: false, verificationRequired: false };
    }
  }

  private async extractVisibleCardsFromDom(page: Page, source: string, limit: number): Promise<RedNoteCard[]> {
    const domCards = await page.evaluate(
      ({ origin, maxItems }) => {
        const cards: Array<{
          noteId: string;
          title: string;
          author: string;
          likesText: string;
          isVideo: boolean;
          url: string;
          coverUrl: string;
        }> = [];
        const seen = new Set<string>();
        const sections = document.querySelectorAll('section.note-item, .feeds-container section, [class*="note-item"]');
        for (const el of sections) {
          const link = el.querySelector<HTMLAnchorElement>('a.cover, a[href*="/explore/"], a[href*="/search_result/"], a[href*="/discovery/item/"]');
          const href = link?.getAttribute('href') || '';
          const fullUrl = href.startsWith('http') ? href : href ? `${origin}${href.startsWith('/') ? '' : '/'}${href}` : '';
          const idMatch = /\/(?:explore|discovery\/item|search_result)\/([a-f0-9]{16,32})/i.exec(fullUrl);
          const noteId = idMatch?.[1] || el.getAttribute('data-note-id') || '';
          if (!noteId || seen.has(noteId)) continue;
          seen.add(noteId);

          const titleEl = el.querySelector('.title, a.title, .footer .title, span[class*="title"]');
          const authorEl = el.querySelector('.author-wrapper .name, .author .name, a.author span, [class*="author"] [class*="name"]');
          const likesEl = el.querySelector('.like-wrapper .count, span.count, [class*="like"] [class*="count"]');
          const imgEl = el.querySelector<HTMLImageElement>('img');
          const hasVideoIcon = Boolean(el.querySelector('.play-icon, [class*="play-icon"], svg[class*="video"]'));

          cards.push({
            noteId,
            title: (titleEl?.textContent || '').trim() || '(无标题笔记)',
            author: (authorEl?.textContent || '').trim() || '未知作者',
            likesText: (likesEl?.textContent || '').trim(),
            isVideo: hasVideoIcon,
            url: fullUrl || `${origin}/explore/${noteId}`,
            coverUrl: imgEl?.src || '',
          });
          if (cards.length >= maxItems) break;
        }
        return cards;
      },
      { origin: REDNOTE_ORIGIN, maxItems: limit },
    );

    return domCards.map((card, index) => ({
      index,
      noteId: card.noteId,
      title: card.title,
      author: card.author,
      likesText: card.likesText,
      likesCount: parseCountText(card.likesText),
      type: card.isVideo ? 'video' : 'image',
      url: card.url,
      coverUrl: card.coverUrl || undefined,
      source,
    }));
  }

  private mergeCardLists(domCards: RedNoteCard[], apiCards: RedNoteCard[], limit: number): RedNoteCard[] {
    const apiMap = new Map(apiCards.map((c) => [c.noteId, c]));
    const result: RedNoteCard[] = [];
    const seen = new Set<string>();

    for (const card of domCards) {
      const enriched = apiMap.get(card.noteId);
      seen.add(card.noteId);
      result.push({
        ...card,
        index: result.length,
        title: card.title !== '(无标题笔记)' ? card.title : enriched?.title || card.title,
        author: card.author !== '未知作者' ? card.author : enriched?.author || card.author,
        authorId: enriched?.authorId ?? card.authorId,
        likesText: card.likesText || enriched?.likesText || '',
        likesCount: card.likesCount ?? enriched?.likesCount ?? null,
        type: enriched?.type && enriched.type !== 'unknown' ? enriched.type : card.type,
        url: card.url.includes('xsec_token') ? card.url : enriched?.url || card.url,
        coverUrl: card.coverUrl || enriched?.coverUrl,
      });
      if (result.length >= limit) return result;
    }

    for (const card of apiCards) {
      if (seen.has(card.noteId)) continue;
      seen.add(card.noteId);
      result.push({ ...card, index: result.length });
      if (result.length >= limit) return result;
    }
    return result;
  }

  private async extractNoteDetailFromDom(page: Page, sourceChannel?: string): Promise<RedNoteDetail | null> {
    const raw = await page.evaluate(() => {
      const textOf = (selectors: string[]): string => {
        for (const s of selectors) {
          const el = document.querySelector(s);
          const t = el?.textContent?.trim();
          if (t) return t;
        }
        return '';
      };

      const title = textOf(['#detail-title', '.note-content .title', '[class*="detail-title"]']);
      const description = textOf(['#detail-desc', '.note-content .desc', '[class*="note-text"]']);
      const author = textOf(['.author-wrapper .username', '.author-container .username', 'a.name', '[class*="author"] .username']);
      const authorLink = document.querySelector<HTMLAnchorElement>('.author-wrapper a[href*="/user/profile/"], .author-container a[href*="/user/profile/"]');
      const publishTimeText = textOf(['.bottom-container .date', '.date', '[class*="date"]']);

      const engageCounts = [...document.querySelectorAll('.interact-container .count, .engage-bar .count, [class*="engage"] span.count')]
        .map((el) => (el.textContent || '').trim());

      const tagTexts = [...document.querySelectorAll('#hash-tag, a.tag, [id*="hash-tag"]')]
        .map((el) => (el.textContent || '').trim().replace(/^#/, ''))
        .filter(Boolean);

      const imageUrls = [...document.querySelectorAll('.swiper-slide img, .media-container img, .note-slider-img img')]
        .map((img) => (img as HTMLImageElement).src || '')
        .filter((src) => src.startsWith('http'));

      const videoEl = document.querySelector<HTMLVideoElement>('video');
      const hasVideo = Boolean(videoEl);
      const videoDurationSec =
        videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0
          ? Math.round(videoEl.duration)
          : null;

      return {
        url: window.location.href,
        title,
        description,
        author,
        authorHref: authorLink?.getAttribute('href') || '',
        publishTimeText,
        likesText: engageCounts[0] || '',
        collectsText: engageCounts[1] || '',
        commentsText: engageCounts[2] || '',
        tags: [...new Set(tagTexts)],
        imageUrls: [...new Set(imageUrls)],
        hasVideo,
        videoDurationSec,
      };
    });

    const noteId = extractNoteIdFromUrl(raw.url) || this.currentNote?.noteId;
    if (!noteId && !raw.title && !raw.description) return null;

    const apiCached = noteId ? this.capturedNoteDetails.get(noteId) : undefined;
    const mergedDesc = raw.description || apiCached?.description || '';
    const mergedTags = [
      ...new Set([
        ...raw.tags,
        ...(apiCached?.tags ?? []),
        ...extractHashtagsFromText(mergedDesc),
      ]),
    ];
    const likesText = raw.likesText || apiCached?.likesText || '';

    return {
      noteId: noteId || `note-${Date.now()}`,
      url: raw.url,
      title: raw.title || apiCached?.title || '(无标题笔记)',
      description: mergedDesc,
      author: raw.author || apiCached?.author || '未知作者',
      authorId: apiCached?.authorId || (raw.authorHref ? extractCreatorIdFromUrl(`${REDNOTE_ORIGIN}${raw.authorHref}`) ?? undefined : undefined),
      authorUrl:
        raw.authorHref
          ? (raw.authorHref.startsWith('http') ? raw.authorHref : `${REDNOTE_ORIGIN}${raw.authorHref}`)
          : apiCached?.authorUrl,
      type: raw.hasVideo ? 'video' : apiCached?.type && apiCached.type !== 'unknown' ? apiCached.type : 'image',
      tags: mergedTags,
      likesText,
      likesCount: parseCountText(likesText) ?? apiCached?.likesCount ?? null,
      collectsText: raw.collectsText || apiCached?.collectsText || '',
      commentsText: raw.commentsText || apiCached?.commentsText || '',
      publishTimeText: raw.publishTimeText || apiCached?.publishTimeText || '',
      ipLocation: apiCached?.ipLocation,
      imageUrls: raw.imageUrls.length > 0 ? raw.imageUrls : (apiCached?.imageUrls ?? []),
      videoDurationSec: raw.videoDurationSec ?? apiCached?.videoDurationSec ?? null,
      comments: [],
      observedAt: new Date().toISOString(),
      sourceChannel,
    };
  }

  private async extractCommentsFromDom(page: Page, maxCount: number): Promise<RedNoteComment[]> {
    const items = await page.evaluate((limit) => {
      const results: Array<{
        commentId: string;
        author: string;
        content: string;
        likesText: string;
        timeText: string;
      }> = [];
      const nodes = document.querySelectorAll('.comment-item, .parent-comment, [class*="comment-item"]');
      let idx = 0;
      for (const node of nodes) {
        const author = (node.querySelector('.author .name, a.name, .user-name')?.textContent || '').trim();
        const content = (node.querySelector('.content .note-text, .content, .comment-text')?.textContent || '').trim();
        const likesText = (node.querySelector('.like-wrapper .count, .like .count')?.textContent || '').trim();
        const timeText = (node.querySelector('.date, .time, .info .date')?.textContent || '').trim();
        if (!content) continue;
        idx += 1;
        results.push({
          commentId: node.getAttribute('id') || `dom-c-${idx}`,
          author: author || '小红书用户',
          content,
          likesText: likesText || '0',
          timeText,
        });
        if (results.length >= limit) break;
      }
      return results;
    }, maxCount);
    return items;
  }

  async openBrowser(signal?: AbortSignal) {
    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      const current = page.url();
      if (!current || current === 'about:blank' || !isValidRedNoteUrl(current)) {
        await page.goto(REDNOTE_EXPLORE_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await sleep(1200, signal);
      }
      await page.bringToFront().catch(() => {});
      const gate = await this.inspectGate(page);
      return {
        opened: true,
        url: page.url(),
        gate,
        message: gate.loginRequired || gate.verificationRequired
          ? gate.message || '已打开小红书专用窗口，请先完成登录或验证。'
          : '已打开小红书专用持久化窗口，未自动启动巡检。',
      };
    }, signal);
  }

  async getStatus(signal?: AbortSignal) {
    return this.withLock(async () => {
      if (!this.isOpen() || !this.page) {
        return {
          browserOpen: false,
          url: '',
          title: '',
          gate: { loginRequired: false, verificationRequired: false },
          cachedCardsCount: this.cachedCards.length,
          currentNote: this.currentNote
            ? {
                noteId: this.currentNote.noteId,
                title: this.currentNote.title,
                author: this.currentNote.author,
                type: this.currentNote.type,
                url: this.currentNote.url,
              }
            : null,
        };
      }
      const gate = await this.inspectGate(this.page);
      const title = await this.page.title().catch(() => '');
      return {
        browserOpen: true,
        url: this.page.url(),
        title,
        gate,
        cachedCardsCount: this.cachedCards.length,
        currentNote: this.currentNote
          ? {
              noteId: this.currentNote.noteId,
              title: this.currentNote.title,
              author: this.currentNote.author,
              type: this.currentNote.type,
              url: this.currentNote.url,
            }
          : null,
      };
    }, signal);
  }

  async browseFeed(options: { channel?: string; limit?: number; signal?: AbortSignal } = {}) {
    const { channel = '推荐', limit = 15, signal } = options;
    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      this.capturedFeedCards = [];
      await page.goto(REDNOTE_EXPLORE_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await sleep(1800, signal);

      const gate = await this.inspectGate(page);
      if (gate.loginRequired || gate.verificationRequired) {
        return { channel, url: page.url(), gate, cards: [] };
      }

      if (channel && channel !== '推荐') {
        const aliases = REDNOTE_CHANNEL_ALIASES[channel] ?? [channel];
        for (const label of aliases) {
          const tab = page.locator(`.channel-container .channel, [class*="channel"]`).filter({ hasText: label }).first();
          if ((await tab.count()) > 0) {
            await tab.click({ timeout: 5_000 }).catch(() => {});
            await sleep(1600, signal);
            break;
          }
        }
      }

      const domCards = await this.extractVisibleCardsFromDom(page, `channel:${channel}`, limit);
      const merged = this.mergeCardLists(domCards, this.capturedFeedCards, limit);
      this.cachedCards = merged;
      return {
        channel,
        url: page.url(),
        gate: await this.inspectGate(page),
        cards: merged,
      };
    }, signal);
  }

  async searchNotes(options: {
    keyword: string;
    sort?: 'general' | 'popular' | 'latest';
    limit?: number;
    signal?: AbortSignal;
  }) {
    const { keyword, sort = 'general', limit = 15, signal } = options;
    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      this.capturedFeedCards = [];
      const targetUrl = buildSearchUrl(keyword, sort);
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await sleep(2000, signal);

      const gate = await this.inspectGate(page);
      if (gate.loginRequired || gate.verificationRequired) {
        return { keyword, url: page.url(), gate, cards: [] };
      }

      const domCards = await this.extractVisibleCardsFromDom(page, `search:${keyword}`, limit);
      const merged = this.mergeCardLists(domCards, this.capturedFeedCards, limit);
      this.cachedCards = merged;
      return {
        keyword,
        url: page.url(),
        gate: await this.inspectGate(page),
        cards: merged,
      };
    }, signal);
  }

  async openNote(options: {
    index?: number;
    url?: string;
    readComments?: boolean;
    maxComments?: number;
    signal?: AbortSignal;
  }) {
    const { index, url, readComments = true, maxComments = 15, signal } = options;
    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      let targetUrl = url?.trim();
      let sourceChannel: string | undefined;

      if (index !== undefined) {
        const card = this.cachedCards[index];
        if (!card) {
          throw new Error(`索引 ${index} 超出当前已读取笔记列表范围（共 ${this.cachedCards.length} 条）。`);
        }
        targetUrl = card.url;
        sourceChannel = card.source;
      }

      if (!targetUrl || !isValidRedNoteUrl(targetUrl)) {
        throw new Error('请提供有效的小红书笔记链接，或先执行 browse/search 后按索引打开。');
      }

      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await sleep(1800, signal);

      const gate = await this.inspectGate(page);
      if (gate.loginRequired || gate.verificationRequired) {
        return { gate, note: null };
      }

      const detail = await this.extractNoteDetailFromDom(page, sourceChannel);
      if (!detail) {
        return { gate, note: null };
      }

      if (readComments) {
        const apiComments = this.capturedCommentsByNote.get(detail.noteId) ?? [];
        const domComments = await this.extractCommentsFromDom(page, maxComments);
        detail.comments = mergeComments(apiComments, domComments, maxComments);
      }

      this.currentNote = detail;
      return { gate, note: structuredClone(detail) };
    }, signal);
  }

  async observeCurrentNote(options: { maxFrames?: number; seconds?: number; signal?: AbortSignal } = {}) {
    const maxFrames = Math.max(1, Math.min(6, options.maxFrames ?? 4));
    const seconds = Math.max(1, Math.min(10, options.seconds ?? 4));
    const { signal } = options;

    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      const gate = await this.inspectGate(page);
      if (gate.loginRequired || gate.verificationRequired) {
        return {
          gate,
          note: this.currentNote ? structuredClone(this.currentNote) : null,
          frames: [],
          observationSummary: gate.message || '当前存在登录或安全验证遮挡，未采集任何画面。',
        };
      }

      const detail = (await this.extractNoteDetailFromDom(page, this.currentNote?.sourceChannel)) ?? this.currentNote;
      if (detail) {
        const apiComments = this.capturedCommentsByNote.get(detail.noteId) ?? [];
        const domComments = await this.extractCommentsFromDom(page, 10);
        detail.comments = mergeComments(detail.comments, mergeComments(apiComments, domComments, 10), 15);
        this.currentNote = detail;
      }

      const frames: CapturedFrame[] = [];
      const captureFrame = async (label: string, idx: number): Promise<boolean> => {
        signal?.throwIfAborted();
        const midGate = await this.inspectGate(page);
        if (midGate.loginRequired || midGate.verificationRequired) {
          return false;
        }
        const mediaLocator = page.locator('.media-container, .note-slider, .swiper, video').first();
        let buffer: Buffer;
        if ((await mediaLocator.count()) > 0 && (await mediaLocator.isVisible().catch(() => false))) {
          buffer = await mediaLocator.screenshot({ type: 'jpeg', quality: 78 });
        } else {
          buffer = await page.screenshot({ type: 'jpeg', quality: 75 });
        }
        frames.push({
          mimeType: 'image/jpeg',
          data: buffer.toString('base64'),
          label,
          index: idx,
          timestampMs: Date.now(),
        });
        return true;
      };

      if (detail?.type === 'video') {
        const sampleCount = Math.min(maxFrames, Math.max(2, Math.ceil(seconds / 2)));
        const intervalMs = Math.max(600, Math.round((seconds * 1000) / sampleCount));
        for (let i = 0; i < sampleCount; i++) {
          const ok = await captureFrame(`视频采样帧 ${i + 1}/${sampleCount}`, i + 1);
          if (!ok) break;
          if (i < sampleCount - 1) await sleep(intervalMs, signal);
        }
      } else {
        const totalImages = Math.max(1, detail?.imageUrls.length ?? 1);
        const targetSlides = Math.min(maxFrames, totalImages);
        for (let i = 0; i < targetSlides; i++) {
          const ok = await captureFrame(`图文轮播第 ${i + 1} 张`, i + 1);
          if (!ok) break;
          if (i < targetSlides - 1) {
            const nextBtn = page.locator('.arrow-controller.right, .swiper-button-next, [class*="right-arrow"]').first();
            if ((await nextBtn.count()) > 0 && (await nextBtn.isVisible().catch(() => false))) {
              await nextBtn.click({ timeout: 3_000 }).catch(() => {});
              await sleep(650, signal);
            } else {
              break;
            }
          }
        }
      }

      const finalGate = await this.inspectGate(page);
      const summary =
        detail?.type === 'video'
          ? `已对视频笔记采样 ${frames.length} 帧真实画面（观察约 ${seconds} 秒，未包含音轨转写）。`
          : `已对图文笔记采样 ${frames.length} 张真实画面（共检测到 ${detail?.imageUrls.length ?? frames.length} 张图）。`;

      return {
        gate: finalGate,
        note: detail ? structuredClone(detail) : null,
        frames: finalGate.loginRequired || finalGate.verificationRequired ? [] : frames,
        observationSummary: summary,
      };
    }, signal);
  }

  async readComments(options: { maxCount?: number; signal?: AbortSignal } = {}) {
    const maxCount = Math.max(1, Math.min(50, options.maxCount ?? 20));
    const { signal } = options;

    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      const gate = await this.inspectGate(page);
      if (gate.loginRequired || gate.verificationRequired) {
        return { gate, noteId: this.currentNote?.noteId ?? null, comments: [] };
      }

      // Gently scroll comment list to trigger lazy-loading
      for (let i = 0; i < 3; i++) {
        await page
          .evaluate(() => {
            const scroller =
              document.querySelector('.note-scroller, .comments-container, .interaction-container') ||
              document.scrollingElement;
            if (scroller) scroller.scrollTop += 650;
          })
          .catch(() => {});
        await sleep(550, signal);
      }

      const noteId = extractNoteIdFromUrl(page.url()) || this.currentNote?.noteId || null;
      const apiComments = noteId ? (this.capturedCommentsByNote.get(noteId) ?? []) : [];
      const domComments = await this.extractCommentsFromDom(page, maxCount);
      const merged = mergeComments(apiComments, domComments, maxCount);

      if (this.currentNote && (!noteId || this.currentNote.noteId === noteId)) {
        this.currentNote.comments = merged;
      }

      return { gate, noteId, comments: merged };
    }, signal);
  }

  async browseCreator(options: { creatorUrl: string; limit?: number; signal?: AbortSignal }) {
    const { creatorUrl, limit = 12, signal } = options;
    return this.withLock(async () => {
      const normalized = normalizeCreatorUrl(creatorUrl);
      if (!normalized) {
        throw new Error('博主链接或 ID 无效，请提供 xiaohongshu.com/user/profile/<id> 或 24 位用户 ID。');
      }
      const page = await this.ensurePage(signal);
      await page.goto(normalized, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await sleep(1800, signal);

      const gate = await this.inspectGate(page);
      if (gate.loginRequired || gate.verificationRequired) {
        return { gate, profile: null };
      }

      const meta = await page.evaluate(() => {
        const name = (document.querySelector('.user-name, .user-nickname, [class*="user-name"]')?.textContent || '').trim();
        const bio = (document.querySelector('.user-desc, [class*="user-desc"]')?.textContent || '').trim();
        const stats = [...document.querySelectorAll('.user-interactions .count, .data-info .count')].map((el) =>
          (el.textContent || '').trim(),
        );
        return {
          name: name || '未知博主',
          bio,
          followersText: stats[1] || '',
          likesAndCollectsText: stats[2] || '',
        };
      });

      const notes = await this.extractVisibleCardsFromDom(page, `creator:${meta.name}`, limit);
      this.cachedCards = notes;
      const userId = extractCreatorIdFromUrl(normalized) || '';

      return {
        gate,
        profile: {
          userId,
          name: meta.name,
          url: normalized,
          bio: meta.bio,
          followersText: meta.followersText,
          likesAndCollectsText: meta.likesAndCollectsText,
          notes,
          observedAt: new Date().toISOString(),
        },
      };
    }, signal);
  }

  async captureScreenshot(signal?: AbortSignal) {
    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      const gate = await this.inspectGate(page);
      if (gate.loginRequired || gate.verificationRequired) {
        return { url: page.url(), gate, frames: [] };
      }
      const buffer = await page.screenshot({ type: 'jpeg', quality: 78 });
      return {
        url: page.url(),
        gate,
        frames: [
          {
            mimeType: 'image/jpeg' as const,
            data: buffer.toString('base64'),
            label: '当前页面截图',
            index: 1,
            timestampMs: Date.now(),
          },
        ],
      };
    }, signal);
  }

  async assistFillComment(options: { text: string; signal?: AbortSignal }) {
    const cleaned = options.text.trim();
    if (!cleaned) {
      throw new Error('填入评论框的草稿内容不能为空。');
    }
    return this.withLock(async () => {
      const page = await this.ensurePage(options.signal);
      const gate = await this.inspectGate(page);
      if (gate.loginRequired || gate.verificationRequired) {
        return {
          filled: false,
          submitted: false as const,
          gate,
          message: gate.message || '当前存在登录或验证遮挡，未填入草稿。',
        };
      }

      const composer = page
        .locator('#content-textarea, p.content-input, [contenteditable="true"][id*="content"], textarea[placeholder*="说点什么"]')
        .first();

      if ((await composer.count()) === 0) {
        // Try clicking the "说点什么" placeholder trigger first (does not submit anything)
        const trigger = page.locator('.inner-when-not-active, [class*="comment-input"], text=说点什么').first();
        if ((await trigger.count()) > 0) {
          await trigger.click({ timeout: 3_000 }).catch(() => {});
          await sleep(400, options.signal);
        }
      }

      if ((await composer.count()) === 0 || !(await composer.isVisible().catch(() => false))) {
        return {
          filled: false,
          submitted: false as const,
          gate,
          message: '当前页面未找到可见的小红书评论输入框，请确认已打开目标笔记详情页。草稿已保留在草稿箱中。',
        };
      }

      await composer.click({ timeout: 3_000 });
      await composer.fill(cleaned).catch(async () => {
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.insertText(cleaned);
      });
      await page.bringToFront().catch(() => {});

      return {
        filled: true,
        submitted: false as const,
        gate,
        message: '已将选定草稿填入小红书评论输入框（未点击发送）。请在浏览器中核对内容后自行决定是否发布。',
      };
    }, options.signal);
  }

  async close(): Promise<void> {
    const ctx = this.context;
    this.context = null;
    this.page = null;
    if (ctx) {
      await ctx.close().catch(() => {});
    }
  }
}
