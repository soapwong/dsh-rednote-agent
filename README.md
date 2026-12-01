# dsh-rednote-agent · DeepSeek Harness 小红书工作台插件

面向 **DeepSeek Harness (DSH 0.2.x)** 的原生 TypeScript 插件，聚焦 **小红书（RedNote）范围化内容观察、结构化 Markdown 笔记沉淀、每日观察简报与人工确认草稿工坊**。

> 本项目为独立开发的社区第三方插件，非 DeepSeek 或小红书官方出品。坚持「只读观察 + 本地知识沉淀 + 人工确认草稿」安全边界，不做无人值守自动公开发帖、不做私信代聊、不绕过登录或安全验证。

---

## 核心特性与独立开关

所有主要能力均在 DSH **「设置 → 小红书工作台 → 总览与开关」** 中拥有独立开关，按需启用：

| 模块 | 开关字段 | 说明 |
| --- | --- | --- |
| 浏览器观察控制 | `browserControl` | 通过专用持久化 Edge/Chrome 窗口浏览发现流、搜索、阅读笔记与评论，不污染日常浏览器 |
| 范围化自动巡检 | `autoPatrol` | 自定义观察来源（发现流 / 分类频道 / 关键词搜索 / 指定博主）、排除词、笔记形态、最低点赞、北京时间允许时段与每日配额 |
| 结构化笔记沉淀 | `structuredNotes` | 按统一 YAML Frontmatter + Markdown 模板归档高价值笔记（核心摘要、关键要点、视觉画面拆解、评论区洞察、延伸思考） |
| 每日观察简报 | `dailyReport` | 按北京时间自动汇总当日观察记录、高频标签与草稿统计，不额外消耗模型额度；内置哈希保护防覆盖手工修改 |
| 草稿工坊总开关 | `draftStudio` | 统一管控评论草稿（`draftComment`）、评论回复草稿（`draftReply`）、分享文案草稿（`draftShare`） |
| 辅助填入评论框 | `assistFillComment` | 默认关闭；开启后仅在用户点击确认时将草稿填入评论输入框，**绝不自动点击发送** |

---

## 架构设计

采用纯 TypeScript 分层架构（无冗余单文件堆砌，纯 DSH 原生插件形态）：

```text
src/
├── index.ts                     # Cordis 插件入口（name: rednote-agent）
├── types.ts                     # 领域模型与 DSH 宿主接口定义
├── config/
│   ├── paths.ts                 # 运行时数据目录解析（~/.dsh/rednote-agent）
│   ├── settings-store.ts        # 原子写入配置存储、开关校验与范围策略
│   └── usage-ledger.ts          # 北京时间自然日配额与 Token 用量账本
├── browser/
│   ├── browser-finder.ts        # Edge/Chrome 跨平台自动探测
│   ├── rednote-selectors.ts     # 分层选择器、被动 JSON 响应解析与范围匹配
│   └── rednote-session.ts       # Playwright 持久化会话、串行锁、多模态采样与门禁检测
├── services/
│   ├── llm-bridge.ts            # DSH ctx.llm + ctx.attachments 桥接适配器
│   ├── notes-store.ts           # 结构化 Markdown 笔记库与观察去重索引
│   ├── draft-store.ts           # 草稿工坊（评论/回复/分享多角度生成与状态管理）
│   ├── report-service.ts        # 每日观察简报生成与手工修改冲突保护
│   ├── patrol-engine.ts         # 定时/手动范围化观察巡检引擎
│   └── diagnostics-service.ts   # 只读一键诊断服务
├── plugin/
│   ├── tool-registry.ts         # 19 个 rednote_* 原生工具定义与安全图像附件投影
│   ├── command-registry.ts      # /rednote-open 斜杠命令
│   └── settings-transport.ts    # CSRF 保护的 webServer / connection.fetch / RPC 多通道适配
└── client/
    └── index.tsx                # DSH「设置 → 小红书工作台」7 分区 React 控制台
```

---

## 原生工具与命令

- **斜杠命令**：`/rednote-open` — 直接打开小红书专用持久化窗口供扫码登录，不启动自动巡检。
- **19 个原生工具**：
  - 浏览与视觉：`rednote_open`、`rednote_status`、`rednote_browse_feed`、`rednote_search`、`rednote_open_note`、`rednote_observe_note`、`rednote_read_comments`、`rednote_browse_creator`、`rednote_screenshot`
  - 笔记与简报：`rednote_save_note`、`rednote_list_notes`、`rednote_report_generate`
  - 草稿工坊：`rednote_draft_create`、`rednote_draft_list`、`rednote_draft_update`
  - 巡检与诊断：`rednote_patrol_status`、`rednote_patrol_run`、`rednote_patrol_stop`、`rednote_diagnostics`

---

## 本地开发、测试与安装

要求 **Node.js >= 22.13** 以及本机已安装 **Microsoft Edge** 或 **Google Chrome**（复用本机浏览器，无需额外下载 Chromium）。

```powershell
# 1. 安装依赖
npm install

# 2. 类型检查、构建服务端与客户端并运行全部单元测试
npm run check

# 3. 检查本地 DSH 环境（只读，不改动配置）
.\scripts\install-local.ps1 -Profile web

# 4. 确认无误并完全退出 DSH 后，安装到本地 profile
.\scripts\install-local.ps1 -Profile web -Install
```

安装完成后重启 DeepSeek Harness，进入 **「设置 → 小红书工作台」** 即可进行配置与使用。

---

## 本地数据目录结构

默认数据存放在 `%USERPROFILE%\.dsh\rednote-agent\`（可通过环境变量 `DSH_REDNOTE_HOME` 自定义）：

- `browser-profile/` — 专用浏览器持久化登录态目录
- `config/settings.json` — 功能开关、观察范围、时段与草稿风格配置
- `state/ledger.json` — 每日观察与 Token 账本
- `state/seen-notes.json` — 观察去重索引与结构化笔记元数据
- `notes/YYYY-MM-DD/<noteId>.md` — 沉淀的结构化 Markdown 笔记
- `drafts/drafts.json` — 草稿工坊持久化记录
- `reports/YYYY-MM-DD.md` — 每日观察简报
- `logs/patrol-runs.jsonl` — 巡检批次审计日志
