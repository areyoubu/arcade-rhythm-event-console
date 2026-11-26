/**
 * 模块 H —— Part 4 线下赛：判分与赛程推进。
 *
 * 守住：
 *   · 小局判分（完胜/完败/险胜/惜败）与满分（先锋 2 / 大将 3）
 *   · 瑞士轮：同战绩配对、2 胜晋级 2 负淘汰、第 3 轮后停止
 *   · 复活赛：4 队总分前二晋级
 *   · 小组赛积分榜
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = path.join(os.tmpdir(), `lp-offline-${process.pid}.json`);
const TMP_CFG = path.join(os.tmpdir(), `lp-offline-cfg-${process.pid}.json`);
const TMP_LIBS = path.join(os.tmpdir(), `lp-offline-libs-${process.pid}.json`);
const TMP_MUSIC = path.join(os.tmpdir(), `lp-offline-music-${process.pid}.json`);
process.env.LP_CONFIG = TMP_CFG;
process.env.LP_LIBRARIES_FILE = TMP_LIBS;
process.env.LP_OFFLINE_FILE = TMP;
process.env.LP_MUSIC_FILE = TMP_MUSIC;

const FIXTURE = {
  genres: [],
  songs: Array.from({ length: 80 }, (_, i) => ({
    id: i + 1, name: `Song ${i + 1}`, artist: 'A', genre: 'ORIGINAL', cn: true, cover: '',
    difficulties: { master: Math.round((14.5 + (i % 12) * 0.1) * 10) / 10 },
  })),
};

const music = await import('../server/music.js');
const offline = await import('../server/offline.js');

before(async () => {
  fs.writeFileSync(TMP_MUSIC, JSON.stringify(FIXTURE), 'utf8');
  await music.load();
  offline.load();
});
after(() => {
  for (const f of [TMP, TMP_CFG, TMP_LIBS, TMP_MUSIC]) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
});
beforeEach(() => {
  offline.reset({ actor: 'test' });
  offline.initTeams('test');
  // 8 支队伍（不依赖人物库，直接名字）
  const st = offline.snapshot();
  st.teams.forEach((t, i) => offline.setTeam(t.id, { name: `Team${i + 1}` }, 'test'));
});

// ─────────────────────────────────────────────────────────────
// 判分
// ─────────────────────────────────────────────────────────────

test('★★ 小局判分：完胜 / 完败 / 险胜 / 惜败', () => {
  // 两首都高 → 完胜
  let r = offline.judgeSeries([1_010_000, 1_009_000], [1_000_000, 1_000_000], 2);
  assert.equal(r.kind, 'complete');
  assert.equal(r.aPoints, 2);
  assert.equal(r.bPoints, 0);

  // 两首都低 → 完败
  r = offline.judgeSeries([1_000_000, 1_000_000], [1_010_000, 1_009_000], 2);
  assert.equal(r.kind, 'crushed');
  assert.equal(r.aPoints, 0);
  assert.equal(r.bPoints, 2);

  // 一高一低，总分高 → 险胜（满分 + 对方 1 分）
  r = offline.judgeSeries([1_010_000, 1_000_000], [1_000_000, 1_005_000], 2);
  assert.equal(r.kind, 'narrow-win');
  assert.equal(r.aPoints, 2);
  assert.equal(r.bPoints, 1);

  // 一高一低，总分低 → 惜败
  r = offline.judgeSeries([1_010_000, 1_000_000], [1_000_000, 1_020_000], 2);
  assert.equal(r.kind, 'narrow-loss');
  assert.equal(r.aPoints, 1);
  assert.equal(r.bPoints, 2);
});

test('★★ 大将战满额 3 分', () => {
  let r = offline.judgeSeries([1_010_000, 1_009_000], [1_000_000, 1_000_000], 3);
  assert.equal(r.aPoints, 3, '大将战完胜 = 3 分');
  r = offline.judgeSeries([1_010_000, 1_000_000], [1_000_000, 1_005_000], 3);
  assert.equal(r.aPoints, 3, '大将战险胜 = 3 分');
  assert.equal(r.bPoints, 1, '惜败 = 1 分');
});

test('★ 一高一低但总分相同 → 双 1 分（需要加赛定胜负）', () => {
  const r = offline.judgeSeries([1_010_000, 1_000_000], [1_000_000, 1_010_000], 2);
  assert.equal(r.kind, 'split-tie');
  assert.equal(r.aPoints, 1);
  assert.equal(r.bPoints, 1);
});

test('★★ 决赛：逐首比高低 + 总分加成', () => {
  // 2 首赢 1 首输、总分高：1+1 +1(总分) = 3
  let r = offline.judgeBySongs([1_010_000, 1_009_000, 1_000_000], [1_000_000, 1_000_000, 1_005_000], { perSong: 1, bonus: 1 });
  assert.equal(r.aPoints, 3);
  assert.equal(r.bPoints, 1);
  // 大将战：每首 2 分
  r = offline.judgeBySongs([1_010_000, 1_009_000, 1_000_000], [1_000_000, 1_000_000, 1_005_000], { perSong: 2, bonus: 1 });
  assert.equal(r.aPoints, 5);
  assert.equal(r.bPoints, 2);
});

// ─────────────────────────────────────────────────────────────
// 赛程
// ─────────────────────────────────────────────────────────────

function songFor(level) {
  const found = music.search({ minLevel: level, maxLevel: level, limit: 5 });
  const s = found.items[0];
  assert.ok(s, `夹具里应该有 ${level} 的谱面`);
  const diff = Object.keys(s.difficulties).find((k) => s.difficulties[k] === level);
  return { musicId: s.id, difficulty: diff };
}

/** 给一场 series 对局录入曲目与分数（a 方略胜） */
function fillSeries(m, { aWins = true } = {}) {
  const st = offline.snapshot();
  const match = st.swiss.rounds.flatMap((r) => r.matches).concat(st.groupMatches.A, st.groupMatches.B)
    .find((x) => x.id === m.id) || m;
  void match;
  m.series.forEach((ser, si) => {
    const lo = ser.songs[0].levelLimit.min;
    const hi = ser.songs[0].levelLimit.max;
    const lvl = Math.round((lo + hi) / 2 * 10) / 10;
    ser.songs.forEach((_, i) => {
      const pick = songFor(Math.max(lo, Math.min(hi, lvl)));
      offline.setSong(m.id, si, i, pick.musicId, pick.difficulty, 'test');
      offline.setScore(m.id, 'a', si, i, aWins ? 1_010_000 : 1_000_000, 'test');
      offline.setScore(m.id, 'b', si, i, aWins ? 1_000_000 : 1_010_000, 'test');
    });
  });
}

test('★★ 瑞士轮第 1 轮：8 队两两配对，共 4 场', () => {
  const r = offline.startSwissRound('test');
  assert.equal(r.ok, true, r.nack?.msg);
  const st = offline.snapshot();
  assert.equal(st.swiss.rounds[0].matches.length, 4);
  const ids = st.swiss.rounds[0].matches.flatMap((m) => [m.teamAId, m.teamBId]);
  assert.equal(new Set(ids).size, 8, '8 支队都要出场');
});

test('★★ 瑞士轮：2 胜晋级、2 负淘汰，最多 3 轮', () => {
  // 第 1 轮：全员 a 方赢
  offline.startSwissRound('test');
  let st = offline.snapshot();
  for (const m of st.swiss.rounds[0].matches) {
    fillSeries(m, { aWins: true });
    assert.equal(offline.settle(m.id, 'test').ok, true);
  }
  // 第 2 轮：只允许上次的赢家互打（4 支 1-0）
  offline.startSwissRound('test');
  st = offline.snapshot();
  assert.equal(st.swiss.rounds[1].matches.length, 4, '第 2 轮：1-0 组 2 场 + 0-1 组 2 场');
  for (const m of st.swiss.rounds[1].matches) {
    fillSeries(m, { aWins: true });
    offline.settle(m.id, 'test');
  }
  st = offline.snapshot();
  const advanced = st.swiss.table.filter((r) => r.status === 'advanced');
  const out = st.swiss.table.filter((r) => r.status === 'out');
  assert.ok(advanced.length >= 2, '应该已经有人 2 胜晋级');
  assert.ok(out.length >= 2, '应该已经有人 2 负淘汰');
});

test('★ 复活赛：4 队按总分排名，前二晋级', () => {
  offline.startSwissRound('test');
  const st = offline.snapshot();
  for (const m of st.swiss.rounds[0].matches) {
    fillSeries(m, { aWins: true });
    offline.settle(m.id, 'test');
  }
  const r = offline.startRevival('test');
  assert.equal(r.ok, true, r.nack?.msg);
  const rev = offline.snapshot().revival;
  assert.equal(rev.teamIds.length, 4, '复活赛 4 支队');

  // 4 首曲目 + 每队 4 个分数
  rev.songs.forEach((song, i) => {
    const lo = song.levelLimit.min;
    const hi = song.levelLimit.max;
    const lv = Math.round(((lo + hi) / 2) * 10) / 10;
    const pick = songFor(Math.max(lo, Math.min(hi, lv)));
    offline.setSong(rev.id, 0, i, pick.musicId, pick.difficulty, 'test');
    ['a', 'b', 'c', 'd'].forEach((side, k) => {
      offline.setScore(rev.id, side, 0, i, 1_000_000 + (4 - k) * 1000, 'test');
    });
  });
  const done = offline.settle(rev.id, 'test');
  assert.equal(done.ok, true, done.nack?.msg);
  const after = offline.snapshot();
  assert.equal(after.phase.revival.done, true);
  assert.equal(after.phase.revival.advanced.length, 2, '前二晋级');
  // 分数高的队应该晋级
  const top = after.phase.revival.ranking[0];
  assert.ok(after.phase.revival.advanced.includes(top.teamId));
});

test('★★ 小组赛：抽签分组后每组 3 场，积分榜按总分排序', () => {
  // 先把 8 队跑完瑞士轮（快速：全部 a 胜）
  for (let round = 0; round < 3; round++) {
    const r = offline.startSwissRound('test');
    if (!r.ok) break;
    const st = offline.snapshot();
    const cur = st.swiss.rounds[round];
    for (const m of cur.matches) { fillSeries(m, { aWins: true }); offline.settle(m.id, 'test'); }
  }
  // 复活赛
  const rv = offline.startRevival('test');
  if (rv.ok) {
    const rev = offline.snapshot().revival;
    rev.songs.forEach((song, i) => {
      const lo = song.levelLimit.min; const hi = song.levelLimit.max;
      const lv = Math.round(((lo + hi) / 2) * 10) / 10;
      const pick = songFor(Math.max(lo, Math.min(hi, lv)));
      offline.setSong(rev.id, 0, i, pick.musicId, pick.difficulty, 'test');
      ['a', 'b', 'c', 'd'].forEach((side, k) => offline.setScore(rev.id, side, 0, i, 1_000_000 + (4 - k) * 1000, 'test'));
    });
    offline.settle(rev.id, 'test');
  }
  const draw = offline.drawGroups('test');
  assert.equal(draw.ok, true, draw.nack?.msg);
  const st = offline.snapshot();
  assert.equal(st.groups.A.length, 3);
  assert.equal(st.groups.B.length, 3);
  assert.equal(st.groupMatches.A.length, 3, '组内单循环 3 场');
  assert.equal(st.groupMatches.B.length, 3);
  // 8 支队伍不重复
  const all = [...st.groups.A, ...st.groups.B].map((t) => t.id);
  assert.equal(new Set(all).size, 6, '6 支不同队伍');

  // 打完 A 组三场，检查积分
  for (const m of st.groupMatches.A) {
    fillSeries(m, { aWins: true });
    offline.settle(m.id, 'test');
  }
  const after = offline.snapshot();
  const rows = after.standings.A;
  assert.equal(rows.length, 3);
  assert.ok(rows[0].points >= rows[2].points, '积分从高到低');
});

test('★ 小局判分：全曲同分判平，一胜一平判胜', () => {
  const tie = offline.judgeSeries([1_000_000, 1_000_000], [1_000_000, 1_000_000], 2);
  assert.equal(tie.kind, 'split-tie');
  assert.equal(tie.aPoints, 1);
  assert.equal(tie.bPoints, 1);

  const oneTie = offline.judgeSeries([1_010_000, 1_000_000], [1_000_000, 1_000_000], 2);
  assert.equal(oneTie.kind, 'complete');
  assert.equal(oneTie.aPoints, 2);
  assert.equal(oneTie.bPoints, 0);
});

test('★★ DAY2 淘汰赛 G1/G2/G3 与决赛 3 首选曲（含 applyPick 保留第 3 首裁判曲）', async () => {
  const libs = await import('../server/song-libraries.js');
  const { patchConfig } = await import('../server/config.js');
  const createdLib = libs.create('DAY2测试曲库', 'test');
  assert.equal(createdLib.ok, true);
  const libId = createdLib.library.id;
  // 塞入覆盖 14.8–15.6 的足够曲目供选曲池使用
  const allSongs = music.search({ limit: 80 }).items;
  const pickList = allSongs.map((s) => {
    const diff = Object.keys(s.difficulties)[0];
    return { musicId: s.id, difficulty: diff };
  });
  libs.addSongs(libId, { songs: pickList }, 'test');
  patchConfig({ 'offline.enabled': true, 'offline.libDay2': libId });

  // 跑完 DAY1 瑞士轮 + 复活赛 + 小组赛
  for (let round = 0; round < 3; round++) {
    const r = offline.startSwissRound('test');
    if (!r.ok) break;
    const cur = offline.snapshot().swiss.rounds[round];
    for (const m of cur.matches) { fillSeries(m, { aWins: true }); offline.settle(m.id, 'test'); }
  }
  const rv = offline.startRevival('test');
  assert.equal(rv.ok, true);
  const rev = offline.snapshot().revival;
  rev.songs.forEach((song, i) => {
    const lo = song.levelLimit.min; const hi = song.levelLimit.max;
    const lv = Math.round(((lo + hi) / 2) * 10) / 10;
    const p = songFor(Math.max(lo, Math.min(hi, lv)));
    offline.setSong(rev.id, 0, i, p.musicId, p.difficulty, 'test');
    ['a', 'b', 'c', 'd'].forEach((side, k) => offline.setScore(rev.id, side, 0, i, 1_000_000 + (4 - k) * 1000, 'test'));
  });
  assert.equal(offline.settle(rev.id, 'test').ok, true);
  assert.equal(offline.drawGroups('test').ok, true);
  for (const g of ['A', 'B']) {
    for (const m of offline.snapshot().groupMatches[g]) {
      fillSeries(m, { aWins: true });
      assert.equal(offline.settle(m.id, 'test').ok, true);
    }
  }

  // 淘汰赛 G1 / G2
  const po = offline.startPlayoffs('test');
  assert.equal(po.ok, true, po.nack?.msg);
  let snap = offline.snapshot();
  assert.ok(snap.playoffs.g1 && snap.playoffs.g2, 'g1/g2 必须能通过固定 id 查到');

  for (const m of [snap.playoffs.g1, snap.playoffs.g2]) {
    m.songs.forEach((song, i) => {
      const lo = song.levelLimit.min; const hi = song.levelLimit.max;
      const lv = Math.round(((lo + hi) / 2) * 10) / 10;
      const p = songFor(Math.max(lo, Math.min(hi, lv)));
      offline.setSong(m.id, 0, i, p.musicId, p.difficulty, 'test');
      offline.setScore(m.id, 'a', 0, i, 1_008_000, 'test');
      offline.setScore(m.id, 'b', 0, i, 1_000_000, 'test');
    });
    assert.equal(offline.settle(m.id, 'test').ok, true);
  }

  // G3
  assert.equal(offline.startG3('test').ok, true);
  const g3 = offline.snapshot().playoffs.g3;
  assert.ok(g3);
  g3.songs.forEach((song, i) => {
    const lo = song.levelLimit.min; const hi = song.levelLimit.max;
    const lv = Math.round(((lo + hi) / 2) * 10) / 10;
    const p = songFor(Math.max(lo, Math.min(hi, lv)));
    offline.setSong(g3.id, 0, i, p.musicId, p.difficulty, 'test');
    offline.setScore(g3.id, 'a', 0, i, 1_008_000, 'test');
    offline.setScore(g3.id, 'b', 0, i, 1_000_000, 'test');
  });
  assert.equal(offline.settle(g3.id, 'test').ok, true);

  // 决赛：3 首制小局，选 4 禁 2 必须正常写入前两首且保留第 3 首裁判曲
  assert.equal(offline.startFinal('test').ok, true);
  const fin = offline.snapshot().playoffs.final;
  assert.ok(fin);
  assert.equal(fin.series[0].songs.length, 3);
  assert.equal(fin.series[0].songs[2].judge, true);

  const op = offline.openPick(fin.id, 0, 'test');
  assert.equal(op.ok, true, op.nack?.msg);
  const pool = op.pick.pool;
  assert.equal(offline.selectPick(fin.id, 0, 'a', pool[0].musicId, pool[0].difficulty, 'test').ok, true);
  assert.equal(offline.selectPick(fin.id, 0, 'a', pool[1].musicId, pool[1].difficulty, 'test').ok, true);
  assert.equal(offline.selectPick(fin.id, 0, 'b', pool[2].musicId, pool[2].difficulty, 'test').ok, true);
  assert.equal(offline.selectPick(fin.id, 0, 'b', pool[3].musicId, pool[3].difficulty, 'test').ok, true);
  assert.equal(offline.banPick(fin.id, 0, 'a', 0, 'test').ok, true);
  const banB = offline.banPick(fin.id, 0, 'b', 2, 'test');
  assert.equal(banB.ok, true, banB.nack?.msg);

  const afterBan = offline.snapshot().playoffs.final.series[0];
  assert.equal(afterBan.songs.length, 3, '决赛第 3 首裁判曲不得被截断');
  assert.ok(afterBan.songs[0].musicId && afterBan.songs[1].musicId, '前两首应自动填入');
  assert.equal(afterBan.songs[2].judge, true, '第 3 首裁判标记保留');
  assert.equal(afterBan.scores.a.length, 3);
  assert.equal(afterBan.scores.b.length, 3);

  const pub = offline.publicPickState();
  assert.equal(pub.current.id, fin.id);
  assert.ok(pub.current.series[0].pick);
});
