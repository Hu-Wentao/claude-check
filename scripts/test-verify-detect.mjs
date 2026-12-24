// End-to-end detect() against a local mock upstream returning canned
// integers. No real key, no paid calls. Run: bun scripts/test-verify-detect.mjs
import { createServer } from 'node:http';
import { loadDetector } from 'lmfpd-sdk';

const nums = (seed) =>
  Array.from({ length: 320 }, (_, i) => ((i * 37 + seed * 91) % 355) + 1).join(', ');

let calls = 0;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    calls++;
    const parsed = JSON.parse(body);
    if (parsed.messages?.some((m) => m.role === 'system')) {
      res.writeHead(400).end('system prompt not allowed in probes');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-mock',
        model: parsed.model,
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: nums(calls) } }],
      }),
    );
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const detector = await loadDetector({ cache: '/tmp/lmfpd-data-test.bin' });
console.log('bank builtAt', detector.builtAt);
const result = await detector.detect({
  baseUrl: `http://127.0.0.1:${port}/v1`,
  apiKey: 'sk-mock',
  model: 'claude-opus-4-8',
  api: 'chat_completions',
  stream: false,
  timeout: 30,
});
server.close();
console.log('samples', result.samples.map((s) => `${s.state}:${s.count}`).join(' '));
console.log(result.samples.map(s=>s.error));
console.log(
  'analysis',
  result.analysis?.decision,
  result.analysis?.prediction,
  result.analysis?.probability?.toFixed(3),
);
if (!result.analysis?.prediction) process.exit(1);
console.log('mock detect round ok');
