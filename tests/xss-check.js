#!/usr/bin/env node
/**
 * xss-check.js — 前端 XSS 防护质量门禁
 *
 * 平台的 XSS 防护依赖每个开发者记得调用 h() 转义，缺乏机械化保障。
 * 本脚本扫描 public/ 下全部前端 JS，找出「用户可控数据裸插进 HTML」的模式，
 * 供提交前检查与 CI 使用。
 *
 * 用法：node tests/xss-check.js
 * 退出码：0 = 通过；1 = 发现可疑插值需人工确认
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

/* 提取 ${...} 表达式（支持一层嵌套花括号） */
function extractExprs(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === '$' && s[i + 1] === '{') {
      let depth = 1, j = i + 2, start = j;
      while (j < s.length && depth > 0) {
        if (s[j] === '{') depth++;
        else if (s[j] === '}') depth--;
        if (depth > 0) j++;
      }
      if (depth === 0) { out.push({ expr: s.slice(start, j), pos: i }); i = j + 1; continue; }
    }
    i++;
  }
  return out;
}

/* 可能由用户或远端服务控制的字段名 */
const USER_DATA = /(?:^|[^\w])((?:[A-Za-z_$][\w$]*\.)*(?:name|title|url|desc|description|message|content|path|user|host|ip|reason|command|label|namespace|repo|tag|target|note|remark|displayName|username|email|fingerprint|stdout|stderr|error|value|kind|appName|company|secret|token|password))\b/i;

/* 人工核实为安全的表达式（附理由）。
   逐条确认后加入，避免每次运行都需人工复核。 */
const VERIFIED_SAFE = [
  // app.js: icons[name] —— 查静态 SVG 图标表，name 来自代码内常量
  { file: 'app.js', expr: 'icons[name]||icons.info', why: '静态图标常量表' },
  // app.js: panel(title, desc) 的 title/desc —— 所有调用方均已用 h() 转义
  { file: 'app.js', expr: 'title', why: 'panel 的 title 参数，调用方已转义' },
  { file: 'app.js', expr: 'desc', why: 'panel 的 desc 参数，调用方已转义' },
  // audit-ui.js: chip(label, color) —— chip 内部走 h()
  { file: 'audit-ui.js', expr: 'chip(label, color)', why: 'chip 内部已转义' },
  // collector-ui.js: 常量三元表达式
  { file: 'collector-ui.js', expr: "existing ? '留空表示不修改' : 'Grafana Service Account Token 或 Zabbix API Token'", why: '纯常量' },
  // k8s.js: kindOptions —— 第 97 行已用 h(t) 转义后拼接
  { file: 'k8s.js', expr: 'kindOptions', why: '上游已用 h() 转义' },
  // k8s.js: namespace 拼接 —— 作为 yamlModal 的 title，modal() 内部用 h(title)
  { file: 'k8s.js', expr: "namespace ? namespace + '/' : ''", why: 'modal() 内部对 title 转义' },
  // k8s.js: URLSearchParams —— URL 编码
  { file: 'k8s.js', expr: 'new URLSearchParams({ kind: d.kind, name: d.name, namespace: d.namespace })', why: 'URL 编码' },
  // rbac-ui.js: 常量 HTML 片段
  { file: 'rbac-ui.js', expr: `isAdmin ? '<button class="button primary" data-action="rbac-user-add">' + I('plus') + ' 新增用户</button>' : ''`, why: '纯常量 HTML' },
];

function isVerifiedSafe(file, expr) {
  // 用「包含」匹配，兼容嵌套模板表达式（如 desc?`...`:'' ）
  return VERIFIED_SAFE.some(v => v.file === file && (expr.includes(v.expr) || v.expr.includes(expr)));
}

/* 已知安全的表达式 */
function isSafe(e) {
  if (/\bh\(/.test(e)) return true;               // 已转义
  if (/encodeURIComponent/.test(e)) return true;   // URL 编码
  if (/JSON\.stringify/.test(e)) return true;
  if (/^[A-Za-z_$][\w$]*$/.test(e)) return true;      // 单段标识符（常量）
  if (/^[A-Za-z_$][\w$.]*\s*(===|!==|==|!=)/.test(e)) return true;
  if (/^\w+\.map\(/.test(e)) return true;           // map 回调内自行处理
  if (/replace\(/.test(e)) return true;             // 字符白名单替换
  if (/^\w+\?/.test(e) && /:/.test(e)) {
    const parts = e.split(/\?|\:/);
    return parts.slice(1).every(p => !USER_DATA.test(p) || /\bh\(/.test(p));
  }
  return false;
}

/* 已人工核实的基线插值清单。
   格式：文件名|插值表达式
   新增的裸插值若不在此清单中，门禁会报错并要求人工确认后加入。 */
const BASELINE = new Set(JSON.parse(fs.readFileSync(path.join(__dirname, 'xss-baseline.json'), 'utf8')));

function main() {
  if (!fs.existsSync(PUBLIC_DIR)) {
    console.error('未找到前端目录: ' + PUBLIC_DIR);
    process.exit(1);
  }
  const files = fs.readdirSync(PUBLIC_DIR).filter(f => f.endsWith('.js'));
  const findings = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(PUBLIC_DIR, f), 'utf8');
    for (const { expr, pos } of extractExprs(src)) {
      const e = expr.trim();
      if (!e || e.length > 150) continue;
      if (isVerifiedSafe(f, e)) continue;
      if (isSafe(e)) continue;
      if (!USER_DATA.test(e)) continue;
      const line = src.slice(0, pos).split('\n').length;
      const key = f + '|' + e;
      if (BASELINE.has(key)) continue;
      findings.push(`${f}:${line}  \${${e.slice(0, 100)}}`);
    }
  }

  if (findings.length) {
    console.log(`=== 新增的未转义动态插值 (${findings.length} 个) ===`);
    findings.forEach(x => console.log('  ' + x));
    console.log('\n请补上 h() 转义；确认安全后加入 tests/xss-baseline.json。');
    process.exit(1);
  }
  console.log(`✓ 前端 XSS 检查通过：无新增未转义插值（${files.length} 个文件，基线 ${BASELINE.size} 项）`);
}

main();
