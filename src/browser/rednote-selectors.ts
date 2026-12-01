import type {
  NoteMediaType,
  ObservationScope,
  RedNoteCard,
  RedNoteComment,
  RedNoteDetail,
} from '../types.js';

export const REDNOTE_ORIGIN = 'https://www.xiaohongshu.com';
export const REDNOTE_EXPLORE_URL = `${REDNOTE_ORIGIN}/explore`;

const ALLOWED_HOSTS = new Set([
  'www.xiaohongshu.com',
  'xiaohongshu.com',
  'xhslink.com',
]);

export const REDNOTE_CHANNEL_ALIASES: Record<string, string[]> = {
  推荐: ['推荐'],
  穿搭: ['穿搭'],
  美食: ['美食'],
  彩妆: ['彩妆'],
  影视: ['影视'],
  职场: ['职场'],
  情感: ['情感'],
  家居: ['家居'],
  游戏: ['游戏'],
  旅行: ['旅行'],
  健身: ['健身'],
  科技数码: ['科技数码', '科技', '数码'],
};

export function isValidRedNoteUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && ALLOWED_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function extractNoteIdFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    const match = /\/(?:explore|discovery\/item|user\/profile\/[^/]+)\/([a-f0-9]{16,32})/i.exec(parsed.pathname);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function normalizeCreatorUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^[a-f0-9]{16,32}$/i.test(trimmed)) {
    return `${REDNOTE_ORIGIN}/user/profile/${trimmed}`;
  }
  if (!isValidRedNoteUrl(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const match = /\/user\/profile\/([a-f0-9]{16,32})/i.exec(parsed.pathname);
    if (!match?.[1]) return null;
    return `${REDNOTE_ORIGIN}/user/profile/${match[1]}`;
  } catch {
    return null;
  }
}

export function extractCreatorIdFromUrl(rawUrl: string): string | null {
  const normalized = normalizeCreatorUrl(rawUrl);
  if (!normalized) return null;
  const match = /\/user\/profile\/([a-f0-9]{16,32})/i.exec(normalized);
  return match?.[1] ?? null;
}

export function parseCountText(text: string | number | null | undefined): number | null {
  if (typeof text === 'number' && Number.isFinite(text)) return Math.max(0, Math.round(text));
  if (typeof text !== 'string') return null;
  const cleaned = text.trim().replaceAll(',', '').replace(/\+$/, '');
  if (!cleaned) return null;
  const wanMatch = /^(\d+(?:\.\d+)?)\s*[万wW]$/.exec(cleaned);
  if (wanMatch?.[1]) return Math.round(Number(wanMatch[1]) * 10_000);
  const qianMatch = /^(\d+(?:\.\d+)?)\s*[千kK]$/.exec(cleaned);
  if (qianMatch?.[1]) return Math.round(Number(qianMatch[1]) * 1_000);
  const plain = /^(\d+)$/.exec(cleaned);
  if (plain?.[1]) return Number(plain[1]);
  return null;
}

export function normalizeNoteType(rawType: unknown): NoteMediaType {
  if (typeof rawType !== 'string') return 'unknown';
  const lower = rawType.toLowerCase();
  if (lower.includes('video')) return 'video';
  if (lower.includes('normal') || lower.includes('image') || lower.includes('photo')) return 'image';
  return 'unknown';
}

export function matchesObservationScope(
  candidate: Pick<RedNoteCard, 'title' | 'type' | 'likesCount'> & { description?: string; tags?: string[] },
  scope: Pick<ObservationScope, 'noteTypes' | 'minLikes' | 'excludeKeywords' | 'keywords'>,
  options: { requireKeywordMatch?: boolean } = {},
): { matched: boolean; reason: string } {
  if (scope.noteTypes !== 'all' && candidate.type !== 'unknown' && candidate.type !== scope.noteTypes) {
    return { matched: false, reason: `笔记类型（${candidate.type}）不在筛选范围（${scope.noteTypes}）内。` };
  }
  if (scope.minLikes > 0 && candidate.likesCount !== null && candidate.likesCount < scope.minLikes) {
    return { matched: false, reason: `点赞数（${candidate.likesCount}）低于门槛（${scope.minLikes}）。` };
  }
  const haystack = [
    candidate.title,
    candidate.description ?? '',
    ...(candidate.tags ?? []),
  ]
    .join(' ')
    .toLowerCase();

  for (const excluded of scope.excludeKeywords) {
    const token = excluded.trim().toLowerCase();
    if (token && haystack.includes(token)) {
      return { matched: false, reason: `命中排除词「${excluded}」。` };
    }
  }

  if (options.requireKeywordMatch && scope.keywords.length > 0) {
    const hit = scope.keywords.find((kw) => {
      const token = kw.trim().toLowerCase();
      return token && haystack.includes(token);
    });
    if (!hit) {
      return { matched: false, reason: '未命中自定义关键词范围。' };
    }
  }
  return { matched: true, reason: '符合自定义观察范围。' };
}

export function buildSearchUrl(keyword: string, sort: 'general' | 'popular' | 'latest' = 'general'): string {
  const params = new URLSearchParams({
    keyword: keyword.trim(),
    source: 'web_explore_feed',
  });
  if (sort === 'popular') params.set('sort', 'popularity_descending');
  if (sort === 'latest') params.set('sort', 'time_descending');
  return `${REDNOTE_ORIGIN}/search_result?${params.toString()}`;
}

export function extractHashtagsFromText(text: string): string[] {
  const tags = new Set<string>();
  const regex = /#([^#\s\n\[\]]{1,40})(?:\[话题\]#?)?/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const cleaned = match[1]?.trim();
    if (cleaned) tags.add(cleaned);
  }
  return [...tags];
}

// ---------- Passive API Response Parsers ----------

interface RawApiNoteCard {
  id?: string;
  note_id?: string;
  xsec_token?: string;
  note_card?: {
    note_id?: string;
    display_title?: string;
    title?: string;
    type?: string;
    user?: { nickname?: string; nick_name?: string; user_id?: string };
    interact_info?: { liked_count?: string | number };
    cover?: { url_default?: string; url_pre?: string };
  };
}

export function parseFeedOrSearchApiPayload(payload: unknown, source: string): RedNoteCard[] {
  if (!payload || typeof payload !== 'object') return [];
  const data = (payload as { data?: { items?: RawApiNoteCard[] } }).data;
  const items = Array.isArray(data?.items) ? data.items : [];
  const cards: RedNoteCard[] = [];
  for (const item of items) {
    const noteCard = item.note_card;
    const noteId = item.id || item.note_id || noteCard?.note_id;
    if (!noteId || !noteCard) continue;
    const title = (noteCard.display_title || noteCard.title || '').trim();
    const author = (noteCard.user?.nickname || noteCard.user?.nick_name || '').trim();
    const likesRaw = noteCard.interact_info?.liked_count ?? '';
    const likesText = String(likesRaw ?? '').trim();
    const xsec = item.xsec_token ? `?xsec_token=${encodeURIComponent(item.xsec_token)}&xsec_source=pc_feed` : '';
    cards.push({
      index: cards.length,
      noteId,
      title: title || '(无标题笔记)',
      author: author || '未知作者',
      authorId: noteCard.user?.user_id,
      likesText,
      likesCount: parseCountText(likesRaw),
      type: normalizeNoteType(noteCard.type),
      url: `${REDNOTE_ORIGIN}/explore/${noteId}${xsec}`,
      coverUrl: noteCard.cover?.url_default || noteCard.cover?.url_pre,
      source,
    });
  }
  return cards;
}

interface RawCommentItem {
  id?: string;
  content?: string;
  like_count?: string | number;
  create_time?: number;
  ip_location?: string;
  sub_comment_count?: string | number;
  user_info?: { nickname?: string; nick_name?: string };
}

export function parseCommentsApiPayload(payload: unknown): RedNoteComment[] {
  if (!payload || typeof payload !== 'object') return [];
  const comments = (payload as { data?: { comments?: RawCommentItem[] } }).data?.comments;
  if (!Array.isArray(comments)) return [];
  const result: RedNoteComment[] = [];
  for (const item of comments) {
    const content = (item.content || '').trim();
    if (!content) continue;
    const created = typeof item.create_time === 'number' && item.create_time > 0
      ? new Date(item.create_time).toISOString().slice(0, 16).replace('T', ' ')
      : '';
    result.push({
      commentId: item.id || `c-${result.length + 1}`,
      author: (item.user_info?.nickname || item.user_info?.nick_name || '小红书用户').trim(),
      content,
      likesText: String(item.like_count ?? '0'),
      timeText: created,
      ipLocation: item.ip_location || undefined,
      subCommentsCount: parseCountText(item.sub_comment_count) ?? 0,
    });
  }
  return result;
}

export function mergeComments(primary: RedNoteComment[], secondary: RedNoteComment[], maxCount: number): RedNoteComment[] {
  const seen = new Set<string>();
  const merged: RedNoteComment[] = [];
  for (const list of [primary, secondary]) {
    for (const item of list) {
      const dedupeKey = `${item.author}::${item.content.slice(0, 80)}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      merged.push(item);
      if (merged.length >= maxCount) return merged;
    }
  }
  return merged;
}

export function parseNoteDetailApiPayload(payload: unknown, fallbackUrl: string): Partial<RedNoteDetail> | null {
  if (!payload || typeof payload !== 'object') return null;
  const items = (payload as { data?: { items?: Array<{ id?: string; note_card?: Record<string, unknown> }> } }).data?.items;
  const first = Array.isArray(items) ? items[0] : undefined;
  const card = first?.note_card as
    | {
        note_id?: string;
        title?: string;
        desc?: string;
        type?: string;
        time?: number;
        ip_location?: string;
        user?: { nickname?: string; user_id?: string };
        tag_list?: Array<{ name?: string }>;
        image_list?: Array<{ url_default?: string; url_pre?: string }>;
        video?: { capa?: { duration?: number } };
        interact_info?: {
          liked_count?: string | number;
          collected_count?: string | number;
          comment_count?: string | number;
        };
      }
    | undefined;
  if (!card) return null;
  const noteId = first?.id || card.note_id || extractNoteIdFromUrl(fallbackUrl) || '';
  const desc = (card.desc || '').trim();
  const apiTags = Array.isArray(card.tag_list)
    ? card.tag_list.map((t) => (t.name || '').trim()).filter(Boolean)
    : [];
  const tags = [...new Set([...apiTags, ...extractHashtagsFromText(desc)])];
  const imageUrls = Array.isArray(card.image_list)
    ? card.image_list.map((img) => img.url_default || img.url_pre || '').filter(Boolean)
    : [];
  const likesRaw = card.interact_info?.liked_count ?? '';
  return {
    noteId,
    url: fallbackUrl,
    title: (card.title || '').trim(),
    description: desc,
    author: (card.user?.nickname || '').trim(),
    authorId: card.user?.user_id,
    authorUrl: card.user?.user_id ? `${REDNOTE_ORIGIN}/user/profile/${card.user.user_id}` : undefined,
    type: normalizeNoteType(card.type),
    tags,
    likesText: String(likesRaw),
    likesCount: parseCountText(likesRaw),
    collectsText: String(card.interact_info?.collected_count ?? ''),
    commentsText: String(card.interact_info?.comment_count ?? ''),
    publishTimeText:
      typeof card.time === 'number' && card.time > 0
        ? new Date(card.time).toISOString().slice(0, 16).replace('T', ' ')
        : '',
    ipLocation: card.ip_location || undefined,
    imageUrls,
    videoDurationSec: typeof card.video?.capa?.duration === 'number' ? card.video.capa.duration : null,
  };
}
