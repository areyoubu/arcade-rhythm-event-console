/**
 * 线下赛 渲染端（OBS 整屏场景）。
 *
 *   ?view=day1   DAY1 赛程图：瑞士轮 R1→R2→R3 → 晋级 4 队 / 复活赛 4 进 2 → DAY2 6 队
 *   ?view=day2   DAY2 赛程图：A/B 小组 → G1/G2 → G3 → 总决赛 → 冠季殿军
 *   ?view=match  当前对局大屏：4 小局逐局比分与曲目（同时支持接力赛排行）
 *   ?view=pick   选曲与 BAN 画面：4 候选卡、BAN 压暗角标、最终 2 首高亮
 *
 * 流程图按固定 1920×1080 像素坐标排布，连线由 SVG 按节点端口动态生成，
 * 队名、比分变动不会导致连线错位；全页统一响应 render-theme.js（配色/深浅风格）与 scene-bg.js。
 */
(function () {
  'use strict';

  const Q = new URLSearchParams(location.search);
  const VIEW = (Q.get('view') || 'day1').toLowerCase();
  const CANVAS = { width: 1920, height: 1080 };

  if (Q.get('preview') === '1') document.body.classList.add('preview');
  if (Q.get('window') === '1') document.body.classList.add('windowed');

  const $ = (id) => document.getElementById(id);
  const stage = $('stage');
  const el = {
    video: $('bgVideo'),
    brandTag: $('brandTag'),
    evName: $('evName'),
    livePill: $('livePill'),
    liveText: $('liveText'),
    stageLabel: $('stageLabel'),
    flow: $('flow'),
    nodes: $('nodes'),
    links: $('links'),
    vMatch: $('viewMatch'),
    matchHead: $('matchHead'),
    mtSeries: $('mtSeries'),
    vPick: $('viewPick'),
    pickTitle: $('pickTitle'),
    pickBody: $('pickBody'),
    footLeft: $('footLeft'),
    footRight: $('footRight'),
  };

  // ── 背景视频兜底 ──────────────────────────────────────
  if (el.video) {
    if (Q.get('static') === '1') {
      el.video.hidden = true;
      for (const s of el.video.querySelectorAll('source')) s.remove();
    } else {
      const hideVideo = () => { el.video.hidden = true; };
      el.video.addEventListener('error', hideVideo);
      for (const s of el.video.querySelectorAll('source')) s.addEventListener('error', hideVideo);
      const p = el.video.play?.();
      if (p && typeof p.catch === 'function') p.catch(() => { /* 静默退回静态背景 */ });
    }
  }

  // ── 预览 / 弹窗等比缩放（监听 resize） ──────────────────
  const shouldFit = Q.get('fit') === '1' || Q.get('window') === '1' || Q.get('preview') === '1';
  function fitStage() {
    if (!shouldFit || !stage) return;
    const vw = window.innerWidth || CANVAS.width;
    const vh = window.innerHeight || CANVAS.height;
    const s = Math.min(vw / CANVAS.width, vh / CANVAS.height);
    const ox = Math.max(0, Math.round((vw - CANVAS.width * s) / 2));
    const oy = Math.max(0, Math.round((vh - CANVAS.height * s) / 2));
    stage.style.transformOrigin = 'top left';
    stage.style.transform = `translate(${ox}px, ${oy}px) scale(${s})`;
  }
  fitStage();
  if (shouldFit) window.addEventListener('resize', fitStage);

  const BRAND_TAGS = {
    day1: 'DAY 1 · SWISS & REVIVAL',
    day2: 'DAY 2 · GROUPS & PLAYOFFS',
    match: 'MATCH OVERVIEW',
    pick: 'MAP PICK & BAN',
  };
  if (el.brandTag) el.brandTag.textContent = BRAND_TAGS[VIEW] || 'OFFLINE SCHEDULE';

  // ── 通用 DOM / 格式化小工具 ───────────────────────────
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const div = (cls, text) => {
    const d = document.createElement('div');
    if (cls) d.className = cls;
    if (text !== undefined) d.textContent = text;
    return d;
  };

  const span = (cls, text) => {
    const s = document.createElement('span');
    if (cls) s.className = cls;
    if (text !== undefined) s.textContent = text;
    return s;
  };

  const teamName = (t) => (t && t.name) || '待定';
  const teamById = (s, id) => (s?.teams || []).find((x) => x.id === id) || null;
  const fmtNum = (n) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString('en-US') : '—');

  function trophySvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('class', 'podium-icon');
    const paths = [
      'M8 21h8',
      'M12 17v4',
      'M7 4h10v5a5 5 0 0 1-10 0V4z',
      'M7 6H4v2a3 3 0 0 0 3 3',
      'M17 6h3v2a3 3 0 0 1-3 3',
    ];
    for (const d of paths) {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    return svg;
  }

  function loserTeam(m) {
    if (!m || !m.done || !m.winner) return null;
    return m.winner === 'a' ? m.teamB : m.teamA;
  }

  function isLiveMatch(s, m) {
    return Boolean(s?.current && m && s.current.id === m.id);
  }

  function cleanStageLabel(label) {
    return String(label || '').replace(/^DAY[12]\s*·\s*/i, '').trim();
  }

  function nodeEl({ title, sub, x, y, w, h, cls = '' }) {
    const n = div(`node ${cls}`.trim());
    n.style.left = `${x}px`;
    n.style.top = `${y}px`;
    n.style.width = `${w}px`;
    if (h) n.style.height = `${h}px`;
    if (title) {
      const head = div('nh');
      head.append(div('nt', title));
      if (cls.split(/\s+/).includes('live')) {
        const flag = div('liveflag');
        flag.append(span('ldot'), span('', 'LIVE'));
        head.append(flag);
      } else if (sub) {
        head.append(div('sub', sub));
      }
      n.append(head);
    }
    return n;
  }

  /** 一场对局一行（胜方高亮、当前场左色条、超长队名横向滚动） */
  function matchRow(s, m, { compact = false, featured = false } = {}) {
    const live = isLiveMatch(s, m);
    const row = div(`mm${live ? ' live' : ''}${compact ? ' compact' : ''}${featured ? ' featured' : ''}`);
    const mkSide = (side, text) => {
      let cls = side;
      if (m.done && m.winner) cls += m.winner === side ? ' win' : ' lose';
      const wrap = div(cls);
      wrap.append(span('tn', text));
      return wrap;
    };
    const a = mkSide('a', teamName(m.teamA));
    const b = mkSide('b', teamName(m.teamB));

    let sc;
    if (m.done) {
      const aPts = m.aPoints ?? m.detail?.aPoints ?? 0;
      const bPts = m.bPoints ?? m.detail?.bPoints ?? 0;
      sc = div('sc', `${aPts} : ${bPts}`);
    } else if (live) {
      const hasPts = (m.aPoints || 0) > 0 || (m.bPoints || 0) > 0;
      sc = div('sc live-sc', hasPts ? `${m.aPoints ?? 0} : ${m.bPoints ?? 0}` : '进行中');
    } else if (m.teamAId && m.teamBId) {
      sc = div('sc pending', 'VS');
    } else {
      sc = div('sc pending', '待定');
    }
    row.append(a, sc, b);
    return row;
  }

  function matchOrHint(s, m, hint, opts) {
    if (!m) return div('mm hint', hint);
    return matchRow(s, m, opts);
  }

  // ── SVG 折线路由（圆角拐点 + 精准箭头 + 标签胶囊） ──────
  function roundedPolylineD(pts, radius = 8) {
    if (pts.length < 2) return '';
    // 先过滤掉重合的相邻点
    const clean = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const prev = clean[clean.length - 1];
      if (Math.hypot(pts[i][0] - prev[0], pts[i][1] - prev[1]) > 0.5) clean.push(pts[i]);
    }
    if (clean.length < 2) return '';

    // 末端缩进 9px 留给箭头尖端
    const last = clean[clean.length - 1];
    const prev = clean[clean.length - 2];
    const lenLast = Math.hypot(last[0] - prev[0], last[1] - prev[1]);
    const ux = lenLast > 0 ? (last[0] - prev[0]) / lenLast : 1;
    const uy = lenLast > 0 ? (last[1] - prev[1]) / lenLast : 0;
    const endTrim = Math.min(9, lenLast * 0.6);
    const trimmed = clean.slice(0, -1);
    trimmed.push([last[0] - ux * endTrim, last[1] - uy * endTrim]);

    let d = `M ${trimmed[0][0]} ${trimmed[0][1]}`;
    for (let i = 1; i < trimmed.length - 1; i++) {
      const p0 = trimmed[i - 1];
      const p1 = trimmed[i];
      const p2 = trimmed[i + 1];
      const d1 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      const d2 = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
      const r = Math.min(radius, d1 / 2, d2 / 2);
      if (r < 1) {
        d += ` L ${p1[0]} ${p1[1]}`;
        continue;
      }
      const ax = p1[0] - ((p1[0] - p0[0]) / d1) * r;
      const ay = p1[1] - ((p1[1] - p0[1]) / d1) * r;
      const bx = p1[0] + ((p2[0] - p1[0]) / d2) * r;
      const by = p1[1] + ((p2[1] - p1[1]) / d2) * r;
      d += ` L ${ax} ${ay} Q ${p1[0]} ${p1[1]} ${bx} ${by}`;
    }
    const fin = trimmed[trimmed.length - 1];
    d += ` L ${fin[0]} ${fin[1]}`;
    return { d, tip: last, ux, uy };
  }

  function drawWire(pts, { hot = false, label = '', labelPos = null } = {}) {
    const geom = roundedPolylineD(pts, 8);
    if (!geom) return;
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', geom.d);
    if (hot) p.classList.add('hot');
    el.links.append(p);

    // 箭头三角形
    const [tx, ty] = geom.tip;
    const { ux, uy } = geom;
    const bx = tx - ux * 10;
    const by = ty - uy * 10;
    const px = -uy * 5;
    const py = ux * 5;
    const tri = document.createElementNS(SVG_NS, 'polygon');
    tri.setAttribute('points', `${tx},${ty} ${bx + px},${by + py} ${bx - px},${by - py}`);
    tri.setAttribute('class', `arrow${hot ? ' hot' : ''}`);
    el.links.append(tri);

    if (label && labelPos) {
      const t = div(`linklabel${hot ? ' hot' : ''}`, label);
      t.style.left = `${labelPos[0]}px`;
      t.style.top = `${labelPos[1]}px`;
      el.nodes.append(t);
    }
  }

  /** 水平连线（右端口 → 左端口） */
  function linkH(a, b, { hot = false, label = '', yA = 0.5, yB = 0.5, bendX = null, labelPos = null } = {}) {
    const x1 = a.x + a.w;
    const y1 = a.y + a.h * yA;
    const x2 = b.x;
    const y2 = b.y + b.h * yB;
    const mx = bendX ?? Math.round((x1 + x2) / 2);
    const pts = Math.abs(y1 - y2) < 1
      ? [[x1, y1], [x2, y2]]
      : [[x1, y1], [mx, y1], [mx, y2], [x2, y2]];
    const lp = labelPos || (Math.abs(y1 - y2) < 1 ? [mx, y1 - 18] : [mx, (y1 + y2) / 2]);
    drawWire(pts, { hot, label, labelPos: lp });
  }

  /** 垂直连线（下端口 → 上端口） */
  function linkV(a, b, { hot = false, label = '', xA = 0.5, xB = 0.5, labelPos = null } = {}) {
    const x1 = a.x + a.w * xA;
    const y1 = a.y + a.h;
    const x2 = b.x + b.w * xB;
    const y2 = b.y;
    const my = Math.round((y1 + y2) / 2);
    const pts = Math.abs(x1 - x2) < 1
      ? [[x1, y1], [x2, y2]]
      : [[x1, y1], [x1, my], [x2, my], [x2, y2]];
    const lp = labelPos || [(x1 + x2) / 2, my];
    drawWire(pts, { hot, label, labelPos: lp });
  }

  /** 将整张流程图在顶栏与底栏之间垂直居中 */
  function centerFlow(boxes) {
    const list = Object.values(boxes).filter(Boolean);
    if (!list.length) return;
    const top = Math.min(...list.map((b) => b.y));
    const bottom = Math.max(...list.map((b) => b.y + b.h));
    const areaTop = 112;
    const areaBottom = 1004;
    const dy = Math.round((areaTop + areaBottom) / 2 - (top + bottom) / 2);
    const t = `translateY(${dy}px)`;
    el.nodes.style.transform = t;
    el.links.style.transform = t;
  }

  // ── DAY1 流程图 ───────────────────────────────────────
  function renderDay1(s) {
    el.nodes.replaceChildren();
    el.links.replaceChildren();

    const boxes = {};
    const add = (id, opts, build) => {
      const n = nodeEl(opts);
      if (build) build(n);
      el.nodes.append(n);
      boxes[id] = opts;
      return n;
    };

    const rounds = s.swiss?.rounds || [
      { no: 1, matches: [] },
      { no: 2, matches: [] },
      { no: 3, matches: [] },
    ];
    const swissTable = s.swiss?.table || [];
    const swissAdv = swissTable.filter((r) => r.status === 'advanced');
    const revAdvIds = s.phase?.revival?.advanced || [];
    const revAdvTeams = revAdvIds.map((id) => teamById(s, id)).filter(Boolean);

    // 上排：三轮瑞士轮 + 瑞士轮晋级 4 队（总宽 1808px：x = 56..1864）
    const topY = 148;
    const topH = 328;
    const roundXs = [56, 520, 984];
    rounds.slice(0, 3).forEach((rd, i) => {
      const live = (rd.matches || []).some((m) => isLiveMatch(s, m));
      const allDone = (rd.matches || []).length > 0 && rd.matches.every((m) => m.done);
      add(`r${rd.no || i + 1}`, {
        x: roundXs[i], y: topY, w: 400, h: topH,
        title: `瑞士轮 ROUND ${rd.no || i + 1}`,
        sub: rd.matches?.length ? `${rd.matches.length} 场对局` : '待抽签',
        cls: live ? 'live' : (allDone ? 'done' : ''),
      }, (n) => {
        const body = div('body');
        if (!rd.matches || !rd.matches.length) {
          body.append(div('mm hint', '尚未抽签'));
        } else {
          for (const m of rd.matches) body.append(matchRow(s, m));
        }
        n.append(body);
      });
    });

    // 瑞士轮直通 4 队
    add('adv', {
      x: 1456, y: topY, w: 408, h: topH,
      title: '瑞士轮直通 · 4 队',
      sub: `${swissAdv.length} / 4`,
      cls: swissAdv.length >= 4 ? 'done' : '',
    }, (n) => {
      const body = div('body');
      for (let i = 0; i < 4; i++) {
        const r = swissAdv[i];
        if (r) {
          const row = div('teamrow adv');
          row.append(
            div('rk', String(i + 1)),
            div('nm', teamName(r.team)),
            div('wl', `${r.w}胜${r.l}负`),
            div('tag ok', '晋级'),
          );
          body.append(row);
        } else {
          const row = div('teamrow out');
          row.append(div('rk', String(i + 1)), div('nm', '待定'), div('tag', '2 胜晋级'));
          body.append(row);
        }
      }
      n.append(body);
    });

    // 下排：瑞士轮战绩榜（左） + 复活赛 4 进 2（中） + 晋级 DAY2 6 队（右）
    const botY = 584;
    const botH = 326;

    add('standings', {
      x: 56, y: botY, w: 400, h: botH,
      title: '瑞士轮战绩总览',
      sub: `${swissTable.length || 8} 队`,
      cls: 'subtle-box',
    }, (n) => {
      const body = div('body top');
      if (!swissTable.length) {
        body.append(div('mm hint', '等待队伍录入'));
      } else {
        const grid = div('mini-grid');
        for (const r of swissTable.slice(0, 8)) {
          const stCls = r.status === 'advanced' ? 'filled' : (r.status === 'out' ? 'empty' : '');
          const pill = div(`slot-pill ${stCls}`);
          pill.append(span('sn', teamName(r.team)), span('st', `${r.w}-${r.l}`));
          grid.append(pill);
        }
        body.append(grid);
      }
      n.append(body);
    });

    const revLive = Boolean(s.revival && isLiveMatch(s, s.revival));
    const revDone = Boolean(s.phase?.revival?.done || s.revival?.done);
    add('rev', {
      x: 520, y: botY, w: 864, h: botH,
      title: '复活赛 · 4 进 2',
      sub: '4 首接力 · 总分前二',
      cls: revLive ? 'live' : (revDone ? 'done' : ''),
    }, (n) => {
      const body = div('body');
      const rk = s.phase?.revival?.ranking || [];
      const revSongs = s.revival?.songs || [];
      const revTeamIds = s.revival?.teamIds || [];
      const revScores = s.revival?.scores || [];

      if (!s.revival && !rk.length) {
        body.append(div('mm hint', '等待瑞士轮结束，未晋级 4 队进入复活赛'));
      } else {
        const hdr = div('rev-row hdr');
        hdr.append(
          div('', '#'),
          div('', '队伍'),
          div('', revSongs[0]?.name ? revSongs[0].name.slice(0, 8) : '曲目 1'),
          div('', revSongs[1]?.name ? revSongs[1].name.slice(0, 8) : '曲目 2'),
          div('', revSongs[2]?.name ? revSongs[2].name.slice(0, 8) : '曲目 3'),
          div('', revSongs[3]?.name ? revSongs[3].name.slice(0, 8) : '曲目 4'),
          div('', '总分'),
          div('', '结果'),
        );
        body.append(hdr);

        const rows = rk.length
          ? rk.map((r, idx) => {
            const ti = revTeamIds.indexOf(r.teamId);
            return {
              rank: idx + 1,
              team: teamById(s, r.teamId),
              scores: ti >= 0 ? (revScores[ti] || []) : [],
              total: r.total,
              adv: revAdvIds.includes(r.teamId),
            };
          })
          : revTeamIds.map((id, idx) => {
            const scs = revScores[idx] || [];
            const tot = scs.reduce((sum, v) => sum + (Number(v) || 0), 0);
            return { rank: idx + 1, team: teamById(s, id), scores: scs, total: tot, adv: false };
          });

        if (!rows.length) {
          body.append(div('mm hint', '4 队各打 4 首，待录入成绩'));
        } else {
          for (const r of rows.slice(0, 4)) {
            const line = div(`rev-row${r.adv ? ' adv' : ''}`);
            line.append(div('rk', String(r.rank)), div('nm', teamName(r.team)));
            for (let k = 0; k < 4; k++) {
              const v = r.scores[k];
              line.append(div('snum', v !== null && v !== undefined && v !== '' ? fmtNum(v) : '—'));
            }
            line.append(
              div('tot', r.total > 0 ? fmtNum(r.total) : '—'),
              div('rtag', r.adv ? '晋级' : (revDone ? '止步' : '待定')),
            );
            body.append(line);
          }
        }
      }
      n.append(body);
    });

    // DAY2 晋级 6 队名单
    const d2List = [
      ...swissAdv.slice(0, 4).map((r) => ({ team: r.team, src: '瑞士轮', cls: 'filled' })),
      ...revAdvTeams.slice(0, 2).map((t) => ({ team: t, src: '复活赛', cls: 'from-rev' })),
    ];
    add('d2', {
      x: 1456, y: botY, w: 408, h: botH,
      title: '晋级 DAY 2 · 6 队',
      sub: `${d2List.length} / 6`,
      cls: d2List.length >= 6 ? 'gold-box' : 'done',
    }, (n) => {
      const body = div('body');
      const grid = div('mini-grid');
      for (let i = 0; i < 6; i++) {
        const item = d2List[i];
        if (item) {
          const pill = div(`slot-pill ${item.cls}`);
          pill.append(span('sn', teamName(item.team)), span('st', item.src));
          grid.append(pill);
        } else {
          const pill = div('slot-pill empty');
          pill.append(span('sn', `席位 ${i + 1}`), span('st', i < 4 ? '瑞士轮' : '复活赛'));
          grid.append(pill);
        }
      }
      body.append(grid);
      n.append(body);
    });

    // 连线
    const r1Done = (rounds[0]?.matches || []).some((m) => m.done);
    const r2Done = (rounds[1]?.matches || []).some((m) => m.done);
    const r3Active = (rounds[2]?.matches || []).length > 0;
    if (boxes.r1 && boxes.r2) linkH(boxes.r1, boxes.r2, { hot: r1Done });
    if (boxes.r2 && boxes.r3) linkH(boxes.r2, boxes.r3, { hot: r2Done || r3Active });
    if (boxes.r3 && boxes.adv) {
      linkH(boxes.r3, boxes.adv, {
        hot: swissAdv.length > 0,
        label: '2 胜晋级',
        labelPos: [1420, topY + topH / 2 - 20],
      });
    }
    if (boxes.r3 && boxes.rev) {
      linkV(boxes.r3, boxes.rev, {
        xA: 0.5, xB: (1184 - 520) / 864,
        hot: Boolean(s.revival),
        label: '未晋级 4 队',
      });
    }
    if (boxes.adv && boxes.d2) {
      linkV(boxes.adv, boxes.d2, {
        hot: swissAdv.length > 0,
        label: '直通 4 队',
      });
    }
    if (boxes.rev && boxes.d2) {
      linkH(boxes.rev, boxes.d2, {
        hot: revAdvIds.length > 0,
        label: '前二晋级',
        labelPos: [1420, botY + botH / 2 - 20],
      });
    }
    centerFlow(boxes);
  }

  // ── DAY2 流程图 ───────────────────────────────────────
  function renderDay2(s) {
    el.nodes.replaceChildren();
    el.links.replaceChildren();

    const boxes = {};
    const add = (id, opts, build) => {
      const n = nodeEl(opts);
      if (build) build(n);
      el.nodes.append(n);
      boxes[id] = opts;
      return n;
    };

    const groupBox = (g, y) => {
      const ms = s.groupMatches?.[g] || [];
      const rows = s.standings?.[g] || [];
      const live = ms.some((m) => isLiveMatch(s, m));
      const allDone = ms.length > 0 && ms.every((m) => m.done);
      return add(`g${g}`, {
        x: 56, y, w: 432, h: 380,
        title: `${g} 组 · 单循环`,
        sub: rows.length ? '第 1 进 G1 · 第 2 进 G2' : '待分组',
        cls: live ? 'live' : (allDone ? 'done' : ''),
      }, (n) => {
        const body = div('body top');
        if (!rows.length) {
          body.append(div('mm hint', '小组尚未抽签'));
        } else {
          rows.forEach((r) => {
            const cls = r.rank === 1 ? ' adv' : (r.rank === 2 ? ' sec' : ' out');
            const row = div(`teamrow dense${cls}`);
            const tagText = r.rank === 1 ? 'G1' : (r.rank === 2 ? 'G2' : '止步');
            const tagCls = r.rank === 1 ? ' ok' : (r.rank === 2 ? ' blue' : '');
            row.append(
              div('rk', String(r.rank)),
              div('nm', teamName(r.team)),
              div('wl', `${r.wins ?? 0}-${r.losses ?? 0}`),
              div('pt', `${r.points ?? 0}分`),
              div(`tag${tagCls}`, tagText),
            );
            body.append(row);
          });
        }
        body.append(div('sec-div', '小组赛对阵'));
        if (!ms.length) {
          body.append(div('mm compact hint', '暂无小组对局'));
        } else {
          for (const m of ms.slice(0, 3)) body.append(matchRow(s, m, { compact: true }));
        }
        n.append(body);
      });
    };

    groupBox('A', 136);
    groupBox('B', 556);

    const g1 = s.playoffs?.g1 || null;
    const g2 = s.playoffs?.g2 || null;
    const g3 = s.playoffs?.g3 || null;
    const fin = s.playoffs?.final || null;

    const putMatch = (n, m, hint) => {
      const body = div('body');
      body.append(matchOrHint(s, m, hint, { featured: true }));
      n.append(body);
    };

    add('g1', {
      x: 576, y: 210, w: 392, h: 152,
      title: 'G1 · A1 vs B1',
      sub: '胜者直通决赛',
      cls: isLiveMatch(s, g1) ? 'live' : (g1?.done ? 'done' : ''),
    }, (n) => putMatch(n, g1, '等待小组赛决出 A1 / B1'));

    add('g2', {
      x: 576, y: 590, w: 392, h: 152,
      title: 'G2 · A2 vs B2',
      sub: '胜者进 G3 · 败者殿军',
      cls: isLiveMatch(s, g2) ? 'live' : (g2?.done ? 'done' : ''),
    }, (n) => putMatch(n, g2, '等待小组赛决出 A2 / B2'));

    add('g3', {
      x: 1040, y: 468, w: 372, h: 152,
      title: 'G3 · 败者组决赛',
      sub: 'G1 败 vs G2 胜',
      cls: isLiveMatch(s, g3) ? 'live' : (g3?.done ? 'done' : ''),
    }, (n) => putMatch(n, g3, '等待 G1 / G2 决出'));

    add('fin', {
      x: 1484, y: 264, w: 380, h: 196,
      title: '总决赛 · FINAL',
      sub: '4 小局 × 3 首',
      cls: isLiveMatch(s, fin) ? 'live' : (fin?.done ? 'gold-box' : ''),
    }, (n) => {
      const body = div('body');
      body.append(matchOrHint(s, fin, '等待 G1 / G3 胜者', { featured: true }));
      const sub = div('podium-sub', fin?.done ? '总决赛已结束' : '胜者夺冠 · 败者亚军');
      sub.style.textAlign = 'center';
      body.append(sub);
      n.append(body);
    });

    // 殿军 / 季军 / 冠军
    const t4 = loserTeam(g2);
    add('fourth', {
      x: 576, y: 824, w: 392, h: 112,
      title: '殿军 · 4TH PLACE',
      sub: 'G2 败者',
      cls: t4 ? 'done' : 'subtle-box',
    }, (n) => {
      const body = div('body');
      const row = div('place-row');
      row.append(div(`place-team${t4 ? '' : ' pending'}`, t4 ? teamName(t4) : '待决出'), div('place-badge', '4TH'));
      body.append(row);
      n.append(body);
    });

    const t3 = loserTeam(g3);
    add('third', {
      x: 1040, y: 708, w: 372, h: 112,
      title: '季军 · 3RD PLACE',
      sub: 'G3 败者',
      cls: t3 ? 'done' : 'subtle-box',
    }, (n) => {
      const body = div('body');
      const row = div('place-row');
      row.append(div(`place-team${t3 ? '' : ' pending'}`, t3 ? teamName(t3) : '待决出'), div('place-badge', '3RD'));
      body.append(row);
      n.append(body);
    });

    const champTeam = s.champion ? teamById(s, s.champion.teamId) : (fin?.done && fin.winner ? (fin.winner === 'a' ? fin.teamA : fin.teamB) : null);
    add('champ', {
      x: 1484, y: 556, w: 380, h: 196,
      title: '总冠军 · CHAMPION',
      sub: '1ST PLACE',
      cls: champTeam ? 'gold-box' : 'done',
    }, (n) => {
      const pb = div('podium-body');
      pb.append(
        trophySvg(),
        div(`podium-team${champTeam ? '' : ' pending'}`, champTeam ? teamName(champTeam) : '虚位以待'),
        div('podium-sub', champTeam ? 'TOURNAMENT CHAMPION' : 'GRAND FINAL WINNER'),
      );
      n.append(pb);
    });

    // SVG 连线（通道错位，零文字遮挡）
    const gADone = (s.groupMatches?.A || []).length > 0 && (s.groupMatches.A).every((m) => m.done);
    const gBDone = (s.groupMatches?.B || []).length > 0 && (s.groupMatches.B).every((m) => m.done);

    // A1 → G1（直连）
    linkH(boxes.gA, boxes.g1, {
      yA: 0.33, yB: 0.34,
      hot: Boolean(g1 || gADone),
      label: 'A1', labelPos: [532, 244],
    });
    // A2 → G2（走左侧通道 x=518）
    linkH(boxes.gA, boxes.g2, {
      yA: 0.68, yB: 0.32, bendX: 518,
      hot: Boolean(g2 || gADone),
      label: 'A2', labelPos: [518, 466],
    });
    // B1 → G1（走右侧通道 x=546）
    linkH(boxes.gB, boxes.g1, {
      yA: 0.28, yB: 0.68, bendX: 546,
      hot: Boolean(g1 || gBDone),
      label: 'B1', labelPos: [546, 370],
    });
    // B2 → G2（直连）
    linkH(boxes.gB, boxes.g2, {
      yA: 0.37, yB: 0.68,
      hot: Boolean(g2 || gBDone),
      label: 'B2', labelPos: [532, 712],
    });

    // G1 胜者 → 决赛（上方长通道，完全越过 G3 顶部）
    drawWire([
      [boxes.g1.x + boxes.g1.w, boxes.g1.y + 52],
      [1446, boxes.g1.y + 52],
      [1446, boxes.fin.y + 66],
      [boxes.fin.x, boxes.fin.y + 66],
    ], {
      hot: Boolean(g1?.done),
      label: 'G1 胜者直通决赛',
      labelPos: [1226, boxes.g1.y + 34],
    });

    // G1 败者 → G3
    linkH(boxes.g1, boxes.g3, {
      yA: 0.72, yB: 0.32, bendX: 1004,
      hot: Boolean(g1?.done),
      label: 'G1 败者', labelPos: [1004, 412],
    });
    // G2 胜者 → G3
    linkH(boxes.g2, boxes.g3, {
      yA: 0.50, yB: 0.70, bendX: 1004,
      hot: Boolean(g2?.done),
      label: 'G2 胜者', labelPos: [1004, 622],
    });
    // G2 败者 → 殿军
    linkV(boxes.g2, boxes.fourth, { hot: Boolean(t4), label: '败者' });
    // G3 胜者 → 决赛
    linkH(boxes.g3, boxes.fin, {
      yA: 0.50, yB: 0.70, bendX: 1448,
      hot: Boolean(g3?.done),
      label: 'G3 胜者', labelPos: [1448, 474],
    });
    // G3 败者 → 季军
    linkV(boxes.g3, boxes.third, { hot: Boolean(t3), label: '败者' });
    // 决赛 → 冠军
    linkV(boxes.fin, boxes.champ, { hot: Boolean(champTeam), label: '冠军' });

    centerFlow(boxes);
  }

  // ── 当前对局大屏（?view=match） ───────────────────────
  function buildLogoBox(team, fallback) {
    const box = div('vs-logo');
    if (team?.image) {
      const img = document.createElement('img');
      img.src = team.image;
      img.alt = '';
      img.onerror = () => {
        img.remove();
        box.append(span('fb', fallback));
      };
      box.append(img);
    } else {
      box.append(span('fb', fallback));
    }
    return box;
  }

  function renderMatch(s) {
    el.matchHead.replaceChildren();
    el.mtSeries.replaceChildren();
    const m = s.current;
    if (!m) {
      const idle = div('idle-card');
      idle.append(
        div('ic-eyebrow', 'CHUNITHM OFFLINE TOURNAMENT'),
        div('ic-title', '暂无进行中的对局'),
        div('ic-sub', '请在赛程控制页指定当前场次'),
      );
      el.matchHead.append(idle);
      return;
    }

    // 复活赛 4 队接力（没有 teamA/teamB 对阵）
    const isMultiRelay = m.kind === 'relay' && (!m.teamAId || !m.teamBId || (m.teamIds || []).length > 2);
    if (isMultiRelay) {
      const banner = div('relay-banner');
      banner.append(
        div('rb-title', cleanStageLabel(m.label) || '接力赛'),
        div('rb-sub', `${(m.teamIds || []).length || 4} 队 · ${m.relaySongs || 4} 首接力总分`),
      );
      el.matchHead.append(banner);
      renderRelayPanel(s, m);
      return;
    }

    // 标准 2 队对阵横幅（series / final / 2 队接力）
    const aPts = m.aPoints ?? m.detail?.aPoints ?? 0;
    const bPts = m.bPoints ?? m.detail?.bPoints ?? 0;
    const aWin = m.done ? m.winner === 'a' : (aPts > bPts);
    const bWin = m.done ? m.winner === 'b' : (bPts > aPts);
    const longScore = Math.max(String(aPts).length, String(bPts).length) >= 5;

    const banner = div('vs-banner');

    const left = div(`vs-side left${aWin && m.done ? ' win' : ''}`);
    const lInfo = div('vs-info');
    const lTag = div('vs-tag', 'TEAM A');
    if (m.done && aWin) lTag.append(span('vs-win-badge', 'WINNER'));
    lInfo.append(div('vs-name', teamName(m.teamA)), lTag);
    left.append(
      buildLogoBox(m.teamA, teamName(m.teamA).slice(0, 1).toUpperCase()),
      lInfo,
      div(`vs-score${longScore ? ' long' : ''}`, fmtNum(aPts)),
    );

    const mid = div('vs-mid');
    mid.append(
      div('vs-txt', 'VS'),
      div('vs-stage', cleanStageLabel(m.label) || '线下赛对局'),
      div('vs-rule', m.kind === 'relay' ? `${m.relaySongs || 4} 首接力总分` : (m.kind === 'final' ? '4 小局 × 3 首' : '4 小局积分赛')),
    );

    const right = div(`vs-side right${bWin && m.done ? ' win' : ''}`);
    const rInfo = div('vs-info');
    const rTag = div('vs-tag');
    if (m.done && bWin) rTag.append(span('vs-win-badge', 'WINNER'));
    rTag.append(span('', 'TEAM B'));
    rInfo.append(div('vs-name', teamName(m.teamB)), rTag);
    right.append(
      buildLogoBox(m.teamB, teamName(m.teamB).slice(0, 1).toUpperCase()),
      rInfo,
      div(`vs-score${longScore ? ' long' : ''}`, fmtNum(bPts)),
    );

    banner.append(left, mid, right);
    el.matchHead.append(banner);

    if (m.kind === 'relay') {
      renderRelayPanel(s, m);
      return;
    }

    // 4 小局列表
    const panel = div('ser-panel');
    for (const ser of m.series || []) {
      const r = ser.result;
      const isCur = Boolean(
        (m.displaySeries && ser.key === m.displaySeries.key && !m.done)
        || (m.currentSeries && ser.key === m.currentSeries.key && !ser.done),
      );
      const row = div(`ser-row${ser.done ? ' done' : ''}${isCur ? ' cur' : ''}`);

      const idCol = div('sr-id');
      idCol.append(
        div('sr-name', ser.name || ''),
        div('sr-pos', `${ser.pos} 号位 · 满分 ${ser.maxPoints ?? 2} 分`),
      );

      const midCol = div('sr-mid');
      const pa = m.teamA?.players?.[ser.pos];
      const pb = m.teamB?.players?.[ser.pos];
      const who = div('sr-who');
      const aWrap = span('pa');
      aWrap.append(span('pdot l'), span('', pa?.name || '待定'));
      const bWrap = span('pb');
      bWrap.append(span('', pb?.name || '待定'), span('pdot r'));
      who.append(aWrap, span('vsep', 'VS'), bWrap);
      midCol.append(who);

      // 曲目与小分胶囊（有选曲或有成绩时展示）
      const songs = (ser.songs || []).filter((sg) => sg && (sg.name || sg.title));
      if (songs.length) {
        const sgWrap = div('sr-songs');
        (ser.songs || []).forEach((sg, idx) => {
          const title = sg?.name || sg?.title;
          if (!title) return;
          const chip = div('song-chip');
          chip.append(span('stitle', title));
          if (sg.levelText) chip.append(span('slvl', sg.levelText));
          const sa = ser.scores?.a?.[idx];
          const sb = ser.scores?.b?.[idx];
          if ((sa !== null && sa !== undefined) || (sb !== null && sb !== undefined)) {
            chip.append(span('spts', `${sa ?? '—'} : ${sb ?? '—'}`));
          }
          sgWrap.append(chip);
        });
        midCol.append(sgWrap);
      }

      const scoreEl = div(
        `sr-score${r ? '' : ' empty'}`,
        r ? `${r.aPoints} : ${r.bPoints}` : '— : —',
      );
      const stateCls = ser.done ? 'done' : (isCur ? 'cur' : '');
      const stateEl = div(`sr-state ${stateCls}`.trim(), ser.done ? '已结算' : (isCur ? '进行中' : '待打'));

      row.append(idCol, midCol, scoreEl, stateEl);
      panel.append(row);
    }
    el.mtSeries.append(panel);
  }

  function renderRelayPanel(s, m) {
    const panel = div('ser-panel');
    const tbl = div('relay-table');
    const songs = m.songs || [];
    const hdr = div('relay-tr head');
    hdr.append(div('', '#'), div('', '队伍'));
    for (let i = 0; i < 4; i++) {
      const sg = songs[i];
      const lbl = sg?.name ? `${sg.name.slice(0, 10)}${sg.levelText ? ' ' + sg.levelText : ''}` : `曲目 ${i + 1}`;
      const c = div('', lbl);
      c.style.textAlign = 'right';
      hdr.append(c);
    }
    const th = div('', '总分');
    th.style.textAlign = 'right';
    hdr.append(th);
    tbl.append(hdr);

    const teamIds = (m.teamIds && m.teamIds.length) ? m.teamIds : [m.teamAId, m.teamBId].filter(Boolean);
    const scores = m.scores || [];
    const rows = teamIds.map((id, idx) => {
      const scs = scores[idx] || [];
      const total = scs.reduce((sum, v) => sum + (Number(v) || 0), 0);
      return { id, team: teamById(s, id), scores: scs, total };
    }).sort((a, b) => b.total - a.total);

    rows.forEach((r, idx) => {
      const isWin = idx === 0 && r.total > 0;
      const tr = div(`relay-tr${isWin ? ' win' : ''}`);
      tr.append(div('rk', String(idx + 1)), div('tn', teamName(r.team)));
      for (let i = 0; i < 4; i++) {
        const v = r.scores[i];
        tr.append(div('scell', v !== null && v !== undefined && v !== '' ? fmtNum(v) : '—'));
      }
      tr.append(div('stot', r.total > 0 ? fmtNum(r.total) : '—'));
      tbl.append(tr);
    });

    panel.append(tbl);
    el.mtSeries.append(panel);
  }

  // ── 选曲与 BAN 画面（?view=pick） ─────────────────────
  const DIFF_COLORS = {
    '0': '#38a169', '1': '#d69e2e', '2': '#e53e3e', '3': '#9f44d3', '4': '#1a202c', '5': '#319795',
    BAS: '#38a169', ADV: '#d69e2e', EXP: '#e53e3e', MAS: '#9f44d3', ULT: '#1a202c', WE: '#319795',
  };

  function renderPick(s) {
    el.pickTitle.replaceChildren();
    el.pickBody.replaceChildren();
    const m = s.current;
    const base = m?.displaySeries;
    const ser = (base && (m?.series || []).find((x) => x.key === base.key))
      || (m?.series || []).find((x) => x.pick)
      || (m?.series || []).find((x) => !x.done)
      || null;
    const pick = ser?.pick;

    if (!m || !pick) {
      el.pickTitle.classList.add('hidden');
      const idle = div('idle-card');
      idle.append(
        div('ic-eyebrow', 'MAP PICK & BAN'),
        div('ic-title', '暂无待选曲的对局'),
        div('ic-sub', '请在赛程控制页开启当前小局的选手选曲'),
      );
      el.pickBody.append(idle);
      return;
    }

    el.pickTitle.classList.remove('hidden');
    const pa = m.teamA?.players?.[ser.pos];
    const pb = m.teamB?.players?.[ser.pos];

    const lSide = div('pk-side l');
    lSide.append(div('pk-player', pa?.name || '待定'), div('pk-team', teamName(m.teamA)));
    const mid = div('pk-mid');
    mid.append(
      div('pk-series', `${ser.name || ''} · ${ser.pos} 号位`),
      div('pk-sub', pick.library?.name ? `${pick.library.name} · 4 选 2 BAN` : '4 选 2 BAN'),
    );
    const rSide = div('pk-side r');
    rSide.append(div('pk-player', pb?.name || '待定'), div('pk-team', teamName(m.teamB)));
    el.pickTitle.append(lSide, mid, rSide);

    // 选曲尚未凑满 4 首 → 显示双方进度卡
    if ((pick.candidates || []).length !== 4) {
      const aCnt = (pick.selected?.a || []).length;
      const bCnt = (pick.selected?.b || []).length;
      const prog = div('pick-prog');
      const mkCard = (side, name, cnt) => {
        const card = div(`prog-card ${side}`);
        const hd = div('prog-head');
        hd.append(div('prog-name', name), div('prog-cnt', `${cnt} / 2`));
        const bars = div('prog-bars');
        bars.append(div(`prog-seg${cnt >= 1 ? ' on' : ''}`), div(`prog-seg${cnt >= 2 ? ' on' : ''}`));
        card.append(hd, bars, div('pk-sub', cnt >= 2 ? '已完成选曲，等待对方' : '选手正在手机端选曲…'));
        return card;
      };
      prog.append(mkCard('a', teamName(m.teamA), aCnt), mkCard('b', teamName(m.teamB), bCnt));
      el.pickBody.append(prog);
      return;
    }

    const banA = pick.bans?.a;
    const banB = pick.bans?.b;
    const banned = new Set([banA, banB].filter((x) => x !== null && x !== undefined));
    const finals = new Set(pick.final || []);
    const box = div('pick-box');

    pick.candidates.forEach((c, i) => {
      const isBan = banned.has(i);
      const isFin = finals.has(i);
      const card = div(`pick-card${isBan ? ' banned' : ''}${isFin ? ' final' : ''}`);

      const bySide = c.by === 'b' ? 'b' : (c.by === 'a' ? 'a' : (i < 2 ? 'a' : 'b'));
      const byLabel = bySide === 'a' ? `${teamName(m.teamA).slice(0, 8)} 选` : `${teamName(m.teamB).slice(0, 8)} 选`;
      const banBy = banA === i ? 'A 队 BAN' : (banB === i ? 'B 队 BAN' : 'BANNED');
      const statusTxt = isBan ? banBy : (isFin ? '选用' : '候选');

      const top = div('pc-top');
      top.append(span(`pc-by ${bySide}`, byLabel), span('pc-status', statusTxt));
      card.append(top);

      const covWrap = div('pc-cover-wrap');
      if (c.cover) {
        const img = document.createElement('img');
        img.className = 'pc-cover';
        img.src = c.cover;
        img.alt = '';
        covWrap.append(img);
      } else {
        covWrap.append(div('pc-cover-ph', 'CHUNITHM'));
      }
      if (isBan) covWrap.append(div('pc-ban-stamp', 'BANNED'));
      card.append(covWrap);

      card.append(div('pc-title', c.title || c.name || '—'));

      const foot = div('pc-foot');
      const diffEl = span('pc-diff');
      const dColor = c.difficultyColor || DIFF_COLORS[String(c.difficulty ?? '')] || DIFF_COLORS[String(c.difficultyName || '').toUpperCase().slice(0, 3)] || '';
      if (dColor) {
        diffEl.style.background = dColor;
        diffEl.style.color = window.renderTheme?.contrastInk ? window.renderTheme.contrastInk(dColor) : '#ffffff';
      }
      diffEl.append(span('', c.difficultyName || 'MAS'), document.createElement('b'));
      diffEl.lastChild.textContent = c.levelText || '';
      foot.append(diffEl, div('pc-artist', c.artist || ''));
      card.append(foot);

      box.append(card);
    });
    el.pickBody.append(box);
  }

  // ── 过长队名横向滚动 ──────────────────────────────────
  function applyMarquees() {
    const run = () => {
      document.querySelectorAll('.mm .a, .mm .b').forEach((wrap) => {
        const sp = wrap.querySelector('.tn');
        if (!sp) return;
        const overflow = sp.scrollWidth - wrap.clientWidth;
        if (overflow > 4) {
          wrap.classList.add('scrolling');
          wrap.style.setProperty('--shift', `${-overflow}px`);
          wrap.style.setProperty('--dur', `${Math.max(5, Math.min(14, overflow / 26))}s`);
        } else {
          wrap.classList.remove('scrolling');
        }
      });
    };
    run();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  }

  // ── 状态入口 ──────────────────────────────────────────
  function apply(s) {
    if (!s) return;
    el.evName.textContent = s.meta?.eventName || '线下赛';

    const cur = s.current;
    const isLive = Boolean(cur && !cur.done);
    if (el.livePill && el.liveText) {
      el.livePill.classList.toggle('is-live', isLive);
      el.liveText.textContent = isLive ? 'LIVE' : (s.champion ? 'FINISHED' : 'READY');
    }

    el.stageLabel.textContent = cur
      ? (cleanStageLabel(cur.label) || '进行中')
      : (VIEW === 'day1' ? 'DAY 1' : (VIEW === 'day2' ? 'DAY 2' : (VIEW === 'pick' ? 'PICK & BAN' : '等待开场')));

    // 底栏信息
    if (el.footLeft) {
      const roundNo = s.phase?.swiss?.round || (s.swiss?.rounds || []).filter((r) => r.matches?.length).length || 0;
      const teamCnt = (s.teams || []).length;
      if (VIEW === 'day1') {
        el.footLeft.textContent = `DAY 1 · 瑞士轮第 ${roundNo}/3 轮 · ${teamCnt} 队参赛 · 2 胜直通 / 复活赛 4 进 2`;
      } else if (VIEW === 'day2') {
        el.footLeft.textContent = 'DAY 2 · A/B 小组单循环 · 胜败者组双败淘汰 · 总决赛 4 小局 × 3 首';
      } else if (VIEW === 'pick') {
        el.footLeft.textContent = 'MAP PICK & BAN · 双方各选 2 首 · 各 BAN 1 首 · 最终 2 首对决';
      } else {
        el.footLeft.textContent = cur ? `当前场次 · ${cur.label || ''}` : 'CHUNITHM OFFLINE TOURNAMENT';
      }
    }
    if (el.footRight) {
      if (cur && cur.teamA && cur.teamB) {
        el.footRight.textContent = `LIVE: ${teamName(cur.teamA)} vs ${teamName(cur.teamB)}`;
      } else if (s.champion) {
        const ct = teamById(s, s.champion.teamId);
        el.footRight.textContent = `CHAMPION: ${teamName(ct)}`;
      } else {
        el.footRight.textContent = 'ARCADE RHYTHM EVENT CONSOLE';
      }
    }

    el.flow.classList.toggle('hidden', VIEW !== 'day1' && VIEW !== 'day2');
    el.vPick.classList.toggle('hidden', VIEW !== 'pick');
    el.vMatch.classList.toggle('hidden', VIEW !== 'match' && VIEW !== '');

    if (VIEW === 'pick') renderPick(s);
    else if (VIEW === 'day1') renderDay1(s);
    else if (VIEW === 'day2') renderDay2(s);
    else renderMatch(s);

    if (VIEW === 'day1' || VIEW === 'day2') applyMarquees();
  }

  // ── 预览 Demo 数据（覆盖 4 种视图） ───────────────────
  function demoState() {
    const names = ['TBX', 'Grimoire', 'AKARI', 'PHIGROS', 'REN', 'MIKA', 'ZERO', 'HANA'];
    const teams = names.map((n, i) => ({
      id: `t${i + 1}`,
      name: n,
      players: {
        1: { name: `${n}-Ace` },
        2: { name: `${n}-Sub` },
        3: { name: `${n}-Mid` },
        4: { name: `${n}-Lead` },
      },
    }));
    const mk = (id, a, b, o = {}) => ({
      id, label: o.label || '', kind: o.kind || 'series',
      teamAId: teams[a].id, teamBId: teams[b].id,
      teamA: teams[a], teamB: teams[b],
      done: !!o.done, winner: o.winner || null,
      aPoints: o.aPoints ?? 0, bPoints: o.bPoints ?? 0,
    });
    const cur = mk('r3m1', 3, 5, { label: 'DAY1 · 瑞士轮 R3', aPoints: 2, bPoints: 0 });
    const g1 = mk('g1', 0, 3, { label: 'DAY2 · G1', kind: 'relay', done: true, winner: 'a', aPoints: 4032850, bPoints: 4018400 });
    const g2 = mk('g2', 1, 4, { label: 'DAY2 · G2', kind: 'relay', done: true, winner: 'b', aPoints: 3994100, bPoints: 4021600 });
    const g3 = mk('g3', 3, 4, { label: 'DAY2 · G3', kind: 'relay', done: false, aPoints: 0, bPoints: 0 });
    const demo = {
      meta: { eventName: '2026 CHUNITHM 线下公开赛' },
      teams,
      phase: {
        swiss: { round: 3 },
        revival: {
          done: true,
          ranking: [
            { teamId: teams[4].id, total: 4024800 },
            { teamId: teams[6].id, total: 4015200 },
            { teamId: teams[2].id, total: 3998600 },
            { teamId: teams[7].id, total: 3982100 },
          ],
          advanced: [teams[4].id, teams[6].id],
        },
      },
      swiss: {
        table: [
          { team: teams[0], w: 2, l: 0, status: 'advanced' },
          { team: teams[1], w: 2, l: 0, status: 'advanced' },
          { team: teams[3], w: 2, l: 1, status: 'advanced' },
          { team: teams[5], w: 1, l: 1, status: 'alive' },
          { team: teams[4], w: 1, l: 2, status: 'out' },
          { team: teams[6], w: 1, l: 2, status: 'out' },
          { team: teams[2], w: 0, l: 2, status: 'out' },
          { team: teams[7], w: 0, l: 2, status: 'out' },
        ],
        rounds: [
          {
            no: 1,
            matches: [
              mk('r1m1', 0, 2, { done: true, winner: 'a', aPoints: 6, bPoints: 2 }),
              mk('r1m2', 1, 7, { done: true, winner: 'a', aPoints: 7, bPoints: 1 }),
              mk('r1m3', 3, 4, { done: true, winner: 'a', aPoints: 5, bPoints: 3 }),
              mk('r1m4', 5, 6, { done: true, winner: 'b', aPoints: 3, bPoints: 5 }),
            ],
          },
          {
            no: 2,
            matches: [
              mk('r2m1', 0, 3, { done: true, winner: 'a', aPoints: 5, bPoints: 3 }),
              mk('r2m2', 1, 6, { done: true, winner: 'a', aPoints: 6, bPoints: 2 }),
              mk('r2m3', 4, 2, { done: true, winner: 'a', aPoints: 5, bPoints: 3 }),
              mk('r2m4', 5, 7, { done: true, winner: 'a', aPoints: 6, bPoints: 2 }),
            ],
          },
          {
            no: 3,
            matches: [
              cur,
              mk('r3m2', 6, 4, { done: false }),
            ],
          },
        ],
      },
      revival: {
        id: 'rev', kind: 'relay', done: true,
        teamIds: [teams[4].id, teams[6].id, teams[2].id, teams[7].id],
        songs: [
          { name: 'TEmPTaTiON' }, { name: 'Iudicium' }, { name: 'Xevel' }, { name: 'World Vanquisher' },
        ],
        scores: [
          [1007200, 1005400, 1006800, 1005400],
          [1004100, 1003900, 1004200, 1003000],
          [1000200, 999400, 999800, 999200],
          [996100, 995400, 995800, 994800],
        ],
      },
      groups: { A: teams.slice(0, 3), B: teams.slice(3, 6) },
      standings: {
        A: [
          { rank: 1, team: teams[0], points: 11, wins: 2, losses: 0 },
          { rank: 2, team: teams[1], points: 7, wins: 1, losses: 1 },
          { rank: 3, team: teams[2], points: 2, wins: 0, losses: 2 },
        ],
        B: [
          { rank: 1, team: teams[3], points: 10, wins: 2, losses: 0 },
          { rank: 2, team: teams[4], points: 6, wins: 1, losses: 1 },
          { rank: 3, team: teams[5], points: 3, wins: 0, losses: 2 },
        ],
      },
      groupMatches: {
        A: [
          mk('ga1', 0, 1, { done: true, winner: 'a', aPoints: 5, bPoints: 3 }),
          mk('ga2', 0, 2, { done: true, winner: 'a', aPoints: 6, bPoints: 1 }),
          mk('ga3', 1, 2, { done: true, winner: 'a', aPoints: 4, bPoints: 1 }),
        ],
        B: [
          mk('gb1', 3, 4, { done: true, winner: 'a', aPoints: 5, bPoints: 3 }),
          mk('gb2', 3, 5, { done: true, winner: 'a', aPoints: 5, bPoints: 2 }),
          mk('gb3', 4, 5, { done: true, winner: 'a', aPoints: 3, bPoints: 1 }),
        ],
      },
      playoffs: { g1, g2, g3, final: null },
      current: Object.assign({}, VIEW === 'day2' ? g3 : cur, {
        series: [
          {
            key: 'p4', name: '先锋战', pos: 4, maxPoints: 2, done: true,
            result: { aPoints: 2, bPoints: 0 },
            songs: [
              { musicId: 1, name: 'Rainbow Rush Story', levelText: '15.0' },
              { musicId: 2, name: 'Last Celebration', levelText: '14.9' },
            ],
            scores: { a: [1009120, 1008450], b: [1006300, 1005800] },
          },
          {
            key: 'p3', name: '中坚战', pos: 3, maxPoints: 2, done: false,
            songs: [
              { musicId: 3, name: 'TEmPTaTiON', levelText: '15.1' },
              { musicId: 4, name: 'Iudicium', levelText: '15.0' },
            ],
            scores: { a: [1007800, null], b: [1008150, null] },
            pick: {
              library: { name: 'DAY1 比赛曲库' },
              candidates: [
                { title: 'TEmPTaTiON', artist: 'かねこちはる', difficultyName: 'MAS', difficultyColor: '#9f44d3', levelText: '15.1', by: 'a' },
                { title: 'Last Celebration', artist: 'Laur vs CK', difficultyName: 'MAS', difficultyColor: '#9f44d3', levelText: '14.9', by: 'a' },
                { title: 'Iudicium', artist: 'BlackY', difficultyName: 'MAS', difficultyColor: '#9f44d3', levelText: '15.0', by: 'b' },
                { title: 'Xevel', artist: 'Tatsh', difficultyName: 'ULT', difficultyColor: '#1a202c', levelText: '15.4', by: 'b' },
              ],
              bans: { a: 3, b: 1 },
              final: [0, 2],
            },
          },
          { key: 'p2', name: '副将战', pos: 2, maxPoints: 2, done: false, songs: [], scores: { a: [null, null], b: [null, null] } },
          { key: 'p1', name: '大将战', pos: 1, maxPoints: 3, done: false, songs: [], scores: { a: [null, null], b: [null, null] } },
        ],
      }),
      champion: null,
    };
    demo.current.currentSeries = { key: 'p3', name: '中坚战', pos: 3 };
    demo.current.displaySeries = { key: 'p3', name: '中坚战', pos: 3, done: false };
    return demo;
  }

  if (Q.get('demo') === '1') {
    apply(demoState());
    console.log('[offline] demo', VIEW);
    return;
  }

  arcadeWS.on('hello', (m) => apply(m?.state?.offline?.state));
  arcadeWS.on('offline:state', (m) => apply(m.offline));
  if (Q.get('preview') !== '1') arcadeWS.on('open', () => arcadeWS.notify('overlay:ready', { target: 'offline' }));
  arcadeWS.start({ target: 'offline' });

  console.log('[offline] ready', VIEW);
})();
