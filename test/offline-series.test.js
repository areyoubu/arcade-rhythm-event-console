/**
 * 线下赛：按小局结算 + 比分条「线下赛模式」。
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_CFG = path.join(os.tmpdir(), `lp-os-cfg-${process.pid}.json`);
const TMP_OFF = path.join(os.tmpdir(), `lp-os-off-${process.pid}.json`);
const TMP_SCORE = path.join(os.tmpdir(), `lp-os-score-${process.pid}.json`);
const TMP_MATCH = path.join(os.tmpdir(), `lp-os-match-${process.pid}.json`);
const TMP_MUSIC = path.join(os.tmpdir(), `lp-os-music-${process.pid}.json`);

process.env.LP_CONFIG = TMP_CFG;
process.env.LP_OFFLINE_FILE = TMP_OFF;
process.env.LP_SCORE_FILE = TMP_SCORE;
process.env.LP_MATCH_FILE = TMP_MATCH;
process.env.LP_MUSIC_FILE = TMP_MUSIC;

fs.writeFileSync(TMP_MUSIC, JSON.stringify({
  genres: [],
  songs: Array.from({ length: 60 }, (_, i) => ({
    id: i + 1, name: `S${i + 1}`, artist: 'A', genre: 'ORIGINAL', cn: true, cover: '',
    difficulties: { master: Math.round((14.5 + (i % 12) * 0.1) * 10) / 10 },
  })),
}), 'utf8');

const { patchConfig } = await import('../server/config.js');
const music = await import('../server/music.js');
const offline = await import('../server/offline.js');
const score = await import('../server/score.js');

before(async () => {
  await music.load();
  offline.load();
  score.load();
});
after(() => {
  for (const f of [TMP_CFG, TMP_OFF, TMP_SCORE, TMP_MATCH, TMP_MUSIC]) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
});
beforeEach(() => {
  offline.reset({ actor: 't' });
  offline.initTeams('t');
  offline.snapshot().teams.forEach((x, i) => offline.setTeam(x.id, { name: `T${i + 1}` }, 't'));
});

function songAt(level) {
  const f = music.search({ minLevel: level, maxLevel: level, limit: 5 });
  const s = f.items[0];
  const diff = Object.keys(s.difficulties).find((k) => s.difficulties[k] === level);
  return { musicId: s.id, difficulty: diff };
}

/** 给某个小局录满曲目与分数（A 方两首都赢） */
function fillSeries(m, si, aWin = true) {
  const cur = offline.snapshot().current;
  const ser = cur.series[si];
  const [lo, hi] = [ser.songs[0].levelLimit.min, ser.songs[0].levelLimit.max];
  const lv = Math.round(((lo + hi) / 2) * 10) / 10;
  ser.songs.forEach((_, i) => {
    const p = songAt(Math.max(lo, Math.min(hi, lv)));
    offline.setSong(m.id, si, i, p.musicId, p.difficulty, 't');
    offline.setScore(m.id, 'a', si, i, aWin ? 1_010_000 : 1_000_000, 't');
    offline.setScore(m.id, 'b', si, i, aWin ? 1_000_000 : 1_010_000, 't');
  });
}

function startMatch() {
  assert.equal(offline.startSwissRound('t').ok, true);
  return offline.snapshot().current;
}

/** 从快照里按 id 找这场比赛（结算完 st.current 会跳到下一场） */
function matchOf(id) {
  const st = offline.snapshot();
  return st.swiss.rounds.flatMap((r) => r.matches).find((m) => m.id === id) || null;
}

test('★★ 小局可以单独结算，比分随时累计，四局打完才判胜负', () => {
  const m = startMatch();
  assert.equal(m.series.length, 4);

  // 第 1 局：A 完胜 → 2:0
  fillSeries(m, 0, true);
  let r = offline.settleSeries(m.id, 0, 't');
  assert.equal(r.ok, true, r.nack?.msg);
  assert.equal(r.aPoints, 2);
  assert.equal(r.bPoints, 0);
  assert.equal(r.done, false, '只打了一局，整场没结束');

  let view = matchOf(m.id);
  assert.equal(view.aPoints, 2);
  assert.equal(view.seriesWins.a, 1);
  assert.equal(view.currentSeries.name, '中坚战', '下一局应该是中坚战');

  // 第 2 局：B 完胜
  fillSeries(m, 1, false);
  r = offline.settleSeries(m.id, 1, 't');
  assert.equal(r.aPoints, 2);
  assert.equal(r.bPoints, 2);

  // 第 3、4 局都 A 完胜；大将战满额 3 分 → 2+0+2+3 = 7
  fillSeries(m, 2, true);
  offline.settleSeries(m.id, 2, 't');
  fillSeries(m, 3, true);
  r = offline.settleSeries(m.id, 3, 't');
  // 四局打完 → 进入「待整场结算」，不自动判定，分数先留在屏幕上
  assert.equal(r.done, false, '四局打完不自动结束');
  assert.equal(matchOf(m.id).pendingFinal, true, '应标记为待整场结算');
  assert.equal(r.aPoints, 7);
  assert.equal(r.bPoints, 2);

  const fin = offline.finalizeMatch(m.id, 't');
  assert.equal(fin.ok, true, fin.nack?.msg);
  assert.equal(fin.winner, 'a', '整场结算后才判胜负');
  assert.equal(matchOf(m.id).done, true);
});

test('★ 撤销某个小局会回退比分，整场重新回到进行中', () => {
  const m = startMatch();
  fillSeries(m, 0, true);
  offline.settleSeries(m.id, 0, 't');
  fillSeries(m, 1, true);
  offline.settleSeries(m.id, 1, 't');
  fillSeries(m, 2, true);
  offline.settleSeries(m.id, 2, 't');
  fillSeries(m, 3, true);
  offline.settleSeries(m.id, 3, 't');
  assert.equal(matchOf(m.id).pendingFinal, true);
  assert.equal(offline.finalizeMatch(m.id, 't').ok, true);
  assert.equal(matchOf(m.id).done, true);

  const un = offline.unsettleSeries(m.id, 3, 't');
  assert.equal(un.ok, true);
  const view = matchOf(m.id);
  assert.equal(view.done, false);
  assert.equal(view.aPoints, 6, '前三局的分还在');
  assert.equal(view.seriesWins.a, 3);
});

test('★★ 比分条「线下赛模式」：显示两队名与小局比分', () => {
  patchConfig({ 'offline.enabled': true });
  const m = startMatch();
  fillSeries(m, 0, true);
  offline.settleSeries(m.id, 0, 't');

  const snap = score.snapshot();
  assert.equal(snap.source, 'offline');
  assert.equal(snap.left.teamName, m.teamA.name);
  assert.equal(snap.right.teamName, m.teamB.name);
  assert.equal(snap.left.score, 2, '左队小局比分');
  assert.equal(snap.right.score, 0);
  assert.match(snap.label, / vs /, '标题应显示当前场次');
  // 结算后屏幕停在刚打完那一局，直到下一局结算才换
  assert.equal(snap.meta, '先锋战', '小字显示刚结算的这一局');
  assert.equal(snap.left.playerName, '', '队伍没配 4 号位选手时名字为空（由页面显示“待选”）');
});

test('★ 关掉线下赛模式后，比分条回到曲目计分', () => {
  patchConfig({ 'offline.enabled': true });
  startMatch();
  patchConfig({ 'offline.enabled': false });
  const snap = score.snapshot();
  assert.notEqual(snap.source, 'offline');
});
