import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { DiagnosticCheckItem, DiagnosticsReport, RuntimePaths } from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { isWithinScheduleWindows, type UsageLedger } from '../config/usage-ledger.js';
import { detectBrowserExecutable } from '../browser/browser-finder.js';
import type { RedNoteBrowserAdapter } from '../browser/rednote-session.js';
import type { LlmBridge } from './llm-bridge.js';
import type { PatrolEngine } from './patrol-engine.js';

export class DiagnosticsService {
  private readonly paths: RuntimePaths;
  private readonly settingsStore: SettingsStore;
  private readonly ledger: UsageLedger;
  private readonly browser: RedNoteBrowserAdapter;
  private readonly llmBridge: LlmBridge;
  private readonly patrolEngine: PatrolEngine;
  private readonly getTransportStatus: () => {
    webServer: boolean;
    connectionFetch: boolean;
    connectionRpc: boolean;
  };

  constructor(options: {
    paths: RuntimePaths;
    settingsStore: SettingsStore;
    ledger: UsageLedger;
    browser: RedNoteBrowserAdapter;
    llmBridge: LlmBridge;
    patrolEngine: PatrolEngine;
    getTransportStatus: () => { webServer: boolean; connectionFetch: boolean; connectionRpc: boolean };
  }) {
    this.paths = options.paths;
    this.settingsStore = options.settingsStore;
    this.ledger = options.ledger;
    this.browser = options.browser;
    this.llmBridge = options.llmBridge;
    this.patrolEngine = options.patrolEngine;
    this.getTransportStatus = options.getTransportStatus;
  }

  async run(signal?: AbortSignal): Promise<DiagnosticsReport> {
    const checks: DiagnosticCheckItem[] = [];
    const settings = this.settingsStore.get();

    // 1. Storage directory writability
    try {
      fs.accessSync(this.paths.rootDir, fs.constants.R_OK | fs.constants.W_OK);
      checks.push({
        id: 'storage',
        label: '本机数据目录',
        status: 'pass',
        code: 'STORAGE_OK',
        message: `数据目录可正常读写：${this.paths.rootDir}`,
      });
    } catch {
      checks.push({
        id: 'storage',
        label: '本机数据目录',
        status: 'fail',
        code: 'STORAGE_UNWRITABLE',
        message: `无法读写数据目录：${this.paths.rootDir}`,
        steps: ['检查当前用户对数据目录的写权限，或设置 DSH_REDNOTE_HOME 到可写路径。'],
      });
    }

    // 2. Browser executable detection
    const detected = detectBrowserExecutable(settings.browser.executablePath);
    if (detected) {
      checks.push({
        id: 'browser-binary',
        label: '专用浏览器程序',
        status: 'pass',
        code: 'BROWSER_FOUND',
        message: `已定位 ${detected.brand}：${detected.executablePath}`,
      });
    } else {
      checks.push({
        id: 'browser-binary',
        label: '专用浏览器程序',
        status: 'fail',
        code: 'BROWSER_NOT_FOUND',
        message: '未检测到 Microsoft Edge 或 Google Chrome 可执行文件。',
        steps: [
          '安装 Microsoft Edge 或 Google Chrome。',
          '或在「诊断与用量」中填写浏览器绝对路径。',
        ],
      });
    }

    // 3. Browser session & gate status
    const browserStatus = await this.browser.getStatus(signal);
    if (!browserStatus.browserOpen) {
      checks.push({
        id: 'browser-session',
        label: '浏览器会话状态',
        status: 'warning',
        code: 'BROWSER_IDLE',
        message: '专用浏览器窗口当前未打开（按需启动，首次使用请先打开小红书登录）。',
        steps: ['点击设置页顶部「打开小红书窗口」或执行 /rednote-open 完成手动登录。'],
      });
    } else if (browserStatus.gate.loginRequired || browserStatus.gate.verificationRequired) {
      checks.push({
        id: 'browser-session',
        label: '浏览器会话状态',
        status: 'warning',
        code: browserStatus.gate.verificationRequired ? 'VERIFICATION_REQUIRED' : 'LOGIN_REQUIRED',
        message: browserStatus.gate.message || '页面存在登录或安全验证。',
        steps: ['切换到专用浏览器窗口手动完成登录或验证，再刷新状态。'],
      });
    } else {
      checks.push({
        id: 'browser-session',
        label: '浏览器会话状态',
        status: 'pass',
        code: 'BROWSER_READY',
        message: `专用窗口在线：${browserStatus.url || '就绪'}`,
      });
    }

    // 4. DSH LLM & vision support
    const catalog = await this.llmBridge.getCatalog(signal);
    if (!catalog.available) {
      checks.push({
        id: 'model',
        label: 'DSH 模型服务',
        status: 'warning',
        code: 'LLM_SERVICE_UNAVAILABLE',
        message: '当前运行环境未挂载 DSH llm 服务；本地浏览与确定性日报仍可用，AI 拆解与草稿生成不可用。',
      });
    } else if (!catalog.configured) {
      checks.push({
        id: 'model',
        label: 'DSH 模型服务',
        status: 'warning',
        code: 'MODEL_NOT_SELECTED',
        message: '尚未在「模型与风格」中选择 DSH 提供商和模型。',
        steps: ['打开「设置 → 小红书工作台 → 模型与风格」，选择已配置的 DSH 提供商与支持图片的模型。'],
      });
    } else if (catalog.supportsImages === false) {
      checks.push({
        id: 'model',
        label: 'DSH 模型服务',
        status: 'warning',
        code: 'MODEL_TEXT_ONLY',
        message: `已配置 ${catalog.provider}/${catalog.model}（纯文本模型，暂不支持图文/视频画面视觉理解）。`,
        steps: ['如需识图观察小红书图文轮播和视频帧，请切换为支持图像输入的多模态模型。'],
      });
    } else {
      checks.push({
        id: 'model',
        label: 'DSH 模型服务',
        status: 'pass',
        code: 'MODEL_READY',
        message: `已配置 ${catalog.provider}/${catalog.model}${catalog.supportsImages ? '（支持图像理解）' : ''}。`,
      });
    }

    // 5. Settings transport channels
    const transport = this.getTransportStatus();
    if (transport.webServer || transport.connectionFetch || transport.connectionRpc) {
      const enabledNames = [
        transport.webServer ? 'webServer' : '',
        transport.connectionFetch ? 'connection.fetch' : '',
        transport.connectionRpc ? 'connection.rpc' : '',
      ].filter(Boolean);
      checks.push({
        id: 'transport',
        label: 'DSH 设置页通信通道',
        status: 'pass',
        code: 'TRANSPORT_READY',
        message: `已挂载通道：${enabledNames.join('、')}`,
      });
    } else {
      checks.push({
        id: 'transport',
        label: 'DSH 设置页通信通道',
        status: 'warning',
        code: 'TRANSPORT_NONE',
        message: '当前以无头/纯工具宿主模式运行，未挂载 Web 设置页通道。',
      });
    }

    // 6. Schedule & quota check
    const win = isWithinScheduleWindows(settings.schedule);
    const quota = this.ledger.checkQuota(settings.schedule);
    const patrolState = this.patrolEngine.state();
    checks.push({
      id: 'patrol-policy',
      label: '巡检开关、时段与配额',
      status: patrolState.blockedReason ? 'warning' : quota.ok ? 'pass' : 'warning',
      code: patrolState.blockedReason ? 'PATROL_BLOCKED' : quota.ok ? 'POLICY_OK' : 'QUOTA_REACHED',
      message: [
        `自动巡检：${settings.switches.autoPatrol ? '已开启' : '已关闭'}`,
        win.reason,
        quota.reason,
        patrolState.blockedReason ? `暂停原因：${patrolState.blockedReason}` : '',
      ]
        .filter(Boolean)
        .join(' '),
    });

    const summary = {
      pass: checks.filter((c) => c.status === 'pass').length,
      warning: checks.filter((c) => c.status === 'warning').length,
      fail: checks.filter((c) => c.status === 'fail').length,
    };

    return {
      reportId: randomUUID(),
      generatedAt: new Date().toISOString(),
      summary,
      checks,
      paths: this.paths,
    };
  }
}
