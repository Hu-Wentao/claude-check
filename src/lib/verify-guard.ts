/**
 * SSRF guard for the model-verify endpoint.
 *
 * The verify API sends probe requests to a user-supplied base URL from the
 * server, so the URL is validated before anything is fetched:
 *   - https only, no credentials in the URL
 *   - port 443 or 8443 only
 *   - no localhost / *.local / *.internal hostnames
 *   - no private, loopback, link-local or reserved IP literals (v4 + v6)
 *   - not this site's own host (no self-loop)
 *
 * Hostnames that resolve to private addresses (DNS rebinding) cannot be
 * pinned from a Vercel Function; the fetch egress is Vercel's network, not
 * ours, and redirects are the SDK's concern. This is best-effort, and the
 * page copy says so.
 */

const SITE_HOSTS = new Set(['claudecheck.frely.cloud']);
const ALLOWED_PORTS = new Set(['', '443', '8443']);

function isPrivateIpv4(host: string): boolean | null {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const octets = m.slice(1).map((s) => Number(s));
  if (octets.some((n) => n > 255)) return true; // malformed literal: refuse
  const [a, b] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function isPrivateIpv6(host: string): boolean | null {
  if (!host.includes(':')) return null;
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === '::1' || h === '::') return true;
  if (h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')) return true; // fe80::/10
  if (h.startsWith('fc') || h.startsWith('fd')) return true; // fc00::/7
  if (h.startsWith('ff')) return true; // multicast
  // IPv4-mapped / compatible forms: ::ffff:a.b.c.d
  const mapped = h.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped) return isPrivateIpv4(mapped[1]!) ?? true;
  return false;
}

export type GuardResult = { ok: true; url: URL } | { ok: false; error: string };

export function validateBaseUrl(raw: unknown): GuardResult {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) {
    return { ok: false, error: 'baseUrl must be a non-empty string' };
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'baseUrl is not a valid URL' };
  }
  if (url.protocol !== 'https:') return { ok: false, error: 'baseUrl must use https' };
  if (url.username || url.password) return { ok: false, error: 'baseUrl must not contain credentials' };
  if (!ALLOWED_PORTS.has(url.port)) return { ok: false, error: 'baseUrl port must be 443 or 8443' };

  const host = url.hostname.toLowerCase();
  if (!host) return { ok: false, error: 'baseUrl has no host' };
  if (SITE_HOSTS.has(host)) return { ok: false, error: 'baseUrl must not point at this site' };
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home')) {
    return { ok: false, error: 'baseUrl host is not allowed' };
  }
  if (!host.includes('.') && !host.includes(':')) {
    return { ok: false, error: 'baseUrl host is not allowed' };
  }
  const v4 = isPrivateIpv4(host);
  if (v4 === true) return { ok: false, error: 'baseUrl host is not allowed' };
  const v6 = isPrivateIpv6(host);
  if (v6 === true) return { ok: false, error: 'baseUrl host is not allowed' };

  return { ok: true, url };
}

/** Normalise a claimed model id for comparison with the bank's ids. */
export function normaliseModelId(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/^.*\//, '') // strip provider prefix: anthropic/claude-x -> claude-x
    .replace(/[\s_]+/g, '-');
}

export type MatchKind = 'exact' | 'family' | 'none';

/**
 * Compare the claimed model with the fingerprint prediction. Exact means the
 * normalised ids match (or one is a dated/prefixed variant of the other);
 * family means only the family agrees — close variants often cannot be told
 * apart, so family is reported as its own, weaker outcome.
 */
export function matchClaim(
  claimed: string,
  prediction: string,
  familyPrediction: string,
): MatchKind {
  const c = normaliseModelId(claimed);
  const p = normaliseModelId(prediction);
  if (!c || !p) return 'none';
  if (c === p || c.startsWith(`${p}-`) || p.startsWith(`${c}-`)) return 'exact';
  const fam = familyPrediction.toLowerCase();
  if (fam && c.includes(fam)) return 'family';
  // Family word is usually the first token of the prediction id.
  const famWord = p.split('-')[0];
  if (famWord && famWord.length >= 3 && c.startsWith(famWord)) return 'family';
  return 'none';
}
