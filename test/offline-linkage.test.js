/**
 * 模块 H 与其他画面的联动：线下赛总开关（offline.enabled）决定
 * 解说赛程条（match.ticker）与共享 schedule 写的是谁。
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_CFG = path.join(os.tmpdir(), `lp-link-cfg-${process.pid}.json`);
const TMP_OFF = path.join(os.tmpdir(), `lp-link-off-${process.pid}.json`);
const TMP_MATCH = path.join(os.tmpdir(), `lp-link-match-${process.pid}.json`);
const TMP_SCORE = path.join(os.tmpdir(), `lp-link-score-${process.pid}.json`);
const TMP_LIBS = path.join(os.tmpdir(), `lp-link-libs-${process.pid}.json`);
const TMP_MUSIC = path.join(os.tmpdir(), `lp-link-music-${process.pid}.json`);
process.env.LP_SCORE_FILE = TMP_SCORE;
process.env.LP_LIBRARIES_FILE = TMP_LIBS;

process.env.LP_CONFIG = TMP_CFG;
process.env.LP_OFFLINE_FILE = TMP_OFF;
process.env.LP_MATCH_FILE = TMP_MATCH;
process.env.LP_MUSIC_FILE = TMP_MUSIC;

const { patchConfig } = await import('../server/config.js');
const { getState, set } = await import('../server/state.js');
const offline = await import('../server/offline.js');
const match = await import('../server/match.js');
const score = await import('../server/score.js');
const pickshow = await import('../server/pickshow.js');
const libs = await import('../server/song-libraries.js');
const music = await import('../server/music.js');

before(async () => {
  fs.writeFileSync(TMP_MUSIC, JSON.stringify({
    genres: [],
    songs: Array.from({ length: 40 }, (_, i) => ({
      id: i + 1, name: `LinkSong${i + 1}`, artist: 'A', genre: 'ORIGINAL', cn: true, cover: '',
      difficulties: { master: Math.round((14.6 + (i % 10) * 0.1) * 10) / 10 },
    })),
  }), 'utf8');
  await music.load();
  offline.load();
});

after(() => {
  for (const f of [TMP_CFG, TMP_OFF, TMP_MATCH, TMP_SCORE, TMP_LIBS, TMP_MUSIC]) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
});

function setupTeams() {
  offline.reset({ actor: 'test' });
  offline.initTeams('test');
  offline.snapshot().teams.forEach((t, i) => offline.setTeam(t.id, { name: `Team${i + 1}` }, 'test'));
}

beforeEach(() => { setupTeams(); });

test('★★ 来源 = match 时，线下赛不碰 match.ticker', () => {
  patchConfig({ 'offline.enabled': false });
  offline.startSwissRound('test');
  const ticker = getState().match.ticker;
  assert.notEqual(ticker?.current, '', '线下赛不应该写 ticker');
  assert.notEqual(getState().schedule?.source, 'offline');
});

test('★★ 来源 = offline 时，线下赛把当前场次写进 match.ticker 与 schedule', () => {
  patchConfig({ 'offline.enabled': true });
  offline.startSwissRound('test');
  const st = getState();
  assert.equal(st.schedule?.source, 'offline');
  assert.match(st.schedule.label, / vs /, '赛程标签应包含对阵双方');
  assert.equal(st.match.ticker.current, st.schedule.label, '赛程条与共享 schedule 一致');
  assert.ok(st.match.ticker.updatedAt > 0);
});

test('★ 没有进行中的场次时，标签回退到阶段名', () => {
  patchConfig({ 'offline.enabled': true });
  offline.startSwissRound('test');
  offline.setCurrent(null);
  const st = getState();
  assert.equal(st.schedule.source, 'offline');
  assert.match(st.schedule.label, /瑞士轮|DAY1/, '没有当前场次时应显示阶段名');
});

test('★★ 比赛名称模式 = follow 时，本局名称取赛程标签', () => {
  patchConfig({ 'offline.enabled': true });
  offline.startSwissRound('test');
  const view = match.currentView();
  const sched = getState().schedule;
  assert.equal(view.nameFollowed, true, '应标记为跟随赛程');
  assert.equal(view.name, sched.label, '名称应与赛程标签一致');
  assert.notEqual(view.manualName, undefined, '手动填的名称仍要保留');

  // 切回手动：名称回到自己填的那个
  patchConfig({ 'offline.enabled': false });
  const manual = match.currentView();
  assert.equal(manual.nameFollowed, false);
  assert.equal(manual.name, manual.manualName);
});

test('★★ 即便 state.schedule 还是旧的，跟随赛程也能取到名字', () => {
  patchConfig({ 'offline.enabled': true });
  offline.startSwissRound('test');
  // 模拟「刚开启跟随、线下赛还没重新广播」的情况
  set('schedule', { source: 'match', label: '旧的名字', current: '', upcoming: '', at: 0 });
  const view = match.currentView();
  assert.equal(view.nameFollowed, true, '应直接从线下赛状态取到赛程名');
  assert.match(view.name, / vs /);
});

test('★ 名称模式 = follow 但赛程来源不是线下赛时，回退手动名称', () => {
  patchConfig({ 'offline.enabled': false });
  // 切回比赛计分后，由比赛模块重写一次 schedule（真实运行时也是它广播）
  match.refresh();
  const view = match.currentView();
  assert.equal(view.nameFollowed, false, '没有线下赛赛程时不应跟随');
  assert.equal(view.name, view.manualName);
});

test('★ 切回 match 来源后，线下赛不再覆盖 ticker', () => {
  patchConfig({ 'offline.enabled': true });
  offline.startSwissRound('test');
  const before = { ...getState().match.ticker };

  patchConfig({ 'offline.enabled': false });
  offline.setCurrent(null);      // 触发一次线下赛广播
  const after = getState().match.ticker;
  assert.equal(after.updatedAt, before.updatedAt, '切回 match 后线下赛不应再写 ticker');
  assert.equal(after.current, before.current, 'ticker 内容保持不变（由比赛计分模块接管）');
});

test('★★ pickshow 线下赛联动：选曲自动展开并推进 revealSeq，录分不重播，且带难度色', () => {
  const lib = libs.create('联动测试曲库', 'test');
  const items = music.search({ limit: 40 }).items.map((s) => ({ musicId: s.id, difficulty: 'master' }));
  libs.addSongs(lib.library.id, { songs: items }, 'test');
  patchConfig({ 'offline.enabled': true, 'offline.libDay1': lib.library.id });

  offline.startSwissRound('test');
  const cur = offline.snapshot().current;
  const op = offline.openPick(cur.id, 0, 'test');
  assert.equal(op.ok, true);
  assert.equal(pickshow.snapshot().revealed, false, '未选曲前保持待展示');

  const p0 = op.pick.pool[0];
  offline.selectPick(cur.id, 0, 'a', p0.musicId, p0.difficulty, 'test');
  const ps1 = pickshow.snapshot();
  assert.equal(ps1.source, 'offline');
  assert.equal(ps1.revealed, true, '收到选曲后自动展开');
  assert.ok(ps1.left[0].difficultyColor, '应携带难度色');
  const seq1 = ps1.revealSeq;

  // 录分不应推进 revealSeq
  offline.setSong(cur.id, 0, 0, p0.musicId, p0.difficulty, 'test');
  offline.setScore(cur.id, 'a', 0, 0, 1_005_000, 'test');
  const ps2 = pickshow.snapshot();
  assert.equal(ps2.revealSeq, seq1, '录分不应重播选曲展开动画');
});

test('★★ 接力赛联动（复活赛）：score / match / pickshow 均不串回普通模式', () => {
  patchConfig({ 'offline.enabled': true });
  match.start({ name: '普通局不应出现', force: true }, 'test');
  match.setSong(0, { musicId: 1, difficulty: 'master' }, 'test');

  // 打完瑞士轮并建复活赛（4 队接力赛）
  for (let r = 0; r < 3; r++) {
    const res = offline.startSwissRound('test');
    if (!res.ok) break;
    for (const m of offline.snapshot().swiss.rounds[r].matches) {
      m.series.forEach((ser, si) => {
        ser.songs.forEach((sg, i) => {
          const hit = music.search({ minLevel: sg.levelLimit.min, maxLevel: sg.levelLimit.max, limit: 1 }).items[0];
          offline.setSong(m.id, si, i, hit.id, 'master', 'test');
          offline.setScore(m.id, 'a', si, i, 1_005_000, 'test');
          offline.setScore(m.id, 'b', si, i, 1_000_000, 'test');
        });
      });
      offline.settle(m.id, 'test');
    }
  }
  assert.equal(offline.startRevival('test').ok, true);

  score.setColor('left', '#112233', 'test');
  const sc = score.snapshot();
  assert.equal(sc.source, 'offline');
  assert.equal(sc.left.color, '#112233', '比分条应保留自定义队色');
  assert.equal(sc.left.playerRole, '复活赛 · 4 队');

  const mv = match.currentView();
  assert.equal(mv.songs.length, 4, '接力赛应输出 4 首接力曲目而非普通局曲目');
  assert.notEqual(mv.songs[0].title, 'LinkSong1');

  const ps = pickshow.refresh();
  assert.equal(ps.source, 'offline');
  assert.equal(ps.left.length, 0, '接力赛不应串回普通局选曲');
});

test('★★★ 线下赛选曲池严格锁定在 DAY1/DAY2 自定义曲库内，绝不超范围', () => {
  // 全局曲库在 14.7–15.1 有 20 首曲目，这里自定义曲库只放入其中 5 首
  const inRange = music.search({ minLevel: 14.7, maxLevel: 15.1, difficulty: 'master', limit: 50 }).items;
  assert.ok(inRange.length >= 10, '测试曲库 14.7–15.1 应有足够曲目');
  const chosen5 = inRange.slice(0, 5);
  const outsider = inRange[5];

  const lib = libs.create('DAY1严格限定库', 'test');
  libs.addSongs(lib.library.id, { songs: chosen5.map((s) => ({ musicId: s.id, difficulty: 'master' })) }, 'test');
  patchConfig({ 'offline.enabled': true, 'offline.libDay1': lib.library.id });

  offline.startSwissRound('test');
  const cur = offline.snapshot().current;
  const op = offline.openPick(cur.id, 0, 'test');
  assert.equal(op.ok, true, op.nack?.msg);
  assert.equal(op.pick.library?.id, lib.library.id);
  assert.equal(op.pick.library?.name, 'DAY1严格限定库');
  assert.equal(op.pick.pool.length, 5, '选曲池必须严格等于自定义曲库内符合定数范围的 5 首，不能混入全库曲目');
  assert.deepEqual(
    op.pick.pool.map((x) => x.musicId).sort((a, b) => a - b),
    chosen5.map((s) => s.id).sort((a, b) => a - b),
  );

  // 选手尝试选一首虽然在 14.7–15.1 但不在自定义曲库里的歌 → 必须拒绝
  const bad = offline.selectPick(cur.id, 0, 'a', outsider.id, 'master', 'mpick');
  assert.equal(bad.ok, false);
  assert.equal(bad.nack?.code, 'bad_song');

  // 自定义曲库里该定数区间不足 4 首时 → 明确报错，绝不悄悄回退全库
  const tiny = libs.create('不足4首库', 'test');
  libs.addSongs(tiny.library.id, { songs: chosen5.slice(0, 2).map((s) => ({ musicId: s.id, difficulty: 'master' })) }, 'test');
  patchConfig({ 'offline.libDay1': tiny.library.id });
  const fail = offline.openPick(cur.id, 1, 'test');
  assert.equal(fail.ok, false);
  assert.equal(fail.nack?.code, 'no_library');
  assert.match(fail.nack?.msg || '', /不足|至少需要 4 首/);
});
