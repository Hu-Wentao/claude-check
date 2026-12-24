/**
 * Model fingerprint verification endpoint.
 *
 * Two modes:
 *   - API mode: POST { baseUrl, apiKey, model, api? } — the server sends
 *     three bare probe challenges (no system prompt) to the endpoint and
 *     scores the replies against the open reference bank.
 *   - Manual mode: GET returns three challenges to paste into any chat UI;
 *     POST { outputs: [{ text, expected_count }], claimed? } scores the
 *     pasted replies. No key, no outbound fetch.
 *
 * Method and reference bank: Dubias (Ikaleio/dubias, formerly lm-detector)
 * and ModelTrace (xqy2006/ModelTrace), MIT, via the lmfpd-sdk package.
 * The result is a closed-set ranking within the reference bank — a
 * probability, not proof of identity. Models outside the bank still get a
 * closest candidate, and close variants may not be separable.
 *
 * The API key is used in memory for this one round of probes only: never
 * stored, never logged, never echoed in errors.
 */
import type { APIRoute } from 'astro';
import { generateChallenges, loadDetector, type Analysis, type Detector } from 'lmfpd-sdk';
import { matchClaim, validateBaseUrl, type MatchKind } from '../../lib/verify-guard';

export const prerender = false;

// Function budget is set in astro.config.mjs (vercel maxDuration 60): a
// round is 3 parallel upstream calls, and the first call on a cold instance
// also downloads the ~7.5MB reference bank (~6s).

const APIS = new Set(['chat_completions', 'responses', 'messages', 'gemini']);
const MAX_BODY_BYTES = 256 * 1024;

// Best-effort per-IP rate limit. In-memory only: each function instance has
// its own window, so this caps abuse roughly, not exactly.
const buckets = new Map<string, number[]>();
function rateLimited(ip: string, kind: string, limit: number): boolean {
  const now = Date.now();
  const key = `${kind}:${ip}`;
  const hits = (buckets.get(key) ?? []).filter((t) => now - t < 60_000);
  if (hits.length >= limit) {
    buckets.set(key, hits);
    return true;
  }
  hits.push(now);
  buckets.set(key, hits);
  if (buckets.size > 5000) buckets.clear();
  return false;
}

function clientIp(request: Request): string {
  const fwd = request.headers.get('x-forwarded-for');
  if (fwd) return fwd.split(',')[0]!.trim();
  return request.headers.get('x-real-ip') || 'unknown';
}

// Detector singleton per function instance. The reference bank is cached in
// /tmp (the only writable path on Vercel) and refreshed by the SDK's TTL.
const globalStore = globalThis as typeof globalThis & {
  __verifyDetector?: Promise<Detector>;
};
function getDetector(): Promise<Detector> {
  if (!globalStore.__verifyDetector) {
    globalStore.__verifyDetector = loadDetector({ cache: '/tmp/lmfpd-data.bin' }).catch(
      (err) => {
        globalStore.__verifyDetector = undefined;
        throw err;
      },
    );
  }
  return globalStore.__verifyDetector;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

interface Candidate {
  model: string;
  displayName: string;
  family: string;
  probability: number | null;
}

function summarise(
  analysis: Analysis,
  claimed: string | null,
  bankBuiltAt: string,
  samples: { state: string; count: number; expectedCount: number; responseModel: string | null; error: string | null }[],
) {
  const candidates: Candidate[] = analysis.results.slice(0, 5).map((r) => ({
    model: r.model,
    displayName: r.display_name,
    family: r.family_name,
    probability: r.probability,
  }));
  const match: MatchKind | null =
    claimed && analysis.prediction
      ? matchClaim(claimed, analysis.prediction, analysis.family_prediction)
      : null;
  return {
    claimed,
    decision: analysis.decision,
    prediction: analysis.prediction || null,
    predictionName: analysis.prediction_name || null,
    familyPrediction: analysis.family_prediction_name || null,
    probability: analysis.probability,
    match,
    candidates,
    samples,
    bankBuiltAt,
    note: 'Closed-set ranking within the reference bank: a probability, not proof of identity.',
  };
}

export const GET: APIRoute = ({ request }) => {
  if (rateLimited(clientIp(request), 'challenges', 30)) {
    return json({ error: 'rate_limited' }, 429);
  }
  return json({ challenges: generateChallenges(3) });
};

export const POST: APIRoute = async ({ request }) => {
  const ip = clientIp(request);
  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_BODY_BYTES) return json({ error: 'body_too_large' }, 413);

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }

  // Manual mode: score pasted replies, no outbound fetch, no key.
  if (Array.isArray(body.outputs)) {
    if (rateLimited(ip, 'analyze', 10)) return json({ error: 'rate_limited' }, 429);
    const outputs = body.outputs.slice(0, 3);
    for (const o of outputs) {
      const out = o as { text?: unknown; expected_count?: unknown };
      if (typeof out.text !== 'string' || out.text.length > 20_000) {
        return json({ error: 'each output needs text (max 20000 chars)' }, 400);
      }
      if (typeof out.expected_count !== 'number' || out.expected_count < 1 || out.expected_count > 1000) {
        return json({ error: 'each output needs a numeric expected_count' }, 400);
      }
    }
    if (outputs.length === 0) return json({ error: 'outputs must not be empty' }, 400);
    const claimed = typeof body.claimed === 'string' ? body.claimed.slice(0, 200) : null;
    try {
      const detector = await getDetector();
      const analysis = detector.analyze(
        outputs as { text: string; expected_count: number }[],
      );
      return json(
        summarise(analysis, claimed, detector.builtAt, analysis.diagnostics.map((d, i) => ({
          state: d.accepted ? 'complete' : 'failed',
          count: d.parsed_numbers,
          expectedCount: (outputs[i] as { expected_count: number }).expected_count,
          responseModel: null,
          error: d.accepted ? null : 'not enough valid integers',
        }))),
      );
    } catch {
      return json({ error: 'detector_unavailable' }, 502);
    }
  }

  // API mode: probe the endpoint directly.
  if (rateLimited(ip, 'detect', 5)) return json({ error: 'rate_limited' }, 429);

  const guard = validateBaseUrl(body.baseUrl);
  if (!guard.ok) return json({ error: guard.error }, 400);

  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  if (!apiKey || apiKey.length > 512) return json({ error: 'apiKey is required' }, 400);

  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!model || model.length > 200) return json({ error: 'model is required' }, 400);

  const api = typeof body.api === 'string' && APIS.has(body.api) ? body.api : 'chat_completions';

  try {
    const detector = await getDetector();
    const result = await detector.detect({
      baseUrl: guard.url.href.replace(/\/$/, ''),
      apiKey,
      model,
      api: api as 'chat_completions' | 'responses' | 'messages' | 'gemini',
      count: 3,
      parallel: 3,
      // First-byte budget; the function itself is capped at 60s.
      timeout: 50,
    });
    const samples = result.samples.map((s) => ({
      state: s.state,
      count: s.count,
      expectedCount: s.expected_count,
      responseModel: s.response_model,
      error: s.error ? s.error.replaceAll(apiKey, '***').slice(0, 300) : null,
    }));
    if (!result.analysis) {
      return json(
        {
          claimed: model,
          decision: 'unscorable',
          prediction: null,
          probability: null,
          match: null,
          candidates: [],
          samples,
          bankBuiltAt: detector.builtAt,
          error: result.error ? result.error.replaceAll(apiKey, '***').slice(0, 300) : 'no ranking',
        },
        200,
      );
    }
    return json(summarise(result.analysis, model, detector.builtAt, samples));
  } catch {
    // Never echo the key or upstream internals.
    return json({ error: 'verify_failed' }, 502);
  }
};
