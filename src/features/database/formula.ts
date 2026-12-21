import { pageName } from "../../core/block-tree";
import type { DatabaseProperty, NotePage } from "../../core/types";

/* Lightweight, zero-dependency, safe formula engine shared by browser views,
 * filters/sorts, exports, public shares, and the server Agent API.
 * Strictly avoids eval / Function; enforces token & nesting limits and
 * guards against cyclic formula→formula references. */

export type FormulaValue = number | string | boolean | null;

export interface FormulaResult {
  value: FormulaValue;
  text: string;
  error?: string;
}

const MAX_EXPRESSION_LEN = 4000;
const MAX_TOKENS = 512;
const MAX_DEPTH = 32;

type TokenKind =
  | "number"
  | "string"
  | "ident"
  | "op"
  | "lparen"
  | "rparen"
  | "comma"
  | "question"
  | "colon"
  | "eof";

interface Token {
  kind: TokenKind;
  value: string;
  pos: number;
}

type ExprNode =
  | { kind: "literal"; value: FormulaValue }
  | { kind: "unary"; op: "-" | "+" | "!"; arg: ExprNode }
  | { kind: "binary"; op: string; left: ExprNode; right: ExprNode }
  | { kind: "ternary"; test: ExprNode; consequent: ExprNode; alternate: ExprNode }
  | { kind: "call"; name: string; args: ExprNode[] };

class FormulaError extends Error {}

function tokenize(source: string): Token[] {
  if (source.length > MAX_EXPRESSION_LEN) throw new FormulaError("公式长度不能超过 4000 字符");
  const tokens: Token[] = [];
  let i = 0;
  const len = source.length;
  const push = (kind: TokenKind, value: string, pos: number) => {
    if (tokens.length >= MAX_TOKENS) throw new FormulaError("公式过于复杂");
    tokens.push({ kind, value, pos });
  };

  while (i < len) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") { push("lparen", ch, i++); continue; }
    if (ch === ")") { push("rparen", ch, i++); continue; }
    if (ch === ",") { push("comma", ch, i++); continue; }
    if (ch === "?") { push("question", ch, i++); continue; }
    if (ch === ":") { push("colon", ch, i++); continue; }

    // Two-char operators
    const two = source.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "<=" || two === ">=" || two === "&&" || two === "||") {
      push("op", two, i);
      i += 2;
      continue;
    }
    if ("+-*/%<>!".includes(ch)) {
      push("op", ch, i++);
      continue;
    }

    // String literal ("..." or '...')
    if (ch === "\"" || ch === "'") {
      const quote = ch;
      const start = i++;
      let out = "";
      let closed = false;
      while (i < len) {
        const cur = source[i++];
        if (cur === "\\") {
          if (i >= len) throw new FormulaError("字符串转义未结束");
          const esc = source[i++];
          out += esc === "n" ? "\n" : esc === "t" ? "\t" : esc;
        } else if (cur === quote) {
          closed = true;
          break;
        } else {
          out += cur;
        }
      }
      if (!closed) throw new FormulaError("字符串缺少结束引号");
      push("string", out, start);
      continue;
    }

    // Number literal
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < len && /[0-9]/.test(source[i + 1]))) {
      const start = i;
      let dots = 0;
      while (i < len && (/[0-9]/.test(source[i]) || (source[i] === "." && dots === 0))) {
        if (source[i] === ".") dots += 1;
        i += 1;
      }
      push("number", source.slice(start, i), start);
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_]/.test(source[i])) i += 1;
      const word = source.slice(start, i);
      const lower = word.toLowerCase();
      if (lower === "and") push("op", "&&", start);
      else if (lower === "or") push("op", "||", start);
      else if (lower === "not") push("op", "!", start);
      else push("ident", word, start);
      continue;
    }

    throw new FormulaError(`无法识别的字符「${ch}」`);
  }

  tokens.push({ kind: "eof", value: "", pos: len });
  return tokens;
}

class Parser {
  private index = 0;
  private depth = 0;
  constructor(private readonly tokens: readonly Token[]) {}

  private peek(): Token {
    return this.tokens[this.index] ?? this.tokens[this.tokens.length - 1];
  }

  private next(): Token {
    return this.tokens[this.index++];
  }

  private matchOp(...ops: string[]): string | null {
    const tok = this.peek();
    if (tok.kind === "op" && ops.includes(tok.value)) {
      this.index += 1;
      return tok.value;
    }
    return null;
  }

  parse(): ExprNode {
    const node = this.parseTernary();
    if (this.peek().kind !== "eof") throw new FormulaError(`意外的符号「${this.peek().value}」`);
    return node;
  }

  private enter<T>(fn: () => T): T {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) throw new FormulaError("公式嵌套层数过深");
    try {
      return fn();
    } finally {
      this.depth -= 1;
    }
  }

  private parseTernary(): ExprNode {
    return this.enter(() => {
      const test = this.parseOr();
      if (this.peek().kind === "question") {
        this.next();
        const consequent = this.parseTernary();
        if (this.peek().kind !== "colon") throw new FormulaError("三元表达式缺少「:」");
        this.next();
        const alternate = this.parseTernary();
        return { kind: "ternary", test, consequent, alternate };
      }
      return test;
    });
  }

  private parseOr(): ExprNode {
    let left = this.parseAnd();
    while (this.matchOp("||")) {
      left = { kind: "binary", op: "||", left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): ExprNode {
    let left = this.parseEquality();
    while (this.matchOp("&&")) {
      left = { kind: "binary", op: "&&", left, right: this.parseEquality() };
    }
    return left;
  }

  private parseEquality(): ExprNode {
    let left = this.parseCompare();
    let op: string | null;
    while ((op = this.matchOp("==", "!="))) {
      left = { kind: "binary", op, left, right: this.parseCompare() };
    }
    return left;
  }

  private parseCompare(): ExprNode {
    let left = this.parseAdd();
    let op: string | null;
    while ((op = this.matchOp("<", "<=", ">", ">="))) {
      left = { kind: "binary", op, left, right: this.parseAdd() };
    }
    return left;
  }

  private parseAdd(): ExprNode {
    let left = this.parseMul();
    let op: string | null;
    while ((op = this.matchOp("+", "-"))) {
      left = { kind: "binary", op, left, right: this.parseMul() };
    }
    return left;
  }

  private parseMul(): ExprNode {
    let left = this.parseUnary();
    let op: string | null;
    while ((op = this.matchOp("*", "/", "%"))) {
      left = { kind: "binary", op, left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): ExprNode {
    const op = this.matchOp("-", "+", "!");
    if (op) return this.enter(() => ({ kind: "unary", op: op as "-" | "+" | "!", arg: this.parseUnary() }));
    return this.parsePrimary();
  }

  private parsePrimary(): ExprNode {
    const tok = this.peek();
    if (tok.kind === "number") {
      this.next();
      const num = Number(tok.value);
      if (!Number.isFinite(num)) throw new FormulaError(`无效数字「${tok.value}」`);
      return { kind: "literal", value: num };
    }
    if (tok.kind === "string") {
      this.next();
      return { kind: "literal", value: tok.value };
    }
    if (tok.kind === "ident") {
      this.next();
      const lower = tok.value.toLowerCase();
      if (this.peek().kind === "lparen") {
        this.next();
        const args: ExprNode[] = [];
        if (this.peek().kind !== "rparen") {
          while (true) {
            args.push(this.parseTernary());
            if (this.peek().kind === "comma") {
              this.next();
              continue;
            }
            break;
          }
        }
        if (this.peek().kind !== "rparen") throw new FormulaError(`函数 ${tok.value} 缺少右括号`);
        this.next();
        return { kind: "call", name: lower, args };
      }
      if (lower === "true") return { kind: "literal", value: true };
      if (lower === "false") return { kind: "literal", value: false };
      if (lower === "null") return { kind: "literal", value: null };
      throw new FormulaError(`未定义标识符「${tok.value}」，引用属性请用 prop("${tok.value}")`);
    }
    if (tok.kind === "lparen") {
      this.next();
      const inner = this.parseTernary();
      if (this.peek().kind !== "rparen") throw new FormulaError("缺少右括号「)」");
      this.next();
      return inner;
    }
    throw new FormulaError("公式语法不完整");
  }
}

const astCache = new Map<string, ExprNode>();
const AST_CACHE_LIMIT = 200;

function compile(expression: string): ExprNode {
  const cached = astCache.get(expression);
  if (cached) return cached;
  const ast = new Parser(tokenize(expression)).parse();
  if (astCache.size >= AST_CACHE_LIMIT) {
    const first = astCache.keys().next().value;
    if (first !== undefined) astCache.delete(first);
  }
  astCache.set(expression, ast);
  return ast;
}

function isTruthy(value: FormulaValue): boolean {
  if (value === null || value === false || value === "") return false;
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  return true;
}

function isEmptyValue(value: FormulaValue): boolean {
  if (value === null || value === false || value === "") return true;
  if (typeof value === "number") return !Number.isFinite(value);
  return false;
}

function toNum(value: FormulaValue): number | null {
  if (value === null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value ? 1 : 0;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function toStr(value: FormulaValue): string {
  return formatFormulaValue(value);
}

function parseDateValue(value: FormulaValue): Date | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Support date ranges "YYYY-MM-DD/YYYY-MM-DD" by using the start day.
  const first = trimmed.includes("/") ? trimmed.split("/")[0].trim() : trimmed;
  if (/^\d{4}-\d{2}-\d{2}$/.test(first)) {
    const [y, m, d] = first.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d));
  }
  const ms = Date.parse(first);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function toIsoDay(date: Date): string {
  const y = String(date.getUTCFullYear()).padStart(4, "0");
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function readRowProperty(
  row: NotePage,
  nameOrId: string,
  allProperties: readonly DatabaseProperty[],
  now: Date,
  visiting: Set<string>,
): FormulaValue {
  const clean = nameOrId.trim();
  if (!clean) return null;
  const lower = clean.toLocaleLowerCase();
  if (lower === "name" || clean === "名称" || clean === "标题") {
    return pageName(row);
  }
  const prop = allProperties.find((item) => item.id === clean)
    ?? allProperties.find((item) => item.name.trim().toLocaleLowerCase() === lower);
  if (!prop) return null;
  if (prop.type === "formula") {
    if (visiting.has(prop.id)) throw new FormulaError(`公式存在循环引用「${prop.name || prop.id}」`);
    const nested = evalProperty(row, prop, allProperties, now, visiting);
    if (nested.error) throw new FormulaError(nested.error);
    return nested.value;
  }
  if (prop.type === "created_time") return row.created_at ?? "";
  if (prop.type === "last_edited_time") return row.updated_at ?? "";
  if (prop.type === "created_by") return row.created_by ?? "";
  if (prop.type === "last_edited_by") return row.updated_by ?? "";
  if (prop.type === "id") return row.id;

  const raw = typeof row.properties?.[prop.id] === "string" ? row.properties[prop.id] : "";
  if (prop.type === "number") return toNum(raw);
  if (prop.type === "checkbox") return raw === "true";
  if (prop.type === "multi_select") {
    if (!raw) return "";
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string").join(", ");
    } catch { /* fallback to stored string */ }
    return raw;
  }
  return raw;
}

function evalNode(
  node: ExprNode,
  row: NotePage,
  allProperties: readonly DatabaseProperty[],
  now: Date,
  visiting: Set<string>,
): FormulaValue {
  switch (node.kind) {
    case "literal":
      return node.value;
    case "unary": {
      const val = evalNode(node.arg, row, allProperties, now, visiting);
      if (node.op === "!") return !isTruthy(val);
      const n = toNum(val);
      if (n === null) return null;
      return node.op === "-" ? -n : n;
    }
    case "ternary": {
      const cond = evalNode(node.test, row, allProperties, now, visiting);
      return isTruthy(cond)
        ? evalNode(node.consequent, row, allProperties, now, visiting)
        : evalNode(node.alternate, row, allProperties, now, visiting);
    }
    case "binary": {
      if (node.op === "&&") {
        const left = evalNode(node.left, row, allProperties, now, visiting);
        return isTruthy(left) && isTruthy(evalNode(node.right, row, allProperties, now, visiting));
      }
      if (node.op === "||") {
        const left = evalNode(node.left, row, allProperties, now, visiting);
        return isTruthy(left) || isTruthy(evalNode(node.right, row, allProperties, now, visiting));
      }
      const left = evalNode(node.left, row, allProperties, now, visiting);
      const right = evalNode(node.right, row, allProperties, now, visiting);
      if (node.op === "+") {
        if (typeof left === "string" || typeof right === "string") return `${toStr(left)}${toStr(right)}`;
        const a = toNum(left);
        const b = toNum(right);
        if (a === null || b === null) return null;
        return a + b;
      }
      if (node.op === "-" || node.op === "*" || node.op === "/" || node.op === "%") {
        const a = toNum(left);
        const b = toNum(right);
        if (a === null || b === null) return null;
        if (node.op === "-") return a - b;
        if (node.op === "*") return a * b;
        if (b === 0) return null;
        return node.op === "/" ? a / b : a % b;
      }
      if (node.op === "==" || node.op === "!=") {
        const eq = compareEqual(left, right);
        return node.op === "==" ? eq : !eq;
      }
      const cmp = compareOrdered(left, right);
      if (cmp === null) return false;
      if (node.op === "<") return cmp < 0;
      if (node.op === "<=") return cmp <= 0;
      if (node.op === ">") return cmp > 0;
      if (node.op === ">=") return cmp >= 0;
      return null;
    }
    case "call":
      return evalCall(node.name, node.args, row, allProperties, now, visiting);
  }
}

function compareEqual(left: FormulaValue, right: FormulaValue): boolean {
  if (left === right) return true;
  if (isEmptyValue(left) && isEmptyValue(right)) return true;
  const a = toNum(left);
  const b = toNum(right);
  if (a !== null && b !== null && typeof left !== "boolean" && typeof right !== "boolean") return a === b;
  return toStr(left) === toStr(right);
}

function compareOrdered(left: FormulaValue, right: FormulaValue): number | null {
  if (left === null || right === null) return null;
  const a = toNum(left);
  const b = toNum(right);
  if (a !== null && b !== null && typeof left !== "boolean" && typeof right !== "boolean") {
    return a - b;
  }
  const sa = toStr(left);
  const sb = toStr(right);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function evalCall(
  name: string,
  argNodes: readonly ExprNode[],
  row: NotePage,
  allProperties: readonly DatabaseProperty[],
  now: Date,
  visiting: Set<string>,
): FormulaValue {
  const evalAt = (index: number) => (index < argNodes.length ? evalNode(argNodes[index], row, allProperties, now, visiting) : null);

  if (name === "if") {
    if (argNodes.length < 2) throw new FormulaError("if 需要至少 2 个参数");
    return isTruthy(evalAt(0)) ? evalAt(1) : (argNodes.length >= 3 ? evalAt(2) : null);
  }
  if (name === "prop") {
    if (argNodes.length !== 1) throw new FormulaError("prop 需要 1 个属性名参数");
    const target = evalAt(0);
    return typeof target === "string" ? readRowProperty(row, target, allProperties, now, visiting) : null;
  }

  const args = argNodes.map((arg) => evalNode(arg, row, allProperties, now, visiting));
  switch (name) {
    case "empty": return isEmptyValue(args[0] ?? null);
    case "coalesce": return args.find((val) => !isEmptyValue(val)) ?? null;
    case "tonumber": return toNum(args[0] ?? null);
    case "format": return toStr(args[0] ?? null);
    case "concat": return args.map(toStr).join("");
    case "length": return toStr(args[0] ?? null).length;
    case "lower": return toStr(args[0] ?? null).toLocaleLowerCase();
    case "upper": return toStr(args[0] ?? null).toLocaleUpperCase();
    case "trim": return toStr(args[0] ?? null).trim();
    case "contains": return toStr(args[0] ?? null).includes(toStr(args[1] ?? null));
    case "replace": return toStr(args[0] ?? null).replaceAll(toStr(args[1] ?? null), toStr(args[2] ?? null));
    case "slice": {
      const str = toStr(args[0] ?? null);
      const start = toNum(args[1] ?? null) ?? 0;
      const end = args.length >= 3 ? toNum(args[2] ?? null) ?? undefined : undefined;
      return str.slice(start, end);
    }
    case "round": {
      const n = toNum(args[0] ?? null);
      if (n === null) return null;
      const digits = Math.max(0, Math.min(8, Math.trunc(toNum(args[1] ?? null) ?? 0)));
      const factor = 10 ** digits;
      return Math.round(n * factor) / factor;
    }
    case "floor": {
      const n = toNum(args[0] ?? null);
      return n === null ? null : Math.floor(n);
    }
    case "ceil": {
      const n = toNum(args[0] ?? null);
      return n === null ? null : Math.ceil(n);
    }
    case "abs": {
      const n = toNum(args[0] ?? null);
      return n === null ? null : Math.abs(n);
    }
    case "sqrt": {
      const n = toNum(args[0] ?? null);
      return n === null || n < 0 ? null : Math.sqrt(n);
    }
    case "pow": {
      const a = toNum(args[0] ?? null);
      const b = toNum(args[1] ?? null);
      if (a === null || b === null) return null;
      const res = Math.pow(a, b);
      return Number.isFinite(res) ? res : null;
    }
    case "min":
    case "max": {
      const nums = args.map(toNum).filter((n): n is number => n !== null);
      if (!nums.length) return null;
      return name === "min" ? Math.min(...nums) : Math.max(...nums);
    }
    case "now":
      return now.toISOString();
    case "today":
      return toIsoDay(new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())));
    case "datebetween": {
      const d1 = parseDateValue(args[0] ?? null);
      const d2 = parseDateValue(args[1] ?? null);
      if (!d1 || !d2) return null;
      const unit = toStr(args[2] ?? "days").trim().toLowerCase() || "days";
      const diffMs = d1.getTime() - d2.getTime();
      if (unit === "hours" || unit === "hour") return Math.trunc(diffMs / 3_600_000);
      if (unit === "weeks" || unit === "week") return Math.trunc(diffMs / (7 * 86_400_000));
      if (unit === "months" || unit === "month") {
        return (d1.getUTCFullYear() - d2.getUTCFullYear()) * 12 + (d1.getUTCMonth() - d2.getUTCMonth());
      }
      if (unit === "years" || unit === "year") return d1.getUTCFullYear() - d2.getUTCFullYear();
      return Math.trunc(diffMs / 86_400_000);
    }
    case "dateadd": {
      const d = parseDateValue(args[0] ?? null);
      const amount = toNum(args[1] ?? null);
      if (!d || amount === null) return null;
      const unit = toStr(args[2] ?? "days").trim().toLowerCase() || "days";
      const next = new Date(d.getTime());
      if (unit === "weeks" || unit === "week") next.setUTCDate(next.getUTCDate() + Math.trunc(amount) * 7);
      else if (unit === "months" || unit === "month") next.setUTCMonth(next.getUTCMonth() + Math.trunc(amount));
      else if (unit === "years" || unit === "year") next.setUTCFullYear(next.getUTCFullYear() + Math.trunc(amount));
      else next.setUTCDate(next.getUTCDate() + Math.trunc(amount));
      return toIsoDay(next);
    }
    case "formatdate": {
      const d = parseDateValue(args[0] ?? null);
      if (!d) return "";
      const fmt = toStr(args[1] ?? "YYYY-MM-DD") || "YYYY-MM-DD";
      return fmt
        .replaceAll("YYYY", String(d.getUTCFullYear()).padStart(4, "0"))
        .replaceAll("MM", String(d.getUTCMonth() + 1).padStart(2, "0"))
        .replaceAll("DD", String(d.getUTCDate()).padStart(2, "0"))
        .replaceAll("HH", String(d.getUTCHours()).padStart(2, "0"))
        .replaceAll("mm", String(d.getUTCMinutes()).padStart(2, "0"));
    }
    default:
      throw new FormulaError(`未知函数「${name}」`);
  }
}

/** Formats a computed formula value cleanly for display, sorting, and export. */
export function formatFormulaValue(value: FormulaValue): string {
  if (value === null) return "";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    // Remove floating point dust like 0.1 + 0.2 = 0.30000000000000004
    const normalized = Number(value.toPrecision(12));
    return String(Object.is(normalized, -0) ? 0 : normalized);
  }
  return value;
}

/** Validates a formula expression's syntax without executing against a row. */
export function validateFormula(expression: string): { ok: true } | { ok: false; error: string } {
  const trimmed = expression.trim();
  if (!trimmed) return { ok: true };
  try {
    compile(trimmed);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "公式语法错误" };
  }
}

function evalProperty(
  row: NotePage,
  property: DatabaseProperty,
  allProperties: readonly DatabaseProperty[],
  now: Date,
  visiting: Set<string>,
): FormulaResult {
  const expr = property.formula?.trim() ?? "";
  if (!expr) return { value: null, text: "" };
  visiting.add(property.id);
  try {
    const ast = compile(expr);
    const value = evalNode(ast, row, allProperties, now, visiting);
    return { value, text: formatFormulaValue(value) };
  } catch (err) {
    return { value: null, text: "", error: err instanceof Error ? err.message : "公式计算错误" };
  } finally {
    visiting.delete(property.id);
  }
}

/** Evaluates a formula property against `row`. Safe against syntax errors,
 *  division by zero, missing properties, and cyclic formula references. */
export function evaluateFormula(
  row: NotePage,
  property: DatabaseProperty,
  allProperties: readonly DatabaseProperty[],
  now: Date = new Date(),
): FormulaResult {
  return evalProperty(row, property, allProperties, now, new Set());
}

/** Evaluates an arbitrary preview expression against `row` (used by the formula editor). */
export function previewFormula(
  expression: string,
  row: NotePage | undefined,
  allProperties: readonly DatabaseProperty[],
  selfPropertyId?: string,
  now: Date = new Date(),
): FormulaResult {
  const expr = expression.trim();
  if (!expr) return { value: null, text: "" };
  const check = validateFormula(expr);
  if (!check.ok) return { value: null, text: "", error: check.error };
  if (!row) return { value: null, text: "" };
  const visiting = new Set<string>(selfPropertyId ? [selfPropertyId] : []);
  try {
    const ast = compile(expr);
    const value = evalNode(ast, row, allProperties, now, visiting);
    return { value, text: formatFormulaValue(value) };
  } catch (err) {
    return { value: null, text: "", error: err instanceof Error ? err.message : "公式计算错误" };
  }
}

export const FORMULA_SNIPPETS: ReadonlyArray<{ label: string; insert: string; hint: string }> = [
  { label: "if()", insert: "if(, , )", hint: "条件判断" },
  { label: "round()", insert: "round(, 2)", hint: "四舍五入" },
  { label: "dateBetween()", insert: "dateBetween(, today(), \"days\")", hint: "日期相差天数" },
  { label: "concat()", insert: "concat(, )", hint: "拼接文本" },
  { label: "empty()", insert: "empty()", hint: "判断是否为空" },
  { label: "today()", insert: "today()", hint: "今天日期" },
];
