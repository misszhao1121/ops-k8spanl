'use strict';
/**
 * 前端表单逻辑回归测试：主机编辑表单的采集配置收集（曾因作用域错误报 "val is not defined"）。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', 'public');

/** 构造一个最小的 DOM 桩，模拟 modal-root 里的表单 */
function makeDom(fieldNames) {
  const inputs = {};
  const mk = (name) => ({
    name, value: '', type: 'text', checked: false, dataset: {}, style: {}, files: null,
    addEventListener() {}, removeEventListener() {}, focus() {}, setAttribute() {},
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    querySelector: () => null, querySelectorAll: () => [], closest: () => null,
    appendChild() {}, remove() {}
  });
  for (const n of fieldNames) inputs[n] = mk(n);
  const root = {
    innerHTML: '',
    querySelector(sel) {
      const m = /\[name="([^"]+)"\]/.exec(sel);
      if (!m) return null;
      if (!inputs[m[1]]) inputs[m[1]] = mk(m[1]);
      return inputs[m[1]];
    },
    querySelectorAll(sel) {
      const m = /\[name="([^"]+)"\]/.exec(sel);
      return m && m[1] ? [inputs[m[1]] || mk(m[1])] : [];
    },
    addEventListener() {}, removeEventListener() {},
    get firstElementChild() { return null; }
  };
  return { root, inputs };
}

function loadCollectorUI(dom) {
  const sandbox = {
    console, JSON, Object, Array, String, Number, Math, Date, Promise, RegExp, Error, Intl, Uint8Array, Buffer,
    URL, URLSearchParams, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    FormData: function () { this.get = () => ''; },
    document: {
      getElementById: (id) => (id === 'modal-root' ? dom.root : null),
      querySelector: () => null, querySelectorAll: () => [], createElement: () => ({}),
      addEventListener() {}, body: { appendChild() {} }
    }
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`
    const h = (s) => String(s ?? '');
    const I = (n) => n;
    const chip = (t) => t;
    const toast = () => {};
    const modal = () => {};
    const closeModal = () => {};
    const refreshView = () => {};
    const api = async () => ({});
    const pages = {};
    const SUBTITLES = {};
    const fmt = (x) => String(x);
    const fmtFull = (x) => String(x);
    const ago = (x) => String(x);
    const phaseTag = (x) => x;
    const tableHTML = () => '';
  `, sandbox);
  vm.runInContext(fs.readFileSync(path.join(PUBLIC, 'collector-ui.js'), 'utf8'), sandbox, { filename: 'collector-ui.js' });
  return sandbox;
}

const FIELDS = ['collectMode', 'collectEnabled', 'sshHost', 'sshPort', 'sshUser', 'sshPassword', 'sshKeyId', 'sshKeyUpload', 'sshKeyPaste', 'sshKeyPath', 'sshCommand',
  'grafanaSourceId', 'grafanaDatasource', 'grafanaExpr', 'grafanaHostLabel', 'zabbixSourceId', 'zabbixHostid'];

test('主机表单：采集配置收集不应抛出 ReferenceError', async () => {
  const dom = makeDom(FIELDS);
  const sb = loadCollectorUI(dom);
  const cf = vm.runInContext('COL.fields({name:"t",ip:"1.2.3.4"})', sb);
  assert.ok(cf && typeof cf.collect === 'function', '应提供 collect 方法');
  // 先挂载（回填初值），再模拟用户填写
  cf.mount(dom.root, { name: 't', ip: '1.2.3.4' });
  dom.inputs.collectMode.value = 'ssh';
  dom.inputs.collectEnabled.checked = true;
  dom.inputs.sshPort.value = '2222';
  dom.inputs.sshUser.value = 'ops';
  dom.inputs.sshHost.value = '10.0.0.5';
  const out = await cf.collect(dom.root);       // 这里曾抛 "val is not defined"
  assert.ok(out, '应返回采集配置');
  assert.equal(out.mode, 'ssh');
  assert.equal(out.enabled, true);
  assert.equal(out.ssh.port, 2222);
  assert.equal(out.ssh.user, 'ops');
  assert.equal(out.ssh.host, '10.0.0.5');
});

test('主机表单：未调用 mount 也能收集（不抛错）', async () => {
  const dom = makeDom(FIELDS);
  const sb = loadCollectorUI(dom);
  dom.inputs.collectMode.value = 'agent';
  const cf = vm.runInContext('COL.fields({})', sb);
  const out = await cf.collect(dom.root);
  assert.equal(out.mode, 'agent');
});

test('主机表单：Grafana 与 Zabbix 模式收集正确', async () => {
  const dom = makeDom(FIELDS);
  const sb = loadCollectorUI(dom);
  const cf = vm.runInContext('COL.fields({})', sb);
  dom.inputs.collectMode.value = 'grafana';
  dom.inputs.grafanaSourceId.value = 'src-1';
  dom.inputs.grafanaDatasource.value = 'prom-uid';
  dom.inputs.grafanaExpr.value = 'up{job="x"}';
  dom.inputs.grafanaHostLabel.value = 'instance';
  let out = await cf.collect(dom.root);
  assert.equal(out.mode, 'grafana');
  assert.equal(out.grafana.sourceId, 'src-1');
  assert.equal(out.grafana.expr, 'up{job="x"}');

  dom.inputs.collectMode.value = 'zabbix';
  dom.inputs.zabbixSourceId.value = 'z-1';
  dom.inputs.zabbixHostid.value = '101';
  out = await cf.collect(dom.root);
  assert.equal(out.mode, 'zabbix');
  assert.equal(out.zabbix.hostid, '101');
  assert.equal(out.grafana, undefined, '切换模式后不应带 grafana 配置');
});

test('主机表单：字段定义包含全部采集方式所需项', () => {
  const dom = makeDom(FIELDS);
  const sb = loadCollectorUI(dom);
  const names = vm.runInContext('COL.fields({}).fields.map(f=>f.name)', sb);
  for (const n of ['collectMode', 'collectEnabled', 'sshHost', 'sshPort', 'sshUser', 'sshKeyId', 'sshKeyUpload', 'sshKeyPaste',
    'grafanaSourceId', 'grafanaDatasource', 'grafanaExpr', 'zabbixSourceId', 'zabbixHostid']) {
    assert.ok(names.includes(n), `缺少字段：${n}`);
  }
});
