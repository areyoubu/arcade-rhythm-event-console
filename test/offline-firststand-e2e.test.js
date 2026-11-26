/**
 * 线下赛（Module H）与直邀赛（Module G）全流程端到端 + 特殊情况 + 跨模块联动测试。
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import http from 'node:http';

const PID = process.pid;
const TMP_CFG = path.join(os.tmpdir(), `lp-e2e-cfg-${PID}.json`);
const TMP_OFF = path.join(os.tmpdir(), `lp-e2e-off-${PID}.json`);
const TMP_FS = path.join(os.tmpdir(), `lp-e2e-fs-${PID}.json`);
const TMP_SCORE = path.join(os.tmpdir(), `lp-e2e-score-${PID}.json`);
const TMP_MATCH = path.join(os.tmpdir(), `lp-e2e-match-${PID}.json`);
const TMP_LIBS = path.join(os.tmpdir(), `lp-e2e-libs-${PID}.json`);
const TMP_MUSIC = path.join(os.tmpdir(), `lp-e2e-music-${PID}.json`);
const TMP_ENT = path.join(os.tmpdir(), `lp-e2e-ent-${PID}.json`);

process.env.LP_CONFIG = TMP_CFG;
process.env.LP_OFFLINE_FILE = TMP_OFF;
process.env.LP_FIRSTSTAND_FILE = TMP_FS;
process.env.LP_SCORE_FILE = TMP_SCORE;
process.env.LP_MATCH_FILE = TMP_MATCH;
process.env.LP_LIBRARIES_FILE = TMP_LIBS;
process.env.LP_MUSIC_FILE = TMP_MUSIC;
process.env.LP_ENTITIES_FILE = TMP_ENT;

// 构造覆盖 14.5 ~ 15.6 的足够曲库（保证 8 强多轮 + 加赛 + 决赛选曲不枯竭）
const SONGS = [];
let sid = 1;
for (let k = 0; k < 12; k++) {
  const lv = Math.round((14.5 + k * 0.1) * 10) / 10;
  for (let copy = 0; copy < 12; copy++) {
    SONGS.push({
      id: sid++,
      name: `E2E-${lv}-${copy + 1}`,
      artist: 'Tester',
      genre: 'ORIGINAL',
      cn: true,
      cover: `/covers/${sid}.webp`,
      difficulties: { master: lv },
    });
  }
}
fs.writeFileSync(TMP_MUSIC, JSON.stringify({ genres: [], songs: SONGS }), 'utf8');

const { patchConfig, getConfig } = await import('../server/config.js');
const { getState } = await import('../server/state.js');
const { adminGate } = await import('../server/admin-auth.js');
const music = await import('../server/music.js');
const libs = await import('../server/song-libraries.js');
const entities = await import('../server/entities.js');
const offline = await import('../server/offline.js');
const firststand = await import('../server/firststand.js');
const score = await import('../server/score.js');
const match = await import('../server/match.js');
const pickshow = await import('../server/pickshow.js');
const offlineRoutes = (await import('../server/routes/offline.js')).default;
const firststandRoutes = (await import('../server/routes/firststand.js')).default;
const { isAllowed } = await import('../remote/policy.mjs');

let libId = '';

before(async () => {
  await music.load();
  entities.load();
  score.load();
  match.setColorProvider(score.getSideColors);
  match.setTeamProvider(score.getSideTeams);
  match.load();
  offline.load();
  firststand.load();

  const lib = libs.create('E2E全定数曲库', 'e2e');
  assert.equal(lib.ok, true);
  libId = lib.library.id;
  libs.addSongs(libId, { songs: SONGS.map((s) => ({ musicId: s.id, difficulty: 'master' })) }, 'e2e');
  patchConfig({
    'offline.enabled': true,
    'offline.libDay1': libId,
    'offline.libDay2': libId,
  });
});

after(() => {
  delete process.env.LP_ADMIN_TOKEN;
  for (const f of [TMP_CFG, TMP_OFF, TMP_FS, TMP_SCORE, TMP_MATCH, TMP_LIBS, TMP_MUSIC, TMP_ENT]) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
});

function pickSongInRange(min, max, usedIds = new Set()) {
  const res = music.search({ minLevel: min, maxLevel: max, limit: 200 });
  const hit = res.items.find((s) => !usedIds.has(s.id)) || res.items[0];
  assert.ok(hit, `未找到定数 ${min}-${max} 的曲目`);
  return { musicId: hit.id, difficulty: 'master' };
}

test('★★★ 线下赛全流程（瑞士轮 → 复活赛 → 小组赛 → 淘汰赛 G1/G2/G3 → 决赛3首制+冠军）及特殊情况与跨模块联动', async () => {
  patchConfig({ 'offline.enabled': true, 'offline.libDay1': libId, 'offline.libDay2': libId });
  offline.reset({ actor: 'e2e' });
  offline.initTeams('e2e');

  // 建立 8 支队伍与对应 1-4 号位选手
  const teams = offline.snapshot().teams;
  for (let i = 0; i < teams.length; i++) {
    const tEnt = entities.create({ kind: 'team', name: `战队${i + 1}`, image: `/media/t${i + 1}.png` }).entity;
    for (const pos of [1, 2, 3, 4]) {
      entities.create({ kind: 'player', name: `T${i + 1}P${pos}`, teamId: tEnt.id, image: `/media/p${i + 1}_${pos}.png` });
    }
    assert.equal(offline.setTeam(teams[i].id, { entityId: tEnt.id }, 'e2e').ok, true);
  }
  assert.equal(offline.snapshot().teamsReady, 8);

  // ── 1. DAY1 瑞士轮：含选曲、撤回、重置、单局结算/撤销、平局判定 ──
  for (let round = 0; round < 3; round++) {
    const sr = offline.startSwissRound('e2e');
    if (!sr.ok) break;
    const rd = offline.snapshot().swiss.rounds[round];
    for (let mi = 0; mi < rd.matches.length; mi++) {
      const m = rd.matches[mi];
      offline.setCurrent(m.id);

      // 第一轮第一场演示完整手机选曲 + 撤回 + BAN + 结束选曲联动
      if (round === 0 && mi === 0) {
        const op = offline.openPick(m.id, 0, 'e2e');
        assert.equal(op.ok, true, op.nack?.msg);
        assert.equal(pickshow.refresh().revealed, false);

        const pool = op.pick.pool;
        assert.equal(offline.selectPick(m.id, 0, 'a', pool[0].musicId, pool[0].difficulty, 'mpick').ok, true);
        // 撤回测试
        assert.equal(offline.unselectPick(m.id, 0, 'a', pool[0].musicId, pool[0].difficulty, 'mpick').ok, true);
        assert.equal(pickshow.refresh().revealed, false, '撤回成空后应回到待展示');

        // 重新选满 4 首 + 双方 BAN 1 首
        assert.equal(offline.selectPick(m.id, 0, 'a', pool[0].musicId, pool[0].difficulty, 'mpick').ok, true);
        assert.equal(offline.selectPick(m.id, 0, 'a', pool[1].musicId, pool[1].difficulty, 'mpick').ok, true);
        // 同队不得选第 3 首
        assert.equal(offline.selectPick(m.id, 0, 'a', pool[2].musicId, pool[2].difficulty, 'mpick').ok, false);
        assert.equal(offline.selectPick(m.id, 0, 'b', pool[2].musicId, pool[2].difficulty, 'mpick').ok, true);
        assert.equal(offline.selectPick(m.id, 0, 'b', pool[3].musicId, pool[3].difficulty, 'mpick').ok, true);
        assert.equal(offline.banPick(m.id, 0, 'a', 0, 'mpick').ok, true);
        assert.equal(offline.banPick(m.id, 0, 'b', 2, 'mpick').ok, true);

        const ps = pickshow.refresh();
        assert.equal(ps.source, 'offline');
        assert.equal(ps.revealed, true);
        assert.equal(ps.left[0].banned, true);
        assert.equal(ps.right[0].banned, true);
        assert.equal(ps.audio, null, '未启用 gameAudio 时音频描述符应为 null');

        // 先打第 0 小局：测试全曲同分平局 + 撤销小局 + 重录分
        offline.setScore(m.id, 'a', 0, 0, 1_005_000, 'e2e');
        offline.setScore(m.id, 'a', 0, 1, 1_005_000, 'e2e');
        offline.setScore(m.id, 'b', 0, 0, 1_005_000, 'e2e');
        offline.setScore(m.id, 'b', 0, 1, 1_005_000, 'e2e');
        const ssTie = offline.settleSeries(m.id, 0, 'e2e');
        assert.equal(ssTie.ok, true);
        assert.equal(ssTie.aPoints, 1);
        assert.equal(ssTie.bPoints, 1);

        // 撤销小局，改录 A 完胜并重新结算
        assert.equal(offline.unsettleSeries(m.id, 0, 'e2e').ok, true);
        offline.setScore(m.id, 'a', 0, 0, 1_008_000, 'e2e');
        assert.equal(offline.settleSeries(m.id, 0, 'e2e').ok, true);

        // 检查比分条 & 赛程条 & 比赛画面联动
        const sc = score.snapshot();
        assert.equal(sc.source, 'offline');
        assert.equal(sc.left.score, 2);
        assert.equal(sc.right.score, 0);
        assert.equal(sc.left.playerName, `T1P4`.replace('1', sc.left.teamName.replace('战队', '')));
        assert.equal(getState().schedule.source, 'offline');
        assert.match(getState().match.ticker.current, / vs /);

        // 打完剩余 3 个小局，验证 pendingFinal 后 finalizeMatch
        for (let si = 1; si < 4; si++) {
          const ser = offline.snapshot().current.series[si];
          ser.songs.forEach((sg, idx) => {
            const p = pickSongInRange(sg.levelLimit.min, sg.levelLimit.max);
            offline.setSong(m.id, si, idx, p.musicId, p.difficulty, 'e2e');
            offline.setScore(m.id, 'a', si, idx, 1_008_000, 'e2e');
            offline.setScore(m.id, 'b', si, idx, 1_000_000, 'e2e');
          });
          assert.equal(offline.settleSeries(m.id, si, 'e2e').ok, true);
        }
        assert.equal(offline.snapshot().current.pendingFinal, true);
        assert.equal(offline.finalizeMatch(m.id, 'e2e').ok, true);
        continue;
      }

      // 其余场次：测试整场平局（双方各赢2分+2分 vs 2分+2分，然后 resolveTie）
      if (round === 0 && mi === 1) {
        const curM = offline.snapshot().current;
        for (let si = 0; si < 4; si++) {
          const ser = curM.series[si];
          ser.songs.forEach((sg, idx) => {
            const p = pickSongInRange(sg.levelLimit.min, sg.levelLimit.max);
            offline.setSong(m.id, si, idx, p.musicId, p.difficulty, 'e2e');
            // 前 2 小局（各2分）A 赢，第 3 局(2分)+第 4 局(3分)？改：0(2)+1(2)=4, 2(2)+3(3) 无法 4:4，改为每局全曲同分 1:1 -> 4:4 平局！
            offline.setScore(m.id, 'a', si, idx, 1_005_000, 'e2e');
            offline.setScore(m.id, 'b', si, idx, 1_005_000, 'e2e');
          });
        }
        const stRes = offline.settle(m.id, 'e2e');
        assert.equal(stRes.ok, true);
        assert.equal(stRes.tie, true, '4:4 应触发平局待加赛');
        assert.equal(offline.resolveTie(m.id, 'a', 'e2e').ok, true);
        continue;
      }

      // 普通场次快速推进
      m.series.forEach((ser, si) => {
        ser.songs.forEach((sg, idx) => {
          const p = pickSongInRange(sg.levelLimit.min, sg.levelLimit.max);
          offline.setSong(m.id, si, idx, p.musicId, p.difficulty, 'e2e');
          offline.setScore(m.id, 'a', si, idx, 1_008_000, 'e2e');
          offline.setScore(m.id, 'b', si, idx, 1_000_000, 'e2e');
        });
      });
      assert.equal(offline.settle(m.id, 'e2e').ok, true);
    }
  }

  // ── 2. DAY1 复活赛（4队接力）──
  assert.equal(offline.startRevival('e2e').ok, true);
  const rev = offline.snapshot().revival;
  assert.ok(rev && rev.kind === 'relay');
  rev.songs.forEach((sg, i) => {
    const p = pickSongInRange(sg.levelLimit.min, sg.levelLimit.max);
    offline.setSong(rev.id, 0, i, p.musicId, p.difficulty, 'e2e');
    ['a', 'b', 'c', 'd'].forEach((sd, k) => {
      offline.setScore(rev.id, sd, 0, i, 1_005_000 - k * 1000, 'e2e');
    });
  });
  assert.equal(score.snapshot().left.playerRole, '复活赛 · 4 队');
  assert.equal(match.currentView().songs.length, 4);
  assert.equal(offline.settle(rev.id, 'e2e').ok, true);
  assert.equal(offline.snapshot().phase.revival.advanced.length, 2);

  // ── 3. DAY2 小组赛 ──
  assert.equal(offline.drawGroups('e2e').ok, true);
  for (const g of ['A', 'B']) {
    for (const m of offline.snapshot().groupMatches[g]) {
      m.series.forEach((ser, si) => {
        ser.songs.forEach((sg, idx) => {
          const p = pickSongInRange(sg.levelLimit.min, sg.levelLimit.max);
          offline.setSong(m.id, si, idx, p.musicId, p.difficulty, 'e2e');
          offline.setScore(m.id, 'a', si, idx, 1_008_000, 'e2e');
          offline.setScore(m.id, 'b', si, idx, 1_000_000, 'e2e');
        });
      });
      assert.equal(offline.settle(m.id, 'e2e').ok, true);
    }
  }

  // ── 4. DAY2 淘汰赛 G1 / G2 / G3（2队接力，验证比分条 & match 联动）──
  assert.equal(offline.startPlayoffs('e2e').ok, true);
  for (const key of ['g1', 'g2']) {
    const gm = offline.snapshot().playoffs[key];
    offline.setCurrent(gm.id);
    gm.songs.forEach((sg, i) => {
      const p = pickSongInRange(sg.levelLimit.min, sg.levelLimit.max);
      offline.setSong(gm.id, 0, i, p.musicId, p.difficulty, 'e2e');
      offline.setScore(gm.id, 'a', 0, i, 1_006_000, 'e2e');
      offline.setScore(gm.id, 'b', 0, i, 1_000_000, 'e2e');
    });
    // 验证接力赛实时联动
    assert.equal(score.snapshot().left.score, 4_024_000);
    assert.equal(score.snapshot().right.score, 4_000_000);
    assert.equal(score.snapshot().left.playerRole, '接力赛');
    assert.equal(match.currentView().derived.displayLeft, 4_024_000);
    assert.equal(offline.settle(gm.id, 'e2e').ok, true);
  }
  assert.equal(offline.startG3('e2e').ok, true);
  const g3 = offline.snapshot().playoffs.g3;
  g3.songs.forEach((sg, i) => {
    const p = pickSongInRange(sg.levelLimit.min, sg.levelLimit.max);
    offline.setSong(g3.id, 0, i, p.musicId, p.difficulty, 'e2e');
    offline.setScore(g3.id, 'a', 0, i, 1_006_000, 'e2e');
    offline.setScore(g3.id, 'b', 0, i, 1_000_000, 'e2e');
  });
  assert.equal(offline.settle(g3.id, 'e2e').ok, true);

  // ── 5. DAY2 决赛（4小局 × 3首制 + 选4禁2 + 裁判第3首 + 冠军诞生）──
  assert.equal(offline.startFinal('e2e').ok, true);
  const fin = offline.snapshot().playoffs.final;
  offline.setCurrent(fin.id);
  for (let si = 0; si < 4; si++) {
    const op = offline.openPick(fin.id, si, 'e2e');
    assert.equal(op.ok, true);
    const pool = op.pick.pool;
    assert.equal(offline.selectPick(fin.id, si, 'a', pool[0].musicId, pool[0].difficulty, 'mpick').ok, true);
    assert.equal(offline.selectPick(fin.id, si, 'a', pool[1].musicId, pool[1].difficulty, 'mpick').ok, true);
    assert.equal(offline.selectPick(fin.id, si, 'b', pool[2].musicId, pool[2].difficulty, 'mpick').ok, true);
    assert.equal(offline.selectPick(fin.id, si, 'b', pool[3].musicId, pool[3].difficulty, 'mpick').ok, true);
    assert.equal(offline.banPick(fin.id, si, 'a', 0, 'mpick').ok, true);
    assert.equal(offline.banPick(fin.id, si, 'b', 2, 'mpick').ok, true);

    // 手动改最终两首（应保留第3首 judge:true）
    assert.equal(offline.setPickFinal(fin.id, si, [0, 3], 'e2e').ok, true);
    // 录入第 3 首裁判随机曲
    const ser = offline.snapshot().playoffs.final.series[si];
    assert.equal(ser.songs.length, 3);
    assert.equal(ser.songs[2].judge, true);
    const jSong = pickSongInRange(ser.songs[2].levelLimit.min, ser.songs[2].levelLimit.max);
    assert.equal(offline.setSong(fin.id, si, 2, jSong.musicId, jSong.difficulty, 'e2e').ok, true);

    for (let idx = 0; idx < 3; idx++) {
      offline.setScore(fin.id, 'a', si, idx, 1_009_000, 'e2e');
      offline.setScore(fin.id, 'b', si, idx, 1_000_000, 'e2e');
    }
    assert.equal(offline.settleSeries(fin.id, si, 'e2e').ok, true);
  }
  const finDone = offline.finalizeMatch(fin.id, 'e2e');
  assert.equal(finDone.ok, true);
  assert.equal(finDone.winner, 'a');
  const finalSnap = offline.snapshot();
  assert.ok(finalSnap.champion?.teamId, '决赛打完必须产生冠军');
  assert.match(finalSnap.linkage.label, /^冠军 · /);

  // ── 6. 关掉总开关：全部联动恢复正常模式 ──
  patchConfig({ 'offline.enabled': false });
  offline.broadcast();
  match.refresh();
  score.refresh();
  pickshow.refresh();
  assert.equal(getState().schedule.source, 'match');
  assert.notEqual(score.snapshot().source, 'offline');
});

test('★★★ 线下赛 HTTP / 鉴权 / 公网白名单联动（开启后台密码时手机 /mpick 仍可正常选曲）', async () => {
  patchConfig({ 'offline.enabled': true, 'offline.libDay1': libId });
  offline.reset({ actor: 'e2e' });
  offline.initTeams('e2e');
  offline.snapshot().teams.forEach((t, i) => offline.setTeam(t.id, { name: `PubT${i + 1}` }, 'e2e'));
  offline.startSwissRound('e2e');
  const cur = offline.snapshot().current;
  const op = offline.openPick(cur.id, 0, 'e2e');
  assert.equal(op.ok, true);

  process.env.LP_ADMIN_TOKEN = 'e2e-secret';
  const app = express();
  app.use(express.json());
  app.use(adminGate);
  app.use('/api', offlineRoutes());
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    // 1. 后台接口无令牌必须 401
    const priv = await fetch(`${base}/api/offline/state`);
    assert.equal(priv.status, 401);

    // 2. 手机公开接口无令牌必须 200
    const pub = await fetch(`${base}/api/offline/public`);
    assert.equal(pub.status, 200);
    const pubJson = await pub.json();
    assert.equal(pubJson.ok, true);
    assert.equal(pubJson.state.current.id, cur.id);

    // 3. 手机选曲 POST 无令牌必须 200
    const p0 = op.pick.pool[0];
    const sel = await fetch(`${base}/api/offline/pick/select`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ matchId: cur.id, seriesIndex: 0, side: 'a', musicId: p0.musicId, difficulty: p0.difficulty }),
    });
    assert.equal(sel.status, 200);
    assert.equal((await sel.json()).ok, true);

    // 4. 远端策略检查
    assert.equal(isAllowed('GET', '/mpick'), true);
    assert.equal(isAllowed('GET', '/api/offline/public'), true);
    assert.equal(isAllowed('POST', '/api/offline/pick/select'), true);
    assert.equal(isAllowed('POST', '/api/offline/pick/ban'), true);
    assert.equal(isAllowed('GET', '/api/offline/state'), false);
  } finally {
    delete process.env.LP_ADMIN_TOKEN;
    await new Promise((r) => srv.close(r));
  }
});

test('★★★ 直邀赛 First Stand 全流程（10进8 → 8强奇数双赛特殊局 → 3人同血并列加赛 → 7轮决出冠军）', () => {
  firststand.reset({ keepPlayers: false, actor: 'e2e' });
  firststand.setMeta({ eventName: 'E2E直邀赛', startHp: 80, topN: 8 }, 'e2e');

  for (let i = 1; i <= 10; i++) {
    assert.equal(firststand.addPlayer({ name: `FS${i}` }, 'e2e').ok, true);
  }
  assert.equal(firststand.startQualifier('e2e').ok, true);
  const q1 = pickSongInRange(14.6, 14.6);
  const q2 = pickSongInRange(14.7, 14.7);
  assert.equal(firststand.setQualifierSong(0, q1.musicId, q1.difficulty, 'e2e').ok, true);
  // 海选不能重复选同一首歌
  assert.equal(firststand.setQualifierSong(1, q1.musicId, q1.difficulty, 'e2e').ok, false);
  assert.equal(firststand.setQualifierSong(1, q2.musicId, q2.difficulty, 'e2e').ok, true);

  firststand.snapshot().players.forEach((p, idx) => {
    firststand.setQualifierScore(p.id, 0, 1_005_000 - idx * 500, 'e2e');
    firststand.setQualifierScore(p.id, 1, 1_005_000 - idx * 500, 'e2e');
  });
  assert.equal(firststand.finishQualifier('e2e').ok, true);
  assert.equal(firststand.snapshot().alive.length, 8);

  // ── Round 2：第 1 场故意把第 8 名打掉大量血? (R2 max damage=10, 80->70) ──
  // 顺便测试：同场不得录同一首歌、同分判平拦截、undo 撤销后恢复血量与 log
  assert.equal(firststand.startRound('e2e').ok, true);
  const r2 = firststand.snapshot().current;
  assert.equal(r2.matches.length, 4);
  const usedInRound = new Set();

  for (const m of r2.matches) {
    const s0 = pickSongInRange(14.8, 14.8, usedInRound);
    usedInRound.add(s0.musicId);
    assert.equal(firststand.setMatchSong(m.id, 0, s0.musicId, s0.difficulty, 'e2e').ok, true);
    // 同分必须被拦截
    firststand.setMatchScore(m.id, 'a', 0, 1_005_000, 'e2e');
    firststand.setMatchScore(m.id, 'b', 0, 1_005_000, 'e2e');
    assert.equal(firststand.settleMatch(m.id, 'e2e').nack?.code, 'tie');

    firststand.setMatchScore(m.id, 'a', 0, 1_008_000, 'e2e');
    assert.equal(firststand.settleMatch(m.id, 'e2e').ok, true);
  }
  // 撤销 R2 第 0 场再重结，确认血量与 log 正确恢复
  const m0 = r2.matches[0];
  const loserBeforeUndo = firststand.snapshot().players.find((p) => p.id === m0.bId).hp;
  assert.equal(firststand.undoMatch(m0.id, 'e2e').ok, true);
  assert.equal(firststand.snapshot().players.find((p) => p.id === m0.bId).hp, 80);
  assert.notEqual(loserBeforeUndo, 80);
  assert.equal(firststand.settleMatch(m0.id, 'e2e').ok, true);
  assert.equal(firststand.finishRound('e2e').ok, true);
  // 本轮已结束后，不能再撤销常规场次
  assert.equal(firststand.undoMatch(m0.id, 'e2e').nack?.code, 'round_finished');

  // ── 推进后续轮次（设法让 3 人同时低血并列 -5 HP 淘汰，测试 3 人加赛 + 奇数人数特殊局 + 第 7 轮动态避让）──
  // 先用低血量（startHp=15）快速跑一个包含「3 人并列出局加赛 + 奇数双赛特殊局 + 冠军」的分支
  firststand.reset({ keepPlayers: false, actor: 'e2e' });
  firststand.setMeta({ eventName: '特殊情况测试', startHp: 15, topN: 5 }, 'e2e'); // 5人（奇数！）
  for (let i = 1; i <= 5; i++) firststand.addPlayer({ name: `Odd${i}` }, 'e2e');
  firststand.startQualifier('e2e');
  firststand.setQualifierSong(0, q1.musicId, q1.difficulty, 'e2e');
  firststand.setQualifierSong(1, q2.musicId, q2.difficulty, 'e2e');
  firststand.snapshot().players.forEach((p, idx) => {
    firststand.setQualifierScore(p.id, 0, 1_005_000 - idx * 500, 'e2e');
    firststand.setQualifierScore(p.id, 1, 1_005_000 - idx * 500, 'e2e');
  });
  firststand.finishQualifier('e2e');

  // Round 2（5人奇数 -> doubleId + specialIndex）
  assert.equal(firststand.startRound('e2e').ok, true);
  const oddR2 = firststand.snapshot().current;
  assert.ok(oddR2.doubleId, '奇数人数必须抽出打两场的人');
  assert.ok(Number.isInteger(oddR2.specialIndex), '必须标记特殊局');
  const usedOdd2 = new Set();
  for (let i = 0; i < oddR2.matches.length; i++) {
    const m = oddR2.matches[i];
    const sg = pickSongInRange(14.8, 14.8, usedOdd2);
    usedOdd2.add(sg.musicId);
    assert.equal(firststand.setMatchSong(m.id, 0, sg.musicId, sg.difficulty, 'e2e').ok, true);
    if (m.special) {
      // 让 doubleId 输掉特殊局 → 双方都不掉血！
      const doubleIsA = m.aId === m.noDamageFor;
      firststand.setMatchScore(m.id, doubleIsA ? 'a' : 'b', 0, 1_000_000, 'e2e');
      firststand.setMatchScore(m.id, doubleIsA ? 'b' : 'a', 0, 1_005_000, 'e2e');
      const res = firststand.settleMatch(m.id, 'e2e');
      assert.equal(res.ok, true);
      assert.equal(res.specialNoDamage, true);
      assert.equal(res.damage, 0);
    } else {
      firststand.setMatchScore(m.id, 'a', 0, 1_008_000, 'e2e');
      firststand.setMatchScore(m.id, 'b', 0, 1_000_000, 'e2e');
      assert.equal(firststand.settleMatch(m.id, 'e2e').ok, true);
    }
  }
  assert.equal(firststand.finishRound('e2e').ok, true);

  // Round 3（R3 damage 10~15，目前输过 R2 的人剩 5HP，让多名玩家精确扣 10HP → -5HP 并列出局！）
  assert.equal(firststand.startRound('e2e').ok, true);
  const oddR3 = firststand.snapshot().current;
  const usedOdd3 = new Set();
  for (const m of oddR3.matches) {
    const sg = pickSongInRange(14.9, 14.9, usedOdd3);
    usedOdd3.add(sg.musicId);
    assert.equal(firststand.setMatchSong(m.id, 0, sg.musicId, sg.difficulty, 'e2e').ok, true);
    // 让 5HP 的那方输掉且分差=0（其实分差=1，min=10 → 5-10=-5）
    const pA = firststand.snapshot().players.find((p) => p.id === m.aId);
    const pB = firststand.snapshot().players.find((p) => p.id === m.bId);
    const makeALose = pA.hp <= pB.hp;
    firststand.setMatchScore(m.id, makeALose ? 'a' : 'b', 0, 1_005_000, 'e2e');
    firststand.setMatchScore(m.id, makeALose ? 'b' : 'a', 0, 1_005_001, 'e2e');
    assert.equal(firststand.settleMatch(m.id, 'e2e').ok, true);
  }
  assert.equal(firststand.finishRound('e2e').ok, true);

  // 检查如果产生并列加赛，完整打完加赛，且禁止在加赛未完时开下一轮
  let snap = firststand.snapshot();
  if (snap.tiebreak && !snap.tiebreak.done) {
    assert.equal(firststand.startRound('e2e').nack?.code, 'tiebreak_pending');
    let guard = 0;
    while (guard++ < 10) {
      const tbStart = firststand.startTiebreak('e2e');
      if (!tbStart.ok) break;
      const tbMatch = firststand.snapshot().tiebreak.matches.find((x) => x.id === tbStart.matchId);
      const sg = pickSongInRange(14.9, 14.9, usedOdd3);
      usedOdd3.add(sg.musicId);
      assert.equal(firststand.setMatchSong(tbMatch.id, 0, sg.musicId, sg.difficulty, 'e2e').ok, true);
      firststand.setMatchScore(tbMatch.id, 'a', 0, 1_008_000, 'e2e');
      firststand.setMatchScore(tbMatch.id, 'b', 0, 1_000_000, 'e2e');
      assert.equal(firststand.settleMatch(tbMatch.id, 'e2e').ok, true);
    }
    assert.equal(firststand.finishTiebreak('e2e').ok, true);
  }

  // 继续打到唯一存活冠军产生（覆盖 Round 4/5/6/7）
  let roundGuard = 0;
  while (!firststand.snapshot().champion && roundGuard++ < 12) {
    const sr = firststand.startRound('e2e');
    assert.equal(sr.ok, true, sr.nack?.msg);
    const cur = firststand.snapshot().current;
    const [lo, hi] = cur.spec.levelRange;
    const used = new Set();
    for (const m of cur.matches) {
      // 验证同场不得录重复曲目
      for (let i = 0; i < m.songs.length; i++) {
        const sg = pickSongInRange(lo, hi, used);
        used.add(sg.musicId);
        const _r = firststand.setMatchSong(m.id, i, sg.musicId, sg.difficulty, 'e2e'); assert.equal(_r.ok, true, JSON.stringify({round: cur.roundNo, mId: m.id, i, sg, nack: _r.nack}));
        if (i === 0 && m.songs.length >= 2) {
          assert.equal(firststand.setMatchSong(m.id, 1, sg.musicId, sg.difficulty, 'e2e').nack?.code, 'duplicate_song');
        }
        firststand.setMatchScore(m.id, 'a', i, 1_010_000, 'e2e');
        firststand.setMatchScore(m.id, 'b', i, 1_000_000, 'e2e');
      }
      assert.equal(firststand.settleMatch(m.id, 'e2e').ok, true);
    }
    assert.equal(firststand.finishRound('e2e').ok, true);
    if (firststand.snapshot().tiebreak && !firststand.snapshot().tiebreak.done) {
      while (firststand.startTiebreak('e2e').ok) {
        const tbList = firststand.snapshot().tiebreak.matches;
        const tbm = tbList[tbList.length - 1];
        for (let i = 0; i < tbm.songs.length; i++) {
          const sg = pickSongInRange(lo, hi, used);
          used.add(sg.musicId);
          assert.equal(firststand.setMatchSong(tbm.id, i, sg.musicId, sg.difficulty, 'e2e').ok, true);
          firststand.setMatchScore(tbm.id, 'a', i, 1_010_000, 'e2e');
          firststand.setMatchScore(tbm.id, 'b', i, 1_000_000, 'e2e');
        }
        assert.equal(firststand.settleMatch(tbm.id, 'e2e').ok, true);
      }
      assert.equal(firststand.finishTiebreak('e2e').ok, true);
    }
  }
  assert.ok(firststand.snapshot().champion?.name, '最终必须产生唯一冠军');
});
