'use strict';
/**
 * llm.test.js — 密钥加密 / 回退逻辑（零第三方依赖，不联网）
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MASTER = 'this-is-a-32-byte-master-key!!!!'; // exactly 32 bytes

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-llm-'));
let originalKey = null;

function setKey(k) {
  if (originalKey === null) originalKey = process.env.LLM_MASTER_KEY;
  process.env.LLM_MASTER_KEY = k;
  delete require.cache[require.resolve('../llm.js')];
}

function restoreKey() {
  if (originalKey !== null) process.env.LLM_MASTER_KEY = originalKey;
  delete require.cache[require.resolve('../llm.js')];
}

after(restoreKey);

test('无主密钥时明文存储', () => {
  setKey(undefined);
  const { encryptKey, decryptKey } = require('../llm.js');
  const e = encryptKey('sk-plain');
  assert.equal(e.scheme, 'none');
  assert.equal(e.encrypted, 'sk-plain');
  assert.equal(decryptKey(e.encrypted), 'sk-plain');
});

test('有主密钥时 AES-256-GCM 加密', () => {
  setKey(MASTER);
  const { encryptKey, decryptKey } = require('../llm.js');
  const e = encryptKey('sk-secret');
  assert.equal(e.scheme, 'aes-256-gcm');
  assert.match(e.encrypted, /^[0-9a-f]{24}\.[0-9a-f]{32}\.[0-9a-f]+$/);
  assert.equal(decryptKey(e.encrypted), 'sk-secret');
});

test('密文被篡改则解密失败', () => {
  setKey(MASTER);
  const { encryptKey, decryptKey } = require('../llm.js');
  const e = encryptKey('sk-secret');
  const tampered = e.encrypted.slice(0, -3) + '000';
  assert.throws(() => decryptKey(tampered), /authenticat|auth tag|Unsupported state|unable to authenticate/i);
});

test('buildRequest 组装 body', () => {
  const { buildRequest } = require('../llm.js');
  const b = buildRequest('openai', 'gpt-4o-mini', [{ role: 'user', content: 'hi' }], 0.9, {});
  assert.deepEqual(b, { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }], temperature: 0.9 });
});

test('sanitize 脱敏', () => {
  const { sanitize } = require('../llm.js');
  const p = sanitize({ name: 'x', api_key_encrypted: 'secret', base_url: 'https://api.example.com' });
  assert.equal(p.name, 'x');
  assert.equal(p.api_key_encrypted, undefined);
  assert.equal(p.base_url, 'https://api.example.com');
});

test('normalizeBaseUrl 容忍常见粘贴格式', () => {
  const { normalizeBaseUrl } = require('../llm.js');
  assert.equal(normalizeBaseUrl('https://api.moonshot.cn'), 'https://api.moonshot.cn');
  assert.equal(normalizeBaseUrl('https://api.moonshot.cn/'), 'https://api.moonshot.cn');
  assert.equal(normalizeBaseUrl('https://api.moonshot.cn/v1'), 'https://api.moonshot.cn');
  assert.equal(normalizeBaseUrl('https://api.moonshot.cn/v1/'), 'https://api.moonshot.cn');
  assert.equal(normalizeBaseUrl('https://api.moonshot.cn/v1/chat/completions'), 'https://api.moonshot.cn');
  assert.equal(normalizeBaseUrl('https://api.openai.com'), 'https://api.openai.com');
  assert.equal(normalizeBaseUrl('http://127.0.0.1:19999'), 'http://127.0.0.1:19999');
});
