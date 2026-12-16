import { describe, expect, it } from "vitest";
import { crc32, decodeZipEntryName, zipEntries, zipEntriesFromBlob } from "./zip";

/** Build a minimal stored zip with caller-supplied raw name bytes, flags, and extra field. */
function buildRawZip(entries: Array<{ nameBytes: Uint8Array; body?: Uint8Array; flags?: number; extra?: Uint8Array }>): Uint8Array {
  const parts: Uint8Array[] = [];
  const meta: Array<{ nameBytes: Uint8Array; flags: number; extra: Uint8Array; crc: number; size: number; offset: number }> = [];
  let written = 0;
  const push = (chunk: Uint8Array) => {
    parts.push(chunk);
    written += chunk.length;
  };

  for (const entry of entries) {
    const body = entry.body ?? new Uint8Array();
    const flags = entry.flags ?? 0;
    const extra = entry.extra ?? new Uint8Array();
    const sum = crc32(body);
    const offset = written;

    const local = new Uint8Array(30);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, body.length, true);
    lv.setUint16(26, entry.nameBytes.length, true);
    lv.setUint16(28, extra.length, true);
    push(local);
    push(entry.nameBytes);
    push(extra);
    push(body);
    meta.push({ nameBytes: entry.nameBytes, flags, extra, crc: sum, size: body.length, offset });
  }

  const cdStart = written;
  for (const m of meta) {
    const cd = new Uint8Array(46);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, m.flags, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, m.crc, true);
    cv.setUint32(20, m.size, true);
    cv.setUint32(24, m.size, true);
    cv.setUint16(28, m.nameBytes.length, true);
    cv.setUint16(30, m.extra.length, true);
    cv.setUint32(42, m.offset, true);
    push(cd);
    push(m.nameBytes);
    push(m.extra);
  }
  const cdSize = written - cdStart;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, meta.length, true);
  ev.setUint16(10, meta.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);
  push(eocd);

  const out = new Uint8Array(written);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function makeUnicodePathExtra(nameBytes: Uint8Array, unicodePath: string, crcOverride?: number): Uint8Array {
  const utf8 = new TextEncoder().encode(unicodePath);
  const extra = new Uint8Array(4 + 1 + 4 + utf8.length);
  const ev = new DataView(extra.buffer);
  ev.setUint16(0, 0x7075, true);
  ev.setUint16(2, 5 + utf8.length, true);
  extra[4] = 1;
  ev.setUint32(5, crcOverride ?? crc32(nameBytes), true);
  extra.set(utf8, 9);
  return extra;
}

// GBK bytes for "子目录\\测试3笔记.md"
const GBK_PATH_BYTES = new Uint8Array([
  0xd7, 0xd3, 0xc4, 0xbf, 0xc2, 0xbc, // 子目录
  0x5c,                               // \
  0xb2, 0xe2, 0xca, 0xd4, 0x33,       // 测试3
  0xb1, 0xca, 0xbc, 0xc7,             // 笔记
  0x2e, 0x6d, 0x64,                   // .md
]);

// GBK bytes for "子目录\\"
const GBK_DIR_BYTES = new Uint8Array([0xd7, 0xd3, 0xc4, 0xbf, 0xc2, 0xbc, 0x5c]);

describe("decodeZipEntryName / zipEntries", () => {
  it("decodes GBK filenames without UTF-8 flag and normalizes backslashes", () => {
    expect(decodeZipEntryName(GBK_PATH_BYTES, 0)).toBe("子目录/测试3笔记.md");

    const archive = buildRawZip([
      { nameBytes: GBK_DIR_BYTES, flags: 0 },
      { nameBytes: GBK_PATH_BYTES, flags: 0, body: new TextEncoder().encode("# 测试3笔记\n") },
    ]);
    const list = zipEntries(archive);
    expect(list.map((e) => e.name)).toEqual(["子目录/测试3笔记.md"]);
  });

  it("decodes UTF-8 filenames with or without the UTF-8 flag", () => {
    const utf8 = new TextEncoder().encode("目录/中文标题.md");
    expect(decodeZipEntryName(utf8, 0x0800)).toBe("目录/中文标题.md");
    expect(decodeZipEntryName(utf8, 0)).toBe("目录/中文标题.md");
  });

  it("uses Info-ZIP Unicode Path extra field (0x7075) only when CRC32 matches", () => {
    const fallbackBytes = new TextEncoder().encode("fallback.md");
    const validExtra = makeUnicodePathExtra(fallbackBytes, "真实标题/笔记.md");
    const staleExtra = makeUnicodePathExtra(fallbackBytes, "过时标题.md", 0x12345678);

    expect(decodeZipEntryName(fallbackBytes, 0, validExtra)).toBe("真实标题/笔记.md");
    expect(decodeZipEntryName(fallbackBytes, 0, staleExtra)).toBe("fallback.md");

    const archive = buildRawZip([
      { nameBytes: GBK_PATH_BYTES, flags: 0, extra: makeUnicodePathExtra(GBK_PATH_BYTES, "优先路径/Unicode标题.md") },
    ]);
    expect(zipEntries(archive).map((e) => e.name)).toEqual(["优先路径/Unicode标题.md"]);
  });

  it("zipEntriesFromBlob reads only tail and central directory slices without reading full body", async () => {
    const payload = new Uint8Array(128 * 1024);
    payload.fill(0x41);
    const archive = buildRawZip([
      { nameBytes: new TextEncoder().encode("vault/.obsidian/app.json"), flags: 0x0800, body: new TextEncoder().encode("{}") },
      { nameBytes: new TextEncoder().encode("vault/big.md"), flags: 0x0800, body: payload },
    ]);
    const blob = new Blob([archive.buffer as ArrayBuffer], { type: "application/zip" });
    Object.defineProperty(blob, "arrayBuffer", {
      value: () => Promise.reject(new Error("should not read whole zip")),
    });
    const sliceSizes: number[] = [];
    const entries = await zipEntriesFromBlob(blob, async (slice) => {
      sliceSizes.push(slice.size);
      return new Uint8Array(await Blob.prototype.arrayBuffer.call(slice));
    });
    expect(entries.map((e) => e.name)).toEqual(["vault/.obsidian/app.json", "vault/big.md"]);
    expect(sliceSizes.every((len) => len < archive.length)).toBe(true);
  });

  it("parses ZIP64 EOCD records in both zipEntries and zipEntriesFromBlob", async () => {
    const nameBytes = new TextEncoder().encode("vault/z64.md");
    const body = new TextEncoder().encode("# zip64");
    const sum = crc32(body);

    const local = new Uint8Array(30);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 45, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, body.length, true);
    lv.setUint16(26, nameBytes.length, true);

    const cdStart = local.length + nameBytes.length + body.length;
    const cd = new Uint8Array(46);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 45, true);
    cv.setUint16(6, 45, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, body.length, true);
    cv.setUint16(28, nameBytes.length, true);
    const cdSize = cd.length + nameBytes.length;

    const z64EocdOffset = cdStart + cdSize;
    const z64Eocd = new Uint8Array(56);
    const zv = new DataView(z64Eocd.buffer);
    zv.setUint32(0, 0x06064b50, true);
    zv.setBigUint64(4, 44n, true);
    zv.setUint16(12, 45, true);
    zv.setUint16(14, 45, true);
    zv.setBigUint64(24, 1n, true);
    zv.setBigUint64(32, 1n, true);
    zv.setBigUint64(40, BigInt(cdSize), true);
    zv.setBigUint64(48, BigInt(cdStart), true);

    const z64Locator = new Uint8Array(20);
    const locv = new DataView(z64Locator.buffer);
    locv.setUint32(0, 0x07064b50, true);
    locv.setBigUint64(8, BigInt(z64EocdOffset), true);
    locv.setUint32(16, 1, true);

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, 0xffff, true);
    ev.setUint16(10, 0xffff, true);
    ev.setUint32(12, 0xffffffff, true);
    ev.setUint32(16, 0xffffffff, true);

    const parts = [local, nameBytes, body, cd, nameBytes, z64Eocd, z64Locator, eocd];
    const archive = new Uint8Array(parts.reduce((sumLen, p) => sumLen + p.length, 0));
    let at = 0;
    for (const part of parts) {
      archive.set(part, at);
      at += part.length;
    }

    expect(zipEntries(archive).map((e) => e.name)).toEqual(["vault/z64.md"]);
    const fromBlob = await zipEntriesFromBlob(new Blob([archive.buffer as ArrayBuffer], { type: "application/zip" }));
    expect(fromBlob.map((e) => e.name)).toEqual(["vault/z64.md"]);
  });
});
