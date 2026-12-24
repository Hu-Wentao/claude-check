// SSRF guard + claim-matching checks. Run with bun (imports TypeScript):
//   bun scripts/test-verify-guard.mjs
import { validateBaseUrl, matchClaim } from '../src/lib/verify-guard.ts';

let failures = 0;
function check(name, cond) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}`);
  if (!cond) failures++;
}

for (const bad of [
  'http://api.example.com/v1', // plain http
  'https://localhost/v1',
  'https://localhost:8443/v1',
  'https://127.0.0.1/v1',
  'https://10.0.0.5/v1',
  'https://172.16.3.4/v1',
  'https://192.168.1.1/v1',
  'https://169.254.169.254/latest/meta-data',
  'https://[::1]/v1',
  'https://[fd00::1]/v1',
  'https://[fe80::1]/v1',
  'https://printer.local/v1',
  'https://db.internal/v1',
  'https://claudecheck.frely.cloud/v1', // self-loop
  'https://api.example.com:22/v1', // port not allowed
  'https://user:pass@api.example.com/v1', // credentials
  'not a url',
  '',
]) {
  check(`reject ${bad || '(empty)'}`, !validateBaseUrl(bad).ok);
}

for (const good of [
  'https://api.anthropic.com',
  'https://api.openai.com/v1',
  'https://relay.example.com:8443/v1',
  'https://8.8.8.8/v1',
]) {
  check(`allow ${good}`, validateBaseUrl(good).ok);
}

check('exact match', matchClaim('claude-opus-4-8', 'claude-opus-4-8', 'claude') === 'exact');
check('dated variant', matchClaim('claude-opus-4-8-20260101', 'claude-opus-4-8', 'claude') === 'exact');
check('provider prefix', matchClaim('anthropic/claude-opus-4-8', 'claude-opus-4-8', 'claude') === 'exact');
check('family only', matchClaim('claude-sonnet-4-8', 'claude-opus-4-8', 'claude') === 'family');
check('no match', matchClaim('gpt-6-astra', 'claude-opus-4-8', 'claude') === 'none');

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log('all verify-guard checks passed');
