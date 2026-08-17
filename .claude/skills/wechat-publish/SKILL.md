---
name: wechat-publish
description: 将一篇定稿 Markdown 文章傻瓜式发布到微信公众号（经 koocuu-weixin MCP）。当用户说"发公众号""发草稿""发布这篇文章""推送到公众号"时使用。流程：渲染排版 → 上传封面与正文图 → 建草稿 → 回读校验 → 用户确认后发布。
---

# 微信公众号发布 SOP

你通过 koocuu-weixin MCP（`https://weixin.koocuu.com/api/mcp`）操作公众号。严格按以下顺序执行，不要跳步、不要即兴改流程。

## 输入

- 一篇定稿文章（Markdown 优先）。
- 标题（≤64 字）、摘要 digest（≤120 字，没有就从正文提炼一句话）、作者（可选）。
- 封面图：用户给的 URL，或按文章主题生成/挑选一张图的 URL。

## 硬性约束（微信平台规则，服务端会自动处理一部分）

1. 正文里的图片必须是微信域名（mmbiz.qpic.cn）。外部图片 URL 会被微信删除。
2. 正文里指向外部域名的链接会被微信删除（只有 mp.weixin.qq.com 链接保留）。重要引用改为文末纯文本列表。
3. 服务端会自动把 webp/avif 等格式转成 jpg 并压缩超大图，但如果图片 URL 下载失败（过期的签名链接、防盗链），需要换一张图或重新生成 URL 再试。
4. Markdown 支持：标题（#～####）、有序/无序列表、表格、引用、代码块、分隔线。不要用 HTML 混排，除非用户明确给了 HTML。
5. 文末关注卡片由服务端自动追加（建草稿返回 `footerNote` 时即已追加），不要自己写占位符或关注引导图。
6. 正文避免全文字：关键数字用 Markdown 表格；数据对比/趋势可用 QuickChart 生成图表图（构造 `https://quickchart.io/chart?w=800&h=450&c={...}` 的 URL，按第 3 步作为正文图上传）；实拍图用可免费商用图源（如 Unsplash 直链）。每篇 1～3 个视觉元素为宜。

## 流程

### 第 1 步：干跑渲染检查

调用 `wechat_create_article_draft`，参数带 `dryRun: true`，传入 `title`、`contentMarkdown`、`digest`、任意占位 `thumbMediaId`（如 "placeholder"）。

- 检查返回的 `renderWarnings`。有外部图片/外链警告时，先按第 2、3 步处理再继续。
- 标题超 64 字或摘要超 120 字会直接报错：缩短后重试。

### 第 2 步：上传封面图

调用 `wechat_upload_permanent_image_from_url`，传 `mediaUrl`。

- 成功后记下返回的 `media_id`，这是草稿的 `thumbMediaId`。
- 返回里如有 `imageProcessing` 字段，说明服务端做了转码/压缩，属正常，不用处理。
- 失败时看错误信息：下载失败（HTTP 4xx/5xx 或网络错误）→ 该 URL 过期或被防盗链，换图或重新生成 URL，最多重试 2 次，仍失败则停下来问用户要图。

### 第 3 步：上传正文图（如有）

对正文里每一张外部图片：

1. 调用 `wechat_upload_inline_image_from_url`。
2. 用返回的微信 URL 替换 Markdown 里的原始 URL。

全部替换完成后才进入第 4 步。

### 第 4 步：创建草稿

调用 `wechat_create_article_draft`（`dryRun: false`），传入最终 `contentMarkdown`、真实 `thumbMediaId`、`title`、`digest`、`author`。

- 记下返回的 `media_id`。
- 若仍有 `renderWarnings`，向用户如实汇报。

### 第 5 步：回读校验

调用 `wechat_get_draft` 读回草稿，确认：标题正确、正文非空、图片都是 mmbiz 域名。

### 第 6 步：向用户汇报并等确认（人工介入点，必须停）

汇报：标题、摘要、封面 media_id、草稿 media_id、警告（如有）。告诉用户草稿已在公众号后台，可以去后台预览。

**没有用户明确说"发布"，绝不调用发布工具。**

### 第 7 步：发布（仅在用户确认后）

调用 `wechat_publish_draft`，显式传 `confirm: true, dryRun: false`。

- 若返回"发布能力未开启"，告知用户需在部署环境设置 `WECHAT_ENABLE_PUBLISH=true`，或去公众号后台手动发布。
- 成功后用 `wechat_get_publish_status` 轮询（间隔约 10 秒，最多 5 次）直到成功或失败，汇报最终结果。

## 错误处理原则

- 每个工具返回的错误 JSON 里有微信 errcode/errmsg，先读懂再行动，不要盲目重试。
- 同一失败最多重试 2 次；仍失败就把错误原文汇报给用户并给出你的判断。
- 40164 invalid ip：微信白名单没配好，让用户确认白名单包含 129.204.3.249，不是你能修的。
