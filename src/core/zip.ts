/* A zip of stored (uncompressed) entries: sizes and CRC go after the bytes
   (data descriptor), so entries stream to a sink without buffering or a
   second pass. The server writes the export's whole archive through this;
   the browser bundles an Obsidian folder through the same shape. */

export const ZIP_LIMIT_BYTES = 0xffff_ff00;
export const ZIP_LIMIT_ENTRIES = 0xfffe;
export const MAX_ZIP_CD_BYTES = 32 * 1024 * 1024;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const UINT32_MAX = 0xffffffff;
const UINT16_MAX = 0xffff;

export type ZipEntry = { name: Uint8Array; crc: number; size: number; offset: number };
export type ZipSink = { write(chunk: Uint8Array): unknown };

const encoder = new TextEncoder();

function dosDate(now: Date): { date: number; time: number } {
  return {
    date: ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(),
    time: (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1),
  };
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export class ZipStream {
  private readonly entries: ZipEntry[] = [];
  private written = 0;
  private readonly stamp = dosDate(new Date());

  constructor(private readonly out: ZipSink) {}

  private emit(chunk: Uint8Array): unknown {
    this.written += chunk.length;
    return this.out.write(chunk);
  }

  async add(name: string, body: Uint8Array | string | AsyncIterable<Uint8Array>): Promise<{ crc: number; size: number }> {
    const nameBytes = encoder.encode(name);
    const offset = this.written;
    const head = new Uint8Array(30);
    const headView = view(head);
    headView.setUint32(0, 0x04034b50, true);
    headView.setUint16(4, 20, true); // version needed
    headView.setUint16(6, 0x0808, true); // data descriptor + UTF-8 names
    headView.setUint16(8, 0, true); // stored
    headView.setUint16(10, this.stamp.time, true);
    headView.setUint16(12, this.stamp.date, true);
    headView.setUint16(26, nameBytes.length, true);
    await this.emit(head);
    await this.emit(nameBytes);

    let crc = 0;
    let size = 0;
    if (typeof body === "string") body = encoder.encode(body);
    if (body instanceof Uint8Array) {
      crc = crc32(body);
      size = body.length;
      await this.emit(body);
    } else {
      for await (const chunk of body) {
        crc = crc32(chunk, crc);
        size += chunk.length;
        await this.emit(chunk);
      }
    }
    const tail = new Uint8Array(16);
    const tailView = view(tail);
    tailView.setUint32(0, 0x08074b50, true);
    tailView.setUint32(4, crc, true);
    tailView.setUint32(8, size, true);
    tailView.setUint32(12, size, true);
    await this.emit(tail);
    this.entries.push({ name: nameBytes, crc, size, offset });
    if (size > ZIP_LIMIT_BYTES || this.written > ZIP_LIMIT_BYTES || this.entries.length > ZIP_LIMIT_ENTRIES) {
      throw new Error("导出内容超过 zip 格式上限。");
    }
    return { crc, size };
  }

  finish(): void {
    const centralAt = this.written;
    if (centralAt > ZIP_LIMIT_BYTES || this.entries.length > ZIP_LIMIT_ENTRIES) {
      throw new Error("导出内容超过 zip 格式上限。");
    }
    for (const entry of this.entries) {
      const head = new Uint8Array(46);
      const headView = view(head);
      headView.setUint32(0, 0x02014b50, true);
      headView.setUint16(4, 20, true); // made by
      headView.setUint16(6, 20, true); // needed
      headView.setUint16(8, 0x0808, true);
      headView.setUint16(10, 0, true);
      headView.setUint16(12, this.stamp.time, true);
      headView.setUint16(14, this.stamp.date, true);
      headView.setUint32(16, entry.crc, true);
      headView.setUint32(20, entry.size, true);
      headView.setUint32(24, entry.size, true);
      headView.setUint16(28, entry.name.length, true);
      headView.setUint32(42, entry.offset, true);
      this.emit(head);
      this.emit(entry.name);
    }
    const end = new Uint8Array(22);
    const endView = view(end);
    endView.setUint32(0, 0x06054b50, true);
    endView.setUint16(8, this.entries.length, true);
    endView.setUint16(10, this.entries.length, true);
    endView.setUint32(12, this.written - centralAt, true);
    endView.setUint32(16, centralAt, true);
    this.emit(end);
  }
}

/* CRC32 (IEEE) — the table lives once for the whole archive. zlib.crc32 is
   a Node builtin the browser build cannot carry, so this file stays pure
   JS; a single-file table pass is fast enough for stored entries. */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array, seed = 0): number {
  let crc = seed ^ 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/* Read a zip's central directory: names and sizes only, no inflate. The
   browser uses it to preview an upload; the server adds decompression. */
export interface ZipEntryInfo {
  name: string;
  /** Compressed size in the archive. */
  size: number;
  /** Local-header offset, for readers that go back for the bytes. */
  offset: number;
  method: number;
  /** Method flags; bit 0 means encrypted. */
  flags: number;
}

const UTF8_FLAG = 0x0800;
const UNICODE_PATH_EXTRA_ID = 0x7075;

const utf8Decoder = new TextDecoder("utf-8");
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
let gb18030Decoder: TextDecoder | null | undefined;

function getGb18030Decoder(): TextDecoder | null {
  if (gb18030Decoder === undefined) {
    try {
      gb18030Decoder = new TextDecoder("gb18030");
    } catch {
      gb18030Decoder = null;
    }
  }
  return gb18030Decoder;
}

/** Info-ZIP Unicode Path extra field (0x7075): version(1) + nameCRC32(4) + UTF-8 path. */
function unicodePathExtra(extra: Uint8Array, nameBytes: Uint8Array): string | null {
  const extraView = view(extra);
  let at = 0;
  while (at + 4 <= extra.length) {
    const headerId = extraView.getUint16(at, true);
    const dataSize = extraView.getUint16(at + 2, true);
    const bodyStart = at + 4;
    const bodyEnd = bodyStart + dataSize;
    if (bodyEnd > extra.length) break;
    if (headerId === UNICODE_PATH_EXTRA_ID && dataSize >= 5 && extra[bodyStart] === 1) {
      if (extraView.getUint32(bodyStart + 1, true) === crc32(nameBytes)) {
        return utf8Decoder.decode(extra.subarray(bodyStart + 5, bodyEnd));
      }
    }
    at = bodyEnd;
  }
  return null;
}

/** Decode a zip entry name: UTF-8 flag (bit 11) → Info-ZIP Unicode Path extra
 *  (0x7075) → strict UTF-8 → GB18030 fallback (Windows Chinese archives).
 *  Also normalizes Windows backslash path separators to `/`. */
export function decodeZipEntryName(nameBytes: Uint8Array, flags: number, extra?: Uint8Array): string {
  let raw: string;
  if (flags & UTF8_FLAG) {
    raw = utf8Decoder.decode(nameBytes);
  } else {
    const unicode = extra?.length ? unicodePathExtra(extra, nameBytes) : null;
    if (unicode !== null) {
      raw = unicode;
    } else {
      try {
        raw = utf8FatalDecoder.decode(nameBytes);
      } catch {
        const fallback = getGb18030Decoder();
        raw = fallback ? fallback.decode(nameBytes) : utf8Decoder.decode(nameBytes);
      }
    }
  }
  return raw.includes("\\") ? raw.replace(/\\/g, "/") : raw;
}

function toSafeNumber(value: bigint, label: string): number {
  if (value < 0n || value > MAX_SAFE) throw new Error(`zip ${label}超出安全整数范围。`);
  return Number(value);
}

function parseZip64Extra(
  extra: Uint8Array,
  needUncompressed: boolean,
  needCompressed: boolean,
  needOffset: boolean,
): { size?: number; offset?: number } {
  const extraView = view(extra);
  let at = 0;
  while (at + 4 <= extra.length) {
    const headerId = extraView.getUint16(at, true);
    const dataSize = extraView.getUint16(at + 2, true);
    const bodyStart = at + 4;
    const bodyEnd = bodyStart + dataSize;
    if (bodyEnd > extra.length) break;
    if (headerId === 0x0001) {
      let cursor = bodyStart;
      const result: { size?: number; offset?: number } = {};
      if (needUncompressed && cursor + 8 <= bodyEnd) {
        result.size = toSafeNumber(extraView.getBigUint64(cursor, true), "条目大小");
        cursor += 8;
      }
      if (needCompressed && cursor + 8 <= bodyEnd) {
        cursor += 8;
      }
      if (needOffset && cursor + 8 <= bodyEnd) {
        result.offset = toSafeNumber(extraView.getBigUint64(cursor, true), "条目偏移");
      }
      return result;
    }
    at = bodyEnd;
  }
  return {};
}

function findEocdOffset(tail: Uint8Array): number {
  const tailView = view(tail);
  for (let at = tail.length - 22; at >= Math.max(0, tail.length - 65557); at -= 1) {
    if (tailView.getUint32(at, true) === 0x06054b50) return at;
  }
  return -1;
}

function parseCentralDirectory(cdBytes: Uint8Array, count: number): ZipEntryInfo[] {
  const cdView = view(cdBytes);
  let at = 0;
  const entries: ZipEntryInfo[] = [];
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > cdBytes.length || cdView.getUint32(at, true) !== 0x02014b50) break;
    const flags = cdView.getUint16(at + 8, true);
    const method = cdView.getUint16(at + 10, true);
    const compressedSize = cdView.getUint32(at + 20, true);
    let size = cdView.getUint32(at + 24, true);
    const nameLength = cdView.getUint16(at + 28, true);
    const extraLength = cdView.getUint16(at + 30, true);
    const commentLength = cdView.getUint16(at + 32, true);
    let offset = cdView.getUint32(at + 42, true);
    const nameStart = at + 46;
    const extraStart = nameStart + nameLength;
    const extraEnd = extraStart + extraLength;
    if (extraEnd + commentLength > cdBytes.length) break;
    const extraBytes = cdBytes.subarray(extraStart, extraEnd);
    if (size === UINT32_MAX || offset === UINT32_MAX) {
      const z64 = parseZip64Extra(extraBytes, size === UINT32_MAX, compressedSize === UINT32_MAX, offset === UINT32_MAX);
      if (z64.size !== undefined) size = z64.size;
      if (z64.offset !== undefined) offset = z64.offset;
    }
    const name = decodeZipEntryName(
      cdBytes.subarray(nameStart, extraStart),
      flags,
      extraBytes,
    );
    at = extraEnd + commentLength;
    if (!name.endsWith("/")) entries.push({ name, size, offset, method, flags });
  }
  return entries;
}

/** Parse the end-of-central-directory record and list every file entry from an in-memory buffer. */
export function zipEntries(bytes: Uint8Array): ZipEntryInfo[] {
  if (bytes.length < 22) throw new Error("不是有效的 zip 文件。");
  const end = findEocdOffset(bytes);
  if (end < 0) throw new Error("不是有效的 zip 文件。");
  const bytesView = view(bytes);
  let count = bytesView.getUint16(end + 10, true);
  let cdSize = bytesView.getUint32(end + 12, true);
  let cdOffset = bytesView.getUint32(end + 16, true);
  if (end >= 20 && bytesView.getUint32(end - 20, true) === 0x07064b50) {
    const z64Offset = toSafeNumber(bytesView.getBigUint64(end - 12, true), "ZIP64 EOCD 偏移");
    if (z64Offset + 56 > bytes.length || bytesView.getUint32(z64Offset, true) !== 0x06064b50) {
      throw new Error("ZIP64 中央目录记录无效。");
    }
    if (count === UINT16_MAX) count = toSafeNumber(bytesView.getBigUint64(z64Offset + 32, true), "ZIP64 条目数");
    if (cdSize === UINT32_MAX) cdSize = toSafeNumber(bytesView.getBigUint64(z64Offset + 40, true), "ZIP64 中央目录大小");
    if (cdOffset === UINT32_MAX) cdOffset = toSafeNumber(bytesView.getBigUint64(z64Offset + 48, true), "ZIP64 中央目录偏移");
  }
  if (cdSize > MAX_ZIP_CD_BYTES) throw new Error("zip 中央目录过大。");
  if (cdOffset > bytes.length) throw new Error("zip 中央目录记录损坏。");
  const sliceEnd = Math.min(bytes.length, cdOffset + cdSize);
  return parseCentralDirectory(bytes.subarray(cdOffset, sliceEnd), count);
}

/** Read only the tail EOCD and central directory of a Blob/File (supports standard ZIP & ZIP64),
 *  avoiding loading multi-GB archives into browser memory just to inspect entry names. */
export async function zipEntriesFromBlob(
  blob: Blob,
  readSlice: (slice: Blob) => Promise<Uint8Array> = async (slice) => new Uint8Array(await slice.arrayBuffer()),
): Promise<ZipEntryInfo[]> {
  if (blob.size < 22) throw new Error("不是有效的 zip 文件。");
  const tailLength = Math.min(blob.size, 65557);
  const tailOffset = blob.size - tailLength;
  const tail = await readSlice(blob.slice(tailOffset, blob.size));
  const eocdPos = findEocdOffset(tail);
  if (eocdPos < 0) throw new Error("不是有效的 zip 文件。");

  const tailView = view(tail);
  const eocdFilePos = tailOffset + eocdPos;
  let count = tailView.getUint16(eocdPos + 10, true);
  let cdSize = tailView.getUint32(eocdPos + 12, true);
  let cdOffset = tailView.getUint32(eocdPos + 16, true);

  if (eocdFilePos >= 20) {
    const locator = eocdPos >= 20
      ? tail.subarray(eocdPos - 20, eocdPos)
      : await readSlice(blob.slice(eocdFilePos - 20, eocdFilePos));
    const locatorView = view(locator);
    if (locator.length === 20 && locatorView.getUint32(0, true) === 0x07064b50) {
      const z64Offset = toSafeNumber(locatorView.getBigUint64(8, true), "ZIP64 EOCD 偏移");
      if (z64Offset + 56 > blob.size) throw new Error("ZIP64 中央目录记录损坏。");
      const z64 = z64Offset >= tailOffset && z64Offset + 56 <= blob.size
        ? tail.subarray(z64Offset - tailOffset, z64Offset - tailOffset + 56)
        : await readSlice(blob.slice(z64Offset, z64Offset + 56));
      const z64View = view(z64);
      if (z64.length < 56 || z64View.getUint32(0, true) !== 0x06064b50) {
        throw new Error("ZIP64 中央目录记录无效。");
      }
      if (count === UINT16_MAX) count = toSafeNumber(z64View.getBigUint64(32, true), "ZIP64 条目数");
      if (cdSize === UINT32_MAX) cdSize = toSafeNumber(z64View.getBigUint64(40, true), "ZIP64 中央目录大小");
      if (cdOffset === UINT32_MAX) cdOffset = toSafeNumber(z64View.getBigUint64(48, true), "ZIP64 中央目录偏移");
    }
  }

  if (cdSize > MAX_ZIP_CD_BYTES) throw new Error("zip 中央目录过大。");
  if (cdOffset + cdSize > blob.size) throw new Error("zip 中央目录记录损坏。");
  const cdBytes = cdOffset >= tailOffset && cdOffset + cdSize <= blob.size
    ? tail.subarray(cdOffset - tailOffset, cdOffset - tailOffset + cdSize)
    : await readSlice(blob.slice(cdOffset, cdOffset + cdSize));
  return parseCentralDirectory(cdBytes, count);
}
