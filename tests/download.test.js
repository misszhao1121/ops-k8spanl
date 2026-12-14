'use strict';
/**
 * 日志/终端下载回归测试：
 *   - 上次日志下载按钮点下去没反应，根因是 k8s-logs-download 没注册进 K8S.clicks 分发表
 *   - 现在注册了 handler，并用 downloadText() 统一下载
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const K8S = fs.readFileSync(path.join(__dirname, '..', 'public', 'k8s.js'), 'utf8');

test('k8s-logs-download 应注册进 K8S.clicks 分发表', () => {
  assert.match(K8S, /'k8s-logs-download':\s*\(el\)\s*=>\s*\{/, '应有 k8s-logs-download handler');
  assert.match(K8S, /data-action="k8s-logs-download"/, '按钮应有 data-action="k8s-logs-download"');
  // 检查 handler 在分发表中的位置（紧跟 k8s-logs-refresh 之后）
  const i = K8S.indexOf("'k8s-logs-refresh':");
  const j = K8S.indexOf("'k8s-logs-download':");
  assert.ok(j > i, 'k8s-logs-download 应在 k8s-logs-refresh 之后注册');
});

test('k8s-term-download 应注册进 K8S.clicks 分发表', () => {
  assert.match(K8S, /'k8s-term-download':\s*\(el\)\s*=>\s*\{/, '应有 k8s-term-download handler');
  assert.match(K8S, /data-action="k8s-term-download"/, '按钮应有 data-action="k8s-term-download"');
});

test('downloadText 辅助函数应存在', () => {
  assert.match(K8S, /function downloadText\(text, filename\)/, '应定义 downloadText()');
  assert.match(K8S, /downloadText\(text, `logs-\$\{/, '日志下载应调用 downloadText');
  assert.match(K8S, /downloadText\(text, `terminal-/, '终端下载应调用 downloadText');
});

test('下载按钮的 data-text 应携带完整日志文本', () => {
  assert.match(K8S, /data-text="\$\{encodeURIComponent\(data\.text\)\}"/, '按钮应通过 encodeURIComponent 携带 data.text');
});

test('空文本下载应弹出 toast 而非触发下载', () => {
  assert.match(K8S, /if \(!text\) return toast\('日志为空', true\)/, '空日志应 toast');
  assert.match(K8S, /if \(!text\) return toast\('终端没有输出', true\)/, '空终端应 toast');
});
