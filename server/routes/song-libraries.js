/**
 * 自定义曲库 HTTP API（线下赛选曲用）。
 */
import express from 'express';
import { randomUUID } from 'node:crypto';
import { respond } from './http.js';
import * as libs from '../song-libraries.js';

function actor(req) { return req.ip || 'operator'; }

// ─────────────────────────────────────────────────────────────
// 后台导出任务：点一次 → 进度 → 完成后下载
//
// 之前是 window.open 直接请求 /export，浏览器只能干等 sharp 把几十张
// 封面逐个转码完，看起来像卡死；A4 分页还会连开多个窗口。这里改成
// 内存任务：POST 建任务立即返回 jobId，前端轮询进度，完成后用下载
// 地址直接取文件；A4 多页打包成一个 ZIP，一次下载。
// ─────────────────────────────────────────────────────────────
const JOBS = new Map();
const JOB_TTL_MS = 10 * 60 * 1000;
const JOB_MAX = 24;

function pruneJobs() {
  const now = Date.now();
  for (const [id, job] of JOBS) {
    if (now - job.updatedAt > JOB_TTL_MS) JOBS.delete(id);
  }
  while (JOBS.size > JOB_MAX) {
    const oldest = [...JOBS.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0];
    if (!oldest) break;
    JOBS.delete(oldest.id);
  }
}

function publicJob(job) {
  return {
    id: job.id,
    state: job.state,
    progress: Math.max(0, Math.min(100, Math.round(job.progress))),
    message: job.message,
    filename: job.filename,
    mime: job.mime,
    pagesDone: job.pagesDone,
    pagesTotal: job.pagesTotal,
    error: job.error || null,
    at: job.updatedAt,
  };
}

function safeFileBase(name) {
  return String(name || 'song-library')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .trim()
    .slice(0, 60) || 'song-library';
}

// 最小 ZIP（store 模式）。PNG 已压缩过，无需再 deflate；
// 这样 A4 多页可以单文件下载，不依赖额外依赖。
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d = new Date()) {
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | (Math.floor(d.getSeconds() / 2) & 31);
  const date = (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date };
}

function buildZip(files) {
  const { time, date } = dosDateTime();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = f.buffer;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);       // UTF-8 文件名
    local.writeUInt16LE(0, 8);            // store
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, end]);
}

async function runExportJob(job, id, opts) {
  const lib = libs.get(id);
  if (!lib) {
    job.state = 'error';
    job.error = '曲库不存在';
    job.message = '曲库不存在';
    job.updatedAt = Date.now();
    return;
  }
  try {
    const base = safeFileBase(opts.title || lib.name);
    const pageCount = opts.layout === 'a4' ? libs.pageCount(id, 'a4') : 1;
    job.pagesTotal = pageCount;
    job.state = 'running';
    job.message = opts.layout === 'a4' ? `准备生成 ${pageCount} 页…` : '准备生成曲库长图…';
    job.updatedAt = Date.now();

    const files = [];
    for (let page = 1; page <= pageCount; page++) {
      if (job.cancelled) return;
      job.message = opts.layout === 'a4'
        ? `正在生成第 ${page} / ${pageCount} 页…`
        : '正在生成曲库长图…';
      const svg = await libs.buildSvg(id, {
        layout: opts.layout,
        page,
        title: opts.title,
        subtitle: opts.subtitle,
        onProgress: ({ phase, done, total }) => {
          const pct = total ? done / total : 0;
          const pageBase = (page - 1) / pageCount;
          const pageWeight = 1 / pageCount;
          // 封面占 82%，最终 PNG 编码占 18%
          const inner = phase === 'render' ? 0.82 : pct * 0.82;
          job.progress = (pageBase + inner * pageWeight) * 100;
          job.message = phase === 'render'
            ? (opts.layout === 'a4' ? `第 ${page} / ${pageCount} 页：正在编码 PNG…` : '正在编码 PNG…')
            : `正在处理曲绘 ${done} / ${total}…`;
          job.updatedAt = Date.now();
        },
      });
      if (!svg) throw new Error('无法生成 SVG');
      const png = await libs.renderPng(svg);
      if (!png) throw new Error('PNG 渲染失败（请确认 sharp 已安装）');
      files.push({ name: pageCount > 1 ? `page-${String(page).padStart(2, '0')}.png` : `${base}.png`, buffer: png });
      job.pagesDone = page;
      job.progress = (page / pageCount) * 100;
      job.updatedAt = Date.now();
      await new Promise((r) => setImmediate(r));
    }

    if (files.length > 1) {
      job.message = '正在打包 ZIP…';
      job.updatedAt = Date.now();
      job.buffer = buildZip(files);
      job.filename = `${base}-A4.zip`;
      job.mime = 'application/zip';
    } else {
      job.buffer = files[0].buffer;
      job.filename = files[0].name;
      job.mime = 'image/png';
    }
    job.progress = 100;
    job.state = 'done';
    job.message = `生成完成（${(job.buffer.length / 1024 / 1024).toFixed(1)} MB），正在下载…`;
    job.updatedAt = Date.now();
  } catch (e) {
    job.state = 'error';
    job.error = e.message || String(e);
    job.message = `生成失败：${job.error}`;
    job.updatedAt = Date.now();
  }
}

export default function songLibraryRoutes() {
  const r = express.Router();

  /** 创建导出任务（立即返回，后台生成） */
  r.post('/song-libraries/:id/export/jobs', (req, res) => {
    const id = req.params.id;
    if (!libs.get(id)) {
      return res.status(404).json({ ok: false, nack: { code: 'not_found', msg: '没有这个曲库' } });
    }
    pruneJobs();
    const body = req.body || {};
    const opts = {
      layout: body.layout === 'a4' ? 'a4' : 'long',
      title: String(body.title || '').slice(0, 80),
      subtitle: String(body.subtitle || '').slice(0, 160),
    };
    const job = {
      id: randomUUID(),
      libId: id,
      state: 'queued',
      progress: 0,
      message: '已加入生成队列…',
      filename: '',
      mime: '',
      pagesDone: 0,
      pagesTotal: opts.layout === 'a4' ? libs.pageCount(id, 'a4') : 1,
      buffer: null,
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    JOBS.set(job.id, job);
    // 不 await：任务在后台跑，HTTP 立即返回 jobId
    runExportJob(job, id, opts).catch((e) => {
      job.state = 'error';
      job.error = e.message || String(e);
      job.updatedAt = Date.now();
    });
    res.json({ ok: true, job: publicJob(job) });
  });

  /** 查询任务进度 */
  r.get('/song-libraries/export/jobs/:jobId', (req, res) => {
    const job = JOBS.get(req.params.jobId);
    if (!job) return res.status(404).json({ ok: false, nack: { code: 'not_found', msg: '任务不存在或已过期' } });
    res.json({ ok: true, job: publicJob(job) });
  });

  /** 下载已完成的任务 */
  r.get('/song-libraries/export/jobs/:jobId/download', (req, res) => {
    const job = JOBS.get(req.params.jobId);
    if (!job) return res.status(404).json({ ok: false, nack: { code: 'not_found', msg: '任务不存在或已过期' } });
    if (job.state !== 'done' || !job.buffer) {
      return res.status(409).json({ ok: false, nack: { code: 'not_ready', msg: '文件还没有生成完成' } });
    }
    const ascii = safeFileBase(job.filename).replace(/[^\x20-\x7e]/g, '_');
    res.setHeader('Content-Type', job.mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(job.filename)}`);
    res.setHeader('Content-Length', String(job.buffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.end(job.buffer);
  });

  r.get('/song-libraries', (req, res) => respond(res, { ok: true, items: libs.list() }));
  r.post('/song-libraries', (req, res) => respond(res, libs.create(req.body?.name, actor(req))));
  r.patch('/song-libraries/:id', (req, res) => respond(res, libs.rename(req.params.id, req.body || {})));
  r.delete('/song-libraries/:id', (req, res) => respond(res, libs.remove(req.params.id)));

  r.get('/song-libraries/:id/items', (req, res) => respond(res, libs.items(req.params.id)));
  r.post('/song-libraries/:id/songs', (req, res) => respond(res, libs.addSongs(req.params.id, req.body || {}, actor(req))));
  r.post('/song-libraries/:id/remove', (req, res) => respond(res, libs.removeSong(req.params.id, req.body || {})));
  r.post('/song-libraries/:id/random', (req, res) => respond(res, libs.randomize(req.params.id, req.body || {}, actor(req))));

  /** 导出：?layout=long|a4&page=1&title=...&subtitle=...&format=png|svg */
  r.get('/song-libraries/:id/export', async (req, res, next) => {
    try {
      const { id } = req.params;
      const layout = req.query.layout === 'a4' ? 'a4' : 'long';
      const page = Math.max(1, Number(req.query.page) || 1);
      const title = String(req.query.title || '');
      const subtitle = String(req.query.subtitle || '');
      const svg = await libs.buildSvg(id, { layout, page, title, subtitle });
      if (!svg) return res.status(404).json({ ok: false, nack: { code: 'not_found', msg: '没有这个曲库' } });

      if (req.query.format === 'svg') {
        res.type('image/svg+xml');
        return res.send(svg);
      }
      const png = await libs.renderPng(svg);
      if (!png) {
        res.type('image/svg+xml');
        return res.send(svg);
      }
      res.type('image/png');
      return res.send(png);
    } catch (e) { return next(e); }
  });

  return r;
}
