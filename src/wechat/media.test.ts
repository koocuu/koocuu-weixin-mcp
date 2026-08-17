import sharp from "sharp";
import { describe, expect, it } from "vitest";

import { prepareImageForWechat } from "@/src/wechat/media";

describe("prepareImageForWechat", () => {
  it("passes through a small jpeg unchanged", async () => {
    const buffer = await sharp({
      create: { width: 300, height: 200, channels: 3, background: "#3366ff" },
    })
      .jpeg()
      .toBuffer();

    const prepared = await prepareImageForWechat({
      buffer,
      filename: "cover.jpg",
      kind: "permanent_image",
    });

    expect(prepared.contentType).toBe("image/jpeg");
    expect(prepared.notes).toHaveLength(0);
    expect(prepared.buffer.byteLength).toBe(buffer.byteLength);
  });

  it("converts webp to jpeg because WeChat rejects webp", async () => {
    const buffer = await sharp({
      create: { width: 400, height: 300, channels: 3, background: "#22aa66" },
    })
      .webp()
      .toBuffer();

    const prepared = await prepareImageForWechat({
      buffer,
      filename: "cover.webp",
      kind: "permanent_image",
    });

    expect(prepared.contentType).toBe("image/jpeg");
    expect(prepared.filename.endsWith(".jpg")).toBe(true);
    expect(prepared.notes.join(" ")).toContain("webp");
  });

  it("resizes oversized images to fit the inline article limits", async () => {
    const buffer = await sharp({
      create: { width: 4000, height: 3000, channels: 3, background: "#aa2244" },
    })
      .png()
      .toBuffer();

    const prepared = await prepareImageForWechat({
      buffer,
      filename: "big.png",
      kind: "article_image",
    });

    expect(prepared.buffer.byteLength).toBeLessThanOrEqual(950_000);
    const meta = await sharp(prepared.buffer).metadata();
    expect(meta.width ?? Infinity).toBeLessThanOrEqual(1920);
  });

  it("rejects non-image bytes with a clear error", async () => {
    await expect(
      prepareImageForWechat({
        buffer: Buffer.from("<html>not an image</html>"),
        kind: "article_image",
      }),
    ).rejects.toThrow(/not a decodable image/);
  });
});
