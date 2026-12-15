import type { Request } from "express";
import { fail } from "./store.ts";

export interface RateLimiterOptions {
  windowMs: number;
  max: number;
  maxEntries?: number;
}

/** Bounded sliding-window rate limiter. Prevents unbounded memory growth under
 *  public IP scanning by evicting expired buckets first and oldest keys when
 *  `maxEntries` is reached. */
export class BoundedRateLimiter {
  readonly windowMs: number;
  readonly max: number;
  private readonly maxEntries: number;
  private readonly buckets = new Map<string, number[]>();

  constructor(options: RateLimiterOptions) {
    this.windowMs = options.windowMs;
    this.max = options.max;
    this.maxEntries = Math.max(64, options.maxEntries ?? 10_000);
  }

  private pruneKey(key: string, now: number): number[] {
    const existing = this.buckets.get(key);
    if (!existing) return [];
    const cutoff = now - this.windowMs;
    let firstValid = 0;
    while (firstValid < existing.length && existing[firstValid]! <= cutoff) {
      firstValid += 1;
    }
    const kept = firstValid === 0 ? existing : existing.slice(firstValid);
    if (kept.length === 0) {
      this.buckets.delete(key);
      return [];
    }
    if (firstValid > 0) this.buckets.set(key, kept);
    return kept;
  }

  private ensureCapacity(now: number): void {
    if (this.buckets.size < this.maxEntries) return;
    const cutoff = now - this.windowMs;
    for (const [key, timestamps] of this.buckets) {
      if (!timestamps.length || timestamps[timestamps.length - 1]! <= cutoff) {
        this.buckets.delete(key);
      }
    }
    while (this.buckets.size >= this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }

  /** Returns current count within the sliding window without recording a hit. */
  count(key: string, now = Date.now()): number {
    return this.pruneKey(key, now).length;
  }

  /** Checks whether another request is allowed without consuming a slot. */
  allowed(key: string, now = Date.now()): boolean {
    return this.pruneKey(key, now).length < this.max;
  }

  /** Records a hit unconditionally (useful when validation passes after check). */
  record(key: string, now = Date.now()): void {
    const kept = this.pruneKey(key, now);
    if (kept.length === 0) {
      this.ensureCapacity(now);
      this.buckets.set(key, [now]);
      return;
    }
    kept.push(now);
    // Refresh insertion order for FIFO/LRU eviction.
    this.buckets.delete(key);
    this.buckets.set(key, kept);
  }

  /** Atomically checks and records a hit. Returns false when rate limited. */
  hit(key: string, now = Date.now()): boolean {
    const kept = this.pruneKey(key, now);
    if (kept.length >= this.max) return false;
    if (kept.length === 0) {
      this.ensureCapacity(now);
      this.buckets.set(key, [now]);
      return true;
    }
    kept.push(now);
    this.buckets.delete(key);
    this.buckets.set(key, kept);
    return true;
  }

  /** Throws HttpError(429) if the bucket is full; otherwise consumes one slot. */
  consume(key: string, message = "请求过于频繁，请稍后再试。", now = Date.now()): void {
    if (!this.hit(key, now)) fail(429, message, "rate_limited");
  }

  /** Removes a single key's bucket. */
  delete(key: string): boolean {
    return this.buckets.delete(key);
  }

  /** Removes all buckets matching `predicate`, returning each key's active count. */
  deleteWhere(predicate: (key: string) => boolean, now = Date.now()): Array<{ key: string; count: number }> {
    const removed: Array<{ key: string; count: number }> = [];
    for (const key of Array.from(this.buckets.keys())) {
      if (!predicate(key)) continue;
      const active = this.pruneKey(key, now).length;
      this.buckets.delete(key);
      if (active > 0) removed.push({ key, count: active });
    }
    return removed;
  }

  /** Releases up to `count` active hits from `key`'s bucket. */
  release(key: string, count: number, now = Date.now()): number {
    if (count <= 0) return 0;
    const kept = this.pruneKey(key, now);
    if (kept.length === 0) return 0;
    const released = Math.min(count, kept.length);
    if (released >= kept.length) {
      this.buckets.delete(key);
    } else {
      this.buckets.set(key, kept.slice(0, kept.length - released));
    }
    return released;
  }

  get size(): number {
    return this.buckets.size;
  }
}

/** Parses `TRUST_PROXY` env/option into an Express `trust proxy` setting. */
export function parseTrustProxy(raw: unknown): boolean | number | string {
  if (typeof raw === "boolean" || typeof raw === "number") return raw;
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === "false" || lower === "0" || lower === "no" || lower === "off") return false;
  if (lower === "true" || lower === "yes" || lower === "on") return true;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

/** Extracts the client IP respecting Express `trust proxy` configuration.
 *  Never blindly trusts spoofable `X-Forwarded-For` headers when `trust proxy` is disabled. */
export function clientIpFromRequest(req: Request): string {
  const raw = req.ip || req.socket?.remoteAddress || "";
  return String(raw).slice(0, 128);
}

/** Reads an outbound `fetch()` response body as UTF-8 text up to `maxBytes`.
 *  Cancels the underlying stream immediately once the ceiling is reached so a
 *  malicious upstream cannot OOM the process by streaming gigabytes. */
export async function readTextWithLimit(
  response: globalThis.Response,
  maxBytes: number,
  options: { throwOnExceed?: boolean } = {},
): Promise<string> {
  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      if (options.throwOnExceed) throw new Error(`响应体超过 ${maxBytes} 字节上限。`);
      return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
    }
    return text;
  }

  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (total + buf.length > maxBytes) {
        if (options.throwOnExceed) {
          await reader.cancel().catch(() => {});
          throw new Error(`响应体超过 ${maxBytes} 字节上限。`);
        }
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(buf.subarray(0, remaining));
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(buf);
      total += buf.length;
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Reads an outbound `fetch()` response body as a Buffer, aborting and throwing
 *  immediately if the byte count exceeds `maxBytes`. */
export async function readBufferWithLimit(
  response: globalThis.Response,
  maxBytes: number,
): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await response.body?.cancel(); } catch { /* ignore */ }
    throw new Error(`响应体超过 ${maxBytes} 字节上限。`);
  }
  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`响应体超过 ${maxBytes} 字节上限。`);
    return buf;
  }

  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += buf.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`响应体超过 ${maxBytes} 字节上限。`);
      }
      chunks.push(buf);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  return Buffer.concat(chunks);
}
