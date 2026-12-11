'use strict';
/**
 * tar.js — 极简 tar 读写（零依赖，支持 GNU/USTAR 格式与 gzip）
 * 用途：docker save 的 docker-archive 打包与解包。
 */
const zlib = require('node:zlib');
const fs = require('node:fs');

const BLOCK = 512;

/** 写 tar：entries = [{ name, content(Buffer|string), mode, mtime, type }] */
function createTar(entries) {
  const chunks = [];
  for (const e of entries) {
    const name = String(e.name).replace(/\\/g, '/');
    const data = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content ?? '', 'utf8');
    const header = Buffer.alloc(BLOCK);
    // name（100 字节，必要时用 prefix 拆分，这里限制 100 字节内）
    const nameBuf = Buffer.from(name.slice(0, 100), 'utf8');
    nameBuf.copy(header, 0);
    header.write((e.mode ?? 0o644).toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');   // mode
    header.write((e.uid ?? 0).toString(8).padStart(7, '0') + '\0', 108, 8, 'ascii');        // uid
    header.write((e.gid ?? 0).toString(8).padStart(7, '0') + '\0', 116, 8, 'ascii');        // gid
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');       // size
    header.write(Math.floor((e.mtime ?? 0) / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii'); // mtime
    header.write('        ', 148, 8, 'ascii');        // checksum 占位
    header.write(e.type === 'dir' ? '5' : '0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    // checksum
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    chunks.push(header, data);
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(BLOCK * 2));   // 结束标记
  return Buffer.concat(chunks);
}

/** 解析 tar：返回 [{ name, content, type, mode, mtime, size }] */
function readTar(buf) {
  const entries = [];
  let off = 0;
  while (off + BLOCK <= buf.length) {
    const header = buf.subarray(off, off + BLOCK);
    if (header.every((b) => b === 0)) break;   // 空块 = 结束
    let name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const sizeStr = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeStr, 8) || 0;
    const type = header.subarray(156, 157).toString('ascii') || '0';
    const modeStr = header.subarray(100, 108).toString('ascii').replace(/\0.*$/, '').trim();
    const mtimeStr = header.subarray(136, 148).toString('ascii').replace(/\0.*$/, '').trim();
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    if (prefix) name = prefix + '/' + name;
    off += BLOCK;
    const content = buf.subarray(off, off + size);
    off += size + ((BLOCK - (size % BLOCK)) % BLOCK);
    entries.push({
      name, content: Buffer.from(content), type, size,
      mode: parseInt(modeStr, 8) || 0,
      mtime: (parseInt(mtimeStr, 8) || 0) * 1000
    });
  }
  return entries;
}

/** gzip 压缩（tar.gz） */
function gzip(buf) {
  return zlib.gzipSync(buf, { level: zlib.constants.Z_BEST_SPEED });
}

/** gzip 解压 */
function gunzip(buf) {
  return zlib.gunzipSync(buf);
}

/** 判断是否是 gzip */
function isGzip(buf) {
  return buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

/**
 * 解析 docker save 归档（docker-archive 格式）：
 *   manifest.json -> [{ Config, RepoTags, Layers }]
 *   <digest>.json  -> image config
 *   <layer>/layer.tar 或 <digest>/layer.tar（gzip 或未压缩）
 */
function parseDockerArchive(buf) {
  let tarBuf = buf;
  if (isGzip(buf)) tarBuf = gunzip(buf);
  const entries = readTar(tarBuf);
  const files = new Map();
  for (const e of entries) files.set(e.name.replace(/^\.\//, ''), e);
  // docker save 可能每层一个目录
  const manifestFile = files.get('manifest.json');
  if (!manifestFile) throw new Error('不是有效的 docker-archive：缺少 manifest.json');
  let manifest;
  try { manifest = JSON.parse(manifestFile.content.toString('utf8')); } catch { throw new Error('manifest.json 解析失败'); }
  if (!Array.isArray(manifest) || !manifest.length) throw new Error('manifest.json 为空');

  const images = [];
  for (const m of manifest) {
    const configEntry = files.get(m.Config);
    if (!configEntry) throw new Error(`缺少镜像配置：${m.Config}`);
    let config;
    try { config = JSON.parse(configEntry.content.toString('utf8')); } catch { throw new Error(`镜像配置解析失败：${m.Config}`); }
    const layers = (m.Layers || []).map((layerPath) => {
      const e = files.get(layerPath);
      if (!e) throw new Error(`缺少层文件：${layerPath}`);
      let content = e.content;
      if (isGzip(content)) content = gunzip(content);
      return { path: layerPath, content };
    });
    images.push({ config, configPath: m.Config, repoTags: m.RepoTags || [], layers });
  }
  return { images, files };
}

/** 生成 docker-archive（docker load 可直接导入） */
function buildDockerArchive({ repoTags, config, layers }) {
  const entries = [];
  const now = Math.floor(Date.now() / 1000);
  // layer.tar 目录（docker save 新格式：每层一个目录含 layer.tar + json + VERSION）
  const layerPaths = [];
  layers.forEach((layer, i) => {
    // 目录名用 diff_id（未压缩层哈希），与 docker save 保持一致
    const seed = layer.diffId || layer.digest || ('layer' + i);
    const dir = String(seed).replace(':', '-');
    entries.push({ name: `${dir}/layer.tar`, content: layer.content, mode: 0o644, mtime: now * 1000 });
    entries.push({ name: `${dir}/json`, content: JSON.stringify(layer.diffId || layer.digest || ''), mode: 0o644, mtime: now * 1000 });
    entries.push({ name: `${dir}/VERSION`, content: '1.0', mode: 0o644, mtime: now * 1000 });
    layerPaths.push(`${dir}/layer.tar`);
  });
  // 配置文件名：优先用 rootfs.diff_ids[0]，否则用第一层的 digest，都没有则用时间戳
  const diffIds = (config && config.rootfs && Array.isArray(config.rootfs.diff_ids)) ? config.rootfs.diff_ids : [];
  const nameSeed = diffIds[0] || (layers[0] && layers[0].digest) || `sha256-${now}`;
  const configName = `${String(nameSeed).replace(':', '-')}.json`;
  entries.push({ name: configName, content: JSON.stringify(config), mode: 0o644, mtime: now * 1000 });
  entries.push({
    name: 'manifest.json',
    content: JSON.stringify([{ Config: configName, RepoTags: repoTags, Layers: layerPaths }]),
    mode: 0o644, mtime: now * 1000
  });
  return createTar(entries);
}

module.exports = { createTar, readTar, gzip, gunzip, isGzip, parseDockerArchive, buildDockerArchive };
