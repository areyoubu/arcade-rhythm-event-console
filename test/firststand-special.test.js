/**
 * 模块 G —— 两个特殊情况：
 *   1. 场上奇数 → 抽一个人打两场 1v1，其中一场是「特殊局」（他输了不掉血）
 *   2. 同轮多人出局 → 按出局时血量排名（-1 排在 -5 前面）；血量相同则加赛定名次
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_FS = path.join(os.tmpdir(), `lp-fs-special-${process.pid}.json`);
const TMP_MUSIC = path.join(os.tmpdir(), `lp-fs-special-music-${process.pid}.json`);
process.env.LP_FIRSTSTAND_FILE = TMP_FS;
process.env.LP_MUSIC_FILE = TMP_MUSIC;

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
});

function songAt(level, exceptId = null) {
  const found = music.search({ minLevel: level, maxLevel: level, limit: 20 });
  const s = (found.items || []).find((x) => x.id !== exceptId);
  assert.ok(s, `夹具里应该有 ${level} 的谱面`);
  const diff = Object.keys(s.difficulties).find((k) => s.difficulties[k] === level);
  return { musicId: s.id, difficulty: diff };
}

/** 建一场比赛：n 人报名 → 海选 → 取前 topN，返回 snapshot */
function setup({ players = 8, topN = 8, startHp = 80 } = {}) {
  firststand.setMeta({ eventName: 'Test', startHp, topN }, 'test');
  for (let i = 0; i < players; i++) {
    assert.equal(firststand.addPlayer({ name: `P${i + 1}` }, 'test').ok, true);
  }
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
  return firststand.snapshot();
}

/** 把当前轮所有空曲目位补齐 */
function fillSongs() {
  const cur = firststand.snapshot().current;
  const [lo, hi] = cur.spec.levelRange;
  const pool = music.search({ minLevel: lo, maxLevel: hi, limit: 90 });
  let k = 0;
  for (const m of cur.matches) {
    for (let i = 0; i < m.songs.length; i++) {
      if (m.songs[i]?.musicId) continue;
      const used = new Set(firststand.snapshot().current.matches
        .flatMap((x) => x.songs.map((s) => s.musicId)).filter(Boolean));
      let song = null;
      while (k < pool.items.length) {
        const c = pool.items[k++];
        if (!used.has(c.id)) { song = c; break; }
      }
      assert.ok(song, '可选曲目不够（夹具太小）');
      const diff = Object.keys(song.difficulties)
        .find((x) => song.difficulties[x] >= lo && song.difficulties[x] <= hi);
      assert.equal(firststand.setMatchSong(m.id, i, song.id, diff, 'test').ok, true);
    }
  }
}

/** 让 a 方赢、分差指定 */
function scoreMatch(m, diff = 1000) {
  for (let i = 0; i < m.songs.length; i++) {
    firststand.setMatchScore(m.id, 'a', i, 1_000_000 + diff, 'test');
    firststand.setMatchScore(m.id, 'b', i, 1_000_000, 'test');
  }
}

// ─────────────────────────────────────────────────────────────
// 1. 奇数：一个人打两场 + 特殊局
// ─────────────────────────────────────────────────────────────

test('★★ 场上奇数：有一个人的两场里标了一场「特殊局」', () => {
  setup({ players: 6, topN: 5 });         // 5 人进 8 强 → 奇数
  assert.equal(firststand.startRound('test').ok, true);
  const cur = firststand.snapshot().current;

  assert.equal(cur.matches.length, 3, '5 人 → 3 场');
  assert.ok(cur.doubleId, '记录打两场的人');
  const mine = cur.matches.filter((m) => m.aId === cur.doubleId || m.bId === cur.doubleId);
  assert.equal(mine.length, 2, '这个人出现在两场里');

  const specials = cur.matches.filter((m) => m.special);
  assert.equal(specials.length, 1, '只有一场是特殊局');
  assert.ok(specials[0].noDamageFor === cur.doubleId, '特殊局针对打两场的人');
});

test('★★ 特殊局：打两场的人输了 → 双方都不掉血', () => {
  setup({ players: 6, topN: 5 });
  firststand.startRound('test');
  fillSongs();
  const cur = firststand.snapshot().current;
  const special = cur.matches.find((m) => m.special);
  const other = cur.matches.find((m) => m !== special && (m.aId === cur.doubleId || m.bId === cur.doubleId));

  // 让打两场的人在这两场都输
  const loserIsA = special.aId === cur.doubleId;
  for (let i = 0; i < special.songs.length; i++) {
    firststand.setMatchScore(special.id, loserIsA ? 'a' : 'b', i, 1_000_000, 'test');
    firststand.setMatchScore(special.id, loserIsA ? 'b' : 'a', i, 1_002_000, 'test');
  }
  const r1 = firststand.settleMatch(special.id, 'test');
  assert.equal(r1.ok, true, r1.nack?.msg);
  assert.equal(r1.damage, 0, '特殊局输了不扣血');
  assert.equal(firststand.snapshot().players.find((p) => p.id === cur.doubleId).hp, 80, '血量不变');

  // 另一场输了照常扣血
  const losA = other.aId === cur.doubleId;
  for (let i = 0; i < other.songs.length; i++) {
    firststand.setMatchScore(other.id, losA ? 'a' : 'b', i, 1_000_000, 'test');
    firststand.setMatchScore(other.id, losA ? 'b' : 'a', i, 1_002_000, 'test');
  }
  const r2 = firststand.settleMatch(other.id, 'test');
  assert.equal(r2.ok, true, r2.nack?.msg);
  assert.ok(r2.damage > 0, '普通场照常扣血');
  assert.equal(firststand.snapshot().players.find((p) => p.id === cur.doubleId).hp, 80 - r2.damage);
});

test('★ 特殊局：对手输了照常扣血（不是免死金牌）', () => {
  setup({ players: 6, topN: 5 });
  firststand.startRound('test');
  fillSongs();
  const cur = firststand.snapshot().current;
  const special = cur.matches.find((m) => m.special);
  const doubleIsA = special.aId === cur.doubleId;

  // 让对手输
  for (let i = 0; i < special.songs.length; i++) {
    firststand.setMatchScore(special.id, doubleIsA ? 'a' : 'b', i, 1_002_000, 'test');
    firststand.setMatchScore(special.id, doubleIsA ? 'b' : 'a', i, 1_000_000, 'test');
  }
  const r = firststand.settleMatch(special.id, 'test');
  assert.equal(r.ok, true, r.nack?.msg);
  assert.ok(r.damage > 0, '对手输了要扣血');
  const oppId = doubleIsA ? special.bId : special.aId;
  assert.equal(firststand.snapshot().players.find((p) => p.id === oppId).hp, 80 - r.damage);
});

// ─────────────────────────────────────────────────────────────
// 2. 同轮多人出局：按出局血量排名 + 并列加赛
// ─────────────────────────────────────────────────────────────

test('★★ 出局时血量保留负数（-1 排在 -5 前面）', () => {
  // 5 血起，第二轮扣 5–10
  const st0 = setup({ players: 4, topN: 4, startHp: 5 });
  assert.equal(st0.alive.length, 4, '4 人全进');
  assert.equal(firststand.startRound('test').ok, true);
  fillSongs();
  const cur = firststand.snapshot().current;
  assert.equal(cur.matches.length, 2);

  // 第一场分差 700 → 扣 6 → 5-6 = -1
  scoreMatch(cur.matches[0], 700);
  assert.equal(firststand.settleMatch(cur.matches[0].id, 'test').ok, true);
  // 第二场分差 3000 → 扣 10（封顶）→ 5-10 = -5
  scoreMatch(cur.matches[1], 3000);
  assert.equal(firststand.settleMatch(cur.matches[1].id, 'test').ok, true);

  const st = firststand.snapshot();
  const out = st.eliminated;
  assert.equal(out.length, 2, '两场都有人出局');
  assert.deepEqual(out.map((p) => p.deathHp).sort((a, b) => b - a), [-1, -5], '出局血量保留负数');
  const order = firststand.finalOrder().filter((p) => p.eliminated).map((p) => p.deathHp);
  assert.ok(order[0] >= order[1], '出局血量高的排名靠前');
});

test('★★ 同血量出局 → 生成加赛；加赛不扣血，只分先后', () => {
  // 5 血起，两场都只差 <500 → 各扣 5 → 都死在 0，形成并列
  setup({ players: 4, topN: 4, startHp: 5 });
  firststand.startRound('test');
  fillSongs();
  const cur = firststand.snapshot().current;
  for (const m of cur.matches) {
    scoreMatch(m, 300);
    assert.equal(firststand.settleMatch(m.id, 'test').ok, true);
  }
  assert.equal(firststand.finishRound('test').ok, true);

  let st = firststand.snapshot();
  assert.ok(st.tiebreak, '并列应该生成加赛');
  assert.equal(st.tiebreak.groups.length, 1);
  assert.equal(st.tiebreak.groups[0].length, 2);
  assert.ok(st.eliminated.every((p) => p.needsTiebreak), '并列选手被标记');

  // 加赛没打完不能开下一轮
  const blocked = firststand.startRound('test');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.nack.code, 'tiebreak_pending');

  // 开一场加赛：曲目沿用本轮定数范围
  const t = firststand.startTiebreak('test');
  assert.equal(t.ok, true, t.nack?.msg);
  st = firststand.snapshot();
  const tb = st.tiebreak.matches[0];
  assert.equal(tb.tiebreak, true);
  assert.equal(tb.songs.length, cur.spec.songs, '加赛曲目数与本轮相同');

  // 录曲目 + 比分
  const [lo, hi] = cur.spec.levelRange;
  const pool = music.search({ minLevel: lo, maxLevel: hi, limit: 40 });
  let k = 0;
  for (let i = 0; i < tb.songs.length; i++) {
    let song = null;
    while (k < pool.items.length) {
      const c = pool.items[k++];
      const used = new Set(firststand.snapshot().current.matches
        .flatMap((x) => x.songs.map((s) => s.musicId)).filter(Boolean));
      if (!used.has(c.id)) { song = c; break; }
    }
    const diff = Object.keys(song.difficulties).find((x) => song.difficulties[x] >= lo && song.difficulties[x] <= hi);
    assert.equal(firststand.setMatchSong(tb.id, i, song.id, diff, 'test').ok, true);
  }
  for (let i = 0; i < tb.songs.length; i++) {
    firststand.setMatchScore(tb.id, 'a', i, 1_001_000, 'test');
    firststand.setMatchScore(tb.id, 'b', i, 1_000_000, 'test');
  }
  const before = firststand.snapshot().players.map((p) => p.hp);
  const settled = firststand.settleMatch(tb.id, 'test');
  assert.equal(settled.ok, true, settled.nack?.msg);
  assert.equal(settled.damage, 0, '加赛不扣血');
  assert.deepEqual(firststand.snapshot().players.map((p) => p.hp), before, '血量完全不变');

  // 结束加赛 → 下一轮放行
  assert.equal(firststand.finishTiebreak('test').ok, true);
  st = firststand.snapshot();
  assert.equal(st.tiebreak.done, true);
  const winner = st.players.find((p) => p.id === tb.aId);
  assert.equal(winner.tiebreakWins, 1);
  // finalOrder 返回的是内部对象，这里按 id 比较（snapshot 里是拷贝）
  const orderIds = firststand.finalOrder().map((p) => p.id);
  assert.ok(orderIds.indexOf(tb.aId) < orderIds.indexOf(tb.bId), '加赛胜者名次更靠前');

  const next = firststand.startRound('test');
  assert.equal(next.ok, true, next.nack?.msg);
});

test('★ 加赛没结算完时不能结束加赛', () => {
  setup({ players: 4, topN: 4, startHp: 5 });
  firststand.startRound('test');
  fillSongs();
  for (const m of firststand.snapshot().current.matches) {
    scoreMatch(m, 300);
    firststand.settleMatch(m.id, 'test');
  }
  firststand.finishRound('test');
  firststand.startTiebreak('test');
  const r = firststand.finishTiebreak('test');
  assert.equal(r.ok, false);
  assert.equal(r.nack.code, 'incomplete');
});

test('★ 海选淘汰的人一定排在 8 强之后', () => {
  setup({ players: 10, topN: 8 });   // 2 人海选出局
  const order = firststand.finalOrder();
  const qualOut = order.filter((p) => p.outStage === 'qualifier');
  assert.equal(qualOut.length, 2);
  // 8 强选手即便血量被扣成负，也排在最后两名之前
  const st = firststand.snapshot();
  const lastTwo = order.slice(-2).map((p) => p.name);
  assert.deepEqual(lastTwo.sort(), qualOut.map((p) => p.name).sort());
  void st;
});
