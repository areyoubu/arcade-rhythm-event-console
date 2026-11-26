/**
 * First Stand 血量榜渲染端（OBS 整屏场景）。
 *
 * 只做「按 state 重绘」这一件事：
 *   · 卡片按 id 复用（不重建 DOM），位置用绝对定位 + transition 平滑换位 —— 排名变化时卡片自己滑过去；
 *   · 血量只改文字与血条宽度，扣血后闪一下；
 *   · 淘汰的卡片加 .out（去饱和 + 半透明）并沉到榜尾。
 */
(function () {
  'use strict';

  const Q = new URLSearchParams(location.search);
  const CANVAS = { width: 1920, height: 1080 };

  const $ = (id) => document.getElementById(id);
  const stage = $('stage');
  const board = $('board');
  const el = {
    video: $('bgVideo'),
    eventName: $('eventName'),
    roundName: $('roundName'),
    ruleLine: $('ruleLine'),
    matches: $('matches'),
    champion: $('champion'),
    championName: $('championName'),
  };

  // ── 背景视频 ──────────────────────────────────────────
  if (el.video) {
    if (Q.get('static') === '1') {
      el.video.hidden = true;
      for (const s of el.video.querySelectorAll('source')) s.remove();
      try { el.video.pause(); el.video.removeAttribute('src'); el.video.load(); } catch { /* ignore */ }
    } else {
      const dead = () => { el.video.hidden = true; stage.classList.add('video-dead'); };
      el.video.addEventListener('error', dead);
      for (const s of el.video.querySelectorAll('source')) s.addEventListener('error', dead);
      const p = el.video.play?.();
      if (p && typeof p.catch === 'function') p.catch(dead);
      setTimeout(() => {
        if (el.video.hidden) return;
        if (el.video.paused || el.video.readyState < 2) stage.classList.add('video-dead');
      }, 1800);
    }
  }

  // ── 缩放（控制台预览） ────────────────────────────────
  function fit() {
    if (Q.get('fit') !== '1') return;
    const s = Math.min(window.innerWidth / CANVAS.width, window.innerHeight / CANVAS.height, 1);
    stage.style.transformOrigin = 'top left';
    stage.style.transform = s < 1 ? `scale(${s})` : 'none';
  }
  window.addEventListener('resize', fit);
  fit();

  // ── 卡片池 ────────────────────────────────────────────
  /** id -> { node, hpPct, hp, sub } */
  const cards = new Map();
  let layout = { cols: 2, rows: 4, gap: 14 };

  function makeCard() {
    const n = document.createElement('div');
    n.className = 'pcard';
    n.innerHTML = `
      <span class="rank">1</span>
      <span class="av fb"></span>
      <span class="info"><span class="nm"></span><span class="tm"></span></span>
      <span class="hpwrap"><span class="hpnum">80<small>HP</small></span><span class="bar"><i></i></span></span>
      <span class="outtag">OUT</span>`;
    return {
      node: n,
      rank: n.querySelector('.rank'),
      av: n.querySelector('.av'),
      nm: n.querySelector('.nm'),
      tm: n.querySelector('.tm'),
      hpnum: n.querySelector('.hpnum'),
      bar: n.querySelector('.bar i'),
      img: null,
    };
  }

  function ensureCard(p) {
    let c = cards.get(p.id);
    if (c) return c;
    const made = makeCard();
    made.node.dataset.id = p.id;
    board.append(made.node);
    const entry = { ...made, lastHp: null, imgSrc: '' };
    cards.set(p.id, entry);
    return entry;
  }

  function setAvatar(c, p) {
    if (!p.image) {
      if (c.img) {
        const fb = document.createElement('span');
        fb.className = 'av fb';
        fb.textContent = (p.name || '?').slice(0, 1);
        c.img.replaceWith(fb);
        c.av = fb;
        c.img = null;
        c.imgSrc = '';
        return;
      }
      c.av.className = 'av fb';
      c.av.textContent = (p.name || '?').slice(0, 1);
      return;
    }
    if (c.imgSrc === p.image && c.img) return;
    c.imgSrc = p.image;
    if (!c.img) {
      const img = document.createElement('img');
      img.className = 'av';
      img.alt = '';
      c.av.replaceWith(img);
      c.av = img;
      c.img = img;
    }
    c.img.onerror = () => {
      c.img.remove();
      c.img = null;
      const fb = document.createElement('span');
      fb.className = 'av fb';
      fb.textContent = (p.name || '?').slice(0, 1);
      c.node.insertBefore(fb, c.node.querySelector('.info'));
      c.av = fb;
    };
    c.img.src = p.image;
  }

  /** 排名 → 每张卡的位置（绝对定位，靠 CSS transition 滑过去） */
  function placeCards(order) {
    const bw = board.clientWidth;
    const bh = board.clientHeight;
    const n = Math.max(1, order.length);
    const cols = n <= 4 ? 1 : 2;
    const rows = Math.ceil(n / cols);
    const gap = layout.gap;
    const cw = Math.floor((bw - gap * (cols - 1)) / cols);
    const ch = Math.floor((bh - gap * (rows - 1)) / rows);

    order.forEach((id, i) => {
      const c = cards.get(id);
      if (!c) return;
      const col = i % cols;
      const row = Math.floor(i / cols);
      c.node.style.width = `${cw}px`;
      c.node.style.height = `${ch}px`;
      c.node.style.left = `${col * (cw + gap)}px`;
      c.node.style.top = `${row * (ch + gap)}px`;
    });
  }

  function pctOf(p) {
    const max = Number(p.maxHp) || 80;
    return Math.max(0, Math.min(100, Math.round((Math.max(0, p.hp) / max) * 100)));
  }

  function renderBoard(state) {
    const alive = Array.isArray(state.alive) ? state.alive : [];
    const out = Array.isArray(state.eliminated) ? state.eliminated : [];
    const list = [...alive, ...out];

    stage.classList.toggle('is-empty', list.length === 0);
    if (!list.length) {
      for (const [, c] of cards) c.node.remove();
      cards.clear();
      return;
    }

    const seen = new Set();
    list.forEach((p, i) => {
      seen.add(p.id);
      const c = ensureCard(p);
      const pct = pctOf(p);

      c.nm.textContent = p.name || '—';
      c.tm.textContent = p.teamName || '';
      // 名次：存活按血量动态排，淘汰后沿用出局时的名次（负数血量也能分出先后）
      c.rank.textContent = Number.isFinite(p.place) ? String(p.place) : (p.eliminated ? '–' : String(i + 1));
      c.hpnum.innerHTML = `${Math.max(0, p.hp)}<small>HP</small>`;
      c.bar.style.width = `${pct}%`;

      c.node.classList.toggle('out', !!p.eliminated);
      c.node.classList.toggle('top1', i === 0 && !p.eliminated);
      c.node.classList.toggle('warn', !p.eliminated && pct <= 60 && pct > 25);
      c.node.classList.toggle('danger', !p.eliminated && pct <= 25);

      // 扣血闪一下
      if (c.lastHp !== null && p.hp < c.lastHp) {
        c.node.classList.remove('hit');
        void c.node.offsetWidth;
        c.node.classList.add('hit');
        setTimeout(() => c.node.classList.remove('hit'), 950);
      }
      c.lastHp = p.hp;

      setAvatar(c, p);
    });

    // 移除已经不在榜单上的人
    for (const [id, c] of cards) {
      if (!seen.has(id)) { c.node.remove(); cards.delete(id); }
    }

    placeCards(list.map((p) => p.id));
  }

  function renderHeader(state) {
    const meta = state.meta || {};
    el.eventName.textContent = meta.eventName || '苏锡常镇 First Stand';

    const spec = state.roundSpec;
    let name = '等待开场';
    if (state.champion) name = '已决出冠军';
    else if (state.tiebreak && !state.tiebreak.done) name = `第 ${state.tiebreak.roundNo} 轮 · 加赛`;
    else if (state.phase === 'setup') name = '检录中';
    else if (state.roundNo === 1) name = '第一轮 · 海选';
    else if (spec) name = spec.name || `第 ${state.roundNo} 轮`;
    el.roundName.textContent = name;

    // 规则摘要：曲目数 / 定数 / 扣血区间 / 避开轮次
    const parts = [];
    if (state.roundNo === 1) {
      parts.push('<b>海选</b> 每人 2 首随机 14.6 / 14.7');
      parts.push(`取前 <b>${meta.topN || 8}</b> 晋级`);
    } else if (spec) {
      const songs = `${spec.songs} 首`;
      const mode = spec.mode === 'random' ? '随机'
        : spec.mode === 'select' ? '自选' : '自选 + 裁判随机';
      parts.push(`<b>${songs}</b> ${mode}`);
      if (spec.levelRange) parts.push(`定数 <b>${spec.levelRange[0]}–${spec.levelRange[1]}</b>`);
      if (spec.damage) parts.push(`扣血 <b>${spec.damage.min}–${spec.damage.max}</b>`);
      if (Array.isArray(spec.avoidRounds) && spec.avoidRounds.length) {
        parts.push(`避开第 <b>${spec.avoidRounds.join(' / ')}</b> 轮对手`);
      }
      if (state.current?.relaxed?.length) {
        parts.push(`抽签已放宽第 <b>${state.current.relaxed.join(' / ')}</b> 轮限制`);
      }
      if (state.current?.doubleId) {
        const dp = (state.players || []).find((x) => x.id === state.current.doubleId);
        parts.push(`<b>${dp?.name || '—'}</b> 本轮打两场（其中一场输了不掉血）`);
      }
      if (state.tiebreak && !state.tiebreak.done) {
        parts.push(`<b>并列出局</b> · 加赛定名次`);
      }
    }
    el.ruleLine.innerHTML = parts.map((p) => `<span>${p}</span>`).join('<span class="sep"></span>');
  }

  function nameOf(state, id) {
    const p = (state.players || []).find((x) => x.id === id);
    return p?.name || '—';
  }

  function renderMatches(state) {
    const cur = state.current;
    el.matches.replaceChildren();
    const list = [...(cur?.matches || []), ...(state.tiebreak?.matches || [])];
    if (!list.length) return;

    for (const m of list) {
      const card = document.createElement('div');
      card.className = `mcard${m.done ? ' done' : ''}${m.mirror ? ' mirror' : ''}`;

      const aName = nameOf(state, m.aId);
      const bName = m.mirror ? m.mirror.name : nameOf(state, m.bId);
      const aWin = m.winner === 'a';
      const bWin = m.winner === 'b';

      const line1 = document.createElement('div');
      line1.className = 'line1';
      const aw = document.createElement('span');
      aw.className = `who${aWin ? ' win' : ''}`;
      aw.textContent = aName;
      const vs = document.createElement('span');
      vs.className = 'vs';
      vs.textContent = m.mirror ? 'MIRROR' : 'VS';
      const bw = document.createElement('span');
      bw.className = `who${bWin ? ' win' : ''}`;
      bw.textContent = bName;
      line1.append(aw, vs, bw);
      card.append(line1);

      const line2 = document.createElement('div');
      line2.className = 'line2';
      line2.textContent = (m.songs || [])
        .map((s, i) => (s?.musicId ? `${s.levelText || ''} ${s.name}` : `第${i + 1}首 待定`))
        .join(' · ');
      card.append(line2);

      const line3 = document.createElement('div');
      line3.className = 'line3';
      const totA = Number.isFinite(m.totalA) ? m.totalA : null;
      const totB = Number.isFinite(m.totalB) ? m.totalB : null;
      if (m.done) {
        line3.innerHTML = `<span>${totA ?? '—'}</span><span>:</span><span>${totB ?? '—'}</span>`
          + (m.specialNoDamage ? '<span class="dmg" style="color:#7a92a6">特殊局 · 不掉血</span>'
            : (m.damage ? `<span class="dmg">−${m.damage} HP</span>` : ''));
      } else {
        line3.innerHTML = m.special
          ? '<span>待录入</span><span class="dmg" style="color:#7a92a6">特殊局</span>'
          : '<span>待录入</span>';
      }
      card.append(line3);
      el.matches.append(card);
    }
  }

  function renderChampion(state) {
    const c = state.champion;
    if (c && c.name) {
      el.championName.textContent = c.name;
      el.champion.classList.add('show');
    } else {
      el.champion.classList.remove('show');
    }
  }

  function apply(state) {
    if (!state || typeof state !== 'object') return;
    renderHeader(state);
    renderBoard(state);
    renderMatches(state);
    renderChampion(state);
  }

  // ── demo：不连服务端，用假数据调版面（?demo=1） ──────
  /*
   * 和 /cast 的 ?demo=1 一个用途：现场调卡片尺寸、颜色、淘汰样式时不用真开一局。
   * 只影响本页面，不写任何状态。
   */
  function demoState() {
    const mk = (i, name, team, hp, seed, out = false, place = null, deathHp = null) => ({
      id: `d${i}`, name, teamName: team, image: '',
      seed, hp: out ? (deathHp ?? 0) : hp, maxHp: 80,
      hpPct: out ? 0 : Math.round((hp / 80) * 100),
      eliminated: out, qualifierTotal: 1000000 - i * 1000,
      place, deathHp: out ? (deathHp ?? 0) : null, outStage: out ? 'battle' : null,
    });
    const alive = [
      mk(1, 'YUZU', 'TEAM GRIMOIRE', 72, 1, false, 1),
      mk(2, 'KIRI', 'PHIGROS', 58, 2, false, 2),
      mk(3, 'AKARI', 'ARCADE 27', 41, 3, false, 3),
      mk(4, 'SHIZUKU', 'TEAM GRIMOIRE', 33, 4, false, 4),
      mk(5, 'NAGI', 'PHIGROS', 18, 5, false, 5),
      mk(6, 'HARU', '', 9, 6, false, 6),
    ];
    const eliminated = [
      mk(7, 'REN', 'ARCADE 27', 0, 7, true, 7, -1),
      mk(8, 'MIKA', '', 0, 8, true, 8, -5),
    ];
    return {
      meta: { eventName: '苏锡常镇 First Stand', startHp: 80, topN: 8 },
      roundNo: 4,
      phase: 'battle',
      roundSpec: { no: 4, name: '第四轮', songs: 2, mode: 'select', levelRange: [14.9, 15.1], damage: { min: 10, max: 20 }, avoidRounds: [2, 3] },
      current: {
        roundNo: 4, name: '第四轮', done: false, relaxed: [],
        matches: [{
          id: 'dm1', aId: 'd1', bId: 'd2', mirror: null,
          songs: [
            { musicId: 1, name: 'Rainbow Rush Story', levelText: '14.9', mode: 'select' },
            { musicId: 2, name: 'Last Celebration', levelText: '15.0', mode: 'select' },
          ],
          scores: { a: [1008000, 999000], b: [1005000, 998000] },
          winner: 'a', totalA: 2007000, totalB: 2003000, damage: 13, done: true,
        }, {
          id: 'dm2', aId: 'd3', bId: 'd4', mirror: null,
          songs: [
            { musicId: 3, name: 'TEmPTaTiON', levelText: '15.1', mode: 'select' },
            { musicId: 4, name: 'Iudicium', levelText: '14.9', mode: 'select' },
          ],
          scores: { a: [null, null], b: [null, null] },
          winner: null, damage: 0, done: false,
        }],
      },
      champion: null,
      alive, eliminated,
      players: [...alive, ...eliminated],
      revision: 1,
    };
  }

  if (Q.get('demo') === '1') {
    apply(demoState());
    fit();
    console.log('[firststand] demo');
    return;
  }

  // ── WS ────────────────────────────────────────────────
  arcadeWS.on('hello', (m) => apply(m?.state?.firststand?.state));
  arcadeWS.on('firststand:state', (m) => apply(m.fs));
  if (Q.get('preview') !== '1') arcadeWS.on('open', () => arcadeWS.notify('overlay:ready', { target: 'firststand' }));
  arcadeWS.start({ target: 'firststand' });

  console.log('[firststand] ready');
})();
