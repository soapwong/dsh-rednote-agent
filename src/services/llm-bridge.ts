import { randomUUID } from 'node:crypto';
import type {
  CapturedFrame,
  DshAttachmentsService,
  DshLlmService,
  DshModelInfo,
  ModelRouteSettings,
} from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import type { UsageLedger } from '../config/usage-ledger.js';

export interface LlmCatalogSnapshot {
  available: boolean;
  configured: boolean;
  provider: string;
  model: string;
  supportsImages: boolean | null;
  providers: Array<{ id: string; name: string }>;
  models: Array<{ id: string; name: string; provider: string; supportsImages: boolean }>;
}

export interface LlmGenerateResult {
  text: string;
  modelKey: string;
  usedImages: number;
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
  };
}

export class LlmBridge {
  private readonly getLlm: () => DshLlmService | undefined;
  private readonly getAttachments: () => DshAttachmentsService | undefined;
  private readonly settingsStore: SettingsStore;
  private readonly ledger: UsageLedger;
  private readonly sessionId = `rednote-agent:${randomUUID()}`;

  constructor(options: {
    getLlm: () => DshLlmService | undefined;
    getAttachments: () => DshAttachmentsService | undefined;
    settingsStore: SettingsStore;
    ledger: UsageLedger;
  }) {
    this.getLlm = options.getLlm;
    this.getAttachments = options.getAttachments;
    this.settingsStore = options.settingsStore;
    this.ledger = options.ledger;
  }

  resolveRoute(override?: Partial<ModelRouteSettings>): ModelRouteSettings {
    const saved = this.settingsStore.get().model;
    return {
      provider: (override?.provider || saved.provider || '').trim(),
      model: (override?.model || saved.model || '').trim(),
    };
  }

  isConfigured(override?: Partial<ModelRouteSettings>): boolean {
    const route = this.resolveRoute(override);
    return Boolean(route.provider && route.model && typeof this.getLlm()?.stream === 'function');
  }

  async getCatalog(signal?: AbortSignal): Promise<LlmCatalogSnapshot> {
    const llm = this.getLlm();
    const saved = this.settingsStore.get().model;
    if (!llm) {
      return {
        available: false,
        configured: false,
        provider: saved.provider,
        model: saved.model,
        supportsImages: null,
        providers: [],
        models: [],
      };
    }

    let providers: Array<{ id: string; name: string }> = [];
    let models: Array<{ id: string; name: string; provider: string; supportsImages: boolean }> = [];

    try {
      const rawProviders = (await llm.listProviders?.()) ?? [];
      providers = rawProviders
        .filter((p): p is { id: string; name?: string } => Boolean(p?.id))
        .map((p) => ({ id: p.id, name: p.name || p.id }));
    } catch {
      providers = [];
    }

    try {
      const rawModels = (await llm.listModels?.()) ?? [];
      models = rawModels
        .filter((m): m is { id: string; name?: string; provider?: string; inputModalities?: string[] } => Boolean(m?.id))
        .map((m) => ({
          id: m.id,
          name: m.name || m.id,
          provider: m.provider || '',
          supportsImages: Array.isArray(m.inputModalities) ? m.inputModalities.includes('image') : false,
        }));
    } catch {
      models = [];
    }

    let supportsImages: boolean | null = null;
    if (saved.provider && saved.model && typeof llm.resolveModelInfo === 'function') {
      try {
        const info = await llm.resolveModelInfo(saved.provider, saved.model, signal);
        supportsImages = Boolean(info?.inputModalities?.includes('image'));
      } catch {
        supportsImages = null;
      }
    }

    return {
      available: typeof llm.stream === 'function',
      configured: Boolean(saved.provider && saved.model && typeof llm.stream === 'function'),
      provider: saved.provider,
      model: saved.model,
      supportsImages,
      providers,
      models,
    };
  }

  async generateText(options: {
    system: string;
    prompt: string;
    frames?: CapturedFrame[];
    maxTokens?: number;
    overrideRoute?: Partial<ModelRouteSettings>;
    signal?: AbortSignal;
  }): Promise<LlmGenerateResult> {
    const llm = this.getLlm();
    const attachments = this.getAttachments();
    const route = this.resolveRoute(options.overrideRoute);

    if (!llm || typeof llm.stream !== 'function') {
      throw new Error('当前 DSH 宿主未提供可用的 llm 服务，无法调用模型。');
    }
    if (!route.provider || !route.model) {
      throw new Error('请先在「设置 → 小红书工作台 → 模型与风格」中选择已配置的 DSH 提供商与模型。');
    }

    options.signal?.throwIfAborted();

    let modelInfo: DshModelInfo | undefined;
    if (typeof llm.resolveModelInfo === 'function') {
      try {
        modelInfo = await llm.resolveModelInfo(route.provider, route.model, options.signal);
      } catch {
        modelInfo = undefined;
      }
    }

    const canSendImages =
      Boolean(options.frames?.length) &&
      Boolean(modelInfo?.inputModalities?.includes('image')) &&
      typeof attachments?.saveImages === 'function';

    const contentBlocks: Array<{ type: 'text'; text: string } | { type: 'image'; attachment: { attachmentId: string } }> = [
      { type: 'text', text: options.prompt },
    ];

    let usedImages = 0;
    if (canSendImages && options.frames && attachments) {
      const safeFrames = options.frames.filter((f) => !f.sensitive && f.data.length > 0).slice(0, 6);
      if (safeFrames.length > 0) {
        const buffers = safeFrames.map((f) => ({
          data: Buffer.from(f.data, 'base64'),
          mediaType: f.mimeType,
        }));
        const refs = await attachments.saveImages(buffers);
        for (const ref of refs) {
          if (ref?.attachmentId) {
            contentBlocks.push({ type: 'image', attachment: ref });
            usedImages += 1;
          }
        }
      }
    }

    const shortReasoning =
      Array.isArray(modelInfo?.reasoning?.efforts) && modelInfo.reasoning.efforts.some((e) => e.id === 'off')
        ? { reasoningEffort: 'off' }
        : {};

    const release = this.ledger.beginRequest();
    let text = '';
    let finishKind = '';
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let totalTokens: number | null = null;
    const seenDeltaIndexes = new Set<number>();

    try {
      for await (const chunk of llm.stream({
        provider: route.provider,
        model: route.model,
        system: options.system,
        messages: [
          {
            id: randomUUID(),
            role: 'user',
            content: contentBlocks,
            source: { kind: 'plugin', plugin: 'rednote-agent', form: 'snapshot', sections: [] },
          },
        ],
        maxTokens: Math.min(2000, Math.max(128, options.maxTokens ?? 1000)),
        ...shortReasoning,
        signal: options.signal,
        sessionId: this.sessionId,
      })) {
        options.signal?.throwIfAborted();
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          if (typeof chunk.index === 'number') seenDeltaIndexes.add(chunk.index);
          text += chunk.text;
        } else if (
          chunk.type === 'block-end' &&
          chunk.block?.type === 'text' &&
          typeof chunk.block.text === 'string' &&
          (typeof chunk.index !== 'number' || !seenDeltaIndexes.has(chunk.index))
        ) {
          text += chunk.block.text;
        } else if (chunk.type === 'usage' && chunk.usage) {
          inputTokens = chunk.usage.inputTokens ?? inputTokens;
          outputTokens = chunk.usage.outputTokens ?? outputTokens;
          totalTokens = chunk.usage.totalTokens ?? totalTokens;
        } else if (chunk.type === 'finish') {
          finishKind = chunk.reason?.kind ?? '';
        }
      }
    } finally {
      release();
    }

    const modelKey = `${route.provider}/${route.model}`;
    this.ledger.recordModelUsage(modelKey, { inputTokens, outputTokens, totalTokens });

    if (!text.trim()) {
      throw new Error(`模型返回为空（finish=${finishKind || 'unknown'}）。`);
    }

    return {
      text: text.trim(),
      modelKey,
      usedImages,
      usage: { inputTokens, outputTokens, totalTokens },
    };
  }
}

export function extractJsonObject<T>(rawText: string): T | null {
  const trimmed = rawText.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() || trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as T;
  } catch {
    return null;
  }
}
