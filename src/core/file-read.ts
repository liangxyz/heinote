/* 有界的浏览器/Blob 文件读取：单个文件句柄卡死（独占、断开挂载盘、同步盘占位符）时
   在超时内转成带文件名的可读错误，避免向导或拖入导入无限转圈。 */

export const FILE_READ_TIMEOUT_MS = 30_000;

export interface ReadBlobOptions {
  /** 面向用户的展示名（文件名或相对路径），报错时拼进提示便于定位。 */
  label?: string;
  /** 单次读取超时时间（毫秒），默认 30 秒。 */
  timeoutMs?: number;
}

function formatReadError(label: string, error: unknown): Error {
  const reason = (error instanceof Error ? error.message : String(error)).trim().replace(/[.。]\s*$/, "");
  return new Error(`读取「${label}」失败：${reason}。请确认该文件没有被其他程序独占或移动，然后重试。`);
}

async function withTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watchdog = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒没有响应`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([task, watchdog]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 读取 Blob/File 的全部字节，附带看门狗超时与可读文件名报错。 */
export async function readBlobBytes(blob: Blob, options: ReadBlobOptions = {}): Promise<Uint8Array> {
  const timeoutMs = options.timeoutMs ?? FILE_READ_TIMEOUT_MS;
  try {
    const buffer = await withTimeout(blob.arrayBuffer(), timeoutMs);
    return new Uint8Array(buffer);
  } catch (error) {
    throw options.label ? formatReadError(options.label, error) : error;
  }
}

/** 读取 Blob/File 的 UTF-8 文本，附带看门狗超时与可读文件名报错。 */
export async function readBlobText(blob: Blob, options: ReadBlobOptions = {}): Promise<string> {
  const timeoutMs = options.timeoutMs ?? FILE_READ_TIMEOUT_MS;
  try {
    return await withTimeout(blob.text(), timeoutMs);
  } catch (error) {
    throw options.label ? formatReadError(options.label, error) : error;
  }
}
