import type {
  DshAttachmentsService,
  DshCordisContext,
  DshCordisFiber,
  DshLlmService,
} from './types.js';
import { ensureRuntimeDirectories, resolveRuntimePaths } from './config/paths.js';
import { SettingsStore } from './config/settings-store.js';
import { UsageLedger } from './config/usage-ledger.js';
import { RedNoteSession, type RedNoteBrowserAdapter } from './browser/rednote-session.js';
import { LlmBridge } from './services/llm-bridge.js';
import { NotesStore } from './services/notes-store.js';
import { DraftStore } from './services/draft-store.js';
import { ReportService } from './services/report-service.js';
import { PatrolEngine } from './services/patrol-engine.js';
import { DiagnosticsService } from './services/diagnostics-service.js';
import { createRedNoteToolDefinitions } from './plugin/tool-registry.js';
import { createRedNoteOpenCommand } from './plugin/command-registry.js';
import { bindSettingsTransport, SettingsApiController } from './plugin/settings-transport.js';

export const name = 'rednote-agent';
export const inject = ['tools'];

export interface RedNotePluginConfig {
  /** 自定义插件本地数据目录（默认 ~/.dsh/rednote-agent） */
  dataDir?: string;
  /** 仅用于测试或自定义注入的浏览器适配器工厂 */
  browserFactory?: () => RedNoteBrowserAdapter;
  /** 是否启动后台周期巡检调度器，默认 true */
  enableScheduler?: boolean;
}

function optionalService<T>(ctx: DshCordisContext, service: string): T | undefined {
  try {
    return (ctx.get?.(service) ?? (ctx as unknown as Record<string, unknown>)[service]) as T | undefined;
  } catch {
    return undefined;
  }
}

export async function apply(ctx: DshCordisContext, config: RedNotePluginConfig = {}): Promise<void> {
  const paths = resolveRuntimePaths(config.dataDir);
  ensureRuntimeDirectories(paths);

  const settingsStore = new SettingsStore(paths.settingsFile);
  const ledger = new UsageLedger(paths.ledgerFile);

  let browserInstance: RedNoteBrowserAdapter | null = null;
  let disposed = false;

  const getBrowser = (): RedNoteBrowserAdapter => {
    if (disposed) {
      throw new Error('dsh-rednote-agent 插件已卸载。');
    }
    if (!browserInstance) {
      browserInstance = config.browserFactory
        ? config.browserFactory()
        : new RedNoteSession(paths, settingsStore);
    }
    return browserInstance;
  };

  const llmBridge = new LlmBridge({
    getLlm: () => optionalService<DshLlmService>(ctx, 'llm'),
    getAttachments: () => optionalService<DshAttachmentsService>(ctx, 'attachments'),
    settingsStore,
    ledger,
  });

  const notesStore = new NotesStore(paths);
  const draftStore = new DraftStore({
    filePath: paths.draftsFile,
    settingsStore,
    llmBridge,
  });
  const reportService = new ReportService({
    paths,
    settingsStore,
    notesStore,
    draftStore,
    ledger,
  });

  const patrolEngine = new PatrolEngine({
    paths,
    settingsStore,
    ledger,
    browser: new Proxy({} as RedNoteBrowserAdapter, {
      get(_target, prop) {
        const inst = getBrowser();
        const value = Reflect.get(inst, prop, inst);
        return typeof value === 'function' ? value.bind(inst) : value;
      },
    }),
    llmBridge,
    notesStore,
    draftStore,
    reportService,
  });

  let transportBinding: ReturnType<typeof bindSettingsTransport> | null = null;

  const diagnosticsService = new DiagnosticsService({
    paths,
    settingsStore,
    ledger,
    browser: new Proxy({} as RedNoteBrowserAdapter, {
      get(_target, prop) {
        const inst = getBrowser();
        const value = Reflect.get(inst, prop, inst);
        return typeof value === 'function' ? value.bind(inst) : value;
      },
    }),
    llmBridge,
    patrolEngine,
    getTransportStatus: () =>
      transportBinding?.status() ?? { webServer: false, connectionFetch: false, connectionRpc: false },
  });

  const apiController = new SettingsApiController({
    settingsStore,
    ledger,
    getBrowser,
    llmBridge,
    notesStore,
    draftStore,
    reportService,
    patrolEngine,
    diagnosticsService,
  });

  const toolDefinitions = createRedNoteToolDefinitions({
    ctx,
    settingsStore,
    ledger,
    getBrowser,
    notesStore,
    draftStore,
    reportService,
    patrolEngine,
    diagnosticsService,
  });

  const disposers: Array<(() => void) | void> = [];
  const lifetime = new AbortController();
  let commandFiber: DshCordisFiber | undefined;
  let cleanupPromise: Promise<void> | undefined;

  const teardown = (): Promise<void> =>
    (cleanupPromise ??= (async () => {
      disposed = true;
      patrolEngine.stopScheduler();
      patrolEngine.stop('小红书插件正在卸载。');
      lifetime.abort(new Error('小红书插件已卸载。'));
      await commandFiber?.dispose();
      await transportBinding?.dispose();
      for (const dispose of disposers.reverse()) {
        dispose?.();
      }
      if (browserInstance) {
        await browserInstance.close().catch(() => {});
        browserInstance = null;
      }
    })());

  try {
    for (const tool of toolDefinitions) {
      disposers.push(ctx.tools.register(tool));
    }

    const openCommand = createRedNoteOpenCommand({
      getBrowser,
      settingsStore,
      lifetimeSignal: lifetime.signal,
    });

    if (typeof ctx.inject === 'function') {
      commandFiber = ctx.inject(['commands'], (cmdCtx) => {
        if (!cmdCtx.commands?.register) return;
        const regDispose = cmdCtx.commands.register(openCommand);
        cmdCtx.effect?.(() => regDispose);
      });
      if (optionalService(ctx, 'commands')) {
        await commandFiber.await?.();
      }

      transportBinding = bindSettingsTransport(ctx, apiController);
      await transportBinding.ready();
    } else if (ctx.commands?.register) {
      disposers.push(ctx.commands.register(openCommand));
    }

    if (config.enableScheduler !== false) {
      patrolEngine.startScheduler();
    }

    ctx.effect?.(() => teardown);
  } catch (error) {
    await teardown();
    throw error;
  }
}

export * from './types.js';
export { resolveRuntimePaths, ensureRuntimeDirectories, shanghaiDateString } from './config/paths.js';
export { SettingsStore, createDefaultSettings } from './config/settings-store.js';
export { UsageLedger, isWithinScheduleWindows } from './config/usage-ledger.js';
export { NotesStore, renderStructuredNoteMarkdown } from './services/notes-store.js';
export { DraftStore } from './services/draft-store.js';
export { ReportService } from './services/report-service.js';
export { PatrolEngine } from './services/patrol-engine.js';
export { DiagnosticsService } from './services/diagnostics-service.js';
export { SettingsApiController } from './plugin/settings-transport.js';

export default { name, inject, apply };
