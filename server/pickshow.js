/**
 * 选手选曲展示场景。
 *
 * 数据来自比赛模块的两条选曲队列：
 *   · current  —— 当前局待确认（/pick 提交、导播尚未写入曲目表）
 *   · upcoming —— 即将进行（当前局结束后仍可继续提交，开始新局时转入 current）
 *
 * 输出选项（side / count / source / sync）由 /pickshow 控制台设置，结果通过
 * pickshow.state 广播给控制页和 OBS 渲染源。
 */
import { set, getState } from './state.js';
import { getConfig } from './config.js';
import * as match from './match.js';
import * as gameAudio from './game-audio.js';
import * as log from './logger.js';

const DEFAULTS = {
  side: 'both',     // both | left | right
  count: 'auto',    // auto | 1 | 2 | 4
  source: 'current',// current | upcoming
  sync: true,       // 选曲结果自动写入比赛曲目表（默认开）
  audio: true,      // 展示动画播放游戏曲目预览音频
  audioMode: 'one', // one 只预览第一首 | all 依次预览全部 | off 不预览
  audioSide: 'auto',// auto（双人默认 P1）| left | right
};

let options = { ...DEFAULTS };
let last = null;
let lastOfflineSig = null;
let lastOfflineSeries = null;

/**
 * 展示动画状态。
 *   revealed=false —— 渲染端停在待展示画面，不提前泄露选的歌；
 *   revealSeq      —— 每次点击「播放展示动画」自增，渲染端据此重播 3D 展开。
 */
let reveal = { revealed: false, seq: 0, at: null };

function normalize(patch = {}) {
  const next = { ...options };
  if (['both', 'left', 'right'].includes(patch.side)) next.side = patch.side;
  if (['auto', 1, '1', 2, '2', 4, '4'].includes(patch.count)) next.count = String(patch.count);
  if (['current', 'upcoming'].includes(patch.source)) next.source = patch.source;
  if (typeof patch.sync === 'boolean') next.sync = patch.sync;
  if (['one', 'all', 'off'].includes(patch.audioMode)) {
    next.audioMode = patch.audioMode;
    next.audio = patch.audioMode !== 'off';
  }
  if (typeof patch.audio === 'boolean') {
    next.audio = patch.audio;
    if (!patch.audio) next.audioMode = 'off';
    else if (next.audioMode === 'off') next.audioMode = 'one';
  }
  if (['auto', 'left', 'right'].includes(patch.audioSide)) next.audioSide = patch.audioSide;
  return next;
}

function pickView(p) {
  return {
    id: p.id,
    side: p.side,
    index: p.index ?? null,
    musicId: p.musicId,
    title: p.title,
    artist: p.artist,
    cover: p.cover || '',
    difficulty: p.difficulty,
    difficultyName: p.difficultyName,
    difficultyColor: p.difficultyColor,
    level: p.level,
    levelText: p.levelText || '',
    player: p.player || null,
    at: p.at,
  };
}

/** 同一首歌 / 难度只显示一次；后提交的（待确认）优先 */
function mergePicks(primary = [], secondary = []) {
  const map = new Map();
  for (const p of primary) map.set(`${p.musicId}:${p.difficulty}`, p);
  for (const p of secondary) map.set(`${p.musicId}:${p.difficulty}`, p);
  return [...map.values()];
}

/** 最近一次认领身份，用于「即将进行」在比赛开始前就显示真实姓名 */
function playerFromPicks(list = []) {
  let best = null;
  let bestAt = -1;
  for (const p of list) {
    if (!p?.player?.name) continue;
    const t = Number(p.at) || 0;
    if (t >= bestAt) {
      bestAt = t;
      best = p.player;
    }
  }
  return best;
}

function build() {
  let offlineView = null;
  const snap = match.snapshot();
  const m = snap.current || {};

  /*
   * 线下赛模式：用同一套 pickshow 版式展示线下赛的选曲。
   *   left  = A 队选的 2 首
   *   right = B 队选的 2 首
   * 被 BAN 的曲目带 banned:true，渲染端只做置灰 + 角标，版式不变。
   */
  if (getConfig().offline?.enabled === true) {
    const cur = getState().offline?.state?.current;
    const next = cur?.currentSeries;
    const ser = Array.isArray(cur?.series)
      ? (cur.series.find((x) => x.pick && !x.done)
        || (next && cur.series.find((x) => x.key === next.key))
        || null)
      : null;
    const pick = ser?.pick || null;

    if (cur && ser) {
      const cands = pick?.candidates || [];
      const bannedIdx = new Set([pick?.bans?.a, pick?.bans?.b].filter((x) => x !== null && x !== undefined));
      const mk = (item, idx) => ({
        musicId: item.musicId, title: item.title, artist: item.artist || '',
        cover: item.cover || '', difficulty: item.difficulty || null,
        difficultyName: item.difficultyName || '',
        difficultyColor: item.difficultyColor || '',
        level: item.level ?? null, levelText: item.levelText || '',
        banned: bannedIdx.has(idx),
      });
      const aList = (pick?.selected?.a || []).map((x) => mk(x, cands.findIndex((c) => c.musicId === x.musicId && c.difficulty === x.difficulty)));
      const bList = (pick?.selected?.b || []).map((x) => mk(x, cands.findIndex((c) => c.musicId === x.musicId && c.difficulty === x.difficulty)));

      const pos = ser.pos;
      const pa = cur.teamA?.players?.[pos];
      const pb = cur.teamB?.players?.[pos];
      const mkPlayer = (team, p) => ({
        name: p?.name || team?.name || '',
        image: p?.image || team?.image || '',
        teamName: team?.name || '',
        teamImage: team?.image || '',
      });
      const players = {
        left: mkPlayer(cur.teamA, pa),
        right: mkPlayer(cur.teamB, pb),
      };

      // 只有选曲/BAN/定选内容真的变了才推进 revealSeq 并自动展开；录分不重播动画
      const seriesKey = `${cur.id}:${ser.key}`;
      const hasPicks = aList.length > 0 || bList.length > 0;
      const sig = hasPicks
        ? JSON.stringify([pick?.selected?.a || [], pick?.selected?.b || [], pick?.bans || null, pick?.final || null])
        : null;
      if (lastOfflineSeries !== seriesKey || sig !== lastOfflineSig) {
        lastOfflineSeries = seriesKey;
        lastOfflineSig = sig;
        if (hasPicks) reveal = { revealed: true, seq: reveal.seq + 1, at: Date.now() };
        else reveal = { revealed: false, seq: reveal.seq, at: null };
      }

      const side = ['both', 'left', 'right'].includes(options.side) ? options.side : 'both';
      let offAudioSide = options.audioSide === 'left' || options.audioSide === 'right'
        ? options.audioSide
        : (side === 'both' ? 'left' : side);
      let offSidePool = (offAudioSide === 'left' ? aList : bList).filter((x) => !x.banned);
      if (!offSidePool.length) {
        offAudioSide = offAudioSide === 'left' ? 'right' : 'left';
        offSidePool = (offAudioSide === 'left' ? aList : bList).filter((x) => !x.banned);
      }
      const fallbackTrack = offSidePool[0] || aList.find((x) => !x.banned) || bList.find((x) => !x.banned) || aList[0] || bList[0] || null;
      const offAudio = options.audio && fallbackTrack
        ? (() => { try { return gameAudio.descriptor(fallbackTrack.musicId, { side: offAudioSide, title: fallbackTrack.title || '' }); } catch { return null; } })()
        : null;
      const offAudioList = (() => {
        const mode = options.audioMode || (options.audio === false ? 'off' : 'one');
        if (mode === 'off') return [];
        const ordered = side === 'left'
          ? aList.map((x) => ({ ...x, _side: 'left' }))
          : (side === 'right'
            ? bList.map((x) => ({ ...x, _side: 'right' }))
            : (options.audioSide === 'right'
              ? [...bList.map((x) => ({ ...x, _side: 'right' })), ...aList.map((x) => ({ ...x, _side: 'left' }))]
              : [...aList.map((x) => ({ ...x, _side: 'left' })), ...bList.map((x) => ({ ...x, _side: 'right' }))]));
        const allUnbanned = ordered.filter((x) => !x.banned);
        if (!allUnbanned.length) return [];
        if (mode === 'one') return offAudio ? [offAudio] : [];
        return allUnbanned.map((x) => {
          try { return gameAudio.descriptor(x.musicId, { side: x._side, title: x.title || '' }); } catch { return null; }
        }).filter(Boolean);
      })();

      offlineView = {
        left: aList, right: bList, players,
        matchName: `${cur.label || ''} · ${ser.name}`,
        sourceLabel: pick?.final ? '已选定' : (pick ? '选曲中' : '待选曲'),
        colors: m.colors || {},
        audio: offAudio,
        audioList: offAudioList,
        audioSide: offAudio ? offAudioSide : null,
      };
    } else {
      if (lastOfflineSeries !== null) {
        reveal = { revealed: false, seq: reveal.seq, at: null };
      }
      lastOfflineSeries = null;
      lastOfflineSig = null;
      const isTwoTeamRelay = cur?.kind === 'relay' && (cur.teamIds?.length || 0) <= 2;
      offlineView = {
        left: [], right: [],
        players: isTwoTeamRelay
          ? {
            left: { name: cur.teamA?.name || '', image: cur.teamA?.image || '' },
            right: { name: cur.teamB?.name || '', image: cur.teamB?.image || '' },
          }
          : {},
        matchName: cur?.label || '线下赛',
        sourceLabel: cur?.kind === 'relay' ? '接力赛' : (cur ? '已结束' : '暂无对局'),
        colors: m.colors || {},
        audio: null,
        audioList: [],
        audioSide: null,
      };
    }
  } else {
    lastOfflineSeries = null;
    lastOfflineSig = null;
  }

  const source = options.source === 'upcoming' ? 'upcoming' : 'current';
  const side = ['both', 'left', 'right'].includes(options.side) ? options.side : 'both';
  const pending = source === 'upcoming' ? (m.upcomingPicks || []) : (m.picks || []);
  const selected = source === 'current' ? (m.selections || {}) : {};

  const leftAll = options.sync
    ? mergePicks(selected.left || [], pending.filter((p) => p.side === 'left'))
    : pending.filter((p) => p.side === 'left');
  const rightAll = options.sync
    ? mergePicks(selected.right || [], pending.filter((p) => p.side === 'right'))
    : pending.filter((p) => p.side === 'right');

  const max = Math.max(leftAll.length, rightAll.length);
  const count = options.count === 'auto'
    ? (max > 2 ? 4 : 2)
    : (Number(options.count) >= 4 ? 4 : Number(options.count) <= 1 ? 1 : 2);

  // 选手身份：优先用手机端认领的身份，其次用当前阵容
  const players = { ...(m.players || {}) };
  for (const s of ['left', 'right']) {
    const p = playerFromPicks(s === 'left' ? leftAll : rightAll);
    if (!p) continue;
    players[s] = {
      ...(players[s] || {}),
      name: p.name || players[s]?.name || '',
      image: p.image || players[s]?.image || '',
      teamName: p.teamName || players[s]?.teamName || '',
      teamImage: p.teamImage || players[s]?.teamImage || '',
    };
  }

  const shownLeft = leftAll.slice(-count);
  const shownRight = rightAll.slice(-count);

  let audioSide = options.audioSide === 'left' || options.audioSide === 'right'
    ? options.audioSide
    : (side === 'both' ? 'left' : side);
  let audioPicks = audioSide === 'left' ? shownLeft : shownRight;
  if (!audioPicks.length) {
    audioSide = audioSide === 'left' ? 'right' : 'left';
    audioPicks = audioSide === 'left' ? shownLeft : shownRight;
  }
  const audioTrack = audioPicks[0] || null;
  const audio = options.audio && audioTrack
    ? gameAudio.descriptor(audioTrack.musicId, { side: audioSide, title: audioTrack.title || '' })
    : null;

  last = {
    at: Date.now(),
    options: { ...options },
    source: offlineView ? 'offline' : source,
    count: offlineView ? Math.max(2, offlineView.left.length, offlineView.right.length) : count,
    sourceLabel: offlineView ? offlineView.sourceLabel : (source === 'upcoming' ? '即将进行' : '当前局'),
    matchName: offlineView ? offlineView.matchName
      : (source === 'upcoming' ? (m.upcoming || '即将进行') : (m.name || '比赛')),
    players: offlineView ? offlineView.players : players,
    colors: offlineView ? offlineView.colors : (m.colors || {}),
    left: offlineView ? offlineView.left : shownLeft.map(pickView),
    right: offlineView ? offlineView.right : shownRight.map(pickView),
    totals: offlineView
      ? { left: offlineView.left.length, right: offlineView.right.length }
      : { left: leftAll.length, right: rightAll.length },
    upcomingPickCount: (m.upcomingPicks || []).length,
    audio: offlineView ? offlineView.audio : audio,
    audioList: offlineView ? (offlineView.audioList || []) : (() => {
      const mode = options.audioMode || (options.audio === false ? 'off' : 'one');
      if (mode === 'off' || !audio) return [];
      if (mode === 'one') return [audio];
      const picks = (side === 'left'
        ? shownLeft.map((x) => ({ ...x, _side: 'left' }))
        : (side === 'right'
          ? shownRight.map((x) => ({ ...x, _side: 'right' }))
          : (options.audioSide === 'right'
            ? [...shownRight.map((x) => ({ ...x, _side: 'right' })), ...shownLeft.map((x) => ({ ...x, _side: 'left' }))]
            : [...shownLeft.map((x) => ({ ...x, _side: 'left' })), ...shownRight.map((x) => ({ ...x, _side: 'right' }))]))
      ).filter(Boolean);
      return picks.map((x) => {
        try { return gameAudio.descriptor(x.musicId, { side: x._side, title: x.title || '' }); } catch { return null; }
      }).filter(Boolean);
    })(),
    audioSide: offlineView ? offlineView.audioSide : (audio ? audioSide : null),
    revealed: reveal.revealed,
    revealSeq: reveal.seq,
    revealedAt: reveal.at,
  };

  set('pickshow.state', last);
  return last;
}

export function refresh() {
  return build();
}

export function setOptions(patch, actor = 'operator') {
  const next = normalize(patch);
  const changed = JSON.stringify(next) !== JSON.stringify(options);
  options = next;
  if (changed) log.audit('pickshow', 'options', { ...options, actor });
  const state = build();
  return { ok: true, state, options: { ...options } };
}

/** 播放展示动画：每次点击都自增序号，渲染端会重新播放 3D 展开 */
export function revealShow(actor = 'operator') {
  reveal = { revealed: true, seq: reveal.seq + 1, at: Date.now() };
  log.audit('pickshow', 'reveal', { seq: reveal.seq, actor });
  return { ok: true, state: build() };
}

/** 回到待展示画面（不泄露选曲），下次点击再播放动画 */
export function resetReveal(actor = 'operator') {
  reveal = { revealed: false, seq: reveal.seq, at: null };
  log.audit('pickshow', 'reveal-reset', { actor });
  return { ok: true, state: build() };
}

// 开新局：切回当前局，并重新进入待展示，下一次上屏由导播手动播放动画
match.matchEvents.on('start', () => {
  reveal = { revealed: false, seq: reveal.seq, at: null };
  if (options.source !== 'upcoming') return;
  options = { ...options, source: 'current' };
  log.info('pickshow', '新局开始，选曲展示来源切回当前局');
});

export function clearUpcoming(actor = 'operator') {
  const out = match.clearUpcomingPicks(actor);
  // match.change 订阅会刷新；这里再保证一次返回最新展示状态
  refresh();
  return { ok: out.ok !== false, state: last };
}

export function snapshot() {
  return last;
}

export function getOptions() {
  return { ...options };
}
