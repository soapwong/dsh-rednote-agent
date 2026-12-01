---
name: dsh-rednote-agent
description: DeepSeek Harness 原生小红书（RedNote）范围化内容观察、结构化 Markdown 笔记沉淀、每日观察简报与人工确认草稿工坊插件。
---

# 小红书工作台（dsh-rednote-agent）使用规范

## 入口与原则

- 日常配置请引导用户打开 DeepSeek Harness 的 **「设置 → 小红书工作台」**，或在对话中使用 `/rednote-open` 打开专用持久化浏览器窗口完成登录。
- 所有核心能力均受独立功能开关控制（`browserControl`、`autoPatrol`、`structuredNotes`、`dailyReport`、`draftStudio`、`draftComment`、`draftReply`、`draftShare`、`assistFillComment`）。若某项开关处于关闭状态，请明确告知用户去设置页开启，**不得绕过开关或修改配置文件强行开启**。
- 本插件坚持 **人工确认优先、零自动公开发布** 边界：草稿工坊生成的评论、回复和分享文案均保存在本地草稿箱中；即使开启了 `assistFillComment`，`rednote_draft_update(..., { fillIntoComposer: true })` 也只负责将用户确认的文案填入评论框，**绝不自动点击发布/发送按钮**。

## 常见工作流

1. **首次准备**：调用 `rednote_open` 或让用户输入 `/rednote-open`，用户在专用 Edge/Chrome 窗口扫码或手动登录小红书。若工具返回 `loginRequired: true` 或 `verificationRequired: true`，立即暂停后续抓取并请用户在窗口中处理；登录与验证画面不会送入模型。
2. **定向调研与视觉观察**：
   - 使用 `rednote_browse_feed`（发现流/指定频道）、`rednote_search`（关键词搜索）或 `rednote_browse_creator`（博主主页）获取结构化卡片列表。
   - 使用 `rednote_open_note` 打开目标笔记读取正文、标签、互动数据与评论。
   - 如需理解图文轮播图或视频关键帧，调用 `rednote_observe_note` 采集真实画面（仅限支持图像输入的 DSH 模型；未采集到音频时不得编造语音内容）。
3. **结构化笔记沉淀与日报**：
   - 在 `structuredNotes` 开启时，调用 `rednote_save_note` 将整理好的摘要、要点、视觉拆解、评论区洞察沉淀为本地 Markdown 文件（`~/.dsh/rednote-agent/notes/YYYY-MM-DD/<noteId>.md`）。
   - 调用 `rednote_report_generate` 生成当日 Markdown 观察简报（`~/.dsh/rednote-agent/reports/YYYY-MM-DD.md`），手工编辑过的日报受哈希保护不会被意外覆盖。
4. **草稿工坊（评论 / 回复 / 分享）**：
   - 在 `draftStudio` 及对应子开关开启时，调用 `rednote_draft_create` 生成多角度候选草稿；用 `rednote_draft_list` / `rednote_draft_update` 管理草稿状态。
5. **范围化自动巡检**：
   - 当用户开启 `autoPatrol` 并配置好观察来源、关键词、排除词、允许时段（北京时间）与每日上限后，插件会按周期自动巡检，也可通过 `rednote_patrol_run` / `rednote_patrol_stop` 手动触发或中止。
6. **故障排查**：
   - 先运行 `rednote_diagnostics` 查看数据目录、Edge/Chrome 路径、登录状态、DSH 模型多模态能力及通信通道健康状况，切勿盲目删除登录目录或状态文件。
