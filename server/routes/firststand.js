/**
 * 模块 G —— 线下直邀赛「苏锡常镇 First Stand」HTTP API。
 *
 * 全部是控制端接口（渲染端只收 WS）。写操作统一返回 { ok, state }，
 * 前端拿到 state 直接整块重绘，避免自己算增量。
 */
import express from 'express';
import { respond } from './http.js';
import * as firststand from '../firststand.js';

export default function firststandRoutes() {
  const r = express.Router();
  const actor = (req) => req.body?.actor || 'operator';

  r.get('/firststand/state', (req, res) => res.json({ ok: true, state: firststand.snapshot() }));
  /** 轮空镜像的候选池（选手库里没参赛的人） */
  r.get('/firststand/candidates', (req, res) => res.json({
    ok: true,
    mirrors: firststand.mirrorCandidates(),
  }));

  // ── 赛事设置 ──
  r.post('/firststand/meta', (req, res) => respond(res, firststand.setMeta(req.body || {}, actor(req))));

  // ── 参赛名单 ──
  r.post('/firststand/players', (req, res) => respond(res, firststand.addPlayer(req.body || {}, actor(req))));
  r.post('/firststand/players/remove', (req, res) => respond(res, firststand.removePlayer(req.body?.id, actor(req))));
  r.post('/firststand/players/clear', (req, res) => respond(res, firststand.clearPlayers(actor(req))));

  // ── 第一轮：海选 ──
  r.post('/firststand/qualifier/start', (req, res) => respond(res, firststand.startQualifier(actor(req))));
  /** 海选曲目由导播录入（现场用随机选曲大屏抽出后抄进来） */
  r.post('/firststand/qualifier/song', (req, res) => respond(res, firststand.setQualifierSong(
    req.body?.index, req.body?.musicId, req.body?.difficulty, actor(req),
  )));
  r.post('/firststand/qualifier/score', (req, res) => respond(res, firststand.setQualifierScore(
    req.body?.playerId, req.body?.index, req.body?.value, actor(req),
  )));
  r.post('/firststand/qualifier/finish', (req, res) => respond(res, firststand.finishQualifier(actor(req))));

  // ── 8 强轮次 ──
  r.post('/firststand/round/start', (req, res) => respond(res, firststand.startRound(actor(req))));
  r.post('/firststand/round/song', (req, res) => respond(res, firststand.setMatchSong(
    req.body?.matchId, req.body?.index, req.body?.musicId, req.body?.difficulty, actor(req),
  )));
  r.post('/firststand/round/randomSong', (req, res) => respond(res, firststand.randomizeSlot(
    req.body?.matchId, req.body?.index, actor(req),
  )));
  r.post('/firststand/round/mirror', (req, res) => respond(res, firststand.setMirror(
    req.body?.matchId, req.body?.name, actor(req),
  )));
  r.post('/firststand/round/score', (req, res) => respond(res, firststand.setMatchScore(
    req.body?.matchId, req.body?.side, req.body?.index, req.body?.value, actor(req),
  )));
  r.post('/firststand/round/settle', (req, res) => respond(res, firststand.settleMatch(req.body?.matchId, actor(req))));
  r.post('/firststand/round/undo', (req, res) => respond(res, firststand.undoMatch(req.body?.matchId, actor(req))));
  r.post('/firststand/round/finish', (req, res) => respond(res, firststand.finishRound(actor(req))));

  // ── 加赛（并排出局时定名次）──
  r.post('/firststand/tiebreak/start', (req, res) => respond(res, firststand.startTiebreak(actor(req))));
  r.post('/firststand/tiebreak/finish', (req, res) => respond(res, firststand.finishTiebreak(actor(req))));

  // ── 重置 ──
  r.post('/firststand/reset', (req, res) => respond(res, firststand.reset({
    keepPlayers: req.body?.keepPlayers !== false,
    actor: actor(req),
  })));

  return r;
}
