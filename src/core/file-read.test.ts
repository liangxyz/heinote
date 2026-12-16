import { describe, expect, it } from "vitest";
import { readBlobBytes, readBlobText } from "./file-read";

describe("readBlobBytes / readBlobText", () => {
  it("reads bytes and text normally", async () => {
    const blob = new Blob(["# 你好 HeiNote"], { type: "text/markdown" });
    const bytes = await readBlobBytes(blob, { label: "note.md" });
    expect(new TextDecoder().decode(bytes)).toBe("# 你好 HeiNote");
    await expect(readBlobText(blob, { label: "note.md" })).resolves.toBe("# 你好 HeiNote");
  });

  it("formats read failures with the file label", async () => {
    const broken = new Blob(["x"]);
    Object.defineProperty(broken, "arrayBuffer", {
      value: () => Promise.reject(new Error("文件被其他程序独占。")),
    });
    await expect(readBlobBytes(broken, { label: "vault/busy.md" })).rejects.toThrow(
      "读取「vault/busy.md」失败：文件被其他程序独占。",
    );
  });

  it("aborts stalled handles after timeoutMs", async () => {
    const hung = new Blob(["x"]);
    Object.defineProperty(hung, "text", {
      value: () => new Promise<string>(() => {}),
    });
    await expect(readBlobText(hung, { label: "stuck.md", timeoutMs: 30 })).rejects.toThrow(
      /读取「stuck\.md」失败：超过 \d+ 秒没有响应/,
    );
  });
});
