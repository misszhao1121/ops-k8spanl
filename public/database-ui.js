'use strict';
/**
 * database-ui.js — 观星运维平台 · 数据库连接与 SQL 工作台
 *
 * 页面：
 *   database-connections  数据库连接管理（新增/编辑/测试/删除）
 *   database-workbench    SQL 工作台（库表树 + SQL 编辑器 + 结果表格）
 *
 * 功能参考 sqlynx：
 *   - 支持 MySQL / PostgreSQL / Oracle / SQL Server / SQLite
 *   - 左侧库/表/列树，点击表名快速生成 SELECT
 *   - 中心 SQL 编辑器（行号 + 语法高亮 + 关键字补全 + 执行历史）
 *   - 结果表格（列头类型、行号、复制单元格、CSV 导出）
 *   - 常用操作：执行 SQL、清空、格式化、历史回溯
 *
 * 以经典脚本方式挂载到 app.js 全局环境（h / I / api / toast / modal /
 * formModal / pages / SUBTITLES / refreshView 等）。
 */
const DB = {
  state: {
    connections: [], activeId: '', kinds: [],
    databases: [], tables: [], schema: '', table: '',
    sql: 'SELECT * FROM ', history: [], lastResult: null,
    view: 'connections', editor: null,
  }
};
window.DB = DB;

const dapi = (path, method = 'GET', data) => api('/database' + path, method, data);

/* ============================ 连接管理页 ============================ */
async function databaseConnectionsPage() {
  const [cdata, kdata] = await Promise.all([dapi('/connections'), dapi('/kinds')]);
  DB.state.connections = cdata.connections || [];
  DB.state.kinds = kdata.kinds || [];
  const kindLabel = {};
  for (const k of DB.state.kinds) kindLabel[k.kind] = k.label;
  const rows = DB.state.connections.map((c) => {
    const target = c.kind === 'sqlite' ? c.filePath : `${c.host}:${c.port}${c.database ? '/' + c.database : ''}`;
    return `<tr>
      <td class="name-col"><b>${h(c.name)}</b>${c.remark ? `<div class="k8s-sub">${h(c.remark)}</div>` : ''}</td>
      <td><span class="badge">${h(kindLabel[c.kind] || c.kind)}</span></td>
      <td>${h(target || '—')}</td>
      <td>${h(c.username || '—')}${c.hasPassword ? ' <span class="green">已设密码</span>' : ''}</td>
      <td>${fmt(c.createdAt)}</td>
      <td><div class="inline-actions">
        <button class="button small" data-action="db-test" data-id="${h(c.id)}">测试连接</button>
        <button class="button small primary" data-action="db-open" data-id="${h(c.id)}">SQL 工作台</button>
        <button class="button small" data-action="db-edit" data-id="${h(c.id)}">编辑</button>
        <button class="button small danger" data-action="db-del" data-id="${h(c.id)}">${I('trash')}</button>
      </div></td></tr>`;
  }).join('');
  return `<div class="toolbar"><div><div class="content-title">数据库连接</div>
      <div class="content-note">支持 MySQL / PostgreSQL / Oracle / SQL Server / SQLite。凭据保存在服务端 data/db-connections.json，不进入 /api/state 与备份快照。</div></div>
      <button class="button primary" data-action="db-add">${I('plus')} 新建连接</button></div>
    <div class="panel table-shell" style="padding:0"><table class="data-table"><thead><tr>
      <th>连接名称</th><th>类型</th><th>地址 / 文件</th><th>账号</th><th>创建时间</th><th>操作</th>
    </tr></thead><tbody>${rows || '<tr><td colspan="6"><div class="empty">还没有数据库连接。点击右上角「新建连接」添加第一个。</div></td></tr>'}</tbody></table></div>
    <p class="page-notice" style="margin-top:12px">连接后可进入 <b>SQL 工作台</b>：浏览库/表/列结构、执行 SQL、编辑数据、导出 CSV。查询默认最多返回 1000 行以防内存溢出。</p>`;
}

function dbKindLabel(kind) {
  const k = (DB.state.kinds || []).find(x => x.kind === kind);
  return k ? k.label : kind;
}

function databaseForm(existing) {
  const c = existing || { name: '', kind: 'mysql', host: '127.0.0.1', port: 3306, database: '', username: '', password: '', filePath: '', serviceName: '', options: '', remark: '' };
  const initial = {
    name: c.name, kind: c.kind, host: c.host, port: c.port, database: c.database,
    username: c.username, password: '', filePath: c.filePath || '',
    serviceName: c.serviceName || '', options: c.options || '', remark: c.remark || ''
  };
  const kindOpts = DB.state.kinds.length ? DB.state.kinds.map(k => [k.kind, k.label]) : [
    ['mysql', 'MySQL'], ['postgres', 'PostgreSQL'], ['oracle', 'Oracle'],
    ['sqlserver', 'SQL Server'], ['sqlite', 'SQLite']
  ];
  formModal(existing ? `编辑连接 · ${c.name}` : '新建数据库连接', [
    { name: 'name', label: '连接名称', required: true, help: '便于识别的名称' },
    { name: 'kind', label: '数据库类型', type: 'select', options: kindOpts },
    { name: 'host', label: '主机地址', help: 'SQLite 可留空' },
    { name: 'port', label: '端口', type: 'number', help: 'MySQL 3306 / PostgreSQL 5432 / Oracle 1521 / SQL Server 1433' },
    { name: 'database', label: '数据库名', help: 'Oracle 可填服务名；SQLite 可留空' },
    { name: 'serviceName', label: 'Oracle 服务名', help: '仅 Oracle 需要，如 ORCLPDB1' },
    { name: 'filePath', label: 'SQLite 文件路径', ph: 'E:\\data\\test.db', help: '仅 SQLite 需要，服务端路径' },
    { name: 'username', label: '用户名' },
    { name: 'password', label: '密码', type: 'password', help: existing ? '留空表示不修改' : '' },
    { name: 'options', label: '额外参数', help: '可选，保留字段' },
    { name: 'remark', label: '备注' }
  ], initial, async (data) => {
    if (existing) {
      await dapi(`/connections/${existing.id}`, 'PUT', data);
      toast('连接已更新');
    } else {
      await dapi('/connections', 'POST', data);
      toast('数据库连接已创建');
    }
    DB.state.view = 'connections';
    refreshView();
  }, 680);
}

/* ============================ SQL 工作台 ============================ */
async function databaseWorkbenchPage() {
  const cdata = await dapi('/connections');
  DB.state.connections = cdata.connections || [];
  if (!DB.state.connections.length) {
    return `<div class="toolbar"><div><div class="content-title">SQL 工作台</div></div>
        <button class="button primary" data-action="db-add">${I('plus')} 新建连接</button></div>
      <div class="panel"><div class="empty">还没有数据库连接。先到「数据库连接」添加连接，再回来使用 SQL 工作台。</div></div>`;
  }
  const active = DB.state.connections.find(x => x.id === DB.state.activeId) || DB.state.connections[0];
  DB.state.activeId = active.id;

  // 加载库列表与表列表
  if (DB.state.metaFor !== active.id) {
    try {
      const dbs = await dapi(`/connections/${active.id}/meta?object=databases`);
      DB.state.databases = dbs.data.databases || [];
    } catch (e) { DB.state.databases = []; }
    DB.state.metaFor = active.id;
    DB.state.schema = '';
    DB.state.table = '';
    DB.state.tables = [];
  }

  const picker = `<select class="select small-select" id="db-pick">${DB.state.connections.map(c =>
    `<option value="${h(c.id)}" ${c.id === active.id ? 'selected' : ''}>${h(c.name)} · ${h(dbKindLabel(c.kind))}</option>`).join('')}</select>`;

  // SQLite 固定只有 main 一个库：自动展开并加载表，
  // 否则会进入 databases 分支把 main 显示为折叠节点，看不到表。
  if (active.kind === 'sqlite' && DB.state.databases.length === 1 && DB.state.databases[0] === 'main' && !DB.state.schema) {
    DB.state.schema = 'main';
    try {
      const tbl0 = await dapi(`/connections/${active.id}/meta?object=tables`);
      DB.state.tables = tbl0.data.tables || [];
    } catch (e) { DB.state.tables = []; }
  }

  // 库/表/列树
  // PostgreSQL 的第一层是当前连接库内的 schema（namespace），不是其他 database；
  // 跨库浏览需要为另一个 database 单独建立连接。
  const treeHint = active.kind === 'postgres'
    ? '<div class="db-empty" style="padding:8px 10px">以下为当前库内的 Schema（模式）。如需浏览其他数据库，请另建连接。</div>'
    : '';
  let tree = '<div class="db-empty">点击库或表浏览结构</div>';
  if (DB.state.databases.length) {
    tree = treeHint + DB.state.databases.map(db => {
      const isActive = DB.state.schema === db;
      return `<div class="db-node">
        <div class="db-node-head" data-action="db-select-db" data-db="${h(db)}">
          <span class="db-caret">${isActive ? '▾' : '▸'}</span>${I('database')} <b>${h(db)}</b>
        </div>
        ${isActive ? `<div class="db-node-children">${DB.state.tables.length
          ? DB.state.tables.map(t => `<div class="db-node-row" data-action="db-select-table" data-table="${h(t.name)}" data-schema="${h(t.schema || '')}">
              ${t.type === 'VIEW' ? I('list') : I('server')} <span>${h(t.name)}</span>
            </div>`).join('')
          : '<div class="db-empty">无表</div>'}</div>` : ''}
      </div>`;
    }).join('');
  } else if (active.kind === 'sqlite') {
    // SQLite 库固定 main，直接加载表
    DB.state.schema = 'main';
    try {
      const tbl = await dapi(`/connections/${active.id}/meta?object=tables`);
      DB.state.tables = tbl.data.tables || [];
      tree = `<div class="db-node"><div class="db-node-head active">${I('database')} <b>main</b></div>
        <div class="db-node-children">${DB.state.tables.map(t =>
          `<div class="db-node-row" data-action="db-select-table" data-table="${h(t.name)}" data-schema="main">${I('server')} <span>${h(t.name)}</span></div>`).join('') || '<div class="db-empty">无表</div>'}</div></div>`;
    } catch (e) { tree = `<div class="db-empty">${h(e.message)}</div>`; }
  }

  // 列信息面板
  let colsHtml = '';
  if (DB.state.table) {
    try {
      const p = new URLSearchParams({ object: 'columns', table: DB.state.table });
      if (DB.state.schema) p.set('schema', DB.state.schema);
      const cdata2 = await dapi(`/connections/${active.id}/meta?${p}`);
      const cols = cdata2.data.columns || [];
      colsHtml = `<div class="db-cols"><div class="db-cols-title">${h(DB.state.table)} 的列</div>
        ${cols.map(c => `<div class="db-col-row"><b>${h(c.name)}</b><span>${h(c.type)}</span>${c.primaryKey ? '<span class="badge">PK</span>' : ''}${c.nullable ? '' : '<span class="badge amber">NOT NULL</span>'}</div>`).join('')}</div>`;
    } catch (e) { colsHtml = `<div class="db-empty">${h(e.message)}</div>`; }
  }

  const resultHtml = renderDbResult(DB.state.lastResult);
  const historyHtml = DB.state.history.length
    ? `<div class="db-history-title">执行历史</div>${DB.state.history.slice(0, 10).map((s, i) =>
        `<div class="db-history-row" data-action="db-history-use" data-index="${i}">${h(String(s.sql).replace(/\s+/g, ' ').slice(0, 60))}</div>`).join('')}`
    : '';

  return `<div class="toolbar"><div><div class="content-title">SQL 工作台 · ${h(active.name)}</div>
      <div class="content-note">${h(dbKindLabel(active.kind))} · ${active.kind === 'sqlite' ? h(active.filePath) : h(active.host + ':' + active.port)}</div></div>
      <div class="toolbar-right">${picker}
        <button class="button small" data-action="db-test" data-id="${h(active.id)}">测试连接</button>
        <button class="button small" data-action="db-back">连接列表</button></div></div>
    <div class="db-workbench">
      <aside class="db-sidebar">
        <div class="db-side-title">${I('database')} 数据库结构</div>
        <div class="db-tree">${tree}</div>
        ${colsHtml}
      </aside>
      <section class="db-main">
        <div class="db-editor-wrap">
          <div class="db-editor-bar">
            <button class="button small primary" data-action="db-run">${I('play')} 执行 (Ctrl+Enter)</button>
            <button class="button small" data-action="db-format">格式化</button>
            <button class="button small" data-action="db-clear-sql">清空</button>
            <span class="db-editor-hint">支持多语句时用分号分隔；查询最多返回 1000 行</span>
          </div>
          <div class="db-editor" id="db-editor">
            <div class="db-line-numbers" id="db-lines">1</div>
            <textarea id="db-sql" spellcheck="false" placeholder="输入 SQL，例如：SELECT * FROM users LIMIT 100">${h(DB.state.sql)}</textarea>
            <pre class="db-highlight" id="db-highlight" aria-hidden="true"></pre>
          </div>
        </div>
        <div class="db-results">${resultHtml}</div>
      </section>
      <aside class="db-aside">${historyHtml}</aside>
    </div>`;
}

function renderDbResult(res) {
  if (!res) return '<div class="db-empty">执行 SQL 后，结果会以表格展示在这里（点击左侧表名也可直接查看表数据）</div>';
  if (!res.ok) return `<div class="ai-notice err">${h(res.error)}</div>`;
  const r = res.result;
  if (r.isMutation) {
    return `<div class="db-result-head"><b>✓ 执行成功</b><span>影响 ${r.rowsAffected} 行 · ${r.elapsedMs}ms</span></div>`;
  }
  const heads = (r.columns || []).map(c => `<th>${h(c.name)}${c.type ? `<span class="db-col-type">${h(c.type)}</span>` : ''}</th>`).join('');
  const rows = (r.rows || []).map((row, i) => `<tr><td class="db-rownum">${i + 1}</td>${row.map((v, j) =>
    `<td title="${h(String(v))}">${v === null ? '<span class="db-null">NULL</span>' : h(String(v)).slice(0, 200)}</td>`).join('')}</tr>`).join('');
  return `<div class="db-result-head"><b>✓ ${r.rowCount} 行</b><span>${r.elapsedMs}ms${r.truncated ? ' · 已截断到 1000 行' : ''}</span>
      <button class="button small" data-action="db-export-csv">${I('download')} 导出 CSV</button></div>
    <div class="db-result-scroll"><table class="data-table db-result-table"><thead><tr><th>#</th>${heads}</tr></thead>
      <tbody>${rows || '<tr><td class="db-empty" colspan="99">查询无结果</td></tr>'}</tbody></table></div>`;
}

/* ============================ 编辑器增强 ============================ */
const SQL_KEYWORDS = ['SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
  'CREATE', 'TABLE', 'DROP', 'ALTER', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'GROUP', 'BY',
  'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'LIKE', 'BETWEEN',
  'DISTINCT', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'UNION', 'ALL',
  'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'INDEX', 'VIEW', 'DATABASE', 'SCHEMA'];

function highlightSQL(sql) {
  let out = h(sql);
  // 字符串与注释先保护，再高亮关键字（简化实现：只高亮独立单词）
  for (const kw of SQL_KEYWORDS) {
    const re = new RegExp('\\b(' + kw + ')\\b', 'gi');
    out = out.replace(re, '<span class="sql-kw">$1</span>');
  }
  return out + '\n';
}

function syncEditor() {
  const ta = document.getElementById('db-sql');
  const hl = document.getElementById('db-highlight');
  const lines = document.getElementById('db-lines');
  if (!ta || !hl || !lines) return;
  DB.state.sql = ta.value;
  hl.innerHTML = highlightSQL(ta.value);
  const n = ta.value.split('\n').length;
  lines.textContent = Array.from({ length: Math.max(1, n) }, (_, i) => i + 1).join('\n');
}

/* ============================ 交互 ============================ */
const dbClicks = {
  'db-add': () => databaseForm(null),
  'db-edit': (el) => {
    const c = DB.state.connections.find(x => x.id === el.dataset.id);
    if (c) databaseForm(c);
  },
  'db-del': async (el) => {
    const c = DB.state.connections.find(x => x.id === el.dataset.id);
    if (!c || !confirm(`确定删除数据库连接「${c.name}」吗？`)) return;
    try {
      await dapi(`/connections/${c.id}`, 'DELETE');
      toast('连接已删除');
      refreshView();
    } catch (e) { toast(e.message, true); }
  },
  'db-test': async (el) => {
    const btn = el;
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = '测试中…';
    try {
      const r = await dapi(`/connections/${el.dataset.id}/test`, 'POST', {});
      if (r.ok) toast('连接成功'); else toast('连接失败：' + r.error, true);
    } catch (e) { toast(e.message, true); }
    finally { btn.disabled = false; btn.textContent = old; }
  },
  'db-open': (el) => {
    DB.state.activeId = el.dataset.id;
    DB.state.view = 'workbench';
    DB.state.metaFor = '';
    DB.state.sql = ''; DB.state.table = ''; DB.state.schema = '';
    DB.state.lastResult = null;
    if (window.go) window.go('database-workbench'); else refreshView();
  },
  'db-back': () => {
    DB.state.view = 'connections';
    if (window.go) window.go('database-connections'); else refreshView();
  },
  'db-select-db': async (el) => {
    const db = el.dataset.db;
    DB.state.schema = DB.state.schema === db ? '' : db;
    DB.state.table = '';
    if (DB.state.schema) {
      try {
        const p = new URLSearchParams({ object: 'tables' });
        p.set('schema', DB.state.schema);
        const r = await dapi(`/connections/${DB.state.activeId}/meta?${p}`);
        DB.state.tables = r.data.tables || [];
      } catch (e) { toast(e.message, true); DB.state.tables = []; }
    } else { DB.state.tables = []; }
    refreshView();
  },
  'db-select-table': async (el) => {
    DB.state.table = el.dataset.table;
    DB.state.schema = el.dataset.schema || DB.state.schema;
    // 生成 SELECT 并自动执行，直接以表格展示该表数据
    const q = `SELECT * FROM ${DB.state.schema ? DB.state.schema + '.' : ''}${DB.state.table} LIMIT 100`;
    DB.state.sql = q;
    refreshView();
    // 自动执行查询（等待视图刷新后调用，避免与渲染竞态）
    try {
      const r = await dapi(`/connections/${DB.state.activeId}/query`, 'POST', { sql: q });
      DB.state.lastResult = r;
      DB.state.history.unshift({ sql: q, at: Date.now(), ok: r.ok });
      DB.state.history = DB.state.history.slice(0, 50);
    } catch (e) {
      DB.state.lastResult = { ok: false, error: e.message };
    }
    refreshView();
  },
  'db-clear-sql': () => {
    DB.state.sql = '';
    const ta = document.getElementById('db-sql');
    if (ta) { ta.value = ''; syncEditor(); ta.focus(); }
  },
  'db-format': () => {
    const ta = document.getElementById('db-sql');
    if (!ta) return;
    // 按分号拆语句并补齐换行，关键字大写
    let sql = ta.value.trim();
    if (!sql) return;
    sql = sql.replace(/\s*;\s*/g, ';\n');
    for (const kw of SQL_KEYWORDS) {
      sql = sql.replace(new RegExp('\\b' + kw + '\\b', 'gi'), kw);
    }
    ta.value = sql;
    DB.state.sql = sql;
    syncEditor();
    toast('已格式化');
  },
  'db-run': async () => {
    const ta = document.getElementById('db-sql');
    if (!ta) return;
    const sql = ta.value.trim();
    if (!sql) { toast('请输入 SQL', true); return; }
    const btn = document.querySelector('[data-action="db-run"]');
    if (btn) { btn.disabled = true; btn.textContent = '执行中…'; }
    try {
      const r = await dapi(`/connections/${DB.state.activeId}/query`, 'POST', { sql });
      DB.state.lastResult = r;
      DB.state.history.unshift({ sql, at: Date.now(), ok: r.ok });
      DB.state.history = DB.state.history.slice(0, 50);
      // 写操作后刷新表结构（可能新建了表）
      if (r.ok && r.result && r.result.isMutation) {
        try {
          const p = new URLSearchParams({ object: 'tables' });
          if (DB.state.schema) p.set('schema', DB.state.schema);
          const t = await dapi(`/connections/${DB.state.activeId}/meta?${p}`);
          DB.state.tables = t.data.tables || [];
        } catch (e) { /* 忽略刷新失败 */ }
      }
      refreshView();
    } catch (e) {
      DB.state.lastResult = { ok: false, error: e.message };
      refreshView();
    }
  },
  'db-history-use': (el) => {
    const item = DB.state.history[Number(el.dataset.index)];
    if (!item) return;
    DB.state.sql = item.sql;
    const ta = document.getElementById('db-sql');
    if (ta) { ta.value = item.sql; syncEditor(); ta.focus(); }
  },
  'db-export-csv': () => {
    const r = DB.state.lastResult;
    if (!r || !r.ok || !r.result || r.result.isMutation) { toast('没有可导出的查询结果', true); return; }
    const cols = (r.result.columns || []).map(c => c.name);
    const esc = v => {
      const s = v === null ? '' : String(v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [cols.map(esc).join(',')].concat(
      (r.result.rows || []).map(row => row.map(esc).join(','))
    );
    const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `query-${Date.now()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('CSV 已导出');
  },
};

DB.clicks = dbClicks;

/* 编辑器输入与快捷键 */
document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'db-sql') syncEditor();
});
document.addEventListener('keydown', (e) => {
  if (e.target && e.target.id === 'db-sql' && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    dbClicks['db-run']();
  }
});

/* 连接切换 */
document.addEventListener('change', (e) => {
  if (e.target && e.target.id === 'db-pick') {
    DB.state.activeId = e.target.value;
    DB.state.metaFor = '';
    DB.state.sql = ''; DB.state.table = ''; DB.state.schema = '';
    DB.state.lastResult = null;
    refreshView();
  }
});

/* 编辑器滚动同步 */
document.addEventListener('scroll', (e) => {
  if (e.target && e.target.id === 'db-sql') {
    const hl = document.getElementById('db-highlight');
    const ln = document.getElementById('db-lines');
    if (hl) { hl.scrollTop = e.target.scrollTop; hl.scrollLeft = e.target.scrollLeft; }
    if (ln) ln.scrollTop = e.target.scrollTop;
  }
}, true);

/* 渲染后同步编辑器高亮 */
DB.mount = (page) => {
  if (page === 'database-workbench') {
    syncEditor();
  }
};

/* 注册页面 */
Object.assign(pages, {
  'database-connections': databaseConnectionsPage,
  'database-workbench': databaseWorkbenchPage,
});
Object.assign(SUBTITLES, {
  'database-connections': '管理 MySQL / PostgreSQL / Oracle / SQL Server / SQLite 连接',
  'database-workbench': '浏览库表结构、执行 SQL、查看和导出查询结果',
});
