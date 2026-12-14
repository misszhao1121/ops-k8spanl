'use strict';
/**
 * llm-e2e.test.js — 端到端：stub OpenAI 接口 + 非流式/流式调用（零第三方依赖，不联网）
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { chatComplete, chatStream, encryptKey } = require('../llm.js');

let server = null;
let received = [];

function startStub(done) {
  server = http.createServer((req, res) => {
    received.push({ path: req.url, method: req.method, headers: req.headers });
    if (req.url.includes('stream=true')) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.write('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":" world"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: 'Stub answer' } }] }));
    }
  });
  server.listen(0, '127.0.0.1', () => { done(); });
}

function base() {
  return `http://127.0.0.1:${server.address().port}`;
}

after(async () => {
  if (server) server.close();
});

test('端到端：非流式调用 stub OpenAI', async () => {
  received = [];
  await new Promise((r) => startStub(r));
  const provider = { kind: 'openai', api_key_encrypted: encryptKey('sk-test').encrypted, base_url: base(), model: 'gpt-4o-mini', temperature: 0.7, timeout_sec: 10 };
  const answer = await chatComplete(provider, [{ role: 'user', content: 'hi' }]);
  assert.equal(answer, 'Stub answer');
  assert.equal(received.length, 1);
  assert.equal(received[0].path, '/v1/chat/completions');
  assert.equal(received[0].headers.authorization, 'Bearer sk-test');
});

test('端到端：流式调用 stub OpenAI', async () => {
  received = [];
  const provider = { kind: 'openai', api_key_encrypted: encryptKey('sk-test').encrypted, base_url: base(), model: 'gpt-4o-mini', temperature: 0.7, timeout_sec: 10 };
  const stream = chatStream(provider, [{ role: 'user', content: 'hi' }]);
  const chunks = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待超时')), 5000);
    stream.readable.on('data', (c) => { chunks.push(c.toString('utf8')); });
    stream.readable.on('end', () => { clearTimeout(timer); resolve(); });
    stream.readable.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
  assert.equal(chunks.join(''), 'Hello world');
  assert.equal(received.length, 1);
  assert.ok(received[0].path.includes('stream=true'));
});

test('端到端：HTTP 错误被抛出', async () => {
  received = [];
  const bad = http.createServer((req, res) => { res.statusCode = 401; res.end(JSON.stringify({ error: { message: 'Invalid key' } })); });
  await new Promise((r) => bad.listen(0, '127.0.0.1', r));
  try {
    const provider = { kind: 'openai', api_key_encrypted: encryptKey('sk-bad').encrypted, base_url: `http://127.0.0.1:${bad.address().port}`, model: 'gpt', temperature: 0.7, timeout_sec: 10 };
    try { await chatComplete(provider, [{ role: 'user', content: 'hi' }]); assert.fail('should throw'); } catch (e) { assert.ok(/401/.test(e.message)); }
  } finally { bad.close(); }
});
