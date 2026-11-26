/**
 * 自定义曲库随机抽选测试（含「仅国服曲目」限制与前端页面交互）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-libs-test-'));
const musicFile = path.join(tmpDir, 'music.json');
const libsFile = path.join(tmpDir, 'song-libraries.json');

fs.writeFileSync(musicFile, JSON.stringify({
  version: 2,
  levelSource: 'jp',
  songs: [
    { id: 101, name: 'CN Track A', artist: 'A', genre: 'ORIGINAL', cn: true, levels: { jp: { expert: 14.7, master: 14.8 }, cn: { expert: 14.7, master: 14.8 } }, difficulties: { expert: 14.7, master: 14.8 } },
    { id: 102, name: 'CN Track B', artist: 'B', genre: 'ORIGINAL', cn: true, levels: { jp: { master: 14.9, ultima: 15.0 }, cn: { master: 14.9, ultima: 15.0 } }, difficulties: { master: 14.9, ultima: 15.0 } },
    { id: 201, name: 'JP Only Track C', artist: 'C', genre: 'ORIGINAL', cn: false, levels: { jp: { master: 14.8 }, cn: {} }, difficulties: { master: 14.8 } },
    { id: 202, name: 'JP Only Track D', artist: 'D', genre: 'ORIGINAL', cn: false, levels: { jp: { master: 15.2 }, cn: {} }, difficulties: { master: 15.2 } },
  ],
}), 'utf8');

process.env.LP_MUSIC_FILE = musicFile;
process.env.LP_LIBRARIES_FILE = libsFile;

const music = await import('../server/music.js');
const libs = await import('../server/song-libraries.js');

test.before(async () => {
  await music.load();
  libs.reload();
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('★★ randomize 开启 cnOnly 时只抽国服曲目，不混入日服独占曲', () => {
  const created = libs.create('测试国服随机库');
  assert.equal(created.ok, true);
  const id = created.library.id;

  const r = libs.randomize(id, { min: 14.7, max: 15.0, count: 10, source: 'jp', difficulty: 'master', cnOnly: true });
  assert.equal(r.ok, true);
  assert.equal(r.poolSize, 2, '候选池应只包含 2 首国服曲');
  assert.equal(r.added, 2);
  assert.equal(r.cnOnly, true);

  const list = libs.items(id).items;
  assert.deepEqual(list.map((x) => x.musicId).sort((a, b) => a - b), [101, 102]);
  assert.ok(list.every((x) => x.cn === true), '抽出的曲目必须全部是国服曲目');
});

test('★ randomize 开启 cnOnly 且范围内无国服曲时拒绝，不放宽条件', () => {
  const created = libs.create('测试空国服区间');
  const id = created.library.id;

  const r = libs.randomize(id, { min: 15.1, max: 15.5, count: 5, source: 'jp', difficulty: 'master', cnOnly: true });
  assert.equal(r.ok, false);
  assert.equal(r.nack?.code, 'empty_range');
  assert.match(r.nack?.msg || '', /国服/);
  assert.equal(libs.items(id).items.length, 0);

  // 关闭 cnOnly 时同一区间可抽到日服曲 202
  const r2 = libs.randomize(id, { min: 15.1, max: 15.5, count: 5, source: 'jp', difficulty: 'master', cnOnly: false });
  assert.equal(r2.ok, true);
  assert.equal(r2.added, 1);
  assert.equal(libs.items(id).items[0].musicId, 202);
});

test('★ /libraries 页面「按定数随机」支持勾选「仅国服曲目」并提交 cnOnly', async () => {
  const html = fs.readFileSync(path.join('public', 'libraries.html'), 'utf8');
  const uiJs = fs.readFileSync(path.join('public', 'shared', 'ui.js'), 'utf8');
  const fmtJs = fs.readFileSync(path.join('public', 'shared', 'format.js'), 'utf8');
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');

  const dom = new JSDOM(html, { url: 'http://localhost/libraries', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.arcadeWS = { on() {}, watch() {}, start() {}, notify() {}, state: {}, connected: true };

  let lastRandomBody = null;
  w.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u === '/api/config') return { ok: true, status: 200, json: async () => ({ ok: true, config: { offline: {} } }) };
    if (u === '/api/song-libraries') return { ok: true, status: 200, json: async () => ({ ok: true, items: [{ id: 'lib-1', name: 'DAY1', source: 'jp', count: 0 }] }) };
    if (u === '/api/song-libraries/lib-1/items') return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
    if (u === '/api/song-libraries/lib-1/random' && opts.method === 'POST') {
      lastRandomBody = JSON.parse(opts.body || '{}');
      return { ok: true, status: 200, json: async () => ({ ok: true, added: 2, count: 2, poolSize: 2, cnOnly: !!lastRandomBody.cnOnly }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  w.eval(fmtJs);
  w.eval(uiJs);
  w.eval(inline);
  await new Promise((r) => setTimeout(r, 40));

  const cb = w.document.getElementById('randCnOnly');
  assert.ok(cb, '页面应渲染「仅国服曲目」复选框');
  assert.equal(cb.checked, false, '默认不勾选');

  // 定数输入框应配有上下微调箭头，点击按 0.1 步进且无浮点误差
  const steppers = [...w.document.querySelectorAll('.num-stepper')];
  assert.equal(steppers.length, 2, '自定义曲库定数范围应有 2 个带上下箭头的输入框');
  const minInput = steppers[0].querySelector('input[type="number"]');
  const maxInput = steppers[1].querySelector('input[type="number"]');
  assert.equal(minInput.value, '14.7');
  assert.equal(maxInput.value, '15.1');
  steppers[0].querySelector('.num-arrow.up').click();
  assert.equal(minInput.value, '14.8');
  steppers[1].querySelector('.num-arrow.down').click();
  assert.equal(maxInput.value, '15.0');

  cb.checked = true;
  // 多选难度：默认选中 MAS，再多点 EXP 和 ULT
  const expBtn = w.document.querySelector('.diff-multi .diff-toggle[data-diff="expert"]');
  const ultBtn = w.document.querySelector('.diff-multi .diff-toggle[data-diff="ultima"]');
  assert.ok(expBtn && ultBtn, '自定义曲库应渲染多选难度按钮组');
  expBtn.click();
  ultBtn.click();

  const btn = [...w.document.querySelectorAll('button')].find((b) => b.textContent === '随机加入');
  assert.ok(btn, '应有「随机加入」按钮');
  btn.click();
  await new Promise((r) => setTimeout(r, 40));

  assert.ok(lastRandomBody, '应触发随机接口请求');
  assert.equal(lastRandomBody.cnOnly, true, '请求体应携带 cnOnly: true');
  assert.deepEqual(lastRandomBody.difficulties, ['expert', 'master', 'ultima'], '请求体应携带多选难度数组');
  assert.equal(lastRandomBody.min, 14.8);
  assert.equal(lastRandomBody.max, 15.0);

  const goRandom = w.document.getElementById('goRandomBtn');
  assert.ok(goRandom, '自定义曲库页应提供「去随机大屏抽本库」入口');
  assert.equal(goRandom.getAttribute('href'), '/random?library=lib-1');

  dom.window.close();
});

test('★ /random 页面支持选择自定义曲库（含 ?library= 预选）并携带 libraryId 抽选', async () => {
  const html = fs.readFileSync(path.join('public', 'random.html'), 'utf8');
  const uiJs = fs.readFileSync(path.join('public', 'shared', 'ui.js'), 'utf8');
  const fmtJs = fs.readFileSync(path.join('public', 'shared', 'format.js'), 'utf8');
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');

  const dom = new JSDOM(html, { url: 'http://localhost/random?library=lib-1', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.arcadeWS = { on() {}, watch() {}, start() {}, notify() {}, state: {}, connected: true };
  let spinReq = null;
  w.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u === '/api/music/meta') return { ok: true, status: 200, json: async () => ({ ok: true, genres: [] }) };
    if (u === '/api/song-libraries') {
      return { ok: true, status: 200, json: async () => ({ ok: true, items: [{ id: 'lib-1', name: 'DAY1 线下库', source: 'cn', count: 12 }] }) };
    }
    if (u === '/api/random/spin' && opts.method === 'POST') {
      spinReq = JSON.parse(opts.body || '{}');
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true,
          state: {
            at: Date.now(), spinMs: 6400,
            library: { id: 'lib-1', name: 'DAY1 线下库', source: 'cn', count: 12 },
            picked: { id: 101, title: 'CN Track A', artist: 'A', cn: true, difficulty: 'master', difficultyName: 'MASTER', levelText: '14.8' },
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  w.eval(fmtJs);
  w.eval(uiJs);
  w.eval(inline);
  await new Promise((r) => setTimeout(r, 40));

  const libSel = w.document.getElementById('libSel');
  assert.ok(libSel, '随机选曲页应有抽选曲库下拉框');
  assert.equal(libSel.value, 'lib-1', '?library=lib-1 应自动预选该自定义曲库');

  // 多选难度 EXP + MAS
  w.document.querySelector('.diff-multi .diff-toggle[data-diff="expert"]').click();
  w.document.querySelector('.diff-multi .diff-toggle[data-diff="master"]').click();

  const spinBtn = [...w.document.querySelectorAll('button')].find((b) => b.textContent === '开始随机');
  spinBtn.click();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spinReq?.filters?.libraryId, 'lib-1', '点击开始随机应向服务端传递 libraryId');
  assert.deepEqual(spinReq?.filters?.difficulties, ['expert', 'master'], '随机选曲应传递多选难度数组');
  assert.match(w.document.body.textContent, /曲库：DAY1 线下库/, '本次结果应显示来源自定义曲库标签');

  const steppers = [...w.document.querySelectorAll('.rp-level .num-stepper')];
  assert.equal(steppers.length, 2, '随机选曲等级范围应有 2 个带上下箭头的输入框');
  const minIn = steppers[0].querySelector('input[type="number"]');
  const maxIn = steppers[1].querySelector('input[type="number"]');

  // 空值点击上箭头智能起跳到 14.0，再点一次 +0.1 → 14.1
  steppers[0].querySelector('.num-arrow.up').click();
  assert.equal(minIn.value, '14.0');
  steppers[0].querySelector('.num-arrow.up').click();
  assert.equal(minIn.value, '14.1');

  // 最高定数为空时点击箭头先对齐最低定数 14.1，再按 Shift+ArrowUp 加 1.0 → 15.1
  steppers[1].querySelector('.num-arrow.up').click();
  assert.equal(maxIn.value, '14.1');
  maxIn.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true, bubbles: true, cancelable: true }));
  assert.equal(maxIn.value, '15.1');

  // 超出上限 16.0 时应被限制在 16.0
  maxIn.value = '15.9';
  steppers[1].querySelector('.num-arrow.up').click();
  steppers[1].querySelector('.num-arrow.up').click();
  assert.equal(maxIn.value, '16.0');

  dom.window.close();
});

test('★ match.randomPick 支持按自定义曲库抽取并避开本局已选与 Ban', async () => {
  const matchFile = path.join(tmpDir, 'match.json');
  const scoreFile = path.join(tmpDir, 'scoreboard.json');
  process.env.LP_MATCH_FILE = matchFile;
  process.env.LP_SCORE_FILE = scoreFile;
  const match = await import('../server/match.js');
  match.load();

  const created = libs.create('比赛限定库');
  const libId = created.library.id;
  libs.addSongs(libId, {
    songs: [
      { musicId: 101, difficulty: 'master' },
      { musicId: 102, difficulty: 'master' },
    ],
    source: 'cn',
  });

  match.start({ name: '测试限定库', force: true }, 'test');
  match.ban(101, true, 'test');
  const picked = match.randomPick({ libraryId: libId }, 'test');
  assert.equal(picked.ok, true);
  assert.equal(picked.library?.id, libId);
  assert.equal(picked.pick.song.id, 102, '101 已被 Ban，应只从自定义曲库中抽到 102');

  // 101 被 Ban、102 已在曲目表中，再抽应报 empty_pool
  const again = match.randomPick({ libraryId: libId }, 'test');
  assert.equal(again.ok, false);
  assert.equal(again.nack?.code, 'empty_pool');
  match.shutdown();
});

test('★★ randomize 支持多选难度（如 expert + ultima），混合抽取多种难度谱面', () => {
  const created = libs.create('多难度随机库');
  const id = created.library.id;
  const r = libs.randomize(id, { min: 14.7, max: 15.0, count: 10, source: 'jp', difficulties: ['expert', 'ultima'], cnOnly: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.difficulties, ['expert', 'ultima']);
  assert.equal(r.poolSize, 2, '101:expert(14.7) 与 102:ultima(15.0) 均应入池');
  const got = libs.items(id).items.map((x) => `${x.musicId}:${x.difficulty}`).sort();
  assert.deepEqual(got, ['101:expert', '102:ultima']);
});
