import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { fail } from "./store.ts";
import { MAX_WEBHOOK_URL_LEN, type WebhookSecurityPolicy } from "./webhooks-types.ts";

const METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

export function securityPolicyFromEnv(overrides?: WebhookSecurityPolicy): Required<WebhookSecurityPolicy> {
  const envAllow = /^(1|true|yes)$/i.test(process.env.WEBHOOK_ALLOW_PRIVATE_NET?.trim() ?? "");
  const envHosts = (process.env.WEBHOOK_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return {
    allowPrivateNet: overrides?.allowPrivateNet ?? envAllow,
    allowedHosts: overrides?.allowedHosts
      ? overrides.allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean)
      : envHosts,
  };
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function hostMatchesAllowlist(hostname: string, allowedHosts: readonly string[]): boolean {
  const normalized = stripBrackets(hostname).toLowerCase().replace(/\.$/, "");
  for (const entry of allowedHosts) {
    if (!entry) continue;
    if (entry.startsWith(".")) {
      if (normalized.endsWith(entry) && normalized.length > entry.length) return true;
    } else if (normalized === entry) {
      return true;
    }
  }
  return false;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function expandIpv6Hex(ip: string): number[] | null {
  const clean = ip.toLowerCase().split("%")[0];
  // Handle IPv4-mapped suffix like ::ffff:127.0.0.1
  const lastColon = clean.lastIndexOf(":");
  let working = clean;
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(clean.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;
  const fill = halves.length === 2 ? Array<string>(8 - left.length - right.length).fill("0") : [];
  const groups = [...left, ...fill, ...right];
  if (groups.length !== 8) return null;
  const parsed: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    parsed.push(parseInt(g, 16));
  }
  return parsed;
}

export type IpClass = "public" | "private" | "forbidden";

export function classifyIpAddress(rawIp: string): IpClass {
  const ip = stripBrackets(rawIp.trim()).split("%")[0].toLowerCase();
  const family = isIP(ip);
  if (family === 4) {
    const octets = parseIpv4Octets(ip);
    if (!octets) return "forbidden";
    const [a, b] = octets;
    // Always forbidden: 0.0.0.0/8, 169.254.0.0/16 (cloud metadata / link-local), multicast & reserved
    if (a === 0) return "forbidden";
    if (a === 169 && b === 254) return "forbidden";
    if (a >= 224) return "forbidden";
    // Private / loopback / CGNAT (Tailscale)
    if (a === 127) return "private";
    if (a === 10) return "private";
    if (a === 172 && b >= 16 && b <= 31) return "private";
    if (a === 192 && b === 168) return "private";
    if (a === 100 && b >= 64 && b <= 127) return "private";
    if (a === 192 && b === 0 && octets[2] === 0) return "private";
    if (a === 198 && (b === 18 || b === 19)) return "private";
    return "public";
  }
  if (family === 6) {
    const groups = expandIpv6Hex(ip);
    if (!groups) return "forbidden";
    // IPv4-mapped ::ffff:0:0/96 -> classify the embedded IPv4 address
    if (
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0
      && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
    ) {
      const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
      return classifyIpAddress(v4);
    }
    const allZero = groups.every((g) => g === 0);
    if (allZero) return "forbidden"; // ::
    if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && groups[6] === 0 && groups[7] === 1) {
      return "private"; // ::1
    }
    if ((groups[0] & 0xffc0) === 0xfe80) return "forbidden"; // fe80::/10 link-local
    if ((groups[0] & 0xff00) === 0xff00) return "forbidden"; // ff00::/8 multicast
    if ((groups[0] & 0xfe00) === 0xfc00) return "private"; // fc00::/7 ULA
    if ((groups[0] & 0xffc0) === 0xfec0) return "private"; // fec0::/10 deprecated site-local
    if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
      return "forbidden"; // 64:ff9b::/96 NAT64 well-known prefix
    }
    if (groups[0] === 0x2002) return "forbidden"; // 2002::/16 6to4
    if (groups[0] === 0x2001 && groups[1] === 0x0000) return "forbidden"; // 2001::/32 Teredo
    return "public";
  }
  return "forbidden";
}

export function validateWebhookUrl(rawUrl: string, policyOverrides?: WebhookSecurityPolicy): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_WEBHOOK_URL_LEN) {
    fail(400, "Webhook 地址不能为空且长度不能超过 2048 字符。", "invalid_webhook_url");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    fail(400, "Webhook 地址格式无效，请提供完整的 http:// 或 https:// URL。", "invalid_webhook_url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(400, "Webhook 地址仅支持 http:// 或 https:// 协议。", "invalid_webhook_url");
  }
  if (parsed.username || parsed.password) {
    fail(400, "Webhook 地址不允许包含用户名或密码。", "invalid_webhook_url");
  }
  const host = stripBrackets(parsed.hostname).toLowerCase().replace(/\.$/, "");
  if (!host) {
    fail(400, "Webhook 地址缺少有效主机名。", "invalid_webhook_url");
  }
  if (METADATA_HOSTS.has(host)) {
    fail(400, "安全限制：禁止将 Webhook 指向云元数据地址。", "webhook_ssrf_blocked");
  }

  const policy = securityPolicyFromEnv(policyOverrides);
  const hostAllowed = policy.allowPrivateNet || hostMatchesAllowlist(host, policy.allowedHosts);

  if (host === "localhost" || host.endsWith(".localhost")) {
    if (!hostAllowed) {
      fail(400, "安全限制：默认禁止访问本地回环地址，可在管理后台「治理 → 站点访问控制」开启「允许本机与内网 Webhook」，或配置 WEBHOOK_ALLOW_PRIVATE_NET=true / WEBHOOK_ALLOWED_HOSTS。", "webhook_ssrf_blocked");
    }
  } else if (isIP(host) !== 0) {
    const cls = classifyIpAddress(host);
    if (cls === "forbidden") {
      fail(400, "安全限制：禁止将 Webhook 指向云元数据、链路本地或保留地址。", "webhook_ssrf_blocked");
    }
    if (cls === "private" && !hostAllowed) {
      fail(400, "安全限制：默认禁止访问私有网段或回环地址，可在管理后台「治理 → 站点访问控制」开启「允许本机与内网 Webhook」，或配置 WEBHOOK_ALLOW_PRIVATE_NET=true / WEBHOOK_ALLOWED_HOSTS。", "webhook_ssrf_blocked");
    }
  }
  return parsed.toString();
}

export async function verifyTargetHostBeforeSend(
  targetUrl: string,
  policyOverrides?: WebhookSecurityPolicy,
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>,
): Promise<void> {
  const normalized = validateWebhookUrl(targetUrl, policyOverrides);
  const parsed = new URL(normalized);
  const host = stripBrackets(parsed.hostname).toLowerCase().replace(/\.$/, "");
  const policy = securityPolicyFromEnv(policyOverrides);
  const hostAllowed = policy.allowPrivateNet || hostMatchesAllowlist(host, policy.allowedHosts);

  if (isIP(host) !== 0) {
    const cls = classifyIpAddress(host);
    if (cls === "forbidden" || (cls === "private" && !hostAllowed)) {
      fail(400, "安全限制：目标地址被 SSRF 防护拦截。", "webhook_ssrf_blocked");
    }
    return;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = lookupImpl
      ? await lookupImpl(host)
      : await dnsLookup(host, { all: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`DNS 解析失败：${msg}`);
  }
  if (!records.length) {
    throw new Error("DNS 未返回任何有效地址。");
  }
  for (const record of records) {
    const cls = classifyIpAddress(record.address);
    if (cls === "forbidden") {
      fail(400, `安全限制：域名解析到禁止访问的地址（${record.address}）。`, "webhook_ssrf_blocked");
    }
    if (cls === "private" && !hostAllowed) {
      fail(400, `安全限制：域名解析到未放行的私有地址（${record.address}）。`, "webhook_ssrf_blocked");
    }
  }
}
