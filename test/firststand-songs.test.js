/**
 * 模块 G —— 曲目一律由导播录入。
 *
 * 现场流程：先在「随机选曲大屏」抽出谱面，再把它录进对应位置。
 * 所以模块**不再自动随机**，只负责校验定数范围与同轮去重。
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_FS = path.join(os.tmpdir(), `lp-fs-songs-${process.pid}.json`);
const TMP_MUSIC = path.join(os.tmpdir(), `lp-fs-songs-music-${process.pid}.json`);
process.env.LP_FIRSTSTAND_FILE = TMP_FS;
process.env.LP_MUSIC_FILE = TMP_MUSIC;

// 每个定数都造几首，方便按位置挑曲
const FIXTURE = {
  genres: [],
  songs: Array.from({ length: 60 }, (_, i) => ({
    id: i + 1,
    name: `Song ${i + 1}`,
    artist: 'A',
    genre: 'ORIGINAL',
    cn: true,
    cover: '',
    difficulties: { master: Math.round((14.5 + (i % 11) * 0.1) * 10) / 10 },
  })),
};

const music = await import('../server/music.js');
const firststand = await import('../server/firststand.js');

before(async () => {
  fs.writeFileSync(TMP_MUSIC, JSON.stringify(FIXTURE), 'utf8');
  await music.load();
  firststand.load();
});

after(() => {
  for (const f of [TMP_FS, TMP_MUSIC]) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
});

beforeEach(() => {
  firststand.reset({ keepPlayers: false, actor: 'test' });
  firststand.setMeta({ eventName: 'Test', startHp: 80, topN: 8 }, 'test');
});

/** 按定数找一首曲子 */
function songAt(level, exceptId = null) {
  const found = music.search({ minLevel: level, maxLevel: level, limit: 20 });
  const s = (found.items || []).find((x) => x.id !== exceptId);
  assert.ok(s, `夹具里应该有 ${level} 的谱面`);
  const diff = Object.keys(s.difficulties).find((k) => s.difficulties[k] === level);
  return { musicId: s.id, difficulty: diff };
}

function addPlayers(n) {
  for (let i = 0; i < n; i++) {
    assert.equal(firststand.addPlayer({ name: `P${i + 1}` }, 'test').ok, true);
  }
}

function toTop8() {
  addPlayers(10);
  assert.equal(firststand.startQualifier('test').ok, true);
  const q1 = songAt(14.6);
  const q2 = songAt(14.7);
  assert.equal(firststand.setQualifierSong(0, q1.musicId, q1.difficulty, 'test').ok, true);
  assert.equal(firststand.setQualifierSong(1, q2.musicId, q2.difficulty, 'test').ok, true);
  const st = firststand.snapshot();
  st.players.forEach((p, i) => {
    const base = 1_000_000 - i * 10_000;
    firststand.setQualifierScore(p.id, 0, base, 'test');
    firststand.setQualifierScore(p.id, 1, base, 'test');
  });
  assert.equal(firststand.finishQualifier('test').ok, true);
}

test('★★ 海选开始时不自动抽曲，两首都留空等录入', () => {
  addPlayers(10);
  assert.equal(firststand.startQualifier('test').ok, true);
  const st = firststand.snapshot();
  assert.equal(st.qualifier.songs.length, 2);
  assert.ok(st.qualifier.songs.every((s) => !s.musicId), '两首海选曲都应该为空');
  assert.deepEqual(st.qualifier.levels, [14.6, 14.7], '位置对应的定数是固定的');
});

test('★★ 没录海选曲 → 不能录分、不能结算', () => {
  addPlayers(10);
  firststand.startQualifier('test');
  const p = firststand.snapshot().players[0];

  const bad = firststand.setQualifierScore(p.id, 0, 1_000_000, 'test');
  assert.equal(bad.ok, false);
  assert.equal(bad.nack.code, 'no_song');

  const f = firststand.finishQualifier('test');
  assert.equal(f.ok, false);
  assert.equal(f.nack.code, 'no_song');
});

test('★★ 海选曲按位置校验定数（14.6 / 14.7）', () => {
  addPlayers(10);
  firststand.startQualifier('test');

  const wrong = songAt(14.8);
  const bad = firststand.setQualifierSong(0, wrong.musicId, wrong.difficulty, 'test');
  assert.equal(bad.ok, false, '第 1 首只允许 14.6');
  assert.equal(bad.nack.code, 'level_out_of_range');

  const ok1 = songAt(14.6);
  assert.equal(firststand.setQualifierSong(0, ok1.musicId, ok1.difficulty, 'test').ok, true);
  assert.equal(firststand.snapshot().qualifier.songs[0].musicId, ok1.musicId);
});

test('★ 海选换曲会清掉该列分数（分数只对具体谱面有意义）', () => {
  addPlayers(10);
  firststand.startQualifier('test');
  const q1 = songAt(14.6);
  const q2 = songAt(14.7);
  firststand.setQualifierSong(0, q1.musicId, q1.difficulty, 'test');
  firststand.setQualifierSong(1, q2.musicId, q2.difficulty, 'test');

  const p = firststand.snapshot().players[0];
  firststand.setQualifierScore(p.id, 0, 1_000_000, 'test');
  firststand.setQualifierScore(p.id, 1, 1_000_000, 'test');
  assert.equal(firststand.snapshot().players[0].qualifierTotal, 2_000_000);

  const other = songAt(14.6, q1.musicId);
  assert.equal(firststand.setQualifierSong(0, other.musicId, other.difficulty, 'test').ok, true);
  const after = firststand.snapshot().players[0];
  assert.equal(after.qualifierScores[0], null, '换曲后该列分数清空');
  assert.equal(after.qualifierTotal, null, '总分回到未完成');
});

test('★★ 轮次开始不抽曲：所有格为空，且「随机」标签位也能手动录入', () => {
  toTop8();
  assert.equal(firststand.startRound('test').ok, true);
  const cur = firststand.snapshot().current;
  assert.ok(cur.matches.every((m) => m.songs.every((s) => !s.musicId)), '开始本轮时曲目位应全空');
  assert.equal(cur.matches[0].songs[0].mode, 'random', '第二轮的位置标签仍是「随机」');

  const pick = songAt(14.8);
  const r = firststand.setMatchSong(cur.matches[0].id, 0, pick.musicId, pick.difficulty, 'test');
  assert.equal(r.ok, true, r.nack?.msg);
  const after = firststand.snapshot().current.matches[0].songs[0];
  assert.equal(after.musicId, pick.musicId, '手动录入生效');
  assert.equal(after.mode, 'random', '标签保留，只是填了曲目');
});

test('★★ 轮次曲目仍然校验定数范围 + 同轮不可重复', () => {
  toTop8();
  firststand.startRound('test');
  const cur = firststand.snapshot().current;

  // 第二轮只允许 14.8
  const out = songAt(14.6);
  const bad = firststand.setMatchSong(cur.matches[0].id, 0, out.musicId, out.difficulty, 'test');
  assert.equal(bad.ok, false);
  assert.equal(bad.nack.code, 'level_out_of_range');

  const a = songAt(14.8);
  assert.equal(firststand.setMatchSong(cur.matches[0].id, 0, a.musicId, a.difficulty, 'test').ok, true);
  const dup = firststand.setMatchSong(cur.matches[1].id, 0, a.musicId, a.difficulty, 'test');
  assert.equal(dup.ok, false);
  assert.equal(dup.nack.code, 'duplicate_song');

  const b = songAt(14.8, a.musicId);
  assert.equal(firststand.setMatchSong(cur.matches[1].id, 0, b.musicId, b.difficulty, 'test').ok, true);
});
