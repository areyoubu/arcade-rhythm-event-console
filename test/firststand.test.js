/**
 * 模块 G —— 线下直邀赛「First Stand」赛制。
 *
 * 守住四件事（现场最容易出错的地方）：
 *   · 扣血公式：最低扣血 + ⌊分差 ÷ 500⌋，并锁定在区间内；
 *   · 配对：第二轮按顺位固定 1v8/2v7/3v6/4v5，第三轮起抽签避开指定轮次；
 *   · 抽签卡死时先放开最早一轮的限制；
 *   · 血量归零即淘汰，剩 1 人即冠军；镜像局不计入对手黑名单。
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_FS = path.join(os.tmpdir(), `lp-firststand-${process.pid}.json`);
const TMP_MUSIC = path.join(os.tmpdir(), `lp-firststand-music-${process.pid}.json`);
process.env.LP_FIRSTSTAND_FILE = TMP_FS;
process.env.LP_MUSIC_FILE = TMP_MUSIC;

// 曲库：给每个定数都造几首，保证随机能抽到
const FIXTURE = {
  genres: [],
  songs: Array.from({ length: 40 }, (_, i) => {
    const lv = 14.5 + (i % 11) * 0.1;   // 14.5 – 15.5
    return {
      id: i + 1,
      name: `Song ${i + 1}`,
      artist: 'A',
      genre: 'ORIGINAL',
      cn: true,
      cover: '',
      difficulties: { master: Math.round(lv * 10) / 10 },
    };
  }),
};

const music = await import('../server/music.js');
const firststand = await import('../server/firststand.js');

before(async () => {
  fs.writeFileSync(TMP_MUSIC, JSON.stringify(FIXTURE), 'utf8');
  await music.load();
  firststand.load();
});

after(() => {
  try { firststand.shutdown(); } catch { /* ignore */ }
  for (const f of [TMP_FS, TMP_MUSIC]) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
});

function resetAll() {
  firststand.reset({ keepPlayers: false, actor: 'test' });
  firststand.setMeta({ eventName: 'Test', startHp: 80, topN: 8 }, 'test');
}

function addPlayers(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const r = firststand.addPlayer({ name: `P${i + 1}` }, 'test');
    assert.equal(r.ok, true, `加人失败：${r.nack?.msg}`);
    out.push(r.player);
  }
  return out;
}

beforeEach(() => { resetAll(); });

// ─────────────────────────────────────────────────────────────
// 扣血公式
// ─────────────────────────────────────────────────────────────

test('★★ 扣血 = 最低 + ⌊分差 ÷ 500⌋，并锁定在区间内', () => {
  const r = { min: 5, max: 10 };
  assert.equal(firststand.computeDamage(0, r), 5, '分差 0 → 最低扣血');
  assert.equal(firststand.computeDamage(499, r), 5, '不到 500 不加');
  assert.equal(firststand.computeDamage(500, r), 6, '正好 500 加 1');
  assert.equal(firststand.computeDamage(3000, r), 10, '封顶');
  assert.equal(firststand.computeDamage(999999, r), 10, '超远分差也不超过上限');

  const big = { min: 15, max: 25 };
  assert.equal(firststand.computeDamage(2000, big), 19);
  assert.equal(firststand.computeDamage(10000, big), 25);
});

test('★ 扣血区间非法时自我修正（max < min 时按 min 处理）', () => {
  assert.equal(firststand.computeDamage(0, { min: 10, max: 5 }), 10);
  assert.equal(firststand.computeDamage(0, null), 0);
});

// ─────────────────────────────────────────────────────────────
// 配对
// ─────────────────────────────────────────────────────────────

function mk(id, opponents = {}) { return { id, opponents }; }

test('★★ 抽签会避开指定轮次的对手', () => {
  // 4 人，第 2 轮 1-2 / 3-4 打过；第 3 轮只能 1-3 / 1-4 之类
  const players = [
    mk('1', { 2: ['2'] }),
    mk('2', { 2: ['1'] }),
    mk('3', { 2: ['4'] }),
    mk('4', { 2: ['3'] }),
  ];
  for (let i = 0; i < 30; i++) {
    const r = firststand.drawPairing(players, [2]);
    assert.equal(r.pairs.length, 2, '应该配出两场');
    for (const [a, b] of r.pairs) {
      const bad = (a === '1' && b === '2') || (a === '2' && b === '1')
        || (a === '3' && b === '4') || (a === '4' && b === '3');
      assert.equal(bad, false, `不该出现第 2 轮的重逢：${a} vs ${b}`);
    }
    assert.equal(r.relaxed.length, 0, '不该放宽');
  }
});

test('★★ 抽签卡死时优先放开最早一轮的限制', () => {
  // 2 人，第 2、3 轮都打过 —— 必须从最早的第 2 轮开始放宽
  const players = [mk('1', { 2: ['2'], 3: ['2'] }), mk('2', { 2: ['1'], 3: ['1'] })];
  const r = firststand.drawPairing(players, [2, 3]);
  assert.equal(r.pairs.length, 1);
  assert.equal(r.relaxed[0], 2, '第一个被放宽的必须是最早的第 2 轮');
  assert.deepEqual(r.pairs[0].slice().sort(), ['1', '2']);
});

test('★★ 只需放宽一轮时不会多放宽', () => {
  /*
   * 4 人构造一个「只放宽第 2 轮就够」的局面：
   *   第 2 轮：1-2、3-4
   *   第 3 轮：1-3、1-4、2-3、2-4（交叉全打过）
   * 同时避开 {2,3} 时无解；只放开第 2 轮 → 1-2 / 3-4 合法，立刻可解。
   */
  const players = [
    mk('1', { 2: ['2'], 3: ['3', '4'] }),
    mk('2', { 2: ['1'], 3: ['3', '4'] }),
    mk('3', { 2: ['4'], 3: ['1', '2'] }),
    mk('4', { 2: ['3'], 3: ['1', '2'] }),
  ];
  const r = firststand.drawPairing(players, [2, 3]);
  assert.equal(r.pairs.length, 2);
  assert.deepEqual(r.relaxed, [2], '只放宽最早的第 2 轮就够了');
});

test('★★ 人数为奇数：抽一个人打两场，其余人两两配（不再轮空）', () => {
  const players = [mk('1'), mk('2'), mk('3'), mk('4'), mk('5')];
  const r = firststand.drawPairing(players, []);
  assert.equal(r.pairs.length, 3, '5 人 → 3 场（其中一个人打两场）');
  assert.ok(r.doubleId, '应该有人打两场');

  const mine = r.pairs.filter(([a, b]) => a === r.doubleId || b === r.doubleId);
  assert.equal(mine.length, 2, '打两场的人出现两次');
  assert.equal(new Set(r.pairs.flat()).size, 5, '五个人都要出场');

  assert.ok(Number.isInteger(r.specialIndex), '要指定一场特殊局');
  assert.ok(r.pairs[r.specialIndex].includes(r.doubleId), '特殊局必须是打两场那个人的一场');
});

test('★ avoidRoundsFor：配置写死优先，否则取最近 3 轮', () => {
  assert.deepEqual(firststand.avoidRoundsFor({ avoidRounds: [2, 3] }, 4), [2, 3]);
  assert.deepEqual(firststand.avoidRoundsFor({ avoidRounds: null }, 7), [6, 5, 4]);
  assert.deepEqual(firststand.avoidRoundsFor({ avoidRounds: null }, 3), [2], '第 3 轮只看第 2 轮');
});

// ─────────────────────────────────────────────────────────────
// 赛程
// ─────────────────────────────────────────────────────────────

/** 按定数范围找一首曲子，返回 { musicId, difficulty } */
function songAt(level) {
  const found = music.search({ minLevel: level, maxLevel: level, limit: 1 });
  assert.ok(found.items.length, `夹具里应该有 ${level} 的谱面`);
  const s = found.items[0];
  const diff = Object.keys(s.difficulties).find((k) => s.difficulties[k] === level);
  return { musicId: s.id, difficulty: diff };
}

function toTop8() {
  addPlayers(10);
  const r = firststand.startQualifier('test');
  assert.equal(r.ok, true, r.nack?.msg);
  // 海选曲目现在由导播录入（现场用随机选曲大屏抽）
  const q1 = songAt(14.6);
  const q2 = songAt(14.7);
  assert.equal(firststand.setQualifierSong(0, q1.musicId, q1.difficulty, 'test').ok, true);
  assert.equal(firststand.setQualifierSong(1, q2.musicId, q2.difficulty, 'test').ok, true);

  const st = firststand.snapshot();
  // 录分：按名字顺序给分，P1 最高
  st.players.forEach((p, i) => {
    const base = 1_000_000 - i * 10_000;
    firststand.setQualifierScore(p.id, 0, base, 'test');
    firststand.setQualifierScore(p.id, 1, base, 'test');
  });
  const f = firststand.finishQualifier('test');
  assert.equal(f.ok, true, f.nack?.msg);
  return firststand.snapshot();
}

/** 把当前轮所有空曲目位按定数范围补齐（同轮不重复） */
function fillRoundSongs() {
  const st = firststand.snapshot();
  const cur = st.current;
  const [lo, hi] = cur.spec.levelRange;
  const pool = music.search({ minLevel: lo, maxLevel: hi, limit: 80 });
  let k = 0;
  for (const m of cur.matches) {
    for (let i = 0; i < m.songs.length; i++) {
      if (m.songs[i]?.musicId) continue;
      const used = new Set(firststand.snapshot().current.matches
        .flatMap((x) => x.songs.map((s) => s.musicId)).filter(Boolean));
      // 找一首没用过的
      let song = null;
      while (k < pool.items.length) {
        const cand = pool.items[k++];
        if (!used.has(cand.id)) { song = cand; break; }
      }
      assert.ok(song, '范围内可选曲目不够（夹具太小）');
      const diff = Object.keys(song.difficulties)
        .find((x) => song.difficulties[x] >= lo && song.difficulties[x] <= hi);
      const r = firststand.setMatchSong(m.id, i, song.id, diff, 'test');
      assert.equal(r.ok, true, `录入曲目失败：${r.nack?.msg}`);
    }
  }
}

test('★★ 海选：按总分取前 8，顺位 1–8，淘汰者血量归零', () => {
  const st = toTop8();
  const alive = st.alive;
  assert.equal(alive.length, 8, '前 8 晋级');
  assert.equal(st.eliminated.length, 2, '后 2 名淘汰');
  assert.deepEqual(alive.map((p) => p.seed), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(alive.every((p) => p.hp === 80), '进 8 强时满血');
  assert.ok(st.eliminated.every((p) => p.hp === 0 && p.eliminated));
});

test('★★ 第二轮：按顺位固定配对 1v8 / 2v7 / 3v6 / 4v5', () => {
  toTop8();
  const r = firststand.startRound('test');
  assert.equal(r.ok, true, r.nack?.msg);
  const cur = firststand.snapshot().current;
  assert.equal(cur.roundNo, 2);
  const bySeed = new Map(firststand.snapshot().players.map((p) => [p.id, p.seed]));
  const pairs = cur.matches.map((m) => [bySeed.get(m.aId), bySeed.get(m.bId)].sort((a, b) => a - b));
  const want = [[1, 8], [2, 7], [3, 6], [4, 5]];
  assert.deepEqual(pairs, want);
});

test('★★ 结算：低分方扣血，扣血量按分差算；血量归零即淘汰', () => {
  toTop8();
  firststand.startRound('test');
  fillRoundSongs();
  const cur = firststand.snapshot().current;
  const m = cur.matches[0];

  // 分数：a 赢 2000 分 → 扣除 min 5 + 4 = 9（第二轮 range 5–10）
  firststand.setMatchScore(m.id, 'a', 0, 1_002_000, 'test');
  firststand.setMatchScore(m.id, 'b', 0, 1_000_000, 'test');
  const r = firststand.settleMatch(m.id, 'test');
  assert.equal(r.ok, true, r.nack?.msg);
  assert.equal(r.damage, 9);
  const loser = firststand.snapshot().players.find((p) => p.id === m.bId);
  assert.equal(loser.hp, 80 - 9, '败者掉 9 血');
});

test('★ 总分相同时拒绝结算（交给裁判判定）', () => {
  toTop8();
  firststand.startRound('test');
  fillRoundSongs();
  const m = firststand.snapshot().current.matches[0];
  firststand.setMatchScore(m.id, 'a', 0, 1_000_000, 'test');
  firststand.setMatchScore(m.id, 'b', 0, 1_000_000, 'test');
  const r = firststand.settleMatch(m.id, 'test');
  assert.equal(r.ok, false);
  assert.equal(r.nack.code, 'tie');
});

test('★ 撤销结算会把血量还回去，并清掉黑名单', () => {
  toTop8();
  firststand.startRound('test');
  fillRoundSongs();
  const m = firststand.snapshot().current.matches[0];
  firststand.setMatchScore(m.id, 'a', 0, 1_000_000, 'test');
  firststand.setMatchScore(m.id, 'b', 0, 500_000, 'test');
  firststand.settleMatch(m.id, 'test');
  let st = firststand.snapshot();
  assert.equal(st.players.find((p) => p.id === m.bId).hp, 70);

  firststand.undoMatch(m.id, 'test');
  st = firststand.snapshot();
  assert.equal(st.players.find((p) => p.id === m.bId).hp, 80, '血量回退');
  assert.deepEqual(st.players.find((p) => p.id === m.bId).opponents[2] || [], [], '对手记录清掉');
});

test('★★ 第三轮抽签避开第二轮对手；定数越界会被拒绝', () => {
  toTop8();
  firststand.startRound('test');
  fillRoundSongs();
  // 第一场用一边倒的比分快速结算，避免有人被淘汰
  for (const m of firststand.snapshot().current.matches) {
    firststand.setMatchScore(m.id, 'a', 0, 1_000_000, 'test');
    firststand.setMatchScore(m.id, 'b', 0, 999_000, 'test');
    firststand.settleMatch(m.id, 'test');
  }
  assert.equal(firststand.finishRound('test').ok, true);

  const r2 = firststand.startRound('test');
  assert.equal(r2.ok, true, r2.nack?.msg);
  fillRoundSongs();
  const st = firststand.snapshot();
  assert.equal(st.current.roundNo, 3);

  // 第 3 轮不该再出现第 2 轮的对手
  const seedOf = new Map(st.players.map((p) => [p.id, p.seed]));
  for (const m of st.current.matches) {
    const a = st.players.find((p) => p.id === m.aId);
    const faced = a.opponents[2] || [];
    if (m.bId) assert.ok(!faced.includes(m.bId), `第 3 轮不能重赛第 2 轮对手：${m.aId} vs ${m.bId}`);
    void seedOf;
  }

  // 第 4 轮是自选 14.9–15.1：拿一首 15.5 的来试，应该被拒
  const high = music.search({ minLevel: 15.4, maxLevel: 15.6, limit: 1 });
  assert.ok(high.items.length, '夹具里应该有 15.5 的谱面');
  const highSong = high.items[0];
  const diff = Object.keys(highSong.difficulties).find((k) => highSong.difficulties[k] >= 15.4);
  // 先推进到第 4 轮
  for (const m of st.current.matches) {
    firststand.setMatchScore(m.id, 'a', 0, 1_000_000, 'test');
    firststand.setMatchScore(m.id, 'b', 0, 999_000, 'test');
    firststand.settleMatch(m.id, 'test');
  }
  firststand.finishRound('test');
  assert.equal(firststand.startRound('test').ok, true);
  const r4 = firststand.snapshot().current;
  assert.equal(r4.roundNo, 4);
  const bad = firststand.setMatchSong(r4.matches[0].id, 0, highSong.id, diff, 'test');
  assert.equal(bad.ok, false);
  assert.equal(bad.nack.code, 'level_out_of_range');
});
