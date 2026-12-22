import { parseTypstDiagnostics, parseTypstError, type TypstDiagnostic } from "./typst-highlight";

/* Singleton manager for the lazy Typst Web Worker.
   - Zero cost until a user actually opens a Typst page.
   - Automatically terminates the Worker after IDLE_TTL_MS once all Typst views
     unmount, releasing ~250MB+ of WASM/font memory back to the browser. */

const IDLE_TTL_MS = 60_000;

export interface TypstPreviewResult {
  ok: boolean;
  svg?: string;
  pageCount?: number;
  docWidth?: number;
  docHeight?: number;
  pages?: Array<{ widthPt: number; heightPt: number }>;
  compileMs: number;
  diagnostics: TypstDiagnostic[];
}

export interface TypstPdfResult {
  ok: boolean;
  pdfBytes?: Uint8Array;
  pdfMs: number;
  diagnostics: TypstDiagnostic[];
}

export interface TypstProgress {
  stage: "engine" | "fonts" | "package" | "ready";
  detail?: string;
}

type ProgressListener = (progress: TypstProgress) => void;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

class TypstRuntime {
  private worker: Worker | null = null;
  private initPromise: Promise<void> | null = null;
  private seq = 0;
  private pending = new Map<number, PendingCall>();
  private refCount = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<ProgressListener>();

  acquire(): () => void {
    this.refCount += 1;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    return () => {
      this.refCount = Math.max(0, this.refCount - 1);
      if (this.refCount === 0 && this.worker) {
        this.idleTimer = setTimeout(() => {
          if (this.refCount === 0) this.dispose();
        }, IDLE_TTL_MS);
      }
    };
  }

  onProgress(listener: ProgressListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitProgress(progress: TypstProgress): void {
    for (const listener of this.listeners) listener(progress);
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL("./typst-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<{ id?: number; type?: string; stage?: string; detail?: string; ok?: boolean; result?: unknown; error?: string }>) => {
      const data = event.data;
      if (data.type === "progress" && data.stage) {
        this.emitProgress({ stage: data.stage as TypstProgress["stage"], detail: data.detail });
        return;
      }
      if (typeof data.id !== "number") return;
      const call = this.pending.get(data.id);
      if (!call) return;
      this.pending.delete(data.id);
      if (data.ok) call.resolve(data.result);
      else call.reject(new Error(data.error || "Typst Worker 调用失败"));
    };
    worker.onerror = (event) => {
      const err = new Error(event.message || "Typst Worker 发生异常");
      for (const call of this.pending.values()) call.reject(err);
      this.pending.clear();
      this.dispose();
    };
    this.worker = worker;
    return worker;
  }

  private call<T>(op: string, payload?: unknown): Promise<T> {
    const worker = this.ensureWorker();
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      worker.postMessage({ id, op, payload });
    });
  }

  async ensureReady(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.call("init")
      .then(() => {
        this.emitProgress({ stage: "ready" });
      })
      .catch((error) => {
        this.initPromise = null;
        throw error;
      });
    return this.initPromise;
  }

  async compilePreview(input: {
    sources: Record<string, string>;
    attachments: Array<{ path: string; bytes: Uint8Array }>;
    viewport?: { x: number; y: number; w: number; h: number };
  }): Promise<TypstPreviewResult> {
    try {
      await this.ensureReady();
      const raw = await this.call<{
        ok: boolean;
        svg?: string;
        pageCount?: number;
        docWidth?: number;
        docHeight?: number;
        pages?: Array<{ widthPt: number; heightPt: number }>;
        compileMs: number;
        diagnostics?: unknown[];
      }>("compile_preview", input);
      return {
        ...raw,
        diagnostics: parseTypstDiagnostics(raw.diagnostics),
      };
    } catch (error) {
      return {
        ok: false,
        compileMs: 0,
        diagnostics: [parseTypstError(error)],
      };
    }
  }

  async renderWindow(viewport: { x: number; y: number; w: number; h: number }): Promise<string> {
    if (!this.worker || !this.initPromise) return "";
    const res = await this.call<{ svg?: string }>("render_window", viewport);
    return res.svg ?? "";
  }

  async compilePdf(input: {
    sources: Record<string, string>;
    attachments: Array<{ path: string; bytes: Uint8Array }>;
  }): Promise<TypstPdfResult> {
    try {
      await this.ensureReady();
      const raw = await this.call<{
        ok: boolean;
        pdfBytes?: Uint8Array;
        pdfMs: number;
        diagnostics?: unknown[];
      }>("compile_pdf", input);
      return {
        ...raw,
        diagnostics: parseTypstDiagnostics(raw.diagnostics),
      };
    } catch (error) {
      return {
        ok: false,
        pdfMs: 0,
        diagnostics: [parseTypstError(error)],
      };
    }
  }

  dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.initPromise = null;
    for (const call of this.pending.values()) {
      call.reject(new Error("Typst 引擎已回收"));
    }
    this.pending.clear();
  }
}

export const typstRuntime = new TypstRuntime();
