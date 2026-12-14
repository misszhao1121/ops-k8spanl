'use strict';
/**
 * llm.js — 第三方大模型代理（零第三方依赖，仅 stdlib https + stdlib http）
 *
 * 职责：
 *   - 加密存储 API Key（AES-256-GCM，密钥来自环境变量 LLM_MASTER_KEY，未设置则明文存储）
 *   - 兼容 OpenAI 格式接口（/v1/chat/completions），支持非流式 / SSE 流式 / 工具调用（function calling）
 *   - 超时控制、输出截断、敏感字段脱敏
 *
 * 支持的 kind：
 *   openai      — 标准 OpenAI 兼容接口（base_url + model）
 *   azure       — Azure OpenAI（api-version 通过 opts.apiVersion 传入）
 *   builtin     — 本地规则引擎（不联网，由 server.js 处理）
 */
const https = require('node:https');
const http = require('node:http');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const MAX_OUTPUT = 16 * 1024;
const DEFAULT_TIMEOUT = 60000;

function getMasterKey() {
  const k = process.env.LLM_MASTER_KEY;
  return k && k.length >= 32 ? Buffer.from(k, 'utf8').slice(0, 32) : null;
}

function encryptKey(plaintext) {
  const master = getMasterKey();
  if (!master) return { encrypted: String(plaintext), scheme: 'none' };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', master, iv);
  let encrypted = cipher.update(String(plaintext), 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return { encrypted: `${iv.toString('hex')}.${authTag}.${encrypted}`, scheme: 'aes-256-gcm' };
}

function decryptKey(encrypted) {
  const master = getMasterKey();
  if (!master) return String(encrypted);
  const [ivHex, authTagHex, cipherHex] = String(encrypted).split('.');
  if (!ivHex || !authTagHex || !cipherHex) throw new Error('密文格式错误');
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const cipherText = Buffer.from(cipherHex, 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', master, iv);
  decipher.setAuthTag(authTag);
  let out = decipher.update(cipherText, 'hex', 'utf8');
  out += decipher.final('utf8');
  return out;
}

function buildRequest(kind, model, messages, temperature, extra) {
  const body = { model, messages, temperature: Number.isFinite(temperature) ? temperature : 0.7 };
  if (extra && typeof extra === 'object') Object.assign(body, extra);
  return body;
}

function httpModuleFor(url) {
  return url.protocol === 'https:' ? https : http;
}

/** 归一化 base_url：容忍用户粘贴带 /v1、/chat/completions、尾部斜杠的地址 */
function normalizeBaseUrl(base) {
  let u = String(base || '').trim().replace(/\/+$/, '');
  u = u.replace(/\/chat\/completions$/, '');
  u = u.replace(/\/v1$/, '');
  return u;
}

/** 发起一次 chat/completions 请求。返回 {content, tool_calls, finish_reason, usage}。 */
function chatMessage(provider, messages, opts = {}) {
  const key = decryptKey(provider.api_key_encrypted);
  const url = new URL(normalizeBaseUrl(provider.base_url) + '/v1/chat/completions');
  const reqPath = provider.kind === 'azure'
    ? `/openai/deployments/${encodeURIComponent(provider.model)}/chat/completions?api-version=${encodeURIComponent(opts.apiVersion || '2024-02-15')}`
    : '/v1/chat/completions';
  const payload = JSON.stringify(buildRequest(provider.kind, provider.model, messages, provider.temperature, opts.extra));
  const mod = httpModuleFor(url);
  const timeoutMs = Number(provider.timeout_sec) * 1000 || DEFAULT_TIMEOUT;

  return new Promise((resolve, reject) => {
    const req = mod.request({
      hostname: url.hostname, port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: reqPath, method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Authorization': `Bearer ${key}`,
        'Accept': 'application/json'
      },
      timeout: timeoutMs
    });
    let body = '';
    req.on('error', (e) => reject(e));
    req.on('timeout', () => { req.destroy(); reject(new Error('大模型请求超时')); });
    req.on('response', (res) => {
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const detail = body.slice(0, 400);
          return reject(new Error(`大模型返回 ${res.statusCode}${detail ? ': ' + detail : ''}`));
        }
        try {
          const j = JSON.parse(body);
          const choice = j.choices?.[0] || {};
          const msg = choice.message || {};
          resolve({
            content: typeof msg.content === 'string' ? msg.content.trim() : (msg.content || ''),
            tool_calls: Array.isArray(msg.tool_calls) ? msg.tool_calls : null,
            finish_reason: choice.finish_reason || 'stop',
            usage: j.usage || null
          });
        } catch (e) { reject(new Error('大模型返回了非 JSON 响应')); }
      });
    });
    req.write(payload);
    req.end();
  });
}

/** 发起一次 chat/completions 请求（非流式）。返回 Promise<string>（content）。 */
async function chatComplete(provider, messages, opts = {}) {
  const m = await chatMessage(provider, messages, opts);
  return m.content;
}

/**
 * 流式调用（SSE）。返回 { readable: Readable, promise: Promise }
 *   readable 每次 push 一块文本（不含 data: 前缀），前端直接追加。
 *   promise 在流结束 / 出错时 settle（resolve 表示正常完成）。
 */
function chatStream(provider, messages, opts = {}) {
  const key = decryptKey(provider.api_key_encrypted);
  const reqPath = provider.kind === 'azure'
    ? `/openai/deployments/${encodeURIComponent(provider.model)}/chat/completions?api-version=${encodeURIComponent(opts.apiVersion || '2024-02-15')}&stream=true`
    : '/v1/chat/completions?stream=true';
  const payload = JSON.stringify(buildRequest(provider.kind, provider.model, messages, provider.temperature, opts.extra));
  const url = new URL(normalizeBaseUrl(provider.base_url) + '/v1/chat/completions');
  const mod = httpModuleFor(url);
  const timeoutMs = Number(provider.timeout_sec) * 1000 || DEFAULT_TIMEOUT;

  const readable = new Readable({ read() {} });
  let finished = false;
  const push = (chunk) => { if (!finished) readable.push(chunk); };
  const done = (err) => {
    if (finished) return; finished = true;
    if (err) readable.destroy(err); else readable.push(null);
  };

  const req = mod.request({
    hostname: url.hostname, port: url.port || (url.protocol === 'https:' ? 443 : 80),
    path: reqPath, method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      'Authorization': `Bearer ${key}`,
      Accept: 'text/event-stream'
    },
    timeout: timeoutMs
  });
  let buffer = '';
  req.on('error', (e) => done(e));
  req.on('timeout', () => { req.destroy(); done(new Error('大模型流式请求超时')); });
  req.on('response', (res) => {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => done(new Error(`大模型返回 ${res.statusCode}${body.slice(0, 300)}`)));
      return;
    }
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { done(); req.destroy(); return; }
        try {
          const j = JSON.parse(data);
          const delta = j.choices?.[0]?.delta?.content;
          if (delta) push(delta);
        } catch { /* 忽略非 SSE 行 */ }
      }
    });
    res.on('end', () => { done(); });
  });
  req.write(payload);
  req.end();

  return { readable, promise: new Promise((resolve, reject) => { readable.on('end', resolve); readable.on('error', reject); }) };
}

/** 脱敏后的 provider 对象（不含密钥） */
function sanitize(provider) {
  const p = { ...provider };
  delete p.api_key_encrypted;
  return p;
}

module.exports = { encryptKey, decryptKey, chatComplete, chatMessage, chatStream, sanitize, buildRequest, normalizeBaseUrl, MAX_OUTPUT };
