import { describe, expect, it } from "vitest";

import { renderWechatArticle } from "@/src/article/format";

describe("renderWechatArticle markdown support", () => {
  it("renders ordered lists as <ol> and keeps numbering semantics", () => {
    const { html } = renderWechatArticle({
      title: "t",
      markdown: "1. first\n2. second\n3. third",
    });
    expect(html).toContain("<ol");
    expect(html).not.toContain("<ul");
    expect(html).toContain("first");
    expect(html).toContain("third");
  });

  it("keeps unordered lists as <ul>", () => {
    const { html } = renderWechatArticle({
      title: "t",
      markdown: "- a\n- b",
    });
    expect(html).toContain("<ul");
    expect(html).not.toContain("<ol");
  });

  it("renders markdown tables as styled <table>", () => {
    const { html } = renderWechatArticle({
      title: "t",
      markdown: "| 名称 | 说明 |\n| --- | --- |\n| A | 第一项 |\n| B | 第二项 |",
    });
    expect(html).toContain("<table");
    expect(html).toContain("<th");
    expect(html).toContain("第一项");
    expect(html).not.toContain("| A |");
  });

  it("renders horizontal rules", () => {
    const { html } = renderWechatArticle({
      title: "t",
      markdown: "before\n\n---\n\nafter",
    });
    expect(html).toContain("<hr");
  });

  it("renders level-4 headings", () => {
    const { html } = renderWechatArticle({
      title: "t",
      markdown: "#### 小标题",
    });
    expect(html).toContain("小标题");
    expect(html).toContain("<h4");
  });

  it("warns about external images and external links", () => {
    const { warnings } = renderWechatArticle({
      title: "t",
      markdown:
        "![pic](https://example.com/a.png)\n\n[link](https://example.com/page)",
    });
    expect(warnings.some((w) => w.includes("image"))).toBe(true);
    expect(warnings.some((w) => w.includes("links to external domains"))).toBe(true);
  });

  it("does not warn about wechat-hosted images", () => {
    const { warnings } = renderWechatArticle({
      title: "t",
      markdown: "![pic](https://mmbiz.qpic.cn/a.png)",
    });
    expect(warnings).toHaveLength(0);
  });
});
