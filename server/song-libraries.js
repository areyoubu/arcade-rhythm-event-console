/**
 * 自定义曲库（线下赛选曲用）。
 *
 * 与「媒体库/实体库」无关：这里是**曲目集合**，可以命名、加歌、按定数范围随机，
 * 并导出成长图 / A4 横版分页 PNG（含曲库名与赛事信息）。
 *
 * 数据：data/song-libraries.json（不随发布同步）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT } from './config.js';
import * as music from './music.js';
import * as log from './logger.js';

function filePath() {
  return process.env.LP_LIBRARIES_FILE
    ? path.resolve(process.env.LP_LIBRARIES_FILE)
    : path.join(ROOT, 'data', 'song-libraries.json');
}

export const MAX_ITEMS = 500;

let st = { libraries: [], revision: 0 };

function ok(extra = {}) { return { ok: true, ...extra }; }
function nack(code, msg) { return { ok: false, nack: { code, msg } }; }

function load() {
  const file = filePath();
  st = { libraries: [], revision: 0 };
  try {
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(raw?.libraries)) {
      st = { libraries: raw.libraries, revision: Number(raw.revision) || 0 };
    }
  } catch {
    /* 坏文件不阻塞启动 */
  }
}

function save() {
  const file = filePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(st, null, 2), 'utf8');
}

export function list() {
  return st.libraries.map((l) => ({
    id: l.id, name: l.name, note: l.note || '', source: l.source || 'jp',
    count: l.items.length, createdAt: l.createdAt, updatedAt: l.updatedAt,
  }));
}

export function get(id) {
  return st.libraries.find((l) => l.id === id) || null;
}

export function create(name, actor = 'operator') {
  const n = String(name || '').trim();
  if (!n) return nack('bad_name', '曲库名称不能为空');
  const lib = {
    id: `lib-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: n.slice(0, 40), note: '', source: 'jp', items: [],
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  st.libraries.push(lib);
  log.audit('library', 'create', { id: lib.id, name: lib.name, actor });
  save();
  return ok({ library: lib });
}

export function rename(id, patch) {
  const lib = get(id);
  if (!lib) return nack('not_found', '没有这个曲库');
  if (patch.name !== undefined) {
    const n = String(patch.name).trim();
    if (!n) return nack('bad_name', '名称不能为空');
    lib.name = n.slice(0, 40);
  }
  if (patch.note !== undefined) lib.note = String(patch.note).slice(0, 200);
  if (patch.source !== undefined) lib.source = patch.source === 'cn' ? 'cn' : 'jp';
  lib.updatedAt = Date.now();
  save();
  return ok({ library: lib });
}

export function remove(id) {
  const i = st.libraries.findIndex((l) => l.id === id);
  if (i < 0) return nack('not_found', '没有这个曲库');
  st.libraries.splice(i, 1);
  save();
  return ok();
}

/** 曲目视图（含定数），用于前端展示 */
function songView(musicId, difficulty) {
  const d = music.describe(Number(musicId), difficulty);
  if (!d) return null;
  return {
    musicId: d.musicId, title: d.title, artist: d.artist, cover: d.cover,
    difficulty: d.difficulty, difficultyName: d.difficultyName,
    difficultyColor: d.difficultyColor, level: d.level, levelText: d.levelText,
    genre: d.genre, genreLabel: d.genreLabel, cn: d.cn,
  };
}

/**
 * 只读抽取指定自定义曲库内的候选谱面（供线下赛选手选曲 /mpick 等使用）。
 * 严格限定在 lib.items 内，绝不越界查询全局主曲库。
 */
export function draw(id, { min = null, max = null, count = MAX_ITEMS, difficulty = null, shuffle = false } = {}) {
  const res = resolvePool(id, { minLevel: min, maxLevel: max, difficulty: difficulty || '' });
  if (!res.ok) return null;
  let list = res.pool.map((p) => {
    const m = music.difficultyMeta(p.difficulty) || {};
    return {
      musicId: p.song.id,
      title: p.song.name,
      artist: p.song.artist,
      cover: p.song.cover || '',
      difficulty: p.difficulty,
      difficultyName: m.name || p.difficulty.toUpperCase(),
      difficultyColor: m.color || '#8e44e8',
      level: p.level,
      levelText: p.levelText || music.fmtLevel(p.level),
      genre: p.song.genre,
      genreLabel: p.song.genreLabel || p.song.genre,
      cn: p.song.cn,
    };
  });
  if (shuffle) {
    for (let i = list.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [list[i], list[j]] = [list[j], list[i]];
    }
  } else {
    list = sortItems(list);
  }
  const lim = Math.max(1, Math.min(MAX_ITEMS, Number(count) || MAX_ITEMS));
  return list.slice(0, Math.min(lim, list.length));
}

/**
 * 按筛选条件解析指定自定义曲库的候选谱面池（供随机大屏 / 比赛随机共用）。
 * 返回的每条候选与 music.random() 同构：{ song, difficulty, level, levelText }。
 */
export function resolvePool(id, filters = {}) {
  const lib = get(id);
  if (!lib) return nack('not_found', '指定的自定义曲库不存在');
  if (!lib.items?.length) return nack('empty_library', `自定义曲库「${lib.name}」里还没有曲目`);

  const exclude = new Set([
    ...(filters.excludeIds || []),
    ...(filters.bannedIds || []),
  ].map(Number));
  const genre = String(filters.genre || '').trim();
  const filterDiffs = music.parseDifficulties(filters);
  const onlyWe = filterDiffs.length === 1 && filterDiffs[0] === 'we';
  const min = filters.minLevel === null || filters.minLevel === undefined || filters.minLevel === ''
    ? null : Number(filters.minLevel);
  const max = filters.maxLevel === null || filters.maxLevel === undefined || filters.maxLevel === ''
    ? null : Number(filters.maxLevel);
  const hasMin = Number.isFinite(min);
  const hasMax = Number.isFinite(max);
  const cnOnly = !!filters.cnOnly;
  const includeWe = !!filters.includeWe;

  const useSource = lib.source === 'cn' ? 'cn' : 'jp';
  const prevSource = music.meta()?.levelSource || 'jp';
  const pool = [];
  try {
    if (useSource !== prevSource) music.setLevelSource(useSource, 'system');
    for (const item of lib.items) {
      const musicId = Number(item.musicId);
      const difficulty = String(item.difficulty || 'master');
      if (exclude.has(musicId)) continue;
      if (filterDiffs.length > 0 && !filterDiffs.includes(difficulty)) continue;
      if (difficulty === 'we' && onlyWe && !includeWe) continue;

      const song = music.getView(musicId);
      if (!song) continue;
      if (cnOnly && !song.cn) continue;
      if (genre && song.genre !== genre) continue;

      let level = null;
      let levelText = '';
      if (difficulty === 'we') {
        if (!song.we) continue;
        level = song.we.star;
        levelText = song.weText || `${song.we.kanji}★${song.we.star}`;
      } else {
        const lv = song.difficulties?.[difficulty];
        level = Number.isFinite(lv) ? lv : (Number.isFinite(Number(item.level)) ? Number(item.level) : null);
        if (level === null) continue;
        levelText = music.fmtLevel(level);
      }

      if (hasMin && level < min) continue;
      if (hasMax && level > max) continue;
      pool.push({ song, difficulty, level, levelText });
    }
  } finally {
    if (useSource !== prevSource) music.setLevelSource(prevSource, 'system');
  }

  return ok({
    library: { id: lib.id, name: lib.name, source: useSource, count: lib.items.length },
    pool,
  });
}

/** 从指定自定义曲库中按筛选条件随机抽 1 首 */
export function pickRandom(id, filters = {}) {
  const r = resolvePool(id, filters);
  if (!r.ok) return r;
  if (!r.pool.length) {
    return nack('empty_pool', `自定义曲库「${r.library.name}」在当前筛选条件下没有可选曲目`);
  }
  const pick = r.pool[crypto.randomInt(r.pool.length)];
  return ok({ library: r.library, pick, poolSize: r.pool.length });
}

export function items(id) {
  const lib = get(id);
  if (!lib) return nack('not_found', '没有这个曲库');
  return ok({ items: lib.items.map((x) => ({ ...x, ...(songView(x.musicId, x.difficulty) || {}) })) });
}

export function addSongs(id, { songs, items, source = 'jp' } = {}, actor = 'operator') {
  const lib = get(id);
  if (!lib) return nack('not_found', '没有这个曲库');
  const inputList = Array.isArray(songs) ? songs : (Array.isArray(items) ? items : []);
  const seen = new Set(lib.items.map((x) => `${x.musicId}:${x.difficulty}`));
  let added = 0;
  for (const s of inputList) {
    const musicId = Number(s?.musicId);
    const diff = String(s?.difficulty || 'master');
    if (!Number.isFinite(musicId)) continue;
    const key = `${musicId}:${diff}`;
    if (seen.has(key)) continue;
    const v = songView(musicId, diff);
    if (!v) continue;
    lib.items.push({
      musicId, difficulty: diff, title: v.title, level: v.level,
      levelText: v.levelText, difficultyName: v.difficultyName,
      difficultyColor: v.difficultyColor, cover: v.cover, source,
    });
    seen.add(key);
    added++;
    if (lib.items.length >= MAX_ITEMS) break;
  }
  lib.updatedAt = Date.now();
  save();
  log.audit('library', 'add', { id, added, actor });
  return ok({ added, count: lib.items.length });
}

export function removeSong(id, { musicId, difficulty } = {}) {
  const lib = get(id);
  if (!lib) return nack('not_found', '没有这个曲库');
  const before = lib.items.length;
  lib.items = lib.items.filter((x) => !(x.musicId === Number(musicId) && x.difficulty === String(difficulty)));
  lib.updatedAt = Date.now();
  save();
  return ok({ removed: before - lib.items.length, count: lib.items.length });
}

/**
 * 按定数范围与难度组合随机抽 count 首（支持单选或多选难度）。
 * @param {'jp'|'cn'} source 国服 / 日服定数
 * @param {string|string[]} [difficulties] 多选难度（全空 = 全部 5 个常规难度；都不传时兼容默认 master）
 * @param {boolean} [cnOnly] 仅限国服已配信曲目
 */
export function randomize(id, { min, max, count = 10, source, difficulty, difficulties, cnOnly = false } = {}, actor = 'operator') {
  const lib = get(id);
  if (!lib) return nack('not_found', '没有这个曲库');
  const lo = Number(min);
  const hi = Number(max);
  const n = Math.max(1, Math.min(MAX_ITEMS, Math.round(Number(count) || 10)));
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) return nack('bad_range', '定数范围不正确');

  const onlyCn = !!cnOnly;
  const hasExplicitDiff = difficulty !== undefined || difficulties !== undefined;
  const parsedDiffs = music.parseDifficulties({ difficulty, difficulties }).filter((k) => k !== 'we');
  const targetDiffs = parsedDiffs.length
    ? parsedDiffs
    : (hasExplicitDiff ? [...music.DIFFICULTY_ORDER] : ['master']);

  /*
   * 曲池取当前曲库的「日服 / 国服」定数视图（/music 页顶部的定数来源），
   * 由 search 按定数范围、多难度与国服限制过滤；分页拉全候选池避免超过 200 首时只抽前段。
   */
  const useSource = source === 'cn' || source === 'jp' ? source : (lib.source || 'jp');
  const prevSource = music.meta()?.levelSource || 'jp';
  const matched = [];
  let added = 0;
  try {
    if (useSource !== prevSource) music.setLevelSource(useSource, actor);
    for (let offset = 0; offset < 2000; offset += 200) {
      const page = music.search({ minLevel: lo, maxLevel: hi, difficulties: targetDiffs, cnOnly: onlyCn, limit: 200, offset });
      const items = page?.items || [];
      matched.push(...items);
      if (items.length < 200 || matched.length >= (page?.total || 0)) break;
    }

    const pool = [];
    for (const s of matched) {
      if (onlyCn && s.cn !== true) continue;
      for (const diff of targetDiffs) {
        const lv = s.difficulties?.[diff];
        if (lv !== undefined && lv >= lo && lv <= hi) {
          pool.push({ musicId: s.id, difficulty: diff });
        }
      }
    }
    if (!pool.length) {
      return nack('empty_range', onlyCn ? '这个定数与难度范围里没有国服曲目' : '这个定数与难度范围里没有曲目');
    }

    // Fisher-Yates
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const picked = pool.slice(0, Math.min(n, pool.length));
    const r = addSongs(id, { songs: picked, source: useSource }, actor);
    added = r.added || 0;
    return ok({ added, count: get(id)?.items.length || 0, poolSize: pool.length, cnOnly: onlyCn, difficulties: targetDiffs });
  } finally {
    if (useSource !== prevSource) music.setLevelSource(prevSource, actor);
  }
}

// ── 导出图片（SVG → PNG，sharp 可选） ────────────────────────
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function sortItems(list) {
  return [...list].sort((a, b) => (Number(b.level || 0) - Number(a.level || 0)) || String(a.title || '').localeCompare(String(b.title || ''), 'zh'));
}

function contrastInk(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return '#ffffff';
  const n = parseInt(m[1], 16);
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.62 ? '#0b1b2a' : '#ffffff';
}

const coverCache = new Map();
async function coverDataUri(coverUrl, sharpFn) {
  const raw = String(coverUrl || '').trim();
  if (!raw || !sharpFn) return '';
  if (coverCache.has(raw)) return coverCache.get(raw);

  let filePath = '';
  if (raw.startsWith('/covers/')) {
    const rel = path.basename(raw.split('?')[0]);
    filePath = path.join(ROOT, 'data', 'covers', rel);
  } else if (raw.startsWith('/media/')) {
    const rel = path.basename(raw.split('?')[0]);
    filePath = path.join(ROOT, 'media', rel);
  }
  if (!filePath || !fs.existsSync(filePath)) {
    coverCache.set(raw, '');
    return '';
  }
  try {
    const buf = await fs.promises.readFile(filePath);
    const png = await sharpFn(buf).resize(112, 112, { fit: 'cover' }).png().toBuffer();
    const uri = `data:image/png;base64,${png.toString('base64')}`;
    if (coverCache.size > 600) coverCache.clear();
    coverCache.set(raw, uri);
    return uri;
  } catch {
    coverCache.set(raw, '');
    return '';
  }
}

/**
 * 生成曲库导出的高颜值转播风 SVG（长图或 A4 横版某一页）。
 * @param {{layout:'long'|'a4', page?:number, title?:string, subtitle?:string}} opt
 */
export async function buildSvg(
  id,
  { layout = 'long', page = 1, title = '', subtitle = '', onProgress = null } = {},
) {
  const lib = get(id);
  if (!lib) return null;

  let sharpFn = null;
  try { sharpFn = (await import('sharp')).default; } catch { sharpFn = null; }

  const enriched = lib.items.map((x) => {
    const v = songView(x.musicId, x.difficulty);
    return {
      ...x,
      ...(v || {}),
      difficultyColor: v?.difficultyColor || x.difficultyColor || '#8e44e8',
      difficultyName: v?.difficultyName || x.difficultyName || String(x.difficulty || 'MASTER').toUpperCase(),
      levelText: v?.levelText || x.levelText || (x.level != null ? String(x.level) : '—'),
    };
  });
  const items = sortItems(enriched);
  const pageTitle = title || lib.name;
  const sub = subtitle || lib.note || '';
  const sourceLabel = lib.source === 'cn' ? '国服定数' : '日服定数';

  const w = 2400;
  const padX = 72;
  const cols = 4;
  const gapX = 22;
  const gapY = layout === 'a4' ? 20 : 18;
  const cardW = (w - padX * 2 - gapX * (cols - 1)) / cols; // 547.5px
  const cardH = layout === 'a4' ? 196 : 152;
  const headerH = 264;
  const footerH = 82;
  const perPage = layout === 'a4' ? 24 : Math.max(1, items.length);
  const pages = Math.max(1, Math.ceil(items.length / perPage));
  const p = Math.max(1, Math.min(pages, Math.round(page)));
  const startIdx = layout === 'a4' ? (p - 1) * perPage : 0;
  const slice = layout === 'a4' ? items.slice(startIdx, startIdx + perPage) : items;

  const rows = Math.max(1, Math.ceil(slice.length / cols));
  const contentH = headerH + rows * cardH + Math.max(0, rows - 1) * gapY + footerH;
  // A4 横版严格按 2400 × 1697 (√2 : 1) 输出
  const h = layout === 'a4' ? Math.max(1697, contentH) : Math.max(680, contentH);

  // 并行加载本页封面
  /*
   * 封面解码给足进度反馈：sharp 转码是异步的，这里限并发（6 路）并在每个
   * 封面完成后回调 onProgress，前端才能显示真实进度而不是干等。
   * 顺手让出事件循环，避免一次性 CPU/IO 峰值把其它请求（尤其 OBS 状态轮询）拖延。
   */
  const progress = typeof onProgress === 'function' ? onProgress : null;
  const covers = new Array(slice.length);
  let coverDone = 0;
  let cursor = 0;
  async function coverWorker() {
    for (;;) {
      const i = cursor++;
      if (i >= slice.length) return;
      covers[i] = await coverDataUri(slice[i].cover, sharpFn);
      coverDone++;
      if (progress) progress({ phase: 'covers', done: coverDone, total: slice.length });
      await new Promise((r) => setImmediate(r));
    }
  }
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(6, slice.length)) }, () => coverWorker()),
  );
  if (progress) progress({ phase: 'render', done: slice.length, total: slice.length });

  const levels = items.map((x) => Number(x.level)).filter((n) => Number.isFinite(n) && n > 0);
  const rangeText = levels.length
    ? (Math.min(...levels) === Math.max(...levels)
      ? `Lv.${Math.min(...levels).toFixed(1)}`
      : `Lv.${Math.min(...levels).toFixed(1)} – ${Math.max(...levels).toFixed(1)}`)
    : '';

  const font = "Microsoft YaHei, Noto Sans SC, PingFang SC, sans-serif";
  const mono = "Cascadia Code, Consolas, ui-monospace, monospace";

  // 极淡背景斜纹与轨道装饰（呼应待机画面/赛程大屏的冰蓝转播风格）
  const diagLines = Array.from({ length: 24 }, (_, i) => {
    const x = -400 + i * 160;
    return `<line x1="${x}" y1="0" x2="${x + 900}" y2="${h}" stroke="#2f9bd6" stroke-opacity="0.06" stroke-width="1.5"/>`;
  }).join('');

  const defs = `
    <defs>
      <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#f6fbff"/>
        <stop offset="55%" stop-color="#edf6fc"/>
        <stop offset="100%" stop-color="#e3f1fa"/>
      </linearGradient>
      <linearGradient id="headGrad" x1="0" y1="0" x2="1" y2="0.4">
        <stop offset="0%" stop-color="#ffffff" stop-opacity="0.96"/>
        <stop offset="100%" stop-color="#f3f9fe" stop-opacity="0.88"/>
      </linearGradient>
      <linearGradient id="cardGrad" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#ffffff" stop-opacity="0.96"/>
        <stop offset="100%" stop-color="#f5faff" stop-opacity="0.90"/>
      </linearGradient>
      <filter id="cardShadow" x="-4%" y="-8%" width="108%" height="124%">
        <feDropShadow dx="0" dy="8" stdDeviation="12" flood-color="#123450" flood-opacity="0.09"/>
      </filter>
    </defs>
  `;

  const bgDecor = `
    <rect width="${w}" height="${h}" fill="url(#bgGrad)"/>
    ${diagLines}
    <circle cx="${w - 180}" cy="120" r="360" fill="none" stroke="#2f9bd6" stroke-opacity="0.14" stroke-width="1.5" stroke-dasharray="10 10"/>
    <circle cx="${w - 180}" cy="120" r="460" fill="none" stroke="#123450" stroke-opacity="0.07" stroke-width="1.5"/>
    <rect x="28" y="28" width="${w - 56}" height="${h - 56}" rx="12" fill="none" stroke="#123450" stroke-opacity="0.09" stroke-width="1.5"/>
  `;

  // 顶部转播级 Header 卡片
  const headY = 56;
  const headH = 168;
  const badgeW = 210;
  const header = `
    <g filter="url(#cardShadow)">
      <rect x="${padX}" y="${headY}" width="${w - padX * 2}" height="${headH}" rx="12" fill="url(#headGrad)" stroke="#123450" stroke-opacity="0.14" stroke-width="1.5"/>
      <rect x="${padX}" y="${headY}" width="9" height="${headH}" rx="4" fill="#d9a441"/>
    </g>
    <text x="${padX + 42}" y="${headY + 44}" font-family="${mono}" font-size="18" font-weight="800" letter-spacing="4" fill="#8a6420">CHUNITHM TOURNAMENT // SONG POOL</text>
    <text x="${padX + 42}" y="${headY + 106}" font-family="${font}" font-size="54" font-weight="900" fill="#0b1b2a">${esc(truncate(pageTitle, 26))}</text>
    ${sub ? `<text x="${padX + 42}" y="${headY + 144}" font-family="${font}" font-size="24" font-weight="600" fill="#4f6c84">${esc(truncate(sub, 52))}</text>` : `<text x="${padX + 42}" y="${headY + 144}" font-family="${font}" font-size="22" font-weight="600" fill="#6b8ba1">赛前指定候选曲库 · 按定数降序排列</text>`}

    <g transform="translate(${w - padX - 38 - badgeW * 2 - 16}, ${headY + 34})">
      <rect width="${badgeW}" height="100" rx="8" fill="#f0f7fc" stroke="#123450" stroke-opacity="0.14" stroke-width="1.5"/>
      <text x="${badgeW / 2}" y="36" text-anchor="middle" font-family="${font}" font-size="17" font-weight="700" fill="#6b8ba1">定数口径</text>
      <text x="${badgeW / 2}" y="76" text-anchor="middle" font-family="${font}" font-size="28" font-weight="900" fill="#0b1b2a">${esc(sourceLabel)}</text>
    </g>
    <g transform="translate(${w - padX - 38 - badgeW}, ${headY + 34})">
      <rect width="${badgeW}" height="100" rx="8" fill="#0b1b2a"/>
      <text x="${badgeW / 2}" y="36" text-anchor="middle" font-family="${font}" font-size="17" font-weight="700" fill="#9bc0d9">${layout === 'a4' ? `第 ${p} / ${pages} 页` : '曲目总数'}</text>
      <text x="${badgeW / 2}" y="78" text-anchor="middle" font-family="${font}" font-size="32" font-weight="900" fill="#ffffff"><tspan font-family="${mono}">${items.length}</tspan> 首</text>
    </g>
  `;

  const coverSize = layout === 'a4' ? 116 : 108;
  const coverClips = slice.map((_, i) => {
    const cx = padX + (i % cols) * (cardW + gapX);
    const cy = headerH + Math.floor(i / cols) * (cardH + gapY);
    const imgX = cx + 22;
    const imgY = cy + Math.round((cardH - coverSize) / 2);
    return `<clipPath id="clip-${i}"><rect x="${imgX}" y="${imgY}" width="${coverSize}" height="${coverSize}" rx="9"/></clipPath>`;
  }).join('');

  const cards = slice.map((it, i) => {
    const cx = padX + (i % cols) * (cardW + gapX);
    const cy = headerH + Math.floor(i / cols) * (cardH + gapY);
    const imgX = cx + 22;
    const imgY = cy + Math.round((cardH - coverSize) / 2);
    const tx = imgX + coverSize + 18;
    const diffCol = /^#[0-9a-f]{6}$/i.test(it.difficultyColor || '') ? it.difficultyColor : '#8e44e8';
    const diffInk = contrastInk(diffCol);
    const numStr = `#${String(startIdx + i + 1).padStart(2, '0')}`;
    const coverUri = covers[i];
    const titleMax = layout === 'a4' ? 24 : 24;
    const artistMax = 30;
    const badgeH = 38;
    const badgeY = cy + cardH - 22 - badgeH;

    return `
      <g>
        <rect x="${cx}" y="${cy}" width="${cardW}" height="${cardH}" rx="10" fill="url(#cardGrad)" stroke="#123450" stroke-opacity="0.14" stroke-width="1.5" filter="url(#cardShadow)"/>
        <rect x="${cx}" y="${cy}" width="7" height="${cardH}" rx="3.5" fill="${esc(diffCol)}"/>
        <rect x="${imgX}" y="${imgY}" width="${coverSize}" height="${coverSize}" rx="9" fill="#e6f0f8" stroke="#123450" stroke-opacity="0.12" stroke-width="1"/>
        ${coverUri
          ? `<image href="${coverUri}" x="${imgX}" y="${imgY}" width="${coverSize}" height="${coverSize}" clip-path="url(#clip-${i})" preserveAspectRatio="xMidYMid slice"/>`
          : `<text x="${imgX + coverSize / 2}" y="${imgY + coverSize / 2 + 13}" text-anchor="middle" font-family="${font}" font-size="38" fill="#90a8bc">♪</text>`}

        <text x="${tx}" y="${cy + (layout === 'a4' ? 50 : 42)}" font-family="${font}" font-size="25" font-weight="900" fill="#0b1b2a">${esc(truncateVisual(it.title || '未命名曲目', titleMax))}</text>
        <text x="${tx}" y="${cy + (layout === 'a4' ? 84 : 74)}" font-family="${font}" font-size="18" font-weight="600" fill="#58748c">${esc(truncateVisual(it.artist || '—', artistMax))}</text>

        <rect x="${tx}" y="${badgeY}" width="176" height="${badgeH}" rx="6" fill="${esc(diffCol)}"/>
        <text x="${tx + 12}" y="${badgeY + 25}" font-family="${mono}" font-size="16" font-weight="800" fill="${diffInk}">${esc(truncate(it.difficultyName || 'MASTER', 8))}</text>
        <text x="${tx + 164}" y="${badgeY + 27}" text-anchor="end" font-family="${mono}" font-size="22" font-weight="900" fill="${diffInk}">${esc(formatLevel(it))}</text>

        <text x="${cx + cardW - 18}" y="${badgeY + 26}" text-anchor="end" font-family="${mono}" font-size="16" font-weight="700" fill="#89a3b8">${numStr}</text>
      </g>
    `;
  }).join('');

  const footer = `
    <line x1="${padX}" y1="${h - 62}" x2="${w - padX}" y2="${h - 62}" stroke="#123450" stroke-opacity="0.12" stroke-width="1.5"/>
    <text x="${padX}" y="${h - 28}" font-family="${font}" font-size="20" font-weight="700" fill="#6b8ba1">CHUNITHM 赛事控制台 · 曲库导出${rangeText ? ` · 覆盖定数 ${esc(rangeText)}` : ''}</text>
    <text x="${w - padX}" y="${h - 28}" text-anchor="end" font-family="${mono}" font-size="18" font-weight="700" fill="#89a3b8">${layout === 'a4' ? `PAGE ${p} / ${pages}` : `TOTAL ${items.length} TRACKS`}</text>
  `;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    ${defs}
    <defs>${coverClips}</defs>
    ${bgDecor}
    ${header}
    ${cards}
    ${footer}
  </svg>`;
}

function truncate(s, n) {
  const a = [...String(s)];
  return a.length > n ? `${a.slice(0, n).join('')}…` : a.join('');
}
function truncateVisual(s, maxUnits) {
  let u = 0;
  let out = '';
  const chars = [...String(s || '')];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const w = ch.charCodeAt(0) > 255 ? 1.85 : 1;
    if (u + w > maxUnits && i < chars.length - 1) return `${out}…`;
    u += w;
    out += ch;
  }
  return out;
}
function formatLevel(it) {
  if (it.difficulty === 'we') return String(it.levelText || 'WE');
  const n = Number(it.level);
  if (Number.isFinite(n) && n > 0) return n.toFixed(1);
  return String(it.levelText || it.level || '—');
}

/** PNG 渲染；sharp 不可用时返回 null（调用方回退成 SVG 下载） */
export async function renderPng(svg) {
  try {
    const { default: sharp } = await import('sharp');
    return await sharp(Buffer.from(svg)).png().toBuffer();
  } catch {
    return null;
  }
}

export function pageCount(id, layout = 'a4') {
  const lib = get(id);
  if (!lib) return 0;
  return layout === 'a4' ? Math.max(1, Math.ceil(lib.items.length / 24)) : 1;
}

load();
export function reload() { load(); }
