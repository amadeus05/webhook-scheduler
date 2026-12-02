import dns from 'node:dns/promises';
import net from 'node:net';

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((p) => !Number.isFinite(p) || p < 0 || p > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('::ffff:')) {
    const v4 = normalized.slice('::ffff:'.length);
    if (net.isIPv4(v4)) return isPrivateIpv4(v4);
  }
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // fc00::/7 unique local
  if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) {
    return true; // fe80::/10 link-local
  }
  if (normalized.startsWith('ff')) return true; // ff00::/8 multicast
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) return isPrivateIpv6(ip);
  return true;
}

export function validateCallbackUrl(rawUrl: string, allowPrivate = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid callback URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Callback URL must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Callback URL must not contain credentials');
  }

  const host = parsed.hostname.toLowerCase();
  if (!allowPrivate) {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      throw new Error(`Callback URL host is not allowed: ${host}`);
    }
    if (net.isIP(host) && isPrivateIp(host)) {
      throw new Error(`Callback URL IP is not public: ${host}`);
    }
  }

  return parsed;
}

export async function assertPublicCallbackUrl(rawUrl: string, allowPrivate = false): Promise<URL> {
  const parsed = validateCallbackUrl(rawUrl, allowPrivate);
  if (allowPrivate) return parsed;

  const host = parsed.hostname;
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error(`Blocked private IP: ${host}`);
    }
    return parsed;
  }

  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for ${host}`);
  }
  for (const record of records) {
    if (isPrivateIp(record.address)) {
      throw new Error(`Blocked private resolved IP ${record.address} for ${host}`);
    }
  }
  return parsed;
}
