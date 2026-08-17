import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { renderWechatArticle } from "@/src/article/format";
import { getPublicBaseUrl } from "@/src/config/env";
import { jsonToolResult } from "@/src/mcp/result";
import { registerWechatTools } from "@/src/mcp/wechat-tools";

export function createMcpServer() {
  const server = new McpServer({
    name: "koocuu-weixin-mcp",
    version: "0.1.0",
  });

  server.registerTool(
    "wechat_render_article_html",
    {
      title: "Render WeChat article HTML",
      description:
        "Convert Markdown or HTML into WeChat-friendly inline-styled article HTML. This does not call WeChat APIs.",
      inputSchema: z.object({
        title: z.string().min(1),
        markdown: z.string().optional(),
        html: z.string().optional(),
        style: z.enum(["clean", "editorial", "minimal"]).default("clean"),
        includeTitleInContent: z.boolean().default(false),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (input) => jsonToolResult(renderWechatArticle(input)),
  );

  server.registerPrompt(
    "wechat_article_workflow",
    {
      title: "WeChat article workflow",
      description:
        "Full SOP for writing/publishing a WeChat article: render check, cover and inline image upload, draft creation, read-back verification, and confirmed publishing.",
      argsSchema: {
        topic: z
          .string()
          .optional()
          .describe(
            "Optional. Leave empty to pick a topic from the topic library MCP first.",
          ),
        audience: z.string().optional(),
        publish: z.boolean().optional(),
      },
    },
    ({ topic, audience, publish }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              topic
                ? `请围绕“${topic}”完成一篇微信公众号文章并走完发布流程。`
                : "请完成一篇微信公众号文章并走完发布流程。本次未指定主题：先调用选题相关的 MCP 工具（如 topic radar / 选题库）获取候选选题，结合近期热度和账号定位挑出最值得写的 1～3 个，附一句推荐理由让用户选定，再进入写作流程。",
              audience ? `目标读者：${audience}。` : undefined,
              "",
              "严格按以下 SOP 执行，不要跳步：",
              "",
              "【硬性约束】",
              "- 标题 ≤64 字；摘要 digest ≤120 字。",
              "- 正文图片必须是微信域名（mmbiz.qpic.cn），外部图片会被微信删除。",
              "- 正文外链会被微信删除（仅 mp.weixin.qq.com 保留），重要引用改为文末纯文本列表。",
              "- Markdown 支持：#～#### 标题、有序/无序列表、表格、引用、代码块、分隔线。",
              "- 文末关注卡片由服务端自动追加（建草稿返回 footerNote 时即已追加），不要自己写占位符或关注引导图。",
              "",
              "【流程】",
              "1. 写作：生成大纲、标题、摘要和 Markdown 正文。正文必须包含视觉元素，避免全文字：关键数字用 Markdown 表格呈现；有数据对比/趋势时用 QuickChart 生成图表图（构造 https://quickchart.io/chart?w=800&h=450&c={...} 的 URL，作为正文图片在第 4 步上传）；需要实拍图时用可免费商用的图源（如 Unsplash 直链）。每篇 1～3 个视觉元素为宜。",
              "2. 干跑检查：调用 wechat_create_article_draft（dryRun: true，thumbMediaId 先填 placeholder），检查返回的 renderWarnings，有外图/外链警告先处理。",
              "3. 传封面：调用 wechat_upload_permanent_image_from_url，记下 media_id 作为 thumbMediaId。下载失败说明图片 URL 过期或防盗链，换图重试，最多 2 次，仍失败就停下来要图。返回中的 imageProcessing 字段表示服务端已自动转码/压缩，属正常。",
              "4. 传正文图：每张外部图片调用 wechat_upload_inline_image_from_url，用返回的微信 URL 替换正文里的原始 URL，全部替换完才继续。",
              "5. 建草稿：调用 wechat_create_article_draft（dryRun: false），记下 media_id；如仍有 renderWarnings，向用户如实汇报。",
              "6. 回读校验：调用 wechat_get_draft 确认标题、正文、图片域名无误。",
              "7. 汇报并等待用户确认（必须停在这里）：报告标题、摘要、草稿 media_id 和警告。",
              publish
                ? "8. 用户确认后发布：调用 wechat_publish_draft（confirm: true，dryRun: false），再用 wechat_get_publish_status 轮询直到成功或失败。若提示发布能力未开启，需在部署环境设置 WECHAT_ENABLE_PUBLISH=true，或让用户在公众号后台手动发布。"
                : "8. 默认只创建草稿，不要发布或群发；用户明确说“发布”后才可调用发布工具（confirm: true，dryRun: false）。",
              "",
              "【错误处理】",
              "- 工具错误 JSON 里有微信 errcode/errmsg，先读懂再行动；同一失败最多重试 2 次。",
              "- 40164 invalid ip：微信白名单缺 129.204.3.249，报告用户，不要自行重试。",
            ]
              .filter((line) => line !== undefined)
              .join("\n"),
          },
        },
      ],
    }),
  );

  server.registerResource(
    "service_endpoints",
    "koocuu://weixin-mcp/endpoints",
    {
      title: "Service endpoints",
      description: "Public URLs for the MCP server and WeChat callback.",
      mimeType: "application/json",
    },
    async (uri) => {
      const baseUrl = getPublicBaseUrl();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                baseUrl,
                mcp: `${baseUrl}/api/mcp`,
                wechatCallback: `${baseUrl}/api/wechat/callback`,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  registerWechatTools(server);
  return server;
}
