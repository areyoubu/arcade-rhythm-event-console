/**
 * 模块 H —— Part 4 线下赛 HTTP API。
 */
import express from 'express';
import { respond } from './http.js';
import * as offline from '../offline.js';

export default function offlineRoutes() {
  const r = express.Router();
  const actor = (req) => req.body?.actor || 'operator';

  r.get('/offline/state', (req, res) => res.json({ ok: true, state: offline.snapshot() }));
  r.get('/offline/public', (req, res) => res.json({ ok: true, state: offline.publicPickState() }));
  r.get('/offline/candidates', (req, res) => res.json({ ok: true, teams: offline.candidates() }));

  // 队伍与人员
  r.post('/offline/init', (req, res) => respond(res, offline.initTeams(actor(req))));
  r.post('/offline/team', (req, res) => respond(res, offline.setTeam(
    req.body?.slotId, req.body || {}, actor(req),
  )));
  r.post('/offline/player', (req, res) => respond(res, offline.setPlayer(
    req.body?.slotId, req.body?.position, req.body?.playerEntityId, actor(req),
  )));

  // DAY1
  r.post('/offline/swiss/start', (req, res) => respond(res, offline.startSwissRound(actor(req))));
  r.post('/offline/revival/start', (req, res) => respond(res, offline.startRevival(actor(req))));

  // DAY2
  r.post('/offline/groups/draw', (req, res) => respond(res, offline.drawGroups(actor(req))));
  r.post('/offline/playoffs/start', (req, res) => respond(res, offline.startPlayoffs(actor(req))));
  r.post('/offline/playoffs/g3', (req, res) => respond(res, offline.startG3(actor(req))));
  r.post('/offline/final/start', (req, res) => respond(res, offline.startFinal(actor(req))));

  // 对局
  r.post('/offline/song', (req, res) => respond(res, offline.setSong(
    req.body?.matchId, req.body?.seriesIndex, req.body?.songIndex,
    req.body?.musicId, req.body?.difficulty, actor(req),
  )));
  r.post('/offline/score', (req, res) => respond(res, offline.setScore(
    req.body?.matchId, req.body?.side, req.body?.seriesIndex, req.body?.songIndex,
    req.body?.value, actor(req),
  )));
  /** 小局结算：两位选手打完一局就能录一次 */
  r.post('/offline/settleSeries', (req, res) => respond(res, offline.settleSeries(
    req.body?.matchId, req.body?.seriesIndex, actor(req),
  )));
  r.post('/offline/unsettleSeries', (req, res) => respond(res, offline.unsettleSeries(
    req.body?.matchId, req.body?.seriesIndex, actor(req),
  )));
  /** 导播确认「整场结算」：四局打完后的总分定胜负 */
  r.post('/offline/finalize', (req, res) => respond(res, offline.finalizeMatch(req.body?.matchId, actor(req))));
  r.post('/offline/pick/open', (req, res) => respond(res, offline.openPick(req.body?.matchId, req.body?.seriesIndex, actor(req))));
  r.post('/offline/pick/select', (req, res) => respond(res, offline.selectPick(
    req.body?.matchId, req.body?.seriesIndex, req.body?.side, req.body?.musicId, req.body?.difficulty, actor(req),
  )));
  r.post('/offline/pick/unselect', (req, res) => respond(res, offline.unselectPick(
    req.body?.matchId, req.body?.seriesIndex, req.body?.side, req.body?.musicId, req.body?.difficulty, actor(req),
  )));
  r.post('/offline/pick/end', (req, res) => respond(res, offline.endPick(req.body?.matchId, req.body?.seriesIndex, actor(req))));
  r.post('/offline/pick/reset', (req, res) => respond(res, offline.resetPick(req.body?.matchId, req.body?.seriesIndex, actor(req))));
  r.post('/offline/pick/confirm', (req, res) => respond(res, offline.confirmPick(
    req.body?.matchId, req.body?.seriesIndex, req.body?.side, actor(req),
  )));
  r.post('/offline/pick/ban', (req, res) => respond(res, offline.banPick(req.body?.matchId, req.body?.seriesIndex, req.body?.side, req.body?.index, actor(req))));
  r.post('/offline/pick/final', (req, res) => respond(res, offline.setPickFinal(req.body?.matchId, req.body?.seriesIndex, req.body?.indexes, actor(req))));
  r.post('/offline/settle', (req, res) => respond(res, offline.settle(req.body?.matchId, actor(req))));
  r.post('/offline/unsettle', (req, res) => respond(res, offline.unsettle(req.body?.matchId, actor(req))));
  r.post('/offline/resolveTie', (req, res) => respond(res, offline.resolveTie(
    req.body?.matchId, req.body?.winnerSide, actor(req),
  )));
  r.post('/offline/current', (req, res) => respond(res, offline.setCurrent(req.body?.matchId)));
  r.post('/offline/reset', (req, res) => respond(res, offline.reset({ actor: actor(req) })));

  return r;
}
