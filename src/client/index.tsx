import React, { useEffect, useRef, useState } from 'react';
import type {
  DiagnosticsReport,
  DraftItem,
  DraftKind,
  DraftStatus,
  FeatureSwitches,
  NoteTypeFilter,
  PatrolRunSummary,
  RedNoteSettings,
  ScopeSource,
  StructuredNoteRecord,
} from '../types.js';

declare function require(id: string): any;

interface UiPrimitives {
  Button?: React.ComponentType<any>;
  Input?: React.ComponentType<any>;
}

const primitives: UiPrimitives = (() => {
  try {
    return require('@deepseek-ai/dsh-client-ui-primitives') as UiPrimitives;
  } catch {
    return {};
  }
})();

const PREFIX = '/api/rednote-agent';
const RPC_CHANNEL = '/rednote-settings';
const CSRF_HEADER = 'x-rednote-csrf-token';

interface StatePayload {
  token?: string;
  today: string;
  settings: RedNoteSettings;
  browser: {
    browserOpen: boolean;
    url: string;
    title: string;
    gate: { loginRequired: boolean; verificationRequired: boolean; message?: string };
    cachedCardsCount: number;
    currentNote: { noteId: string; title: string; author: string; type: string; url: string } | null;
  };
  modelCatalog: {
    available: boolean;
    configured: boolean;
    provider: string;
    model: string;
    supportsImages: boolean | null;
    providers: Array<{ id: string; name: string }>;
    models: Array<{ id: string; name: string; provider: string; supportsImages: boolean }>;
    catalogErrors?: Array<{ provider: string; message: string }>;
  };
  patrol: {
    running: boolean;
    schedulerActive: boolean;
    currentRun: PatrolRunSummary | null;
    lastRun: PatrolRunSummary | null;
    blockedReason: string;
    nextCheckAt: string | null;
  };
  scheduleWindow: { allowed: boolean; reason: string; date: string };
  quota: { ok: boolean; reason: string };
  usage: {
    today: {
      date: string;
      observedNotes: number;
      activeSeconds: number;
      modelRequests: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      unknownTokenRequests: number;
      byModel: Record<string, { requests: number; inputTokens: number; outputTokens: number; totalTokens: number }>;
    };
    inFlight: number;
  };
  notes: StructuredNoteRecord[];
  observedToday: Array<{ noteId: string; title: string; author: string; url: string; likesText: string; summary: string }>;
  drafts: DraftItem[];
  reports: { today: string; availableDates: string[] };
}

interface TransportRpc {
  call?: (channel: string, method: string, payload: Record<string, unknown>, signal?: AbortSignal) => Promise<any>;
}

function createApiClient(rpc?: TransportRpc) {
  let csrfToken = '';

  async function request<T = any>(route: string, body?: Record<string, unknown>): Promise<T> {
    const carrier = (globalThis as any).__DSH_TRANSPORT__;
    const loc = globalThis.location;
    const isLocalHttp =
      loc && ['http:', 'https:'].includes(loc.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(loc.hostname);
    const isDesktopApp = loc && ['dsh-app:', 'dsh:'].includes(loc.protocol) && loc.hostname === 'app';
    const fetcher: typeof fetch | null =
      typeof carrier?.fetch === 'function'
        ? carrier.fetch.bind(carrier)
        : (isLocalHttp || isDesktopApp) && typeof globalThis.fetch === 'function'
          ? globalThis.fetch.bind(globalThis)
          : null;

    const effectiveRpc: TransportRpc | undefined = rpc ?? carrier?.rpc;
    const isWrite = body !== undefined;
    if (isWrite && !csrfToken) {
      throw new Error('请先点击「刷新状态」获取当前会话令牌。');
    }

    const signal = AbortSignal.timeout(route === '/patrol/run' ? 120_000 : 30_000);

    let status = 200;
    let payload: any;

    if (!fetcher && typeof effectiveRpc?.call === 'function') {
      const reply = await effectiveRpc.call(
        RPC_CHANNEL,
        'request',
        { path: route, ...(isWrite ? { input: body, token: csrfToken } : {}) },
        signal,
      );
      if (!reply?.ok || !reply.value) {
        throw new Error(reply?.error?.message || 'DSH 设置 RPC 通道通信失败。');
      }
      status = reply.value.status;
      payload = reply.value.body;
    } else if (fetcher) {
      const res = await fetcher(PREFIX + route, {
        method: isWrite ? 'POST' : 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
        headers: {
          'content-type': 'application/json',
          ...(isWrite ? { [CSRF_HEADER]: csrfToken } : {}),
        },
        ...(isWrite ? { body: JSON.stringify(body) } : {}),
      });
      status = res.status;
      payload = await res.json().catch(() => {
        throw new Error(`设置接口未返回 JSON（HTTP ${res.status}），请确认 dsh-rednote-agent 后端已启用。`);
      });
    } else {
      throw new Error('当前 DSH 页面没有可用的设置通信通道，请完全退出后重启 DSH。');
    }

    if (status < 200 || status >= 300) {
      throw new Error(payload?.error || `操作失败（HTTP ${status}）。`);
    }

    if (route === '/state' && typeof payload?.token === 'string') {
      csrfToken = payload.token;
    }
    return payload as T;
  }

  return { request };
}

function splitLines(text: string): string[] {
  return text
    .split(/[\n,;，；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

const styles = {
  container: { display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 940, paddingBottom: 36 } as React.CSSProperties,
  row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } as React.CSSProperties,
  col: { display: 'flex', flexDirection: 'column', gap: 8 } as React.CSSProperties,
  card: {
    border: '1px solid var(--dsw-alias-border-l2, #d8dce3)',
    borderRadius: 10,
    padding: 14,
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    background: 'var(--dsw-alias-bg-base, transparent)',
  } as React.CSSProperties,
  muted: { color: 'var(--dsw-alias-label-tertiary, #6b7280)', fontSize: 12.5, margin: 0 } as React.CSSProperties,
  input: {
    font: 'inherit',
    color: 'var(--dsw-alias-label-primary, inherit)',
    background: 'var(--dsw-alias-bg-base, transparent)',
    border: '1px solid var(--dsw-alias-border-l2, #d8dce3)',
    borderRadius: 8,
    padding: '8px 10px',
    width: '100%',
    boxSizing: 'border-box',
  } as React.CSSProperties,
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    border: '1px solid var(--dsw-alias-border-l2, #d8dce3)',
    borderRadius: 999,
    padding: '4px 10px',
    fontSize: 12.5,
  } as React.CSSProperties,
  pre: {
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    background: 'var(--dsw-alias-bg-subtle, rgba(128,128,128,0.08))',
    padding: 12,
    borderRadius: 8,
    fontSize: 12.5,
    maxHeight: 420,
    overflow: 'auto',
    margin: 0,
  } as React.CSSProperties,
};

type TabKey = 'overview' | 'scope' | 'drafts' | 'notes' | 'reports' | 'model' | 'diagnostics';

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'overview', label: '总览与开关' },
  { key: 'scope', label: '观察范围与时段' },
  { key: 'drafts', label: '草稿工坊' },
  { key: 'notes', label: '结构化笔记' },
  { key: 'reports', label: '观察日报' },
  { key: 'model', label: '模型与风格' },
  { key: 'diagnostics', label: '诊断与用量' },
];

const SWITCH_ITEMS: Array<{
  key: keyof FeatureSwitches;
  label: string;
  desc: string;
  group: 'core' | 'draft';
}> = [
  { key: 'browserControl', label: '浏览器观察控制', desc: '允许通过专用持久化 Edge/Chrome 窗口浏览小红书、搜索与查看笔记详情。', group: 'core' },
  { key: 'autoPatrol', label: '范围化自动观察巡检', desc: '按自定义来源、关键词、时段与配额自动巡检小红书并记录观察事实。', group: 'core' },
  { key: 'structuredNotes', label: '结构化 Markdown 笔记沉淀', desc: '将高价值笔记自动或手动整理为标准 Markdown 文档归档到本地目录。', group: 'core' },
  { key: 'dailyReport', label: '每日观察简报（Markdown）', desc: '汇总当日观察记录、高频标签与草稿统计，生成不额外耗 Token 的本地日报。', group: 'core' },
  { key: 'draftStudio', label: '草稿工坊总开关', desc: '允许基于真实观察的笔记生成评论、回复或分享文案草稿（绝不自动发送）。', group: 'draft' },
  { key: 'draftComment', label: '生成评论草稿', desc: '针对观察到的笔记正文、画面与评论氛围生成多角度评论候选。', group: 'draft' },
  { key: 'draftReply', label: '生成评论回复草稿', desc: '针对指定评论内容生成回复候选，供人工核对后使用。', group: 'draft' },
  { key: 'draftShare', label: '生成分享文案草稿', desc: '提炼笔记亮点与原链接，生成面向好友/团队/备忘的分享推荐语。', group: 'draft' },
  { key: 'assistFillComment', label: '人工确认辅助填入评论框（不发送）', desc: '仅在你点击「填入评论框」时将选定草稿填入输入框，绝不自动点击发布。', group: 'draft' },
];

function ActionButton({
  label,
  onClick,
  disabled,
  primary,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  const HostButton = primitives.Button;
  if (HostButton) {
    return (
      <HostButton
        type="button"
        size="sm"
        variant={primary ? 'primary' : 'outline'}
        disabled={disabled}
        onClick={onClick}
      >
        {label}
      </HostButton>
    );
  }
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      style={{
        padding: '6px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2, #cbd5e1)',
        background: primary ? '#e11d48' : 'transparent',
        color: primary ? '#fff' : 'inherit',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.55 : 1,
      }}
    >
      {label}
    </button>
  );
}

export function RedNoteSettingsPage(props: { rpc?: TransportRpc }) {
  const { rpc } = props;
  const [api] = useState(() => createApiClient(rpc));
  const [state, setState] = useState<StatePayload | null>(null);
  const [tab, setTab] = useState<TabKey>('overview');
  const [busyKey, setBusyKey] = useState<string>('');
  const [notice, setNotice] = useState<string>('');
  const [error, setError] = useState<string>('');

  // Editable form drafts
  const [scopeForm, setScopeForm] = useState({
    sources: ['explore', 'search'] as ScopeSource[],
    channelsText: '',
    keywordsText: '',
    excludeText: '',
    creatorsText: '',
    noteTypes: 'all' as NoteTypeFilter,
    minLikes: '0',
    readComments: true,
    maxCommentsPerNote: '15',
    autoArchiveNotes: true,
    autoGenerateDrafts: false,
    windowsText: '09:00-23:00',
    weekendAllDay: false,
    intervalMinutes: '60',
    notesPerRun: '5',
    dailyMaxNotes: '20',
    dailyMaxMinutes: '15',
    dailyMaxRequests: '40',
    silentWindow: false,
  });

  const [styleForm, setStyleForm] = useState({
    provider: '',
    model: '',
    tone: '',
    personaPrompt: '',
    avoidPhrasesText: '',
    candidatesPerRequest: '2',
    defaultShareAudience: '',
    browserExecutablePath: '',
  });

  const [draftFilter, setDraftFilter] = useState<{ kind: string; status: string }>({ kind: 'all', status: 'all' });
  const [draftPrompt, setDraftPrompt] = useState({ audience: '', instruction: '', replyTarget: '' });
  const [editingDraftText, setEditingDraftText] = useState<Record<string, string>>({});
  const [noteSearch, setNoteSearch] = useState('');
  const [selectedNoteMd, setSelectedNoteMd] = useState<{ title: string; filePath: string; markdown: string } | null>(null);
  const [reportDate, setReportDate] = useState('');
  const [reportMarkdown, setReportMarkdown] = useState('');
  const [diagnostics, setDiagnostics] = useState<DiagnosticsReport | null>(null);

  const hydratedRef = useRef(false);
  const aliveRef = useRef(true);

  async function refresh(syncForms = false) {
    try {
      const next = await api.request<StatePayload>('/state');
      if (!aliveRef.current) return;
      setState(next);
      setError('');
      if (!reportDate && next.today) setReportDate(next.today);

      if (!hydratedRef.current || syncForms) {
        hydratedRef.current = true;
        const s = next.settings;
        setScopeForm({
          sources: s.scope.sources,
          channelsText: s.scope.channels.join('\n'),
          keywordsText: s.scope.keywords.join('\n'),
          excludeText: s.scope.excludeKeywords.join('\n'),
          creatorsText: s.scope.creatorUrls.join('\n'),
          noteTypes: s.scope.noteTypes,
          minLikes: String(s.scope.minLikes),
          readComments: s.scope.readComments,
          maxCommentsPerNote: String(s.scope.maxCommentsPerNote),
          autoArchiveNotes: s.scope.autoArchiveNotes,
          autoGenerateDrafts: s.scope.autoGenerateDrafts,
          windowsText: s.schedule.windows.join('\n'),
          weekendAllDay: s.schedule.weekendAllDay,
          intervalMinutes: String(s.schedule.intervalMinutes),
          notesPerRun: String(s.schedule.notesPerRun),
          dailyMaxNotes: s.schedule.dailyMaxNotes === null ? '' : String(s.schedule.dailyMaxNotes),
          dailyMaxMinutes: s.schedule.dailyMaxMinutes === null ? '' : String(s.schedule.dailyMaxMinutes),
          dailyMaxRequests: s.schedule.dailyMaxRequests === null ? '' : String(s.schedule.dailyMaxRequests),
          silentWindow: s.schedule.silentWindow,
        });
        setStyleForm({
          provider: s.model.provider,
          model: s.model.model,
          tone: s.draftStyle.tone,
          personaPrompt: s.draftStyle.personaPrompt,
          avoidPhrasesText: s.draftStyle.avoidPhrases.join('\n'),
          candidatesPerRequest: String(s.draftStyle.candidatesPerRequest),
          defaultShareAudience: s.draftStyle.defaultShareAudience,
          browserExecutablePath: s.browser.executablePath,
        });
      }
    } catch (err) {
      if (aliveRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }

  useEffect(() => {
    aliveRef.current = true;
    void refresh(true);
    const timer = setInterval(() => {
      void refresh(false);
    }, 4000);
    return () => {
      aliveRef.current = false;
      clearInterval(timer);
    };
  }, [api]);

  async function runAction(key: string, label: string, fn: () => Promise<any>, syncForms = false) {
    if (busyKey) return;
    setBusyKey(key);
    setNotice('');
    setError('');
    try {
      const res = await fn();
      if (aliveRef.current) {
        setNotice(`${label}已完成。`);
      }
      await refresh(syncForms);
      return res;
    } catch (err) {
      if (aliveRef.current) {
        setError(`${label}失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (aliveRef.current) setBusyKey('');
    }
  }

  const toggleSwitch = (key: keyof FeatureSwitches, checked: boolean) => {
    void runAction(`sw:${key}`, '更新功能开关', () =>
      api.request('/settings/update', { switches: { [key]: checked } }),
    );
  };

  const saveScopeAndSchedule = () => {
    void runAction(
      'saveScope',
      '保存观察范围与时段',
      () =>
        api.request('/settings/update', {
          scope: {
            sources: scopeForm.sources,
            channels: splitLines(scopeForm.channelsText),
            keywords: splitLines(scopeForm.keywordsText),
            excludeKeywords: splitLines(scopeForm.excludeText),
            creatorUrls: splitLines(scopeForm.creatorsText),
            noteTypes: scopeForm.noteTypes,
            minLikes: Number(scopeForm.minLikes || 0),
            readComments: scopeForm.readComments,
            maxCommentsPerNote: Number(scopeForm.maxCommentsPerNote || 15),
            autoArchiveNotes: scopeForm.autoArchiveNotes,
            autoGenerateDrafts: scopeForm.autoGenerateDrafts,
          },
          schedule: {
            windows: splitLines(scopeForm.windowsText),
            weekendAllDay: scopeForm.weekendAllDay,
            intervalMinutes: Number(scopeForm.intervalMinutes || 60),
            notesPerRun: Number(scopeForm.notesPerRun || 5),
            dailyMaxNotes: scopeForm.dailyMaxNotes.trim() === '' ? null : Number(scopeForm.dailyMaxNotes),
            dailyMaxMinutes: scopeForm.dailyMaxMinutes.trim() === '' ? null : Number(scopeForm.dailyMaxMinutes),
            dailyMaxRequests: scopeForm.dailyMaxRequests.trim() === '' ? null : Number(scopeForm.dailyMaxRequests),
            silentWindow: scopeForm.silentWindow,
          },
        }),
      true,
    );
  };

  const saveModelAndStyle = () => {
    void runAction(
      'saveStyle',
      '保存模型与草稿风格',
      () =>
        api.request('/settings/update', {
          model: { provider: styleForm.provider, model: styleForm.model },
          draftStyle: {
            tone: styleForm.tone,
            personaPrompt: styleForm.personaPrompt,
            avoidPhrases: splitLines(styleForm.avoidPhrasesText),
            candidatesPerRequest: Number(styleForm.candidatesPerRequest || 2),
            defaultShareAudience: styleForm.defaultShareAudience,
          },
          browser: { executablePath: styleForm.browserExecutablePath },
        }),
      true,
    );
  };

  const switches = state?.settings.switches;
  const filteredDrafts = (state?.drafts ?? []).filter((d) => {
    if (draftFilter.kind !== 'all' && d.kind !== draftFilter.kind) return false;
    if (draftFilter.status !== 'all' && d.status !== draftFilter.status) return false;
    return true;
  });

  const filteredNotes = (state?.notes ?? []).filter((n) => {
    const q = noteSearch.trim().toLowerCase();
    if (!q) return true;
    return [n.title, n.author, n.summary, ...n.tags].join(' ').toLowerCase().includes(q);
  });

  const toggleSource = (src: ScopeSource, checked: boolean) => {
    setScopeForm((prev) => {
      const next = checked ? [...new Set([...prev.sources, src])] : prev.sources.filter((s) => s !== src);
      return { ...prev, sources: next.length > 0 ? next : prev.sources };
    });
  };

  return (
    <div style={styles.container}>
      <div style={styles.col}>
        <h2 style={{ margin: 0 }}>小红书工作台（RedNote Studio）</h2>
        <p style={styles.muted}>
          按开关与自定义范围观察小红书内容、沉淀结构化 Markdown 笔记、生成每日简报与人工确认草稿（绝不自动公开发帖或代聊私信）。
        </p>
      </div>

      {error && (
        <div role="alert" style={{ ...styles.card, borderColor: '#dc2626', color: '#dc2626' }}>
          {error}
        </div>
      )}
      {notice && (
        <div role="status" style={{ ...styles.card, borderColor: '#16a34a' }}>
          {notice}
        </div>
      )}

      {/* Live status ribbon */}
      <div style={styles.row}>
        <span style={styles.badge}>
          {state?.browser.browserOpen ? '● 专用窗口已打开' : '○ 专用窗口待机'}
        </span>
        <span style={styles.badge}>
          {state?.patrol.running
            ? '◉ 巡检运行中'
            : state?.patrol.blockedReason
              ? '▲ 巡检因登录/验证暂停'
              : switches?.autoPatrol
                ? '● 自动巡检已启用'
                : '○ 自动巡检已关闭'}
        </span>
        <span style={styles.badge}>
          今日观察 {state?.usage.today.observedNotes ?? 0} 篇 · 模型请求 {state?.usage.today.modelRequests ?? 0} 次
        </span>
        <span style={styles.badge}>
          {state?.modelCatalog.configured
            ? `模型：${state.modelCatalog.model}${state.modelCatalog.supportsImages ? '（支持识图）' : ''}`
            : '模型未选择'}
        </span>
      </div>

      {/* Quick actions */}
      <div style={styles.row}>
        <ActionButton label="刷新状态" onClick={() => void refresh(false)} disabled={Boolean(busyKey)} />
        <ActionButton
          label="打开小红书窗口"
          primary
          disabled={!state || Boolean(busyKey) || !switches?.browserControl}
          onClick={() => void runAction('openBrowser', '打开小红书窗口', () => api.request('/browser/open', {}))}
        />
        <ActionButton
          label={state?.patrol.running ? '巡检进行中…' : '立即巡检一轮'}
          disabled={!state || Boolean(busyKey) || state.patrol.running || !switches?.autoPatrol}
          onClick={() =>
            void runAction('patrolRun', '执行小红书观察巡检', () =>
              api.request('/patrol/run', { ignoreWindow: true }),
            )
          }
        />
        {state?.patrol.running && (
          <ActionButton
            label="停止巡检"
            onClick={() => void runAction('patrolStop', '停止巡检', () => api.request('/patrol/stop', {}))}
          />
        )}
        {state?.patrol.blockedReason && (
          <ActionButton
            label="已完成登录/验证，解除暂停"
            onClick={() => void runAction('clearBlock', '解除巡检暂停', () => api.request('/patrol/clear-block', {}))}
          />
        )}
      </div>

      {/* Tabs */}
      <div role="tablist" aria-label="小红书工作台栏目" style={styles.row}>
        {TABS.map((item) => (
          <ActionButton
            key={item.key}
            label={item.label}
            primary={tab === item.key}
            onClick={() => setTab(item.key)}
          />
        ))}
      </div>

      {/* Tab 1: Overview & Switches */}
      {tab === 'overview' && switches && (
        <div style={styles.col}>
          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>核心观察与沉淀开关</h3>
            {SWITCH_ITEMS.filter((i) => i.group === 'core').map((item) => (
              <label key={item.key} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={switches[item.key]}
                  disabled={Boolean(busyKey)}
                  onChange={(e) => toggleSwitch(item.key, e.target.checked)}
                />
                <span>
                  <strong>{item.label}</strong>
                  <div style={styles.muted}>{item.desc}</div>
                </span>
              </label>
            ))}
          </section>

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>草稿工坊与人工确认开关</h3>
            {SWITCH_ITEMS.filter((i) => i.group === 'draft').map((item) => {
              const disabled = Boolean(busyKey) || (item.key !== 'draftStudio' && !switches.draftStudio);
              return (
                <label key={item.key} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, opacity: disabled ? 0.6 : 1 }}>
                  <input
                    type="checkbox"
                    checked={switches[item.key]}
                    disabled={disabled}
                    onChange={(e) => toggleSwitch(item.key, e.target.checked)}
                  />
                  <span>
                    <strong>{item.label}</strong>
                    <div style={styles.muted}>{item.desc}</div>
                  </span>
                </label>
              );
            })}
          </section>

          {state?.browser.currentNote && (
            <section style={styles.card}>
              <h3 style={{ margin: 0 }}>当前打开的笔记</h3>
              <div>
                <strong>{state.browser.currentNote.title}</strong>（作者：{state.browser.currentNote.author}）
              </div>
              <p style={styles.muted}>{state.browser.currentNote.url}</p>
            </section>
          )}

          {state?.patrol.lastRun && (
            <section style={styles.card}>
              <h3 style={{ margin: 0 }}>最近一轮巡检记录</h3>
              <p style={styles.muted}>
                状态：{state.patrol.lastRun.status} · 观察 {state.patrol.lastRun.observedCount} 篇 · 沉淀 {state.patrol.lastRun.archivedCount} 篇 · 生成草稿 {state.patrol.lastRun.draftsCreated} 条
              </p>
              <p style={styles.muted}>说明：{state.patrol.lastRun.stopReason}</p>
            </section>
          )}
        </div>
      )}

      {/* Tab 2: Observation Scope & Schedule */}
      {tab === 'scope' && (
        <div style={styles.col}>
          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>自定义观察来源与范围</h3>
            <div style={styles.row}>
              {(
                [
                  ['explore', '发现流'],
                  ['channel', '分类频道'],
                  ['search', '关键词搜索'],
                  ['creators', '指定博主主页'],
                ] as Array<[ScopeSource, string]>
              ).map(([src, label]) => (
                <label key={src} style={styles.row}>
                  <input
                    type="checkbox"
                    checked={scopeForm.sources.includes(src)}
                    onChange={(e) => toggleSource(src, e.target.checked)}
                  />
                  {label}
                </label>
              ))}
            </div>

            <label style={styles.col}>
              <span>分类频道（每行或逗号分隔，如：科技数码、家居、职场、穿搭）</span>
              <textarea
                rows={2}
                style={styles.input}
                value={scopeForm.channelsText}
                onChange={(e) => setScopeForm((p) => ({ ...p, channelsText: e.target.value }))}
              />
            </label>

            <label style={styles.col}>
              <span>关注关键词 / 调研主题（每行一个）</span>
              <textarea
                rows={3}
                style={styles.input}
                placeholder="例如：AI工作流&#10;独立开发&#10;极简书桌"
                value={scopeForm.keywordsText}
                onChange={(e) => setScopeForm((p) => ({ ...p, keywordsText: e.target.value }))}
              />
            </label>

            <label style={styles.col}>
              <span>排除关键词（标题、正文或标签命中则跳过）</span>
              <textarea
                rows={2}
                style={styles.input}
                placeholder="例如：广告&#10;互粉&#10;代购"
                value={scopeForm.excludeText}
                onChange={(e) => setScopeForm((p) => ({ ...p, excludeText: e.target.value }))}
              />
            </label>

            <label style={styles.col}>
              <span>指定追踪博主主页链接或 24 位 User ID（每行一个）</span>
              <textarea
                rows={2}
                style={styles.input}
                placeholder="https://www.xiaohongshu.com/user/profile/..."
                value={scopeForm.creatorsText}
                onChange={(e) => setScopeForm((p) => ({ ...p, creatorsText: e.target.value }))}
              />
            </label>

            <div style={styles.row}>
              <label style={styles.col}>
                <span>笔记形态筛选</span>
                <select
                  style={styles.input}
                  value={scopeForm.noteTypes}
                  onChange={(e) => setScopeForm((p) => ({ ...p, noteTypes: e.target.value as NoteTypeFilter }))}
                >
                  <option value="all">全部（图文 + 视频）</option>
                  <option value="image">仅图文笔记</option>
                  <option value="video">仅视频笔记</option>
                </select>
              </label>

              <label style={styles.col}>
                <span>最低点赞门槛（0 表示不限）</span>
                <input
                  type="number"
                  min={0}
                  style={styles.input}
                  value={scopeForm.minLikes}
                  onChange={(e) => setScopeForm((p) => ({ ...p, minLikes: e.target.value }))}
                />
              </label>

              <label style={styles.col}>
                <span>单篇最多读取评论数</span>
                <input
                  type="number"
                  min={1}
                  max={50}
                  style={styles.input}
                  value={scopeForm.maxCommentsPerNote}
                  onChange={(e) => setScopeForm((p) => ({ ...p, maxCommentsPerNote: e.target.value }))}
                />
              </label>
            </div>

            <div style={styles.row}>
              <label style={styles.row}>
                <input
                  type="checkbox"
                  checked={scopeForm.readComments}
                  onChange={(e) => setScopeForm((p) => ({ ...p, readComments: e.target.checked }))}
                />
                观察时读取热门评论
              </label>
              <label style={styles.row}>
                <input
                  type="checkbox"
                  checked={scopeForm.autoArchiveNotes}
                  onChange={(e) => setScopeForm((p) => ({ ...p, autoArchiveNotes: e.target.checked }))}
                />
                巡检中自动沉淀高价值结构化笔记
              </label>
              <label style={styles.row}>
                <input
                  type="checkbox"
                  checked={scopeForm.autoGenerateDrafts}
                  onChange={(e) => setScopeForm((p) => ({ ...p, autoGenerateDrafts: e.target.checked }))}
                />
                巡检中自动生成草稿候选
              </label>
            </div>
          </section>

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>允许时段与每日配额（北京时间）</h3>
            <div style={styles.row}>
              <ActionButton
                label="日间 09:00-23:00"
                onClick={() => setScopeForm((p) => ({ ...p, windowsText: '09:00-23:00' }))}
              />
              <ActionButton
                label="晚间 20:00-23:30"
                onClick={() => setScopeForm((p) => ({ ...p, windowsText: '20:00-23:30' }))}
              />
              <ActionButton
                label="全天 00:00-24:00"
                onClick={() => setScopeForm((p) => ({ ...p, windowsText: '00:00-24:00' }))}
              />
            </div>

            <label style={styles.col}>
              <span>每日允许观察时段（每行一条 HH:MM-HH:MM，支持跨午夜）</span>
              <textarea
                rows={2}
                style={styles.input}
                value={scopeForm.windowsText}
                onChange={(e) => setScopeForm((p) => ({ ...p, windowsText: e.target.value }))}
              />
            </label>

            <div style={styles.row}>
              <label style={styles.row}>
                <input
                  type="checkbox"
                  checked={scopeForm.weekendAllDay}
                  onChange={(e) => setScopeForm((p) => ({ ...p, weekendAllDay: e.target.checked }))}
                />
                周末全天允许
              </label>
              <label style={styles.row}>
                <input
                  type="checkbox"
                  checked={scopeForm.silentWindow}
                  onChange={(e) => setScopeForm((p) => ({ ...p, silentWindow: e.target.checked }))}
                />
                静默静音模式（浏览器窗口静音）
              </label>
            </div>

            <div style={styles.row}>
              <label style={styles.col}>
                <span>巡检间隔（分钟）</span>
                <input
                  type="number"
                  min={10}
                  max={720}
                  style={styles.input}
                  value={scopeForm.intervalMinutes}
                  onChange={(e) => setScopeForm((p) => ({ ...p, intervalMinutes: e.target.value }))}
                />
              </label>
              <label style={styles.col}>
                <span>单轮最多观察篇数</span>
                <input
                  type="number"
                  min={1}
                  max={30}
                  style={styles.input}
                  value={scopeForm.notesPerRun}
                  onChange={(e) => setScopeForm((p) => ({ ...p, notesPerRun: e.target.value }))}
                />
              </label>
              <label style={styles.col}>
                <span>每日观察笔记上限（留空不限）</span>
                <input
                  type="number"
                  min={1}
                  style={styles.input}
                  placeholder="不限"
                  value={scopeForm.dailyMaxNotes}
                  onChange={(e) => setScopeForm((p) => ({ ...p, dailyMaxNotes: e.target.value }))}
                />
              </label>
              <label style={styles.col}>
                <span>每日活跃分钟上限（留空不限）</span>
                <input
                  type="number"
                  min={1}
                  style={styles.input}
                  placeholder="不限"
                  value={scopeForm.dailyMaxMinutes}
                  onChange={(e) => setScopeForm((p) => ({ ...p, dailyMaxMinutes: e.target.value }))}
                />
              </label>
              <label style={styles.col}>
                <span>每日模型请求上限（留空不限）</span>
                <input
                  type="number"
                  min={1}
                  style={styles.input}
                  placeholder="不限"
                  value={scopeForm.dailyMaxRequests}
                  onChange={(e) => setScopeForm((p) => ({ ...p, dailyMaxRequests: e.target.value }))}
                />
              </label>
            </div>

            <div style={styles.row}>
              <ActionButton label="保存范围与时段配置" primary disabled={Boolean(busyKey)} onClick={saveScopeAndSchedule} />
            </div>
          </section>
        </div>
      )}

      {/* Tab 3: Draft Studio */}
      {tab === 'drafts' && (
        <div style={styles.col}>
          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>为当前打开笔记生成草稿</h3>
            <p style={styles.muted}>
              {state?.browser.currentNote
                ? `当前目标笔记：《${state.browser.currentNote.title}》（${state.browser.currentNote.author}）`
                : '当前尚未在专用浏览器中打开小红书笔记。请先打开笔记或由 Agent 调用 rednote_open_note。'}
            </p>
            <div style={styles.row}>
              <input
                style={{ ...styles.input, flex: '1 1 220px' }}
                placeholder="可选：补充写作要求或角度（例如：偏实操追问）"
                value={draftPrompt.instruction}
                onChange={(e) => setDraftPrompt((p) => ({ ...p, instruction: e.target.value }))}
              />
              <input
                style={{ ...styles.input, flex: '1 1 180px' }}
                placeholder="可选：分享对象（如 团队群/朋友）"
                value={draftPrompt.audience}
                onChange={(e) => setDraftPrompt((p) => ({ ...p, audience: e.target.value }))}
              />
            </div>
            <input
              style={styles.input}
              placeholder="可选（仅回复草稿）：粘贴要回复的评论正文片段，留空则取首条热评"
              value={draftPrompt.replyTarget}
              onChange={(e) => setDraftPrompt((p) => ({ ...p, replyTarget: e.target.value }))}
            />
            <div style={styles.row}>
              {(
                [
                  ['comment', '生成评论草稿', switches?.draftComment],
                  ['reply', '生成回复草稿', switches?.draftReply],
                  ['share', '生成分享文案草稿', switches?.draftShare],
                ] as Array<[DraftKind, string, boolean | undefined]>
              ).map(([kind, label, enabled]) => (
                <ActionButton
                  key={kind}
                  label={label}
                  disabled={!state?.browser.currentNote || !switches?.draftStudio || !enabled || Boolean(busyKey)}
                  onClick={() =>
                    void runAction(`gen:${kind}`, label, () =>
                      api.request('/drafts/generate', {
                        kind,
                        instruction: draftPrompt.instruction,
                        shareAudience: draftPrompt.audience,
                        targetCommentText: draftPrompt.replyTarget,
                      }),
                    )
                  }
                />
              ))}
            </div>
          </section>

          <section style={styles.card}>
            <div style={styles.row}>
              <h3 style={{ margin: 0, flex: 1 }}>草稿箱（共 {filteredDrafts.length} 条）</h3>
              <select
                style={{ ...styles.input, width: 'auto' }}
                value={draftFilter.kind}
                onChange={(e) => setDraftFilter((p) => ({ ...p, kind: e.target.value }))}
              >
                <option value="all">全部类型</option>
                <option value="comment">评论草稿</option>
                <option value="reply">评论回复草稿</option>
                <option value="share">分享文案</option>
              </select>
              <select
                style={{ ...styles.input, width: 'auto' }}
                value={draftFilter.status}
                onChange={(e) => setDraftFilter((p) => ({ ...p, status: e.target.value }))}
              >
                <option value="all">全部状态</option>
                <option value="pending">待处理</option>
                <option value="copied">已复制</option>
                <option value="applied">已采用/填入</option>
                <option value="dismissed">已忽略</option>
              </select>
            </div>

            {filteredDrafts.length === 0 ? (
              <p style={styles.muted}>暂无符合条件的草稿记录。</p>
            ) : (
              filteredDrafts.map((draft) => {
                const textVal = editingDraftText[draft.id] ?? draft.selectedText;
                return (
                  <div key={draft.id} style={styles.card}>
                    <div style={styles.row}>
                      <span style={styles.badge}>
                        {draft.kind === 'comment' ? '评论草稿' : draft.kind === 'reply' ? '回复草稿' : '分享文案'}
                      </span>
                      <span style={styles.badge}>{draft.status}</span>
                      <strong>{draft.noteTitle}</strong>
                      <span style={styles.muted}>（{draft.noteAuthor}）</span>
                    </div>

                    {draft.targetCommentSnippet && (
                      <p style={styles.muted}>
                        回复对象（{draft.targetCommentAuthor || '用户'}）：{draft.targetCommentSnippet}
                      </p>
                    )}

                    {draft.candidates.length > 1 && (
                      <div style={styles.row}>
                        <span style={styles.muted}>切换候选角度：</span>
                        {draft.candidates.map((cand) => (
                          <ActionButton
                            key={cand.id}
                            label={cand.angle}
                            onClick={() => setEditingDraftText((prev) => ({ ...prev, [draft.id]: cand.text }))}
                          />
                        ))}
                      </div>
                    )}

                    <textarea
                      rows={3}
                      style={styles.input}
                      value={textVal}
                      onChange={(e) => setEditingDraftText((prev) => ({ ...prev, [draft.id]: e.target.value }))}
                    />

                    <div style={styles.row}>
                      <ActionButton
                        label="复制文本"
                        onClick={() => {
                          void navigator.clipboard?.writeText(textVal);
                          void runAction(`copy:${draft.id}`, '标记已复制', () =>
                            api.request('/drafts/update', { id: draft.id, selectedText: textVal, status: 'copied' as DraftStatus }),
                          );
                        }}
                      />
                      <ActionButton
                        label="保存修改"
                        disabled={Boolean(busyKey)}
                        onClick={() =>
                          void runAction(`upd:${draft.id}`, '保存草稿修改', () =>
                            api.request('/drafts/update', { id: draft.id, selectedText: textVal }),
                          )
                        }
                      />
                      {switches?.assistFillComment && draft.kind !== 'share' && (
                        <ActionButton
                          label="辅助填入评论框（不发送）"
                          primary
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            void runAction(`fill:${draft.id}`, '辅助填入评论框', () =>
                              api.request('/drafts/assist-fill', { id: draft.id, text: textVal }),
                            )
                          }
                        />
                      )}
                      <ActionButton
                        label="忽略"
                        disabled={Boolean(busyKey)}
                        onClick={() =>
                          void runAction(`dis:${draft.id}`, '忽略草稿', () =>
                            api.request('/drafts/update', { id: draft.id, status: 'dismissed' as DraftStatus }),
                          )
                        }
                      />
                      <ActionButton
                        label="删除"
                        disabled={Boolean(busyKey)}
                        onClick={() =>
                          void runAction(`del:${draft.id}`, '删除草稿', () =>
                            api.request('/drafts/delete', { id: draft.id }),
                          )
                        }
                      />
                    </div>
                  </div>
                );
              })
            )}
          </section>
        </div>
      )}

      {/* Tab 4: Structured Notes */}
      {tab === 'notes' && (
        <div style={styles.col}>
          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>已沉淀结构化笔记（{filteredNotes.length} 篇）</h3>
            <input
              style={styles.input}
              placeholder="按标题、作者、摘要或标签过滤…"
              value={noteSearch}
              onChange={(e) => setNoteSearch(e.target.value)}
            />
            {filteredNotes.length === 0 ? (
              <p style={styles.muted}>暂无结构化笔记沉淀。可在对话中调用 rednote_save_note 或在自动巡检中开启自动归档。</p>
            ) : (
              filteredNotes.map((note) => (
                <div key={note.id} style={styles.card}>
                  <div style={styles.row}>
                    <strong>{note.title}</strong>
                    <span style={styles.muted}>
                      {note.author} · {note.date}
                    </span>
                  </div>
                  <p style={styles.muted}>{note.summary}</p>
                  <div style={styles.row}>
                    <span style={styles.muted}>{note.tags.map((t) => `#${t}`).join(' ')}</span>
                    <ActionButton
                      label="查看 Markdown 原文"
                      onClick={() =>
                        void runAction(`readNote:${note.id}`, '读取结构化笔记', async () => {
                          const res = await api.request<{ record: StructuredNoteRecord; markdown: string }>(
                            `/notes/read?id=${encodeURIComponent(note.id)}`,
                          );
                          setSelectedNoteMd({
                            title: res.record.title,
                            filePath: res.record.filePath,
                            markdown: res.markdown,
                          });
                        })
                      }
                    />
                  </div>
                </div>
              ))
            )}
          </section>

          {selectedNoteMd && (
            <section style={styles.card}>
              <div style={styles.row}>
                <h3 style={{ margin: 0, flex: 1 }}>{selectedNoteMd.title}</h3>
                <ActionButton label="关闭预览" onClick={() => setSelectedNoteMd(null)} />
              </div>
              <p style={styles.muted}>文件路径：{selectedNoteMd.filePath}</p>
              <pre style={styles.pre}>{selectedNoteMd.markdown}</pre>
            </section>
          )}
        </div>
      )}

      {/* Tab 5: Daily Digest Report */}
      {tab === 'reports' && (
        <section style={styles.card}>
          <h3 style={{ margin: 0 }}>每日观察简报（Markdown）</h3>
          <div style={styles.row}>
            <input
              type="date"
              style={{ ...styles.input, width: 'auto' }}
              value={reportDate}
              onChange={(e) => setReportDate(e.target.value)}
            />
            <ActionButton
              label="生成 / 刷新所选日期日报"
              primary
              disabled={!switches?.dailyReport || Boolean(busyKey)}
              onClick={() =>
                void runAction('genReport', '生成观察日报', async () => {
                  const res = await api.request<{ markdown: string }>('/reports/generate', { date: reportDate });
                  setReportMarkdown(res.markdown || '');
                })
              }
            />
            <ActionButton
              label="读取日报"
              disabled={Boolean(busyKey)}
              onClick={() =>
                void runAction('readReport', '读取观察日报', async () => {
                  const res = await api.request<{ markdown: string; exists: boolean }>(
                    `/reports/read?date=${encodeURIComponent(reportDate)}`,
                  );
                  setReportMarkdown(res.exists ? res.markdown : '所选日期暂无已生成日报。');
                })
              }
            />
          </div>
          {state?.reports.availableDates.length ? (
            <p style={styles.muted}>已有日报日期：{state.reports.availableDates.slice(0, 10).join('、')}</p>
          ) : null}
          {reportMarkdown && <pre style={styles.pre}>{reportMarkdown}</pre>}
        </section>
      )}

      {/* Tab 6: Model & Draft Style */}
      {tab === 'model' && (
        <div style={styles.col}>
          <section style={styles.card}>
            <div style={styles.row}>
              <h3 style={{ margin: 0, flex: 1 }}>DSH 主模型路由</h3>
              <ActionButton
                label="刷新模型目录"
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction('refreshModels', '刷新模型目录', () => api.request('/models/refresh', {}))
                }
              />
            </div>
            <p style={styles.muted}>直接复用 DeepSeek Harness 已配置的模型提供商，本插件不单独保存 API Key。建议选择支持图像理解的多模态模型。</p>
            <div style={styles.row}>
              <label style={{ ...styles.col, flex: '1 1 220px' }}>
                <span>模型提供商</span>
                <select
                  style={styles.input}
                  value={styleForm.provider}
                  onChange={(e) => setStyleForm((p) => ({ ...p, provider: e.target.value, model: '' }))}
                >
                  <option value="">请选择 DSH 提供商</option>
                  {(state?.modelCatalog.providers ?? []).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>

              <label style={{ ...styles.col, flex: '1 1 260px' }}>
                <span>模型名称</span>
                <select
                  style={styles.input}
                  value={styleForm.model}
                  onChange={(e) => setStyleForm((p) => ({ ...p, model: e.target.value }))}
                >
                  <option value="">请选择模型</option>
                  {(state?.modelCatalog.models ?? [])
                    .filter((m) => !styleForm.provider || m.provider === styleForm.provider)
                    .map((m) => (
                      <option key={`${m.provider}:${m.id}`} value={m.id}>
                        {m.name} {m.supportsImages ? '（支持识图）' : '（纯文本）'}
                      </option>
                    ))}
                </select>
              </label>
            </div>
            {styleForm.provider &&
              (state?.modelCatalog.models ?? []).filter((m) => m.provider === styleForm.provider).length === 0 && (
                <p style={styles.muted}>
                  {state?.modelCatalog.catalogErrors?.find((e) => e.provider === styleForm.provider)?.message ||
                    '当前提供商下未读取到模型，请点击「刷新模型目录」或先在 DSH「模型」页确认该提供商已启用模型。'}
                </p>
              )}
          </section>

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>草稿工坊语气与表达风格</h3>
            <label style={styles.col}>
              <span>默认语气标签</span>
              <input
                style={styles.input}
                value={styleForm.tone}
                onChange={(e) => setStyleForm((p) => ({ ...p, tone: e.target.value }))}
              />
            </label>
            <label style={styles.col}>
              <span>表达风格 / 视角说明（仅影响草稿与笔记写作风格，不扩大任何操作权限）</span>
              <textarea
                rows={4}
                style={styles.input}
                value={styleForm.personaPrompt}
                onChange={(e) => setStyleForm((p) => ({ ...p, personaPrompt: e.target.value }))}
              />
            </label>
            <label style={styles.col}>
              <span>避坑禁用词（每行一个）</span>
              <textarea
                rows={2}
                style={styles.input}
                value={styleForm.avoidPhrasesText}
                onChange={(e) => setStyleForm((p) => ({ ...p, avoidPhrasesText: e.target.value }))}
              />
            </label>
            <div style={styles.row}>
              <label style={styles.col}>
                <span>每次生成候选版本数（1–3）</span>
                <input
                  type="number"
                  min={1}
                  max={3}
                  style={styles.input}
                  value={styleForm.candidatesPerRequest}
                  onChange={(e) => setStyleForm((p) => ({ ...p, candidatesPerRequest: e.target.value }))}
                />
              </label>
              <label style={{ ...styles.col, flex: '1 1 240px' }}>
                <span>默认分享对象 / 场景</span>
                <input
                  style={styles.input}
                  value={styleForm.defaultShareAudience}
                  onChange={(e) => setStyleForm((p) => ({ ...p, defaultShareAudience: e.target.value }))}
                />
              </label>
            </div>
            <label style={styles.col}>
              <span>自定义 Edge/Chrome 路径（留空则自动探测）</span>
              <input
                style={styles.input}
                placeholder="例如：C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
                value={styleForm.browserExecutablePath}
                onChange={(e) => setStyleForm((p) => ({ ...p, browserExecutablePath: e.target.value }))}
              />
            </label>

            <div style={styles.row}>
              <ActionButton label="保存模型与风格配置" primary disabled={Boolean(busyKey)} onClick={saveModelAndStyle} />
            </div>
          </section>
        </div>
      )}

      {/* Tab 7: Diagnostics & Usage */}
      {tab === 'diagnostics' && (
        <div style={styles.col}>
          <section style={styles.card}>
            <div style={styles.row}>
              <h3 style={{ margin: 0, flex: 1 }}>一键自检（只读无副作用）</h3>
              <ActionButton
                label="运行自检"
                primary
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction('diag', '运行一键自检', async () => {
                    const res = await api.request<{ report: DiagnosticsReport }>('/diagnostics', {});
                    setDiagnostics(res.report);
                  })
                }
              />
            </div>

            {diagnostics && (
              <div style={styles.col}>
                <p style={styles.muted}>
                  通过 {diagnostics.summary.pass} · 提醒 {diagnostics.summary.warning} · 失败 {diagnostics.summary.fail}
                </p>
                {diagnostics.checks.map((check) => (
                  <div key={check.id} style={styles.card}>
                    <strong>
                      [{check.status.toUpperCase()}] {check.label}（{check.code}）
                    </strong>
                    <p style={styles.muted}>{check.message}</p>
                    {check.steps?.map((step, i) => (
                      <p key={i} style={styles.muted}>
                        建议：{step}
                      </p>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>今日用量账本（{state?.usage.today.date || '-'}）</h3>
            <p style={styles.muted}>
              已观察笔记：{state?.usage.today.observedNotes ?? 0} 篇 · 活跃观察：{state?.usage.today.activeSeconds ?? 0} 秒 · 模型调用：{state?.usage.today.modelRequests ?? 0} 次（进行中 {state?.usage.inFlight ?? 0} 次）
            </p>
            <p style={styles.muted}>
              Token 统计：总计 {state?.usage.today.totalTokens ?? 0}（输入 {state?.usage.today.inputTokens ?? 0} / 输出 {state?.usage.today.outputTokens ?? 0}）
            </p>
            {state?.usage.today.byModel &&
              Object.entries(state.usage.today.byModel).map(([modelKey, stats]) => (
                <p key={modelKey} style={styles.muted}>
                  · {modelKey}：{stats.requests} 次请求 · {stats.totalTokens} Token
                </p>
              ))}
          </section>
        </div>
      )}
    </div>
  );
}

export const name = 'rednote-agent-settings';
export const inject = ['slots', 'connection'];

export function apply(ctx: any) {
  let rpc: TransportRpc | undefined;
  try {
    rpc = (ctx.get?.('connection') || ctx.connection)?.rpc;
  } catch {
    rpc = undefined;
  }
  const Page = () => React.createElement(RedNoteSettingsPage, { rpc });
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'rednote-agent',
        order: 18,
        label: () => '小红书工作台',
      },
      Page,
    ),
  );
}

export default { name, inject, apply, RedNoteSettingsPage };
