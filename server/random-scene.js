/**
 * 全屏随机选曲场景。
 *
 * 复用曲库的 random 逻辑抽一首，再生成一条足够长的「滚动条」：
 *   目标曲固定放在 TARGET_INDEX，渲染端从右向左滑到它，缓停后放大曲绘。
 *
 * 结果放在共享状态 random.state：控制页 / 预览 / OBS 渲染源都能收到，
 * 不需要渲染源登录（hello 全量 + patch 都发给所有端）。
 */
import crypto from 'node:crypto';
import { set } from './state.js';
import * as music from './music.js';
import * as songLibraries from './song-libraries.js';
import * as gameAudio from './game-audio.js';
import * as log from './logger.js';

// 卡片越少，OBS 里那条超宽合成层的压力越小，曲绘更容易在滚动过程中就画出来。
// 21 号为目标位，后面还留 6 张填满右侧视口。
export const REEL_SIZE = 28;
export const TARGET_INDEX = 21;
export const SPIN_MS = 6400;

let last = null;

function metaOf(difficulty) {
  return music.difficultyMeta(difficulty) || {};
}

function reelItem(pick) {
  const m = metaOf(pick.difficulty);
  return {
    id: pick.song.id,
    title: pick.song.name,
    artist: pick.song.artist,
    cover: pick.song.cover || '',
    genre: pick.song.genre,
    genreLabel: pick.song.genreLabel || pick.song.genre,
    cn: pick.song.cn,
    difficulty: pick.difficulty,
    difficultyName: m.name || pick.difficulty,
    difficultyColor: m.color || '#7030a0',
    level: pick.level,
    levelText: pick.levelText || '',
  };
}

function pickedView(target) {
  const item = reelItem(target);
  return {
    ...item,
    difficulties: { ...(target.song.difficulties || {}) },
    difficultyColors: music.difficultyColors(),
    we: target.song.we ? { ...target.song.we } : null,
    weText: target.song.weText || '',
  };
}

function normalizeFilters(raw = {}) {
  const difficulties = music.parseDifficulties(raw);
  return {
    q: String(raw.q || ''),
    genre: String(raw.genre || ''),
    difficulty: difficulties.length ? difficulties.join(',') : String(raw.difficulty || ''),
    difficulties,
    minLevel: raw.minLevel === null || raw.minLevel === undefined || raw.minLevel === '' ? null : Number(raw.minLevel),
    maxLevel: raw.maxLevel === null || raw.maxLevel === undefined || raw.maxLevel === '' ? null : Number(raw.maxLevel),
    cnOnly: !!raw.cnOnly,
    includeWe: !!raw.includeWe,
    libraryId: String(raw.libraryId || '').trim(),
  };
}

function randomOne(filters, exclude) {
  return music.random({ ...filters, excludeIds: [...exclude] })
    || music.random({ ...filters });
}

function pickKey(pick) {
  return `${pick.song.id}:${pick.difficulty}`;
}

/**
 * 抽一首并生成滚动条。
 * @param {object} rawFilters 与 /api/music/random 相同的过滤参数；支持 libraryId 限定自定义曲库
 * @param {string} actor
 */
export function spin(rawFilters = {}, actor = 'operator', opts = {}) {
  const filters = normalizeFilters(rawFilters);
  let target = null;
  let library = null;
  const reel = [];

  if (filters.libraryId) {
    const resolved = songLibraries.resolvePool(filters.libraryId, filters);
    if (!resolved.ok) return resolved;
    const { pool } = resolved;
    library = resolved.library;
    if (!pool.length) {
      return {
        ok: false,
        nack: { code: 'empty_pool', msg: `自定义曲库「${library.name}」在当前筛选条件下没有可随机曲目` },
      };
    }

    target = pool[crypto.randomInt(pool.length)];
    const targetKey = pickKey(target);
    const usedKeys = new Set([targetKey]);

    for (let i = 0; i < REEL_SIZE; i++) {
      if (i === TARGET_INDEX) {
        reel.push(reelItem(target));
        continue;
      }
      const prev = reel[i - 1];
      const prevKey = prev ? `${prev.id}:${prev.difficulty}` : '';
      let candidates = pool.filter((p) => !usedKeys.has(pickKey(p)));
      if (!candidates.length) {
        usedKeys.clear();
        candidates = pool;
      }
      // 曲库条目较少需重复填充滚动条时，避免相邻两张卡片重复（含目标卡前后）
      const nextIsTarget = i === TARGET_INDEX - 1;
      const isOk = (p) => {
        const k = pickKey(p);
        if (k === prevKey) return false;
        if (nextIsTarget && k === targetKey) return false;
        return true;
      };
      const avoid = candidates.filter(isOk);
      const fallback = avoid.length ? avoid : pool.filter(isOk);
      const sourcePool = fallback.length ? fallback : (candidates.length ? candidates : pool);
      const pick = sourcePool[crypto.randomInt(sourcePool.length)];
      usedKeys.add(pickKey(pick));
      reel.push(reelItem(pick));
    }
  } else {
    target = music.random(filters);
    if (!target) {
      return { ok: false, nack: { code: 'empty_pool', msg: '当前筛选条件下没有可随机曲目（可能都被 ban 或范围过窄）' } };
    }

    const exclude = new Set([target.song.id]);
    for (let i = 0; i < REEL_SIZE; i++) {
      if (i === TARGET_INDEX) {
        reel.push(reelItem(target));
        continue;
      }
      const pick = randomOne(filters, exclude);
      if (!pick) {
        return { ok: false, nack: { code: 'empty_pool', msg: '可随机曲目不足，无法生成完整滚动条' } };
      }
      exclude.add(pick.song.id);
      reel.push(reelItem(pick));
    }
  }

  const picked = pickedView(target);
  // 音频描述在抽中时就放进状态；解码在后台进行，渲染端等结果动画结束再播。
  const audio = opts.audio === false ? null : gameAudio.descriptor(picked.id);
  last = {
    at: Date.now(),
    reelSize: REEL_SIZE,
    targetIndex: TARGET_INDEX,
    spinMs: SPIN_MS,
    reel,
    picked,
    audio,
    library,
    filters,
    actor,
  };

  set('random.state', last);
  log.audit('random', 'spin', {
    musicId: picked.id,
    music: picked.title,
    difficulty: picked.difficulty,
    level: picked.level,
    libraryId: library?.id || undefined,
    libraryName: library?.name || undefined,
    filters,
    actor,
  });
  return { ok: true, state: last };
}

export function clear(actor = 'operator') {
  last = null;
  set('random.state', null);
  log.audit('random', 'clear', { actor });
  return { ok: true };
}

export function snapshot() {
  return last;
}
