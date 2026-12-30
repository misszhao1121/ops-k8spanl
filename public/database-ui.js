'use strict';
/**
 * database-ui.js — 观星运维平台 · 数据库连接与 SQL 工作台
 *
 * 页面：
 *   database-connections  数据库连接管理（新增/编辑/测试/删除）
 *   database-workbench    SQL 工作台（库表树 + SQL 编辑器 + 结果表格）
 *
 * 工作台布局（参考 sqlynx / DMS 风格）：
 *   - 左侧：库/表/列树（可搜索、可折叠）
 *   - 中间：深色 SQL 编辑器（行号 + 语法高亮 + 关键字补全 + Ctrl+Enter 执行）
 *           + 工具栏（连接 / 库 / 执行 / 自动提交 / 提交 / 回滚）
 *   - 下方：结果集标签页（输出日志 / 结果 N）+ 结果表格
 *           （列头排序、列过滤、导出 CSV、保存到表）
 *   - 右侧：字段信息 / 索引 / 执行历史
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
    // 工作台 UI 状态
    treeQuery: '',           // 左侧树搜索关键字
    treeCollapsed: {},       // 折叠状态
    autoCommit: true,        // 自动提交开关（关闭时使用显式事务）
    txActive: false,         // 是否有进行中的事务
    sort: null,              // { col, dir } 结果排序
    filter: '',              // 结果集过滤关键字
    colFilter: null,         // 单列过滤 { col, value }
    tab: 'result',           // 下方标签页：result / log
    log: [],                 // 输出日志
    schemaColumns: [],       // 当前表的字段信息
    schemaIndexes: [],       // 当前表的索引
    schemaLoadedFor: '',     // 字段/索引加载对应的表
  }
};
window.DB = DB;

const dapi = (path, method = 'GET', data) => api('/database' + path, method, data);

function dbLog(msg, level) {
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  DB.state.log.unshift({ t, msg, level: level || 'info' });
  DB.state.log = DB.state.log.slice(0, 200);
}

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

  // 加载库列表（PostgreSQL 为当前库内 schema；SQLite 固定 main）
  if (DB.state.metaFor !== active.id) {
    try {
      const dbs = await dapi(`/connections/${active.id}/meta?object=databases`);
      DB.state.databases = dbs.data.databases || [];
    } catch (e) { DB.state.databases = []; }
    DB.state.metaFor = active.id;
    DB.state.schema = '';
    DB.state.table = '';
    DB.state.tables = [];
    DB.state.schemaColumns = []; DB.state.schemaIndexes = []; DB.state.schemaLoadedFor = '';
    DB.state.txActive = false;
  }

  // SQLite 固定只有 main 一个库：自动展开并加载表
  if (active.kind === 'sqlite' && DB.state.databases.length === 1 && DB.state.databases[0] === 'main' && !DB.state.schema) {
    DB.state.schema = 'main';
    try {
      const tbl0 = await dapi(`/connections/${active.id}/meta?object=tables`);
      DB.state.tables = tbl0.data.tables || [];
    } catch (e) { DB.state.tables = []; }
  }

  // 当前表的字段与索引
  if (DB.state.table && DB.state.schemaLoadedFor !== DB.state.table + '|' + DB.state.schema) {
    try {
      const p = new URLSearchParams({ object: 'columns', table: DB.state.table });
      if (DB.state.schema) p.set('schema', DB.state.schema);
      const cdata2 = await dapi(`/connections/${active.id}/meta?${p}`);
      DB.state.schemaColumns = cdata2.data.columns || [];
      const p2 = new URLSearchParams({ object: 'indexes', table: DB.state.table });
      if (DB.state.schema) p2.set('schema', DB.state.schema);
      const cdata3 = await dapi(`/connections/${active.id}/meta?${p2}`);
      DB.state.schemaIndexes = cdata3.data.indexes || [];
      DB.state.schemaLoadedFor = DB.state.table + '|' + DB.state.schema;
    } catch (e) { DB.state.schemaColumns = []; DB.state.schemaIndexes = []; }
  }

  // 当前库（MySQL 为 database，PostgreSQL 为 schema，SQLite 为 main）
  const curDb = DB.state.schema || (active.kind === 'sqlite' ? 'main' : (active.database || ''));
  const curTable = DB.state.table;

  const connPicker = `<select class="select db-tool-select" id="db-pick" title="切换连接">${DB.state.connections.map(c =>
    `<option value="${h(c.id)}" ${c.id === active.id ? 'selected' : ''}>${h(c.name)}</option>`).join('')}</select>`;
  const dbPicker = `<select class="select db-tool-select" id="db-schema-pick" title="切换数据库 / Schema">${DB.state.databases.map(d =>
    `<option value="${h(d)}" ${d === DB.state.schema ? 'selected' : ''}>${h(d)}</option>`).join('') || '<option value="">（无）</option>'}</select>`;

  const leftTab = DB.state.leftTab || 'schema';
  const leftBody = leftTab === 'history' ? renderDbHistory() : leftTab === 'saved' ? renderDbSaved() : renderDbTree(active);

  return `<div class="dbw" id="db-workbench">
    <div class="dbw-left" id="dbw-left">
      <div class="dbw-left-tabs">
        <button class="dbw-tab ${leftTab === 'schema' ? 'active' : ''}" data-action="db-left-tab" data-tab="schema">${I('database')} 数据库</button>
        <button class="dbw-tab ${leftTab === 'history' ? 'active' : ''}" data-action="db-left-tab" data-tab="history">${I('history')} 历史</button>
        <button class="dbw-tab ${leftTab === 'saved' ? 'active' : ''}" data-action="db-left-tab" data-tab="saved">${I('clipboard')} 已保存</button>
      </div>
      ${leftTab === 'schema' ? `<div class="dbw-left-search"><input class="input dbw-search-input" id="dbw-tree-search" placeholder="搜索表名…" value="${h(DB.state.treeQuery || '')}"/></div>` : ''}
      <div class="dbw-tree" id="dbw-tree">${leftBody}</div>
      <div class="dbw-left-foot">
        <button class="dbw-icon-btn" data-action="db-refresh-meta" title="刷新结构">${I('refresh')}</button>
        <button class="dbw-icon-btn" data-action="db-add" title="新建连接">${I('plus')}</button>
        <button class="dbw-icon-btn" data-action="db-back" title="返回连接列表">${I('arrow')}</button>
      </div>
    </div>
    <div class="dbw-right">
      <div class="dbw-toolbar">
        <span class="dbw-tool-icon">${I('database')}</span>
        ${connPicker}
        ${dbPicker}
        ${curTable ? `<span class="dbw-tool-table" title="当前表">${I('server')} ${h(curTable)}</span>` : ''}
        <span class="dbw-tool-sep"></span>
        <button class="dbw-run-btn" data-action="db-run" title="执行 (Ctrl+Enter)">${I('play')} 执行</button>
        <button class="dbw-tool-btn" data-action="db-format" title="格式化 SQL">格式化</button>
        <button class="dbw-tool-btn" data-action="db-clear-sql" title="清空编辑器">清空</button>
        <button class="dbw-tool-btn" data-action="db-save-sql" title="保存当前 SQL">${I('clipboard')} 保存</button>
        <span class="dbw-tool-sep"></span>
        <label class="dbw-check" title="关闭后语句在显式事务中执行，需手动提交"><input type="checkbox" id="db-autocommit" ${DB.state.autoCommit ? 'checked' : ''}/> 自动提交</label>
        <button class="dbw-tool-btn" data-action="db-tx-commit" ${DB.state.txActive ? '' : 'disabled'}>提交</button>
        <button class="dbw-tool-btn" data-action="db-tx-rollback" ${DB.state.txActive ? '' : 'disabled'}>回滚</button>
        <span class="dbw-tool-spacer"></span>
        <span class="dbw-tx-badge ${DB.state.txActive ? 'on' : ''}">${DB.state.txActive ? '事务中' : (DB.state.autoCommit ? '自动提交' : '手动提交')}</span>
        <button class="dbw-tool-btn" data-action="db-test" data-id="${h(active.id)}" title="测试连接">${I('pulse')} 测试</button>
      </div>
      <div class="dbw-editor-wrap">
        <div class="dbw-editor" id="db-editor">
          <div class="dbw-lines" id="db-lines">1</div>
          <div class="dbw-code">
            <pre class="dbw-highlight" id="db-highlight" aria-hidden="true"></pre>
            <textarea id="db-sql" spellcheck="false" placeholder="输入 SQL，例如：SELECT * FROM users LIMIT 100" autocomplete="off" autocapitalize="off" wrap="off">${h(DB.state.sql)}</textarea>
          </div>
        </div>
      </div>
      <div class="dbw-bottom">
        <div class="dbw-bottom-tabs">
          <button class="dbw-btab ${DB.state.tab === 'result' ? 'active' : ''}" data-action="db-tab" data-tab="result">${I('list')} 结果 ${DB.state.lastResult && DB.state.lastResult.ok && DB.state.lastResult.result && !DB.state.lastResult.result.isMutation ? `<span class="dbw-badge">${DB.state.lastResult.result.rowCount}</span>` : ''}</button>
          <button class="dbw-btab ${DB.state.tab === 'log' ? 'active' : ''}" data-action="db-tab" data-tab="log">${I('terminal')} 输出日志 ${DB.state.log.length ? `<span class="dbw-badge">${DB.state.log.length}</span>` : ''}</button>
          <span class="dbw-bottom-spacer"></span>
          ${DB.state.tab === 'result' ? renderDbResultBar(DB.state.lastResult) : ''}
        </div>
        <div class="dbw-bottom-body">${DB.state.tab === 'log' ? renderDbLog() : renderDbResult(DB.state.lastResult)}</div>
      </div>
    </div>
    <aside class="dbw-aside">
      ${renderDbAside(active)}
    </aside>
  </div>`;
}

/* ---------------- 左侧树 ---------------- */
function renderDbTree(active) {
  const q = (DB.state.treeQuery || '').trim().toLowerCase();
  const match = (t) => !q || String(t.name || '').toLowerCase().includes(q);
  const tables = (DB.state.tables || []).filter(match);
  const hint = active.kind === 'postgres' ? '<div class="dbw-tree-hint">当前库内的 Schema</div>' : '';
  if (!DB.state.databases.length) return `${hint}<div class="dbw-tree-empty">暂无库信息</div>`;
  // 连接根节点 + 库/模式列表
  const dbNodes = DB.state.databases.map(d => {
    const isActive = DB.state.schema === d;
    const activeTbl = isActive && DB.state.table;
    return `<div class="dbw-node dbw-node-db ${isActive ? 'open' : ''}" data-action="db-select-db" data-db="${h(d)}">
        <span class="dbw-node-caret">${isActive ? '▾' : '▸'}</span><span class="dbw-node-icon">${I('database')}</span><span class="dbw-node-label">${h(d)}</span>
      </div>
      ${isActive ? `<div class="dbw-children">
          <div class="dbw-group"><span class="dbw-group-icon">${I('server')}</span>表 <span class="dbw-group-count">${tables.length}</span></div>
          ${tables.map(t => `<div class="dbw-node dbw-node-table ${activeTbl === t.name ? 'active' : ''}" data-action="db-select-table" data-table="${h(t.name)}" data-schema="${h(t.schema || '')}">
              <span class="dbw-node-icon">${t.type === 'VIEW' ? I('list') : I('server')}</span><span class="dbw-node-label">${h(t.name)}</span></div>`).join('') || `<div class="dbw-tree-empty">${q ? '没有匹配的表' : '该库下没有表'}</div>`}
        </div>` : ''}`;
  }).join('');
  return `${hint}<div class="dbw-node dbw-node-root"><span class="dbw-node-icon">${I('database')}</span><span class="dbw-node-label">${h(active.name)}</span></div>
    <div class="dbw-children dbw-children-root">${dbNodes}</div>`;
}

function renderDbHistory() {
  if (!DB.state.history.length) return '<div class="dbw-tree-empty">暂无执行历史</div>';
  return DB.state.history.slice(0, 30).map((s, i) => `<div class="dbw-hist ${s.ok ? '' : 'err'}" data-action="db-history-use" data-index="${i}" title="${h(String(s.sql).replace(/\s+/g, ' ').slice(0, 120))}">${h(String(s.sql).replace(/\s+/g, ' ').slice(0, 70))}</div>`).join('');
}

function renderDbSaved() {
  let saved = [];
  try { saved = JSON.parse(localStorage.getItem('gx.db.saved') || '[]'); } catch (e) { saved = []; }
  if (!saved.length) return '<div class="dbw-tree-empty">暂无保存的 SQL</div>';
  return saved.map((s, i) => `<div class="dbw-hist" data-action="db-saved-use" data-index="${i}" title="${h(String(s.sql).replace(/\s+/g, ' ').slice(0, 120))}">${h(String(s.name || s.sql).slice(0, 70))}</div>`).join('');
}

/* ---------------- 结果区工具条 ---------------- */
function renderDbResultBar(res) {
  const has = res && res.ok && res.result && !res.result.isMutation;
  return `<span class="dbw-result-tools">
    <input class="input dbw-filter-input" id="dbw-filter" placeholder="过滤结果…" value="${h(DB.state.filter || '')}"/>
    ${has ? `<button class="dbw-tool-btn" data-action="db-export-csv">${I('download')} 导出 CSV</button>
    <button class="dbw-tool-btn" data-action="db-save-table">${I('clipboard')} 保存到表</button>` : ''}
  </span>`;
}

/* ---------------- 结果表格 ---------------- */
function dbResultView(res) {
  const r = res.result;
  const cols = r.columns || [];
  const allRows = r.rows || [];
  // 过滤：单列过滤 + 全局关键字
  let rows = allRows;
  const cf = DB.state.colFilter;
  if (cf && cf.value) rows = rows.filter(row => String(row[cf.col] ?? '').toLowerCase().includes(String(cf.value).toLowerCase()));
  const f = (DB.state.filter || '').trim().toLowerCase();
  if (f) rows = rows.filter(row => row.some(v => String(v ?? '').toLowerCase().includes(f)));
  // 排序
  if (DB.state.sort) {
    const { col, dir } = DB.state.sort;
    const mul = dir === 'desc' ? -1 : 1;
    rows = rows.slice().sort((a, b) => {
      const x = a[col], y = b[col];
      if (x === null || x === undefined) return 1;
      if (y === null || y === undefined) return -1;
      const nx = Number(x), ny = Number(y);
      if (!isNaN(nx) && !isNaN(ny) && String(x).trim() !== '' && String(y).trim() !== '') return (nx - ny) * mul;
      return String(x).localeCompare(String(y)) * mul;
    });
  }
  const heads = cols.map((c, i) => {
    const sorted = DB.state.sort && DB.state.sort.col === i;
    return `<th class="dbw-th" data-action="db-sort" data-col="${i}" title="点击排序">${h(c.name)}${c.type ? `<span class="dbw-th-type">${h(c.type)}</span>` : ''}${sorted ? `<span class="dbw-sort-mark">${DB.state.sort.dir === 'asc' ? '▲' : '▼'}</span>` : ''}</th>`;
  }).join('');
  const body = rows.map((row, ri) => `<tr>${row.map((v, j) => {
    const s = v === null || v === undefined ? '' : String(v);
    const cls = v === null || v === undefined ? 'dbw-null' : (typeof v === 'number' || (s !== '' && !isNaN(Number(s)) && /^-?\d+(\.\d+)?$/.test(s)) ? 'dbw-num' : '');
    return `<td class="${cls}" title="${h(s.length > 200 ? s.slice(0, 200) + '…' : s)}">${v === null || v === undefined ? 'NULL' : h(s.length > 200 ? s.slice(0, 200) + '…' : s)}</td>`;
  }).join('')}</tr>`).join('');
  const emptyText = (f || (cf && cf.value)) ? '没有匹配的数据' : '查询无结果';
  return { cols, rows, total: allRows.length, html: `<table class="dbw-table"><thead><tr><th class="dbw-th dbw-rownum">#</th>${heads}</tr></thead>
    <tbody>${body || `<tr><td class="dbw-empty-row" colspan="${cols.length + 1}">${emptyText}</td></tr>`}</tbody></table>` };
}

function renderDbResult(res) {
  if (!res) return '<div class="dbw-empty">执行 SQL 后，结果会以表格展示在这里（点击左侧表名也可直接查看表数据）</div>';
  if (!res.ok) return `<div class="ai-notice err">${h(res.error)}</div>`;
  const r = res.result;
  if (r.isMutation) {
    return `<div class="dbw-result-head"><b>✓ 执行成功</b><span>影响 ${r.rowsAffected} 行 · ${r.elapsedMs}ms</span></div>`;
  }
  const v = dbResultView(res);
  const stat = `共 ${v.total} 行${DB.state.filter ? ` · 过滤后 ${v.rows.length} 行` : ''} · ${r.elapsedMs}ms${r.truncated ? ' · 已截断到 1000 行' : ''}`;
  return `<div class="dbw-result-head"><b>✓ ${v.total} 行</b><span>${h(stat)}</span></div>
    <div class="dbw-result-scroll">${v.html}</div>`;
}

function renderDbLog() {
  if (!DB.state.log.length) return '<div class="dbw-empty">暂无输出日志</div>';
  return `<div class="dbw-log">${DB.state.log.map(l => `<div class="dbw-log-line dbw-log-${h(l.level || 'info')}"><span class="dbw-log-time">${h(l.t)}</span>${h(l.msg)}</div>`).join('')}</div>`;
}

/* ---------------- 右侧字段 / 索引 ---------------- */
function renderDbAside(active) {
  if (!DB.state.table) return `<div class="dbw-aside-title">${I('info')} 字段信息</div><div class="dbw-aside-empty">选择一张表查看字段与索引</div>`;
  const cols = DB.state.schemaColumns || [];
  const idx = DB.state.schemaIndexes || [];
  return `<div class="dbw-aside-title">${I('info')} 字段信息 <span class="dbw-aside-sub">${h(DB.state.table)}</span></div>
    ${cols.map(c => `<div class="dbw-field"><div class="dbw-field-name">${h(c.name)}${c.primaryKey ? '<span class="dbw-pk">PK</span>' : ''}</div><div class="dbw-field-type">${h(c.type || '')}${c.nullable === false ? ' · NOT NULL' : ''}</div></div>`).join('') || '<div class="dbw-aside-empty">无字段信息</div>'}
    ${idx.length ? `<div class="dbw-aside-title" style="margin-top:12px">${I('layers')} 索引</div>${idx.map(i => `<div class="dbw-index"><span class="dbw-index-name">${h(i.name)}</span>${i.unique ? '<span class="dbw-index-uq">UNIQUE</span>' : ''}<div class="dbw-index-cols">${h((i.columns || []).join(', '))}</div></div>`).join('')}` : ''}`;
}

/* ============================ 编辑器增强 ============================ */
const SQL_KEYWORDS = ['SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
  'CREATE', 'TABLE', 'DROP', 'ALTER', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'GROUP', 'BY',
  'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'LIKE', 'BETWEEN',
  'DISTINCT', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'UNION', 'ALL',
  'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'INDEX', 'VIEW', 'DATABASE', 'SCHEMA'];

function highlightSQL(sql) {
  // 逐段扫描：字符串 / 注释 / 关键字 / 数字，避免简单替换误伤字符串内容
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const kwSet = new Set(SQL_KEYWORDS);
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    // 单行注释 --
    if (ch === '-' && sql[i + 1] === '-') {
      let j = sql.indexOf('\n', i);
      if (j < 0) j = n;
      out += `<span class="sql-comment">${esc(sql.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    // 多行注释 /* */
    if (ch === '/' && sql[i + 1] === '*') {
      let j = sql.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      out += `<span class="sql-comment">${esc(sql.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    // 字符串
    if (ch === '\'' || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < n && sql[j] !== ch) { if (sql[j] === '\\') j++; j++; }
      j = Math.min(n, j + 1);
      out += `<span class="sql-string">${esc(sql.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    // 数字
    if (/[0-9]/.test(ch) && (i === 0 || !/[\w$]/.test(sql[i - 1]))) {
      let j = i + 1;
      while (j < n && /[0-9.]/.test(sql[j])) j++;
      out += `<span class="sql-num">${esc(sql.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    // 标识符 / 关键字
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(sql[j])) j++;
      const word = sql.slice(i, j);
      if (kwSet.has(word.toUpperCase())) out += `<span class="sql-kw">${esc(word)}</span>`;
      else out += esc(word);
      i = j;
      continue;
    }
    out += esc(ch);
    i++;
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
    const old = btn.innerHTML;
    btn.disabled = true; btn.textContent = '测试中…';
    try {
      const r = await dapi(`/connections/${el.dataset.id}/test`, 'POST', {});
      if (r.ok) { toast('连接成功'); dbLog('连接测试成功', 'ok'); } else { toast('连接失败：' + r.error, true); dbLog('连接测试失败：' + r.error, 'err'); }
    } catch (e) { toast(e.message, true); }
    finally { btn.disabled = false; btn.innerHTML = old; }
  },
  'db-open': (el) => {
    DB.state.activeId = el.dataset.id;
    DB.state.view = 'workbench';
    DB.state.metaFor = '';
    DB.state.sql = ''; DB.state.table = ''; DB.state.schema = '';
    DB.state.lastResult = null;
    DB.state.schemaColumns = []; DB.state.schemaIndexes = []; DB.state.schemaLoadedFor = '';
    if (window.go) window.go('database-workbench'); else refreshView();
  },
  'db-back': () => {
    DB.state.view = 'connections';
    if (window.go) window.go('database-connections'); else refreshView();
  },
  'db-left-tab': (el) => {
    DB.state.leftTab = el.dataset.tab;
    if (el.dataset.tab === 'history') DB.state.tab = 'log';
    refreshView();
  },
  'db-refresh-meta': async () => {
    DB.state.metaFor = '';
    DB.state.schemaLoadedFor = '';
    refreshView();
  },
  'db-select-db': async (el) => {
    const db = el.dataset.db;
    DB.state.schema = DB.state.schema === db ? '' : db;
    DB.state.table = '';
    DB.state.schemaLoadedFor = '';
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
    const q = `SELECT * FROM ${DB.state.schema ? DB.state.schema + '.' : ''}${DB.state.table} LIMIT 100`;
    DB.state.sql = q;
    refreshView();
    try {
      const r = await dapi(`/connections/${DB.state.activeId}/query`, 'POST', { sql: q });
      DB.state.lastResult = r;
      DB.state.history.unshift({ sql: q, at: Date.now(), ok: r.ok });
      DB.state.history = DB.state.history.slice(0, 50);
      dbLog(`查询 ${DB.state.table}：${r.ok ? '成功' : '失败'}`, r.ok ? 'ok' : 'err');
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
  'db-tab': (el) => {
    DB.state.tab = el.dataset.tab;
    refreshView();
  },
  'db-run': async () => {
    const ta = document.getElementById('db-sql');
    if (!ta) return;
    const sql = ta.value.trim();
    if (!sql) { toast('请输入 SQL', true); return; }
    const btn = document.querySelector('[data-action="db-run"]');
    if (btn) { btn.disabled = true; btn.innerHTML = '执行中…'; }
    try {
      // 关闭自动提交时：若还没有事务则先开启
      if (!DB.state.autoCommit && !DB.state.txActive) {
        const b = await dapi(`/connections/${DB.state.activeId}/tx/begin`, 'POST', {});
        if (!b.ok) { toast(b.error || '开启事务失败', true); return; }
        DB.state.txActive = true;
        dbLog('BEGIN 事务已开启', 'info');
      }
      const r = await dapi(`/connections/${DB.state.activeId}/query`, 'POST', { sql });
      DB.state.lastResult = r;
      DB.state.history.unshift({ sql, at: Date.now(), ok: r.ok });
      DB.state.history = DB.state.history.slice(0, 50);
      const runText = '执行 ' + sql.replace(/\s+/g, ' ').slice(0, 80) + ' → ' + (r.ok ? '成功' : String(r.error || '失败'));
      dbLog(runText, r.ok ? 'ok' : 'err');
      // 写操作后刷新表结构（可能新建了表）
      if (r.ok && r.result && r.result.isMutation) {
        try {
          const p = new URLSearchParams({ object: 'tables' });
          if (DB.state.schema) p.set('schema', DB.state.schema);
          const t = await dapi(`/connections/${DB.state.activeId}/meta?${p}`);
          DB.state.tables = t.data.tables || [];
        } catch (e) { /* 忽略刷新失败 */ }
      }
      DB.state.tab = 'result';
      refreshView();
    } catch (e) {
      DB.state.lastResult = { ok: false, error: e.message };
      refreshView();
    }
  },
  'db-tx-commit': async () => {
    try {
      const r = await dapi(`/connections/${DB.state.activeId}/tx/commit`, 'POST', {});
      if (r.ok) { toast('事务已提交'); dbLog('COMMIT 事务已提交', 'ok'); DB.state.txActive = false; }
      else toast(r.error || '提交失败', true);
    } catch (e) { toast(e.message, true); }
    refreshView();
  },
  'db-tx-rollback': async () => {
    try {
      const r = await dapi(`/connections/${DB.state.activeId}/tx/rollback`, 'POST', {});
      if (r.ok) { toast('事务已回滚'); dbLog('ROLLBACK 事务已回滚', 'warn'); DB.state.txActive = false; }
      else toast(r.error || '回滚失败', true);
    } catch (e) { toast(e.message, true); }
    refreshView();
  },
  'db-sort': (el) => {
    const col = Number(el.dataset.col);
    if (DB.state.sort && DB.state.sort.col === col) {
      DB.state.sort.dir = DB.state.sort.dir === 'asc' ? 'desc' : 'asc';
    } else DB.state.sort = { col, dir: 'asc' };
    refreshView();
  },
  'db-save-table': () => {
    const r = DB.state.lastResult;
    if (!r || !r.ok || !r.result || r.result.isMutation) { toast('没有可保存的查询结果', true); return; }
    const cols = (r.result.columns || []).map(c => c.name);
    formModal('保存到表', [
      { name: 'table', label: '目标表名', required: true, help: '将在当前库中创建该表并写入结果数据' },
      { name: 'mode', label: '写入方式', type: 'select', options: [['create', '新建表（CREATE + INSERT）'], ['append', '追加到已有表']] }
    ], { table: 'query_result_' + Date.now().toString().slice(-6), mode: 'create' }, async (data) => {
      const tname = String(data.table || '').trim();
      if (!/^[A-Za-z_][\w]*$/.test(tname)) { toast('表名只能是字母、数字、下划线', true); return; }
      const defs = cols.map(c => `"${c.replace(/"/g, '""')}" TEXT`).join(', ');
      let sql = '';
      if (data.mode === 'create') sql = `CREATE TABLE ${tname} (${defs});`;
      const vals = (r.result.rows || []).slice(0, 200).map(row => '(' + row.map(v => {
        if (v === null || v === undefined) return 'NULL';
        return "'" + String(v).replace(/'/g, "''") + "'";
      }).join(', ') + ')').join(',');
      if (vals) sql += `INSERT INTO ${tname} VALUES ${vals};`;
      if (!sql) { toast('没有可写入的数据', true); return; }
      try {
        const out = await dapi(`/connections/${DB.state.activeId}/query`, 'POST', { sql });
        if (out.ok) { toast('已保存到表 ' + tname); dbLog('保存到表 ' + tname, 'ok'); DB.state.metaFor = ''; refreshView(); }
        else toast(out.error || '保存失败', true);
      } catch (e) { toast(e.message, true); }
    }, 560);
  },
  'db-history-use': (el) => {
    const item = DB.state.history[Number(el.dataset.index)];
    if (!item) return;
    DB.state.sql = item.sql;
    const ta = document.getElementById('db-sql');
    if (ta) { ta.value = item.sql; syncEditor(); ta.focus(); }
    DB.state.tab = 'result';
    refreshView();
  },
  'db-saved-use': (el) => {
    let saved = [];
    try { saved = JSON.parse(localStorage.getItem('gx.db.saved') || '[]'); } catch (e) { saved = []; }
    const item = saved[Number(el.dataset.index)];
    if (!item) return;
    DB.state.sql = item.sql;
    const ta = document.getElementById('db-sql');
    if (ta) { ta.value = item.sql; syncEditor(); ta.focus(); }
    refreshView();
  },
  'db-save-sql': () => {
    const ta = document.getElementById('db-sql');
    const sql = ta ? ta.value.trim() : '';
    if (!sql) { toast('编辑器为空', true); return; }
    let saved = [];
    try { saved = JSON.parse(localStorage.getItem('gx.db.saved') || '[]'); } catch (e) { saved = []; }
    saved.unshift({ name: sql.replace(/\s+/g, ' ').slice(0, 40), sql, at: Date.now() });
    saved = saved.slice(0, 50);
    try { localStorage.setItem('gx.db.saved', JSON.stringify(saved)); toast('SQL 已保存'); } catch (e) { toast('保存失败：本地存储不可用', true); }
    DB.state.leftTab = 'saved';
    refreshView();
  },
  'db-export-csv': () => {
    const r = DB.state.lastResult;
    if (!r || !r.ok || !r.result || r.result.isMutation) { toast('没有可导出的查询结果', true); return; }
    const view = dbResultView(r);
    const cols = view.cols.map(c => c.name);
    const esc = v => {
      const s = v === null ? '' : String(v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [cols.map(esc).join(',')].concat(view.rows.map(row => row.map(esc).join(',')));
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
  if (e.target && e.target.id === 'dbw-tree-search') { DB.state.treeQuery = e.target.value; const t = document.getElementById('dbw-tree'); if (t) t.innerHTML = renderDbTree(DB.state.connections.find(x => x.id === DB.state.activeId) || {}); }
  if (e.target && e.target.id === 'dbw-filter') { DB.state.filter = e.target.value; refreshView(); }
});
document.addEventListener('keydown', (e) => {
  if (e.target && e.target.id === 'db-sql' && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    dbClicks['db-run']();
  }
});

/* 连接切换 / 库切换 / 自动提交开关 */
document.addEventListener('change', (e) => {
  if (!e.target) return;
  if (e.target.id === 'db-pick') {
    DB.state.activeId = e.target.value;
    DB.state.metaFor = '';
    DB.state.sql = ''; DB.state.table = ''; DB.state.schema = '';
    DB.state.lastResult = null;
    DB.state.schemaColumns = []; DB.state.schemaIndexes = []; DB.state.schemaLoadedFor = '';
    DB.state.txActive = false;
    refreshView();
  }
  if (e.target.id === 'db-schema-pick') {
    DB.state.schema = e.target.value;
    DB.state.table = '';
    DB.state.schemaLoadedFor = '';
    (async () => {
      try {
        const p = new URLSearchParams({ object: 'tables' });
        if (DB.state.schema) p.set('schema', DB.state.schema);
        const r = await dapi(`/connections/${DB.state.activeId}/meta?${p}`);
        DB.state.tables = r.data.tables || [];
      } catch (err) { DB.state.tables = []; }
      refreshView();
    })();
  }
  if (e.target.id === 'db-autocommit') {
    DB.state.autoCommit = e.target.checked;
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
