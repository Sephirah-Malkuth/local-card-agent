import dns from 'node:dns/promises';
import net from 'node:net';
import { WorkspaceError } from './user-workspace.mjs';

export const SSRF_POLICIES = Object.freeze({
  ALLOW_PRIVATE: 'allow_private',
  ALLOW_LOOPBACK: 'allow_loopback',
  STRICT: 'strict',
});

export const MAX_SAFE_REDIRECTS = 3;

const FORBIDDEN_METADATA_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'metadata.tencentyun.com',
  'metadata.aliyun.com',
  'instance-data',
]);

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_STRIP_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'proxy-authorization',
  'cookie',
]);

export function getSsrfPolicy(overridePolicy) {
  const raw = String(overridePolicy ?? process.env.LCA_SSRF_POLICY ?? SSRF_POLICIES.ALLOW_PRIVATE)
    .trim()
    .toLowerCase();
  if (raw === SSRF_POLICIES.STRICT) return SSRF_POLICIES.STRICT;
  if (raw === SSRF_POLICIES.ALLOW_LOOPBACK) return SSRF_POLICIES.ALLOW_LOOPBACK;
  return SSRF_POLICIES.ALLOW_PRIVATE;
}

function stripIpBracketsAndZone(raw) {
  let s = String(raw || '').trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    s = s.slice(1, -1);
  }
  const pctIdx = s.indexOf('%');
  if (pctIdx >= 0) {
    s = s.slice(0, pctIdx);
  }
  return s.toLowerCase();
}

function parseIpv4ToUint32(ip) {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function parseIpv6ToBigInt(rawIp) {
  const ip = stripIpBracketsAndZone(rawIp);
  if (!net.isIPv6(ip)) return null;

  let expanded = ip;
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const v4Part = ip.slice(lastColon + 1);
    const v4 = parseIpv4ToUint32(v4Part);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    expanded = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblParts = expanded.split('::');
  if (dblParts.length > 2) return null;

  let groups;
  if (dblParts.length === 2) {
    const left = dblParts[0] ? dblParts[0].split(':') : [];
    const right = dblParts[1] ? dblParts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    groups = expanded.split(':');
    if (groups.length !== 8) return null;
  }

  let acc = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    acc = (acc << 16n) | BigInt(parseInt(g, 16));
  }
  return acc;
}

function matchIpv4Cidr(u32, baseU32, prefixLen) {
  if (prefixLen <= 0) return true;
  if (prefixLen >= 32) return u32 === baseU32;
  const mask = (0xffffffff << (32 - prefixLen)) >>> 0;
  return ((u32 & mask) >>> 0) === ((baseU32 & mask) >>> 0);
}

function matchIpv6Cidr(v6, baseV6, prefixLen) {
  if (prefixLen <= 0) return true;
  if (prefixLen >= 128) return v6 === baseV6;
  const shift = BigInt(128 - prefixLen);
  return (v6 >> shift) === (baseV6 >> shift);
}

const V4_0_0_0 = parseIpv4ToUint32('0.0.0.0');
const V4_10_0_0 = parseIpv4ToUint32('10.0.0.0');
const V4_100_64_0 = parseIpv4ToUint32('100.64.0.0');
const V4_100_100_100_200 = parseIpv4ToUint32('100.100.100.200');
const V4_127_0_0 = parseIpv4ToUint32('127.0.0.0');
const V4_169_254_0 = parseIpv4ToUint32('169.254.0.0');
const V4_172_16_0 = parseIpv4ToUint32('172.16.0.0');
const V4_192_0_0 = parseIpv4ToUint32('192.0.0.0');
const V4_192_168_0 = parseIpv4ToUint32('192.168.0.0');
const V4_198_18_0 = parseIpv4ToUint32('198.18.0.0');
const V4_224_0_0 = parseIpv4ToUint32('224.0.0.0');
const V4_240_0_0 = parseIpv4ToUint32('240.0.0.0');

const V6_AWS_IMDS = parseIpv6ToBigInt('fd00:ec2::254');
const V6_FE80 = parseIpv6ToBigInt('fe80::');
const V6_FEC0 = parseIpv6ToBigInt('fec0::');
const V6_FC00 = parseIpv6ToBigInt('fc00::');
const V6_FF00 = parseIpv6ToBigInt('ff00::');

function extractEmbeddedIpv4FromIpv6(v6) {
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if ((v6 >> 32n) === 0xffffn) {
    return Number(v6 & 0xffffffffn);
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if ((v6 >> 32n) === 0xffff00000000n) {
    return Number(v6 & 0xffffffffn);
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if ((v6 >> 32n) === 0x0064ff9b0000000000000000n) {
    return Number(v6 & 0xffffffffn);
  }
  // ::/96 deprecated IPv4-compatible (excluding :: and ::1)
  if ((v6 >> 32n) === 0n && v6 > 1n) {
    return Number(v6 & 0xffffffffn);
  }
  // 2002::/16 (6to4 embeds IPv4 in bits 16..47)
  if ((v6 >> 112n) === 0x2002n) {
    return Number((v6 >> 80n) & 0xffffffffn);
  }
  return null;
}

function classifyIpv4Uint32(u32) {
  // Unconditionally blocked: unspecified, cloud metadata / link-local, multicast, reserved
  if (
    matchIpv4Cidr(u32, V4_0_0_0, 8)
    || matchIpv4Cidr(u32, V4_169_254_0, 16)
    || u32 === V4_100_100_100_200
    || matchIpv4Cidr(u32, V4_224_0_0, 4)
    || matchIpv4Cidr(u32, V4_240_0_0, 4)
  ) {
    return 'forbidden_always';
  }
  if (matchIpv4Cidr(u32, V4_127_0_0, 8)) {
    return 'loopback';
  }
  if (
    matchIpv4Cidr(u32, V4_10_0_0, 8)
    || matchIpv4Cidr(u32, V4_172_16_0, 12)
    || matchIpv4Cidr(u32, V4_192_168_0, 16)
    || matchIpv4Cidr(u32, V4_100_64_0, 10)
    || matchIpv4Cidr(u32, V4_192_0_0, 24)
    || matchIpv4Cidr(u32, V4_198_18_0, 15)
  ) {
    return 'private';
  }
  return 'public';
}

export function classifyIpAddress(rawIp) {
  const clean = stripIpBracketsAndZone(rawIp);
  const v4 = parseIpv4ToUint32(clean);
  if (v4 !== null) {
    return classifyIpv4Uint32(v4);
  }

  const v6 = parseIpv6ToBigInt(clean);
  if (v6 === null) {
    return 'invalid';
  }

  if (v6 === 0n) return 'forbidden_always';
  if (v6 === 1n) return 'loopback';
  if (
    v6 === V6_AWS_IMDS
    || matchIpv6Cidr(v6, V6_FE80, 10)
    || matchIpv6Cidr(v6, V6_FF00, 8)
  ) {
    return 'forbidden_always';
  }

  const embeddedV4 = extractEmbeddedIpv4FromIpv6(v6);
  if (embeddedV4 !== null) {
    return classifyIpv4Uint32(embeddedV4);
  }

  if (matchIpv6Cidr(v6, V6_FC00, 7) || matchIpv6Cidr(v6, V6_FEC0, 10)) {
    return 'private';
  }
  return 'public';
}

export function parseProxyAllowlist(rawAllowlist) {
  const source = rawAllowlist !== undefined
    ? rawAllowlist
    : (process.env.LCA_PROXY_ALLOWLIST || '');
  const items = Array.isArray(source)
    ? source.map((s) => String(s || '').trim()).filter(Boolean)
    : String(source || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);

  const rules = [];
  for (const item of items) {
    const clean = item.toLowerCase().replace(/\.$/, '');
    if (!clean) continue;

    if (clean.includes('/')) {
      const [baseRaw, prefixStr] = clean.split('/');
      const prefix = Number(prefixStr);
      const baseClean = stripIpBracketsAndZone(baseRaw);
      const v4Base = parseIpv4ToUint32(baseClean);
      if (v4Base !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
        rules.push({ type: 'ipv4_cidr', base: v4Base, prefix });
        continue;
      }
      const v6Base = parseIpv6ToBigInt(baseClean);
      if (v6Base !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 128) {
        rules.push({ type: 'ipv6_cidr', base: v6Base, prefix });
        continue;
      }
      continue;
    }

    const ipCandidate = stripIpBracketsAndZone(clean);
    const v4 = parseIpv4ToUint32(ipCandidate);
    if (v4 !== null) {
      rules.push({ type: 'ipv4_cidr', base: v4, prefix: 32 });
      continue;
    }
    const v6 = parseIpv6ToBigInt(ipCandidate);
    if (v6 !== null) {
      rules.push({ type: 'ipv6_cidr', base: v6, prefix: 128 });
      continue;
    }

    if (clean.startsWith('*.') && clean.length > 2) {
      rules.push({ type: 'host_suffix', suffix: clean.slice(1) });
    } else {
      rules.push({ type: 'host_exact', host: clean });
    }
  }
  return rules;
}

export function getSsrfPolicySummary() {
  const policy = getSsrfPolicy();
  const allowlist = parseProxyAllowlist();
  return {
    policy,
    hasAllowlist: allowlist.length > 0,
  };
}

function isTargetAllowlisted(hostname, ip, rules) {
  if (!Array.isArray(rules) || rules.length === 0) return false;
  const cleanHost = String(hostname || '').toLowerCase().replace(/\.$/, '');
  const cleanIp = ip ? stripIpBracketsAndZone(ip) : '';
  const v4 = cleanIp ? parseIpv4ToUint32(cleanIp) : null;
  const v6 = cleanIp && v4 === null ? parseIpv6ToBigInt(cleanIp) : null;
  const embeddedV4 = v6 !== null ? extractEmbeddedIpv4FromIpv6(v6) : null;

  for (const rule of rules) {
    if (rule.type === 'host_exact' && cleanHost && cleanHost === rule.host) {
      return true;
    }
    if (rule.type === 'host_suffix' && cleanHost && cleanHost.endsWith(rule.suffix) && cleanHost.length > rule.suffix.length) {
      return true;
    }
    if (rule.type === 'ipv4_cidr') {
      if (v4 !== null && matchIpv4Cidr(v4, rule.base, rule.prefix)) return true;
      if (embeddedV4 !== null && matchIpv4Cidr(embeddedV4, rule.base, rule.prefix)) return true;
    }
    if (rule.type === 'ipv6_cidr' && v6 !== null && matchIpv6Cidr(v6, rule.base, rule.prefix)) {
      return true;
    }
  }
  return false;
}

function assertIpAllowed(ip, hostname, { policy, allowlist }) {
  const category = classifyIpAddress(ip);
  if (category === 'invalid') {
    throw new WorkspaceError('目标地址解析出无效 IP，已拒绝出站请求。', 403, 'SSRF_BLOCKED');
  }
  if (category === 'forbidden_always') {
    throw new WorkspaceError(
      '目标地址命中云元数据或链路本地/保留网段，已被 SSRF 安全防护强制拦截。',
      403,
      'SSRF_BLOCKED',
    );
  }
  if (category === 'public') return;

  if (isTargetAllowlisted(hostname, ip, allowlist)) {
    return;
  }

  if (category === 'loopback') {
    if (policy === SSRF_POLICIES.ALLOW_PRIVATE || policy === SSRF_POLICIES.ALLOW_LOOPBACK) {
      return;
    }
    throw new WorkspaceError(
      '当前服务端 SSRF 策略为 strict，已拦截回环地址（localhost / 127.0.0.1 / ::1）。如需放行请配置 LCA_PROXY_ALLOWLIST 或调整 LCA_SSRF_POLICY。',
      403,
      'SSRF_BLOCKED',
    );
  }

  if (category === 'private') {
    if (policy === SSRF_POLICIES.ALLOW_PRIVATE) {
      return;
    }
    throw new WorkspaceError(
      `当前服务端 SSRF 策略为 ${policy}，已拦截私有内网地址。如需访问局域网反代请将 LCA_SSRF_POLICY 设为 allow_private 或加入 LCA_PROXY_ALLOWLIST。`,
      403,
      'SSRF_BLOCKED',
    );
  }
}

/**
 * Validates outbound HTTP/HTTPS URL against SSRF rules including cloud metadata hosts,
 * IPv4/IPv6/IPv4-mapped-IPv6 CIDR classification, and async DNS resolution verification.
 */
export async function assertSafeOutboundUrl(
  rawUrl,
  {
    policy: policyOverride,
    allowlist: allowlistOverride,
    lookupImpl = dns.lookup,
    skipDnsLookup = false,
  } = {},
) {
  let parsed;
  try {
    parsed = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(String(rawUrl || '').trim());
  } catch {
    throw new WorkspaceError('目标地址 URL 格式无效，请检查地址配置。', 400, 'INVALID_URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WorkspaceError('出站请求仅支持 http:// 或 https:// 协议。', 400, 'INVALID_URL');
  }

  const rawHostname = parsed.hostname;
  if (!rawHostname) {
    throw new WorkspaceError('目标地址缺少有效主机名。', 400, 'INVALID_URL');
  }

  const cleanHost = stripIpBracketsAndZone(rawHostname).replace(/\.$/, '');
  if (FORBIDDEN_METADATA_HOSTS.has(cleanHost)) {
    throw new WorkspaceError(
      '目标主机命中云元数据域名，已被 SSRF 安全防护强制拦截。',
      403,
      'SSRF_BLOCKED',
    );
  }

  const policy = getSsrfPolicy(policyOverride);
  const allowlist = parseProxyAllowlist(allowlistOverride);

  // 1. Direct IP literal (IPv4 or IPv6)
  if (net.isIP(cleanHost) !== 0) {
    assertIpAllowed(cleanHost, cleanHost, { policy, allowlist });
    return parsed;
  }

  // 2. Explicit localhost hostname check before DNS lookup
  if (cleanHost === 'localhost' || cleanHost.endsWith('.localhost')) {
    assertIpAllowed('127.0.0.1', cleanHost, { policy, allowlist });
  }

  if (skipDnsLookup) {
    return parsed;
  }

  // 3. Async DNS resolution check (all A/AAAA records must pass policy)
  let records;
  try {
    const resolved = await lookupImpl(cleanHost, { all: true, verbatim: true });
    records = Array.isArray(resolved) ? resolved : (resolved ? [resolved] : []);
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    throw new WorkspaceError(
      `无法解析目标主机域名（${error?.code || 'DNS_LOOKUP_FAILED'}），请检查 URL 或网络连通性。`,
      502,
      'DNS_LOOKUP_FAILED',
    );
  }

  if (records.length === 0) {
    throw new WorkspaceError('目标主机未解析到任何有效 IP 地址。', 502, 'DNS_LOOKUP_FAILED');
  }

  for (const rec of records) {
    const addr = typeof rec === 'string' ? rec : rec?.address;
    assertIpAllowed(addr, cleanHost, { policy, allowlist });
  }

  return parsed;
}

function cloneHeadersNormalized(inputHeaders, { stripAuth = false } = {}) {
  const out = {};
  if (!inputHeaders) return out;
  const entries = inputHeaders instanceof Headers
    ? [...inputHeaders.entries()]
    : (Array.isArray(inputHeaders) ? inputHeaders : Object.entries(inputHeaders));

  for (const [k, v] of entries) {
    if (v === undefined || v === null) continue;
    const lower = String(k).toLowerCase();
    if (stripAuth && CROSS_ORIGIN_STRIP_HEADERS.has(lower)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

function deleteHeadersCaseInsensitive(headersObj, namesToRemove) {
  const removeSet = new Set(namesToRemove.map((n) => n.toLowerCase()));
  for (const key of Object.keys(headersObj)) {
    if (removeSet.has(key.toLowerCase())) {
      delete headersObj[key];
    }
  }
}

/**
 * SSRF-guarded fetch wrapper:
 * - Validates initial URL and every manual redirect hop (max 3 hops) via `assertSafeOutboundUrl`.
 * - Strips Authorization / X-API-Key / Cookie headers on cross-origin redirects to prevent key leaks.
 */
export async function safeFetch(
  rawUrl,
  fetchInit = {},
  {
    fetchImpl = globalThis.fetch,
    lookupImpl,
    policy,
    allowlist,
    maxRedirects = MAX_SAFE_REDIRECTS,
  } = {},
) {
  const isCustomMockFetch = fetchImpl !== globalThis.fetch;
  const effectiveSkipDns = isCustomMockFetch && !lookupImpl;
  const effectiveLookup = lookupImpl || dns.lookup;

  let currentUrl = await assertSafeOutboundUrl(rawUrl, {
    policy,
    allowlist,
    lookupImpl: effectiveLookup,
    skipDnsLookup: effectiveSkipDns,
  });

  let currentMethod = String(fetchInit.method || 'GET').toUpperCase();
  let currentHeaders = cloneHeadersNormalized(fetchInit.headers, { stripAuth: false });
  let currentBody = fetchInit.body;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const init = {
      ...fetchInit,
      method: currentMethod,
      headers: currentHeaders,
      redirect: 'manual',
    };
    if (currentBody !== undefined) {
      init.body = currentBody;
    } else {
      delete init.body;
    }

    const resp = await fetchImpl(currentUrl.toString(), init);

    if (!REDIRECT_STATUS_CODES.has(resp.status)) {
      return resp;
    }

    const location = resp.headers?.get?.('location') || '';
    if (!location) {
      return resp;
    }

    await resp.body?.cancel?.().catch(() => {});

    if (hop >= maxRedirects) {
      throw new WorkspaceError(
        `上游重定向次数超过安全上限（最多 ${maxRedirects} 跳），已中止请求。`,
        403,
        'SSRF_REDIRECT_LIMIT',
      );
    }

    let nextRawUrl;
    try {
      nextRawUrl = new URL(location, currentUrl);
    } catch {
      throw new WorkspaceError('上游返回了无效的重定向 Location 地址。', 502, 'INVALID_REDIRECT');
    }

    const nextUrl = await assertSafeOutboundUrl(nextRawUrl, {
      policy,
      allowlist,
      lookupImpl: effectiveLookup,
      skipDnsLookup: effectiveSkipDns,
    });

    const isCrossOrigin = nextUrl.origin !== currentUrl.origin;
    if (isCrossOrigin) {
      currentHeaders = cloneHeadersNormalized(currentHeaders, { stripAuth: true });
    }

    if (
      resp.status === 303
      || ((resp.status === 301 || resp.status === 302) && currentMethod === 'POST')
    ) {
      currentMethod = 'GET';
      currentBody = undefined;
      deleteHeadersCaseInsensitive(currentHeaders, ['content-type', 'content-length']);
    }

    currentUrl = nextUrl;
  }

  throw new WorkspaceError('上游重定向次数超过安全上限。', 403, 'SSRF_REDIRECT_LIMIT');
}
