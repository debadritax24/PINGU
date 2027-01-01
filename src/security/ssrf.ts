import dns from 'node:dns/promises';
import net from 'node:net';

function isPrivateOrReservedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false;
}

function expandIpv6Groups(ip: string): number[] | null {
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  const halves = clean.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octs = tok.split('.').map(Number);
        if (octs.length !== 4 || octs.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null;
        }
        out.push((octs[0]! << 8) | octs[1]!, (octs[2]! << 8) | octs[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parsePart(halves[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parsePart(halves[0]!);
  const right = parsePart(halves[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, '');
  if (ip.includes('%')) return true;

  const ipVer = net.isIP(ip);
  if (ipVer === 4) {
    const octets = ip.split('.').map(Number) as [number, number, number, number];
    return isPrivateOrReservedIpv4(octets);
  }
  if (ipVer === 6) {
    const g = expandIpv6Groups(ip);
    if (!g) return true;
    const isZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (isZeroPrefix && g[5] === 0) return true;
    if (isZeroPrefix && g[5] === 0xffff) {
      const octets: [number, number, number, number] = [
        (g[6]! >> 8) & 0xff,
        g[6]! & 0xff,
        (g[7]! >> 8) & 0xff,
        g[7]! & 0xff,
      ];
      return isPrivateOrReservedIpv4(octets);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        const octets: [number, number, number, number] = [
          (g[6]! >> 8) & 0xff,
          g[6]! & 0xff,
          (g[7]! >> 8) & 0xff,
          g[7]! & 0xff,
        ];
        return isPrivateOrReservedIpv4(octets);
      }
      if (g[2] === 1) return true;
    }
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0002 || g[1] === 0x0db8)) return true;
    if ((g[0]! & 0xfe00) === 0xfc00) return true;
    if ((g[0]! & 0xffc0) === 0xfe80) return true;
    if ((g[0]! & 0xff00) === 0xff00) return true;
    return false;
  }

  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'host.docker.internal',
  'gateway.docker.internal',
]);

export type DnsLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>;

export async function validateOutboundWebhookUrl(
  rawUrl: string,
  options: { resolveDns?: boolean; lookupFn?: DnsLookupFn; failClosedOnDnsError?: boolean } = {}
): Promise<{ ok: boolean; reason?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'webhook_url must be a valid http(s) URL' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'webhook_url must use http or https protocol' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'webhook_url must not contain embedded credentials' };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host) {
    return { ok: false, reason: 'webhook_url must include a valid hostname' };
  }

  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { ok: false, reason: 'webhook_url hostname is not permitted' };
  }

  if (net.isIP(host) !== 0 || host.includes('%')) {
    if (isPrivateOrReservedIp(host)) {
      return { ok: false, reason: 'webhook_url must not target private or reserved IP ranges' };
    }
    return { ok: true };
  }

  if (options.resolveDns) {
    const failClosed = options.failClosedOnDnsError ?? process.env['NODE_ENV'] === 'production';
    const lookup = options.lookupFn ?? ((h, opts) => dns.lookup(h, opts));
    try {
      const addresses = await lookup(host, { all: true });
      for (const entry of addresses) {
        if (isPrivateOrReservedIp(entry.address)) {
          return { ok: false, reason: 'webhook_url resolves to a private or reserved IP address' };
        }
      }
    } catch {
      if (failClosed) {
        return { ok: false, reason: 'webhook_url hostname could not be resolved' };
      }
      // Allow syntax-valid public hostnames when DNS is unavailable in non-production/test environments.
    }
  }

  return { ok: true };
}
