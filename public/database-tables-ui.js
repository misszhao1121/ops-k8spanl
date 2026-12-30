'use strict';
/**
 * database-tables-ui.js — 观星运维平台 · 表格管理
 *
 * 参考 DMS / sqlynx 的「表格管理」：
 *   - 左侧库表树，右侧表详情
 *   - 顶部表信息：表名、行数、大小、引擎、注释
 *   - 标签页：数据 / 字段 / 索引 / 统计 / DDL
 *   - 数据页：分页浏览、条件过滤、新增行、编辑行、删除行、导出 CSV
 *   - 字段页：新增字段、删除字段
 *   - 索引页：新增索引、删除索引
 *
 * 依赖 database-ui.js 提供的 DB.state 与 dapi()。
 */
const DBT = {
  state: {
    page: 1, size: 50, where: '', data: null, loading: false,
    tab: 'data', columns: null, stats: null, ddl: '', indexes: [],
    error: '',
  }
};
window.DBT = DBT;

/* ---------------- 左侧树 ---------------- */
function renderDbtTree(active) {
  const q = (DB.state.treeQuery || '').trim().toLowerCase();
  const tables = (DB.state.tables || []).filter(t => !q || String(t.name || '').toLowerCase().includes(q));
  const hint = active.kind === 'postgres' ? '<div class="dbw-tree-hint">当前库内的 Schema</div>' : '';
  if (!DB.state.databases.length) return `${hint}<div class="dbw-tree-empty">暂无库信息</div>`;
  const dbNodes = DB.state.databases.map(d => {
    const isActive = DB.state.schema === d;
    return `<div class="dbw-node dbw-node-db ${isActive ? 'open' : ''}" data-action="db-select-db" data-db="${h(d)}">
        <span class="dbw-node-caret">${isActive ? '▾' : '▸'}</span><span class="dbw-node-icon">${I('database')}</span><span class="dbw-node-label">${h(d)}</span>
      </div>
      ${isActive ? `<div class="dbw-children">
          <div class="dbw-group"><span class="dbw-group-icon">${I('server')}</span>表 <span class="dbw-group-count">${tables.length}</span></div>
          ${tables.map(t => `<div class="dbw-node dbw-node-table ${DB.state.table === t.name ? 'active' : ''}" data-action="dbt-pick" data-table="${h(t.name)}" data-schema="${h(t.schema || '')}">
              <span class="dbw-node-icon">${t.type === 'VIEW' ? I('list') : I('server')}</span><span class="dbw-node-label">${h(t.name)}</span></div>`).join('') || `<div class="dbw-tree-empty">${q ? '没有匹配的表' : '该库下没有表'}</div>`}
        </div>` : ''}`;
  }).join('');
  return `${hint}<div class="dbw-node dbw-node-root"><span class="dbw-node-icon">${I('database')}</span><span class="dbw-node-label">${h(active.name)}</span></div>
    <div class="dbw-children dbw-children-root">${dbNodes}</div>`;
}

/* ---------------- 页面 ---------------- */
async function databaseTablesPage() {
  const cdata = await dapi('/connections');
  DB.state.connections = cdata.connections || [];
  if (!DB.state.connections.length) {
    return `<div class="toolbar"><div><div class="content-title">表格管理</div></div>
        <button class="button primary" data-action="db-add">${I('plus')} 新建连接</button></div>
      <div class="panel"><div class="empty">还没有数据库连接。先到「数据库连接」添加连接，再回来使用表格管理。</div></div>`;
  }
  const active = DB.state.connections.find(x => x.id === DB.state.activeId) || DB.state.connections[0];
  DB.state.activeId = active.id;

  if (DB.state.metaFor !== active.id) {
    try {
      const dbs = await dapi(`/connections/${active.id}/meta?object=databases`);
      DB.state.databases = dbs.data.databases || [];
    } catch (e) { DB.state.databases = []; }
    DB.state.metaFor = active.id;
    DB.state.schema = ''; DB.state.table = ''; DB.state.tables = [];
    DBT.state.data = null; DBT.state.columns = null; DBT.state.stats = null; DBT.state.ddl = ''; DBT.state.indexes = [];
  }
  if (active.kind === 'sqlite' && DB.state.databases.length === 1 && DB.state.databases[0] === 'main' && !DB.state.schema) {
    DB.state.schema = 'main';
    try {
      const tbl0 = await dapi(`/connections/${active.id}/meta?object=tables`);
      DB.state.tables = tbl0.data.tables || [];
    } catch (e) { DB.state.tables = []; }
  }

  // 已选表：按当前标签页加载数据
  if (DB.state.table) {
    await loadDbtTab(active);
  }

  const picker = `<select class="select db-tool-select" id="db-pick" title="切换连接">${DB.state.connections.map(c =>
    `<option value="${h(c.id)}" ${c.id === active.id ? 'selected' : ''}>${h(c.name)}</option>`).join('')}</select>`;

  return `<div class="dbw" id="dbt-page">
    <div class="dbw-left">
      <div class="dbw-left-tabs"><button class="dbw-tab active">${I('database')} 数据库</button></div>
      <div class="dbw-left-search"><input class="input dbw-search-input" id="dbw-tree-search" placeholder="搜索表名…" value="${h(DB.state.treeQuery || '')}"/></div>
      <div class="dbw-tree" id="dbw-tree">${renderDbtTree(active)}</div>
      <div class="dbw-left-foot">
        <button class="dbw-icon-btn" data-action="db-refresh-meta" title="刷新结构">${I('refresh')}</button>
        <button class="dbw-icon-btn" data-action="db-add" title="新建连接">${I('plus')}</button>
        <button class="dbw-icon-btn" data-action="dbt-go-workbench" title="打开 SQL 工作台">${I('terminal')}</button>
      </div>
    </div>
    <div class="dbw-right">
      <div class="dbw-toolbar">
        <span class="dbw-tool-icon">${I('layers')}</span>
        ${picker}
        <span class="dbw-tool-table">${DB.state.table ? `${I('server')} ${h(DB.state.schema ? DB.state.schema + '.' : '')}${h(DB.state.table)}` : '请在左侧选择一张表'}</span>
        <span class="dbw-tool-spacer"></span>
        <button class="dbw-tool-btn" data-action="dbt-go-workbench">${I('terminal')} SQL 工作台</button>
      </div>
      ${DB.state.table ? renderDbtTable(active) : `<div class="dbw-empty">在左侧选择一张表，查看字段、索引、统计信息与表数据</div>`}
    </div>
  </div>`;
}

/* ---------------- 表详情 ---------------- */
function renderDbtTable(active) {
  const tabs = [['data', '数据'], ['columns', '字段'], ['indexes', '索引'], ['stats', '统计'], ['ddl', 'DDL']];
  const tabHtml = tabs.map(([k, label]) => `<button class="dbt-tab ${DBT.state.tab === k ? 'active' : ''}" data-action="dbt-tab" data-tab="${k}">${label}</button>`).join('');
  const d = DBT.state.data;
  const metaLine = d ? `<span class="dbt-meta">${h(String(d.total))} 行 · 第 ${h(String(d.page))} / ${h(String(Math.max(1, Math.ceil(Number(d.total) / Number(d.size)))))} 页</span>` : '';
  let body = '';
  if (DBT.state.error) body = `<div class="ai-notice err">${h(DBT.state.error)}</div>`;
  else if (DBT.state.tab === 'data') body = renderDbtData();
  else if (DBT.state.tab === 'columns') body = renderDbtColumns();
  else if (DBT.state.tab === 'indexes') body = renderDbtIndexes();
  else if (DBT.state.tab === 'stats') body = renderDbtStats();
  else body = renderDbtDdl();

  return `<div class="dbt-head">
      <div class="dbt-head-title">${I('server')} ${h(DB.state.table)}</div>
      <div class="dbt-head-meta">${DBT.state.stats ? h(DBT.state.stats.engine || '') + (DBT.state.stats.sizePretty ? ' · ' + h(DBT.state.stats.sizePretty) : '') + (DBT.state.stats.comment ? ' · ' + h(DBT.state.stats.comment) : '') : ''}</div>
      ${metaLine}
    </div>
    <div class="dbt-tabs">${tabHtml}</div>
    <div class="dbt-body">${body}</div>`;
}

function renderDbtData() {
  const d = DBT.state.data;
  if (!d) return '<div class="dbw-empty">加载中…</div>';
  const cols = d.columns || [];
  const pk = d.primaryKey || [];
  const rows = d.rows || [];
  const heads = cols.map(c => `<th>${h(c.name)}${c.type ? `<span class="dbw-th-type">${h(c.type)}</span>` : ''}</th>`).join('');
  const body = rows.map((row, i) => `<tr>
      <td class="dbw-rownum">${(d.page - 1) * d.size + i + 1}</td>
      ${row.map((v, j) => `<td class="${v === null ? 'dbw-null' : ''}">${v === null ? 'NULL' : h(String(v).slice(0, 200))}</td>`).join('')}
      <td class="dbt-actions">
        <button class="dbw-tool-btn" data-action="dbt-edit-row" data-index="${i}">编辑</button>
        <button class="dbw-tool-btn danger" data-action="dbt-del-row" data-index="${i}">删除</button>
      </td></tr>`).join('');
  const totalPages = Math.max(1, Math.ceil(Number(d.total) / Number(d.size)));
  return `<div class="dbt-toolbar">
      <input class="input dbw-filter-input" id="dbt-where" placeholder="WHERE 条件，如 age &gt; 25" value="${h(DBT.state.where)}"/>
      <button class="dbw-tool-btn" data-action="dbt-search">${I('search')} 查询</button>
      <button class="dbw-tool-btn" data-action="dbt-refresh">${I('refresh')} 刷新</button>
      <button class="dbw-run-btn" data-action="dbt-add-row">${I('plus')} 新增行</button>
      <button class="dbw-tool-btn" data-action="dbt-export">${I('download')} 导出 CSV</button>
      <span class="dbw-tool-spacer"></span>
      <button class="dbw-tool-btn" data-action="dbt-page" data-page="${Math.max(1, d.page - 1)}" ${d.page <= 1 ? 'disabled' : ''}>上一页</button>
      <span class="dbt-page-info">${d.page} / ${totalPages}</span>
      <button class="dbw-tool-btn" data-action="dbt-page" data-page="${Math.min(totalPages, d.page + 1)}" ${d.page >= totalPages ? 'disabled' : ''}>下一页</button>
    </div>
    ${pk.length ? '' : '<div class="dbt-hint">该表没有主键：只能查看与新增，无法在页面上编辑/删除行。</div>'}
    <div class="dbw-result-scroll"><table class="dbw-table dbt-table"><thead><tr><th class="dbw-rownum">#</th>${heads}<th class="dbt-actions-head">操作</th></tr></thead>
      <tbody>${body || `<tr><td class="dbw-empty-row" colspan="${cols.length + 2}">没有数据</td></tr>`}</tbody></table></div>`;
}

function renderDbtColumns() {
  const cols = (DBT.state.columns || {}).columns || [];
  const pk = (DBT.state.columns || {}).primaryKey || [];
  const rows = cols.map(c => `<tr>
      <td>${h(c.name)}</td><td>${h(c.type)}</td>
      <td>${c.nullable ? '是' : '否'}</td>
      <td>${c.default ? h(c.default) : '<span class="dbw-null">—</span>'}</td>
      <td>${c.primaryKey ? '<span class="dbw-pk">PK</span>' : ''}</td>
      <td><button class="dbw-tool-btn danger" data-action="dbt-drop-column" data-name="${h(c.name)}">删除字段</button></td>
    </tr>`).join('');
  return `<div class="dbt-toolbar">
      <button class="dbw-run-btn" data-action="dbt-add-column">${I('plus')} 新增字段</button>
      <span class="dbt-hint-inline">主键：${pk.length ? h(pk.join(', ')) : '无'}</span>
    </div>
    <div class="dbw-result-scroll"><table class="dbw-table"><thead><tr><th>字段名</th><th>类型</th><th>可空</th><th>默认值</th><th>主键</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td class="dbw-empty-row" colspan="6">没有字段</td></tr>'}</tbody></table></div>`;
}

function renderDbtIndexes() {
  const idx = DBT.state.indexes || [];
  const rows = idx.map(i => `<tr><td>${h(i.name)}</td><td>${i.unique ? '唯一' : '普通'}</td><td>${h((i.columns || []).join(', '))}</td>
      <td><button class="dbw-tool-btn danger" data-action="dbt-drop-index" data-name="${h(i.name)}">删除索引</button></td></tr>`).join('');
  return `<div class="dbt-toolbar">
      <button class="dbw-run-btn" data-action="dbt-add-index">${I('plus')} 新增索引</button>
    </div>
    <div class="dbw-result-scroll"><table class="dbw-table"><thead><tr><th>索引名</th><th>类型</th><th>字段</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td class="dbw-empty-row" colspan="4">没有索引</td></tr>'}</tbody></table></div>`;
}

function renderDbtStats() {
  const s = DBT.state.stats || {};
  const items = [
    ['表名', s.table], ['Schema', s.schema], ['行数（COUNT）', s.rowCount], ['估算行数', s.estimatedRows],
    ['大小', s.sizePretty || (s.sizeBytes ? String(s.sizeBytes) + ' B' : '')], ['引擎', s.engine],
    ['排序规则', s.collation], ['创建时间', s.createdAt], ['注释', s.comment], ['块数', s.blocks],
  ].filter(([, v]) => v !== undefined && v !== null && v !== '');
  return `<div class="dbt-stats">${items.map(([k, v]) => `<div class="dbt-stat"><span>${h(k)}</span><b>${h(String(v))}</b></div>`).join('')}</div>`;
}

function renderDbtDdl() {
  const ddl = DBT.state.ddl || '';
  if (!ddl) return '<div class="dbw-empty">该表没有可显示的 DDL</div>';
  return `<div class="dbt-ddl"><pre>${h(ddl)}</pre></div>`;
}

/* ---------------- 数据加载 ---------------- */
async function loadDbtTab(active) {
  DBT.state.error = '';
  const id = active.id;
  const schema = DB.state.schema || '';
  const table = DB.state.table;
  try {
    if (DBT.state.tab === 'data') {
      const p = new URLSearchParams({ schema, table, page: String(DBT.state.page), size: String(DBT.state.size) });
      if (DBT.state.where) p.set('where', DBT.state.where);
      const r = await dapi(`/connections/${id}/table/data?${p}`);
      DBT.state.data = r.data;
    } else if (DBT.state.tab === 'columns') {
      const r = await dapi(`/connections/${id}/table/columns?${new URLSearchParams({ schema, table })}`);
      DBT.state.columns = r.data;
    } else if (DBT.state.tab === 'indexes') {
      const r = await dapi(`/connections/${id}/meta?${new URLSearchParams({ object: 'indexes', schema, table })}`);
      DBT.state.indexes = r.data.indexes || [];
    } else if (DBT.state.tab === 'stats') {
      const r = await dapi(`/connections/${id}/table/stats?${new URLSearchParams({ schema, table })}`);
      DBT.state.stats = r.data;
    } else if (DBT.state.tab === 'ddl') {
      const r = await dapi(`/connections/${id}/table/ddl?${new URLSearchParams({ schema, table })}`);
      DBT.state.ddl = (r.data && r.data.ddl) || '';
    }
    // 统计信息也用于头部（尽力而为）
    if (DBT.state.tab !== 'stats' && !DBT.state.stats) {
      try {
        const r = await dapi(`/connections/${id}/table/stats?${new URLSearchParams({ schema, table })}`);
        DBT.state.stats = r.data;
      } catch (e) { /* 忽略 */ }
    }
  } catch (e) {
    DBT.state.error = e.message;
  }
}

/* ---------------- 交互 ---------------- */
const dbtClicks = {
  'dbt-pick': async (el) => {
    DB.state.table = el.dataset.table;
    DB.state.schema = el.dataset.schema || DB.state.schema;
    DBT.state.page = 1; DBT.state.where = ''; DBT.state.data = null;
    DBT.state.columns = null; DBT.state.stats = null; DBT.state.ddl = ''; DBT.state.indexes = [];
    DBT.state.tab = 'data'; DBT.state.error = '';
    refreshView();
  },
  'dbt-tab': async (el) => {
    DBT.state.tab = el.dataset.tab;
    DBT.state.error = '';
    refreshView();
  },
  'dbt-go-workbench': () => {
    if (window.go) window.go('database-workbench'); else refreshView();
  },
  'dbt-refresh': async () => {
    DBT.state.data = null;
    refreshView();
  },
  'dbt-search': async () => {
    const inp = document.getElementById('dbt-where');
    DBT.state.where = inp ? inp.value.trim() : '';
    DBT.state.page = 1;
    DBT.state.data = null;
    refreshView();
  },
  'dbt-page': async (el) => {
    const p = Number(el.dataset.page) || 1;
    DBT.state.page = p;
    DBT.state.data = null;
    refreshView();
  },
  'dbt-add-row': () => {
    const d = DBT.state.data;
    if (!d) return;
    const cols = (DBT.state.columns || {}).columns || (d.columns || []).map(c => ({ name: c.name, type: c.type }));
    const fields = (d.columns || []).map(c => {
      const ci = cols.find(x => x.name === c.name) || {};
      return { name: 'v_' + c.name, label: c.name + ' (' + (c.type || '') + ')', help: ci.primaryKey ? '主键' : '' };
    });
    formModal(`新增行 · ${DB.state.table}`, fields, {}, async (data) => {
      const values = {};
      for (const c of (d.columns || [])) {
        const v = data['v_' + c.name];
        if (v === undefined || v === '') continue;
        values[c.name] = v;
      }
      if (!Object.keys(values).length) { toast('请至少填写一个字段', true); return; }
      const out = await dapi(`/connections/${DB.state.activeId}/table/rows?${new URLSearchParams({ schema: DB.state.schema || '', table: DB.state.table })}`, 'POST', { values });
      if (out.ok) { toast('已新增 ' + out.rowsAffected + ' 行'); DBT.state.data = null; refreshView(); }
      else toast(out.error || '新增失败', true);
    }, 620);
  },
  'dbt-edit-row': (el) => {
    const d = DBT.state.data;
    if (!d) return;
    const i = Number(el.dataset.index);
    const row = (d.rows || [])[i];
    if (!row) return;
    const pk = d.primaryKey || [];
    if (!pk.length) { toast('该表没有主键，无法编辑', true); return; }
    const cols = d.columns || [];
    const pkVals = {};
    for (const p of pk) { const j = cols.findIndex(c => c.name === p); pkVals[p] = row[j]; }
    const fields = cols.filter(c => !pk.includes(c.name)).map(c => {
      const j = cols.findIndex(x => x.name === c.name);
      return { name: 'v_' + c.name, label: c.name + ' (' + (c.type || '') + ')' };
    });
    const initial = {};
    for (const c of cols) { const j = cols.findIndex(x => x.name === c.name); initial['v_' + c.name] = row[j] === null ? '' : String(row[j]); }
    formModal(`编辑行 · ${DB.state.table}`, fields, initial, async (data) => {
      const values = {};
      for (const c of cols) {
        if (pk.includes(c.name)) continue;
        values[c.name] = data['v_' + c.name] === undefined ? null : data['v_' + c.name];
      }
      const out = await dapi(`/connections/${DB.state.activeId}/table/rows?${new URLSearchParams({ schema: DB.state.schema || '', table: DB.state.table })}`, 'PATCH', { pk: pkVals, values });
      if (out.ok) { toast('已更新 ' + out.rowsAffected + ' 行'); DBT.state.data = null; refreshView(); }
      else toast(out.error || '更新失败', true);
    }, 620);
  },
  'dbt-del-row': (el) => {
    const d = DBT.state.data;
    if (!d) return;
    const i = Number(el.dataset.index);
    const row = (d.rows || [])[i];
    if (!row) return;
    const pk = d.primaryKey || [];
    if (!pk.length) { toast('该表没有主键，无法删除', true); return; }
    const cols = d.columns || [];
    const pkVals = {};
    for (const p of pk) { const j = cols.findIndex(c => c.name === p); pkVals[p] = row[j]; }
    confirmAction({
      title: '删除行', description: `${DB.state.table} · 主键 ${pk.map(p => p + '=' + pkVals[p]).join(', ')}`, danger: true,
      run: async () => {
        const out = await dapi(`/connections/${DB.state.activeId}/table/rows?${new URLSearchParams({ schema: DB.state.schema || '', table: DB.state.table })}`, 'DELETE', { pk: pkVals });
        if (out.ok) { toast('已删除 ' + out.rowsAffected + ' 行'); DBT.state.data = null; refreshView(); }
        else toast(out.error || '删除失败', true);
      }
    });
  },
  'dbt-export': () => {
    const d = DBT.state.data;
    if (!d) { toast('没有可导出的数据', true); return; }
    const cols = (d.columns || []).map(c => c.name);
    const esc = v => { const s = v === null ? '' : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const lines = [cols.map(esc).join(',')].concat((d.rows || []).map(row => row.map(esc).join(',')));
    const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${DB.state.table}-${Date.now()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('CSV 已导出');
  },
  'dbt-add-column': () => {
    formModal(`新增字段 · ${DB.state.table}`, [
      { name: 'name', label: '字段名', required: true },
      { name: 'type', label: '类型', required: true, help: '如 VARCHAR(255)、INT、TEXT、TIMESTAMP' },
      { name: 'nullable', label: '允许为空', type: 'checkbox', default: true },
      { name: 'default', label: '默认值', help: "数字、'字符串'、NULL、CURRENT_TIMESTAMP" },
      { name: 'comment', label: '注释' }
    ], { nullable: true }, async (data) => {
      const out = await dapi(`/connections/${DB.state.activeId}/table/columns?${new URLSearchParams({ schema: DB.state.schema || '', table: DB.state.table })}`, 'POST', {
        name: data.name, type: data.type, nullable: !!data.nullable, default: data.default || '', comment: data.comment || ''
      });
      if (out.ok) { toast('字段已新增'); DBT.state.columns = null; DBT.state.stats = null; refreshView(); }
      else toast(out.error || '新增失败', true);
    }, 620);
  },
  'dbt-drop-column': (el) => {
    const name = el.dataset.name;
    confirmAction({
      title: '删除字段', description: `${DB.state.table}.${name}`, danger: true,
      run: async () => {
        const out = await dapi(`/connections/${DB.state.activeId}/table/columns?${new URLSearchParams({ schema: DB.state.schema || '', table: DB.state.table })}`, 'DELETE', { name });
        if (out.ok) { toast('字段已删除'); DBT.state.columns = null; DBT.state.data = null; DBT.state.stats = null; refreshView(); }
        else toast(out.error || '删除失败', true);
      }
    });
  },
  'dbt-add-index': () => {
    formModal(`新增索引 · ${DB.state.table}`, [
      { name: 'name', label: '索引名', required: true },
      { name: 'columns', label: '字段（逗号分隔）', required: true, help: '如 name 或 name,age' },
      { name: 'unique', label: '唯一索引', type: 'checkbox' }
    ], {}, async (data) => {
      const cols = String(data.columns || '').split(',').map(s => s.trim()).filter(Boolean);
      const out = await dapi(`/connections/${DB.state.activeId}/table/indexes?${new URLSearchParams({ schema: DB.state.schema || '', table: DB.state.table })}`, 'POST', {
        name: data.name, columns: cols, unique: !!data.unique
      });
      if (out.ok) { toast('索引已创建'); DBT.state.indexes = null; refreshView(); }
      else toast(out.error || '创建失败', true);
    }, 620);
  },
  'dbt-drop-index': (el) => {
    const name = el.dataset.name;
    confirmAction({
      title: '删除索引', description: `${DB.state.table}.${name}`, danger: true,
      run: async () => {
        const out = await dapi(`/connections/${DB.state.activeId}/table/indexes?${new URLSearchParams({ schema: DB.state.schema || '', table: DB.state.table })}`, 'DELETE', { name });
        if (out.ok) { toast('索引已删除'); DBT.state.indexes = null; refreshView(); }
        else toast(out.error || '删除失败', true);
      }
    });
  },
};
DBT.clicks = dbtClicks;

/* 输入事件：树搜索 / WHERE 回车 */
document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'dbw-tree-search') {
    DB.state.treeQuery = e.target.value;
    const t = document.getElementById('dbw-tree');
    const active = (DB.state.connections || []).find(x => x.id === DB.state.activeId) || {};
    if (t && currentPage === 'database-tables') t.innerHTML = renderDbtTree(active);
    else if (t) t.innerHTML = renderDbTree(active);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.target && e.target.id === 'dbt-where' && e.key === 'Enter') {
    e.preventDefault();
    dbtClicks['dbt-search']();
  }
});
document.addEventListener('change', (e) => {
  if (!e.target) return;
  if (e.target.id === 'db-pick' && currentPage === 'database-tables') {
    DB.state.activeId = e.target.value;
    DB.state.metaFor = ''; DB.state.sql = ''; DB.state.table = ''; DB.state.schema = '';
    DBT.state.data = null; DBT.state.columns = null; DBT.state.stats = null; DBT.state.ddl = ''; DBT.state.indexes = [];
    refreshView();
  }
  if (e.target.id === 'db-schema-pick' && currentPage === 'database-tables') {
    DB.state.schema = e.target.value; DB.state.table = '';
    DBT.state.data = null; DBT.state.columns = null; DBT.state.stats = null; DBT.state.ddl = ''; DBT.state.indexes = [];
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
});

Object.assign(pages, { 'database-tables': databaseTablesPage });
Object.assign(SUBTITLES, { 'database-tables': '查看表字段、索引、统计与 DDL，像表格一样编辑数据' });
