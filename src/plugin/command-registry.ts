import type { DshCommandDefinition } from '../types.js';
import type { RedNoteBrowserAdapter } from '../browser/rednote-session.js';
import type { SettingsStore } from '../config/settings-store.js';

export function createRedNoteOpenCommand(options: {
  getBrowser: () => RedNoteBrowserAdapter;
  settingsStore: SettingsStore;
  lifetimeSignal?: AbortSignal;
}): DshCommandDefinition {
  return {
    name: 'rednote-open',
    description: '打开小红书专用持久化浏览器窗口供手动登录或核对（不触发自动巡检）',
    recordInput: false,
    async handler({ rawInput, attachments, signal }) {
      if (rawInput.trim() || attachments.length > 0) {
        return { kind: 'error', text: '/rednote-open 不接收参数或附件。' };
      }
      try {
        options.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
        const signals = [signal, options.lifetimeSignal].filter(Boolean) as AbortSignal[];
        const mergedSignal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
        const result = await options.getBrowser().openBrowser(mergedSignal);
        if (!result.opened) {
          return { kind: 'error', text: '未能打开小红书专用窗口，请运行自检排查浏览器路径。' };
        }
        return { kind: 'success', text: result.message };
      } catch (error) {
        return {
          kind: 'error',
          text: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
