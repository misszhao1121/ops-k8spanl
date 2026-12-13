'use strict';
/**
 * helm.js — Helm Chart 仓库与应用管理
 *
 * 能力：
 *   - 仓库管理：添加 / 删除 Chart 仓库（HTTP(S) 地址，自动读取 index.yaml）
 *   - Chart 浏览：按关键字搜索仓库中的 Chart，读取版本、说明、依赖与维护人
 *   - Chart 安装：下载 .tgz → 解包 → 渲染 values → 生成 K8s 清单 → apply
 *   - 已安装应用：记录在 data/helm-apps.json，便于查看与卸载
 *
 * 说明：本模块不依赖 helm CLI，纯 HTTP 实现 Chart 仓库协议；
 * Chart 渲染采用「模板占位替换」方式（values 注入 + 简单 {{ }} 替换），
 * 复杂模板建议用「原始 YAML 应用」或平台内置清单。
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { readTar, gunzip } = require('./tar.js');

/* ============================ YAML 解析 ============================ */
/**
 * 解析 Helm index.yaml / values.yaml 所需的 YAML 子集。
 * 支持：
 *   - 嵌套映射
 *   - 列表（`- item`），列表项可与父键同缩进（Helm index.yaml 即如此）
 *   - 多行块标量（| 与 >）
 *   - 引号字符串、数字、布尔、null
 */
function parseSimpleYaml(text) {
  const raw = String(text).split(/\r?\n/);
  const lines = [];
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.length - line.replace(/^\s+/, '').length;
    lines.push({ indent, text: line.trim(), lineNo: i });
  }

  let pos = 0;

  /** 读取块标量（| 或 >） */
  function readBlockScalar(baseIndent, style, chomp) {
    const parts = [];
    while (pos < lines.length && lines[pos].indent > baseIndent) {
      parts.push(lines[pos].text);
      pos++;
    }
    const text = style === '>' ? parts.join(' ') : parts.join('\n');
    if (chomp === '-') return text.replace(/\n+$/, '');
    if (chomp === '+') return text + '\n';
    return text.replace(/\n+$/, '\n');
  }

  /** 读取一个值：行内标量 / 子块 / 块标量 / 同缩进列表 */
  function readValue(inline, parentIndent) {
    if (inline === '|' || inline === '>' || inline === '|-' || inline === '>-' || inline === '|+' || inline === '>+') {
      const style = inline[0];
      const chomp = inline.length > 1 ? inline[1] : '';
      return readBlockScalar(parentIndent, style, chomp);
    }
    if (inline !== '') return parseScalar(inline);
    if (pos >= lines.length) return {};
    const next = lines[pos];
    if (next.indent > parentIndent) return parseBlock(next.indent);
    // YAML 允许列表项与父键同缩进（Helm index.yaml 的 entries 即如此）
    if (next.indent === parentIndent && next.text.startsWith('- ')) return parseSequence(parentIndent);
    return {};
  }

  /** 解析映射（键: 值） */
  function parseMapping(indent) {
    const obj = {};
    while (pos < lines.length && lines[pos].indent === indent && !lines[pos].text.startsWith('- ')) {
      const l = lines[pos];
      const colon = l.text.indexOf(':');
      if (colon < 0) { pos++; continue; }
      const key = l.text.slice(0, colon).trim();
      const inline = l.text.slice(colon + 1).trim();
      pos++;
      obj[key] = readValue(inline, indent);
    }
    return obj;
  }

  /** 解析列表（- item） */
  function parseSequence(indent) {
    const arr = [];
    while (pos < lines.length && lines[pos].indent === indent && lines[pos].text.startsWith('- ')) {
      const itemText = lines[pos].text.slice(2).trim();
      pos++;
      if (!itemText) {
        arr.push(pos < lines.length && lines[pos].indent > indent ? parseBlock(lines[pos].indent) : null);
        continue;
      }
      const colon = itemText.indexOf(':');
      if (colon < 0) { arr.push(parseScalar(itemText)); continue; }
      // 列表项是一个映射：- key: value
      const obj = {};
      const key = itemText.slice(0, colon).trim();
      const inline = itemText.slice(colon + 1).trim();
      // 列表项内字段的缩进层级 = 列表缩进 + 2（"- " 占两字符）
      const fieldIndent = indent + 2;
      obj[key] = readValue(inline, fieldIndent - 1);
      // 该列表项的后续字段
      while (pos < lines.length && lines[pos].indent > indent && !lines[pos].text.startsWith('- ')) {
        const l2 = lines[pos];
        const c2 = l2.text.indexOf(':');
        if (c2 < 0) { pos++; continue; }
        const k2 = l2.text.slice(0, c2).trim();
        const v2 = l2.text.slice(c2 + 1).trim();
        const fi = l2.indent;
        pos++;
        obj[k2] = readValue(v2, fi);
      }
      arr.push(obj);
    }
    return arr;
  }

  /** 解析任意层级 */
  function parseBlock(indent) {
    if (pos < lines.length && lines[pos].indent === indent && lines[pos].text.startsWith('- ')) return parseSequence(indent);
    return parseMapping(indent);
  }

  const root = lines.length ? parseBlock(lines[0].indent) : {};
  return root && typeof root === 'object' ? root : {};
}

function parseScalar(v) {
  const raw = String(v).trim();
  // 带引号的值一律按字符串处理（"1.25" 不应变成数字）
  if (/^".*"$/.test(raw) || /^'.*'$/.test(raw)) return raw.slice(1, -1);
  const s = raw;
  if (s === 'true' || s === 'True' || s === 'yes') return true;
  if (s === 'false' || s === 'False' || s === 'no') return false;
  if (s === 'null' || s === '~' || s === '') return null;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d*\.\d+$/.test(s)) return Number(s);
  return s;
}

/** 解析 values.yaml（简单嵌套映射） */
function parseValuesYaml(text) {
  return parseSimpleYaml(text);
}

/* ============================ 仓库存储 ============================ */
function createHelmStore(DATA_DIR) {
  const FILE = path.join(DATA_DIR, 'helm-repos.json');
  const APPS = path.join(DATA_DIR, 'helm-apps.json');
  const read = (f) => {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; }
  };
  const write = (f, d) => {
    try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(d, null, 2), 'utf8'); }
    catch { /* 忽略 */ }
  };
  return {
    reposFile: FILE,
    appsFile: APPS,
    listRepos: () => (read(FILE).repos || []).map((r) => ({
      id: r.id, name: r.name, url: r.url, username: r.username || '',
      chartCount: r.chartCount || 0, lastSyncAt: r.lastSyncAt || '', lastError: r.lastError || ''
    })),
    rawRepos: () => read(FILE).repos || [],
    findRepo: (id) => (read(FILE).repos || []).find((r) => r.id === id) || null,
    saveRepo: (r) => {
      const d = read(FILE); d.repos = d.repos || [];
      const i = d.repos.findIndex((x) => x.id === r.id);
      if (i >= 0) d.repos[i] = { ...d.repos[i], ...r }; else d.repos.push(r);
      write(FILE, d); return r;
    },
    removeRepo: (id) => {
      const d = read(FILE); const before = (d.repos || []).length;
      d.repos = (d.repos || []).filter((r) => r.id !== id);
      write(FILE, d); return (d.repos || []).length !== before;
    },
    listApps: () => read(APPS).apps || [],
    findApp: (id) => (read(APPS).apps || []).find((a) => a.id === id) || null,
    saveApp: (a) => {
      const d = read(APPS); d.apps = d.apps || [];
      const i = d.apps.findIndex((x) => x.id === a.id);
      if (i >= 0) d.apps[i] = { ...d.apps[i], ...a }; else d.apps.push(a);
      write(APPS, d); return a;
    },
    removeApp: (id) => {
      const d = read(APPS); const before = (d.apps || []).length;
      d.apps = (d.apps || []).filter((a) => a.id !== id);
      write(APPS, d); return (d.apps || []).length !== before;
    }
  };
}

/* ============================ Chart 仓库客户端 ============================ */
async function fetchIndex(repo) {
  const base = String(repo.url || '').replace(/\/+$/, '');
  const indexUrl = `${base}/index.yaml`;
  const headers = { 'User-Agent': 'GuanXing-Helm/1.0', Accept: 'application/yaml,text/yaml,text/plain,*/*' };
  if (repo.username) {
    const token = Buffer.from(`${repo.username}:${repo.password || ''}`).toString('base64');
    headers.Authorization = `Basic ${token}`;
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30000);
  try {
    const r = await fetch(indexUrl, { headers, signal: ctl.signal, redirect: 'follow' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    const doc = parseSimpleYaml(text);
    // index.yaml 结构：entries 是「Chart 名 → 版本列表」的映射
    const raw = doc.entries || {};
    const entries = Array.isArray(raw) ? raw : Object.values(raw).flat();
    const charts = [];
    for (const e of entries) {
      if (!e || !e.name) continue;
      charts.push({
        name: e.name,
        description: e.description || '',
        version: e.version || '',
        appVersion: e.appVersion || e.appversion || '',
        createdAt: e.created || '',
        home: e.home || '',
        keywords: e.keywords || [],
        maintainers: e.maintainers || [],
        deprecated: e.deprecated === true,
        urls: e.urls || [],
        digest: e.digest || ''
      });
    }
    return { charts, count: charts.length, indexUrl };
  } finally { clearTimeout(timer); }
}

/** 下载并解包 Chart，返回 templates 与 values */
async function fetchChartFiles(repo, chartName, version, chartUrl) {
  const base = String(repo.url || '').replace(/\/+$/, '');
  const url = chartUrl && /^https?:/.test(chartUrl) ? chartUrl : `${base}/${chartName}-${version}.tgz`;
  const headers = { 'User-Agent': 'GuanXing-Helm/1.0' };
  if (repo.username) {
    const token = Buffer.from(`${repo.username}:${repo.password || ''}`).toString('base64');
    headers.Authorization = `Basic ${token}`;
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30000);
  try {
    const r = await fetch(url, { headers, signal: ctl.signal, redirect: 'follow' });
    if (!r.ok) throw new Error(`下载 Chart 失败：HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    const tarBuf = gunzip(buf);
    const entries = readTar(tarBuf);
    const files = {};
    for (const e of entries) {
      // tar 的 type 是字符码：'0' 或 '\0' 表示普通文件，'5' 表示目录
      const isDir = e.type === '5';
      if (!e.name || isDir) continue;
      const rel = e.name.replace(/^[^/]+\//, '');   // 去掉顶层目录
      if (!rel) continue;
      files[rel] = e.content || Buffer.alloc(0);
    }
    return files;
  } finally { clearTimeout(timer); }
}

/* ============================ 模板渲染 ============================ */
/** 简单的 {{ .Values.x.y }} 占位替换 + {{ .Chart.Name }} 等内置变量 */
function renderTemplate(text, values, builtins = {}) {
  let out = String(text);
  // 先替换内置变量
  for (const [k, v] of Object.entries(builtins)) {
    out = out.replace(new RegExp(`\\{\\{\\s*\\.Chart\\.${k}\\s*\\}\\}`, 'g'), String(v));
  }
  // 再替换 values（支持 {{ .Values.a.b }} 与 {{ .Values.a.b | quote }}）
  out = out.replace(/\{\{\s*\.Values\.([\w.]+)\s*(\|\s*[a-z]+\s*)?\}\}/g, (m, path, pipe) => {
    const parts = path.split('.');
    let cur = values;
    for (const p of parts) {
      if (cur === null || cur === undefined) break;
      cur = cur[p];
    }
    if (cur === null || cur === undefined) cur = '';
    if (pipe && pipe.includes('quote')) return JSON.stringify(String(cur));
    if (pipe && pipe.includes('default')) {
      const m2 = /default\s+'([^']*)'/.exec(pipe);
      return cur === '' ? (m2 ? m2[1] : '') : String(cur);
    }
    return String(cur);
  });
  // 移除剩余的模板指令（条件块等无法解析，保守清理）
  out = out.replace(/\{\{[\s\S]*?\}\}/g, '');
  return out;
}

/** 解析 Chart 包中的 values.yaml 并与用户值合并 */
function mergeValues(base, override) {
  const out = { ...base };
  for (const [k, v] of Object.entries(override || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = mergeValues(out[k], v);
    } else out[k] = v;
  }
  return out;
}

module.exports = {
  createHelmStore, fetchIndex, fetchChartFiles, renderTemplate, mergeValues,
  parseSimpleYaml, parseValuesYaml
};
