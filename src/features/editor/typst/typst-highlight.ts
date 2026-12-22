/* Lightweight zero-dependency Typst syntax highlighter and diagnostic parser
   for the code editor pane. Keeps highlighting sub-millisecond with zero
   bundle overhead. */

export interface TypstDiagnostic {
  file: string;
  line: number;
  column: number;
  message: string;
  severity: "error" | "warning";
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Highlight a single line of Typst source into safe HTML spans. */
export function highlightTypstLine(raw: string): string {
  const escaped = escapeHtml(raw);
  if (/^\s*\/\//.test(raw)) return `<span class="typst-tok-comment">${escaped}</span>`;
  if (/^\s*=+\s/.test(raw)) return `<span class="typst-tok-heading">${escaped}</span>`;

  let out = escaped;
  out = out.replace(/"([^"\\]|\\.)*"/g, '<span class="typst-tok-string">$&</span>');
  out = out.replace(/\$([^$]+)\$/g, '<span class="typst-tok-math">$&</span>');
  out = out.replace(
    /(#(?:set|let|show|import|include|for|in|if|else|while|return|context|colbreak|pagebreak|table|grid|columns|align|text|box|rect|line|v|h|image|csv|json|read|bibliography|outline|figure|heading)\b)/g,
    '<span class="typst-tok-keyword">$1</span>',
  );
  out = out.replace(/\b(\d+(?:\.\d+)?(?:pt|cm|mm|em|fr|deg|rad|%)?)\b/g, '<span class="typst-tok-number">$1</span>');
  return out || "&nbsp;";
}

/** Parse diagnostics returned by `typst-ts-web-compiler` (unix string or
 *  structured objects) into a uniform list with 1-based line numbers. */
export function parseTypstDiagnostics(raw: unknown): TypstDiagnostic[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out: TypstDiagnostic[] = [];

  for (const item of items) {
    if (typeof item === "string") {
      // Format: `main.typ:14:28-14:30: error: message` or `SourceDiagnostic { ... }`
      const unixMatch = /^([^:\s]+):(\d+):(\d+)(?:-\d+:\d+)?:\s*(error|warning):\s*(.+)$/i.exec(item.trim());
      if (unixMatch) {
        out.push({
          file: unixMatch[1].replace(/^\/+/, ""),
          line: Number(unixMatch[2]) || 1,
          column: Number(unixMatch[3]) || 1,
          severity: unixMatch[4].toLowerCase() === "warning" ? "warning" : "error",
          message: unixMatch[5].trim(),
        });
        continue;
      }
      const msgMatch = /message:\s*"([^"]+)"/.exec(item);
      out.push({
        file: "main.typ",
        line: 1,
        column: 1,
        severity: "error",
        message: msgMatch ? msgMatch[1] : item.trim(),
      });
      continue;
    }

    if (typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const path = typeof rec.path === "string" ? rec.path.replace(/^\/+/, "") : "main.typ";
      const range = typeof rec.range === "string" ? rec.range : "";
      const posMatch = /^(\d+):(\d+)/.exec(range);
      const message = typeof rec.message === "string" ? rec.message : JSON.stringify(rec);
      const severity = rec.severity === "warning" ? "warning" : "error";
      out.push({
        file: path || "main.typ",
        line: posMatch ? Number(posMatch[1]) || 1 : 1,
        column: posMatch ? Number(posMatch[2]) || 1 : 1,
        severity,
        message,
      });
    }
  }
  return out;
}

/** Format an error message thrown directly by WASM compiler bindings. */
export function parseTypstError(error: unknown): TypstDiagnostic {
  const raw = error instanceof Error ? error.message : String(error ?? "编译失败");
  const parsed = parseTypstDiagnostics(raw);
  if (parsed.length) return parsed[0];
  return { file: "main.typ", line: 1, column: 1, severity: "error", message: raw };
}
