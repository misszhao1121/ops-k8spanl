'use strict';
/**
 * 测试端口分配：Windows 动态端口范围默认从 49152 开始，
 * 落在该区间的端口会被系统临时出站连接抢占，导致子进程 bind 失败（表现为随机 ECONNREFUSED）。
 * 因此只在 20000~45000 之间挑选，并逐个真实 bind 校验可用后立刻释放。
 */
const net = require('node:net');

const LOW = 20000;
const HIGH = 45000;

function isFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, host);
  });
}

/** 从 start 起寻找 count 个连续可用端口。默认从安全区间内随机起点开始，
 *  以便多个测试文件并发运行时互不抢占。 */
async function freeBlock(count, start) {
  const from = Number.isFinite(start) ? start : LOW + Math.floor(Math.random() * (HIGH - LOW - count - 1));
  for (let base = from; base + count <= HIGH; base += count) {
    let ok = true;
    for (let i = 0; i < count; i++) {
      if (!(await isFree(base + i))) { ok = false; break; }
    }
    if (ok) return base;
  }
  // 连续块找不到时从头环绕再试一轮
  for (let base = LOW; base < from && base + count <= HIGH; base += count) {
    let ok = true;
    for (let i = 0; i < count; i++) {
      if (!(await isFree(base + i))) { ok = false; break; }
    }
    if (ok) return base;
  }
  // 退化为逐个挑选
  const picked = [];
  for (let p = from; p < HIGH && picked.length < count; p++) {
    if (await isFree(p)) picked.push(p);
  }
  if (picked.length < count) throw new Error(`找不到 ${count} 个可用端口`);
  return picked;
}

/** 单个可用端口。 */
async function freePort(start) {
  const r = await freeBlock(1, start);
  return typeof r === 'number' ? r : r[0];
}

module.exports = { isFree, freeBlock, freePort, LOW, HIGH };
