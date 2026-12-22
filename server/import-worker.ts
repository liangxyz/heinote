import { setPriority } from "node:os";
import { Store } from "./store.ts";
import { runImportBody, type ImportJob, type ImportJobOptions, type ImportSource } from "./import.ts";

/* Runs one whole import off the main server event loop, inside an isolated
   low-priority child process with its own SQLite connection and heap limit.
   Progress updates are throttled (every 200ms) except for status transitions. */

try {
  setPriority(process.pid, 10);
} catch {
  /* Best-effort CPU niceness; ignore on platforms disallowing setPriority. */
}

interface StartMessage {
  kind: "start";
  dataDir: string;
  actor: unknown;
  source: ImportSource;
  jobId: string;
  archivePath: string;
  targetScope: string;
  parentId?: string;
  title: string;
  options?: ImportJobOptions;
}

const PROGRESS_THROTTLE_MS = 200;

let commitAckResolver: (() => void) | undefined;

process.on("disconnect", () => {
  process.exit(1);
});

async function handleWorkerMessage(message: StartMessage | { kind: string }): Promise<void> {
  if (message.kind === "commit_ack") {
    commitAckResolver?.();
    commitAckResolver = undefined;
    return;
  }
  if (message.kind !== "start") return;

  const data = message as StartMessage;
  const nowMs = Date.now();
  const job: ImportJob = {
    id: data.jobId,
    userId: (data.actor as { user: { id: string } }).user.id,
    source: data.source,
    status: "queued",
    phase: "读取文件…",
    done: 0,
    total: 0,
    targetScope: data.targetScope,
    ...(data.parentId ? { parentId: data.parentId } : {}),
    ...(data.options ? { options: data.options } : {}),
    title: data.title,
    totalBytes: 0,
    partSize: 0,
    partCount: 0,
    uploadedBytes: 0,
    created: nowMs,
    updatedAt: nowMs,
  };

  let lastSentAt = 0;
  let lastStatus = job.status;
  const buildPayload = () => ({
    kind: "job",
    job: {
      status: job.status,
      phase: job.phase,
      done: job.done,
      total: job.total,
      ...(job.result ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
    },
  });

  const emit = (force = false) => {
    const now = Date.now();
    if (!force && job.status === lastStatus && now - lastSentAt < PROGRESS_THROTTLE_MS) return;
    lastSentAt = now;
    lastStatus = job.status;
    process.send?.(buildPayload());
  };

  /* Windows IPC 管道上的 process.send 是异步的：必须等最终状态消息刷完再退出，
     否则父进程会在收到 done/error 之前先观察到子进程退出而误判「导入异常终止」。 */
  const flushAndExit = (code: number) => {
    if (!process.send) {
      process.exit(code);
      return;
    }
    try {
      process.send(buildPayload(), undefined, undefined, () => {
        process.exit(code);
      });
    } catch {
      process.exit(code);
    }
  };

  const mirror = new Proxy(job, {
    set(target, key, value) {
      target[key as keyof ImportJob] = value as never;
      if (["status", "phase", "done", "total", "result", "error"].includes(String(key))) {
        emit(key === "status" || key === "result" || key === "error");
      }
      return true;
    },
  });

  try {
    const store = new Store(data.dataDir);
    await runImportBody(store, data.actor as never, mirror, data.archivePath, {
      onBeforeCommit() {
        return new Promise<void>((resolveAck) => {
          commitAckResolver = resolveAck;
          process.send?.({ kind: "committing" });
        });
      },
    });
    flushAndExit(0);
  } catch (error) {
    job.error = error instanceof Error ? error.message : String(error);
    job.status = "failed";
    job.phase = "失败";
    flushAndExit(0);
  }
}

process.on("message", (message: StartMessage | { kind: string }) => {
  void handleWorkerMessage(message);
});
