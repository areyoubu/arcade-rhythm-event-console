/**
 * 设置页（/settings）DOM 交互测试。
 *
 * 用 jsdom 加载真实 settings.html + ui.js，验证：
 *   · 默认按一级分类分页显示（不一次平铺 24 张卡片），可切换「全部」视图；
 *   · 关键词搜索能跨分类命中字段（含高级项）并可一键清空；
 *   · select 渲染中文 optionLabels；
 *   · 深链接锚点（含旧别名 #theme / #competition 与 #cast）自动切到对应分类；
 *   · 脏值追踪 / 放弃修改 / 保存校验报错自动切分类并展开高级选项。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { DEFAULT_CONFIG, CONFIG_TIERS, CONFIG_GROUPS, FIELD_SCHEMA } from '../server/config-schema.js';

const HTML = fs.readFileSync(path.join('public', 'settings.html'), 'utf8');
const UI_JS = fs.readFileSync(path.join('public', 'shared', 'ui.js'), 'utf8');
const FMT_JS = fs.readFileSync(path.join('public', 'shared', 'format.js'), 'utf8');
const INLINE = [...HTML.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1]).join('\n');

function mountSettings({ hash = '', onPostConfig = null } = {}) {
  const dom = new JSDOM(HTML, {
    url: `http://localhost/settings${hash}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.scrollTo = () => {};
  w.arcadeWS = {
    on() {},
    watch() {},
    start() {},
    notify() {},
    state: {},
    connected: true,
  };
  w.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('/api/config') && (!opts.method || opts.method === 'GET')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          config: structuredClone(DEFAULT_CONFIG),
          schema: { tiers: CONFIG_TIERS, groups: CONFIG_GROUPS, fields: FIELD_SCHEMA },
        }),
      };
    }
    if (u === '/api/config' && opts.method === 'POST') {
      const body = JSON.parse(opts.body || '{}');
      if (onPostConfig) return onPostConfig(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, config: structuredClone(DEFAULT_CONFIG), changed: Object.keys(body.patch || {}) }),
      };
    }
    if (u === '/api/game-audio/status') {
      return { ok: true, status: 200, json: async () => ({ ok: true, configuredDir: '', index: null, cache: { files: 0, bytes: 0 } }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  w.eval(FMT_JS);
  w.eval(UI_JS);
  w.eval(INLINE);
  return { w, dom };
}

const flush = () => new Promise((r) => setTimeout(r, 40));

test('★★ 默认按分类展示（只显示当前分类卡片），支持切换「全部」与切换分类', async () => {
  const { w, dom } = mountSettings();
  await flush();

  const initialCards = [...w.document.querySelectorAll('.group-card')].map((el) => el.dataset.group);
  assert.deepEqual(initialCards, ['features', 'appearance', 'standby'], '默认应只展示「常用与外观」下的 3 张卡片');

  // 检查 select 中文标签
  const modeSel = w.document.querySelector('.field[data-path="competition.mode"] select');
  assert.ok(modeSel, '应渲染 competition.mode 下拉框');
  const labels = [...modeSel.options].map((o) => o.textContent);
  assert.ok(labels[0].includes('团队赛'), `应显示中文选项标签，实际为 ${labels[0]}`);

  // 切换到「画面、解说与提示」：cast 与 castcam 已拆开
  const liveBtn = [...w.document.querySelectorAll('.toc-tier-item')].find((b) => b.textContent.includes('画面、解说与提示'));
  assert.ok(liveBtn, '左侧目录应有「画面、解说与提示」');
  liveBtn.click();
  const liveCards = [...w.document.querySelectorAll('.group-card')].map((el) => el.dataset.group);
  assert.deepEqual(liveCards, ['cast', 'castcam', 'cue', 'render']);

  // 切换「全部」视图
  const allBtn = [...w.document.querySelectorAll('.toc-mode-btn')].find((b) => b.textContent === '全部');
  allBtn.click();
  assert.equal(w.document.querySelectorAll('.group-card').length, CONFIG_GROUPS.length);

  dom.window.close();
});

test('★★ 关键词搜索可跨分类命中高级字段，清空后恢复当前分类', async () => {
  const { w, dom } = mountSettings();
  await flush();

  const search = w.document.querySelector('.toc-search');
  search.value = 'transitionAlerts';
  search.dispatchEvent(new w.Event('input', { bubbles: true }));

  const hit = w.document.querySelector('.field[data-path="obsEvents.transitionAlerts"]');
  assert.ok(hit, '搜索应跨分类直接展示高级字段 obsEvents.transitionAlerts');

  // 清空搜索回到默认分类
  search.value = '';
  search.dispatchEvent(new w.Event('input', { bubbles: true }));
  assert.equal(w.document.querySelector('.field[data-path="obsEvents.transitionAlerts"]'), null);
  assert.ok(w.document.querySelector('.group-card[data-group="features"]'));

  dom.window.close();
});

test('★ 深链接锚点（含旧别名 #theme）能自动切换到对应分类', async () => {
  const { w, dom } = mountSettings({ hash: '#cast' });
  await new Promise((r) => setTimeout(r, 140));
  assert.ok(w.document.querySelector('.group-card[data-group="cast"]'), '#cast 应自动切到画面分类');

  w.location.hash = '#theme';
  w.dispatchEvent(new w.HashChangeEvent('hashchange'));
  await new Promise((r) => setTimeout(r, 140));
  assert.ok(w.document.querySelector('.group-card[data-group="appearance"]'), '旧别名 #theme 应兼容定位到 appearance');

  dom.window.close();
});

test('★ 脏值追踪、放弃修改与校验失败自动切分类定位错误', async () => {
  const { w, dom } = mountSettings({
    onPostConfig: async () => ({
      ok: false,
      status: 400,
      json: async () => ({ ok: false, errors: { 'server.controlPort': 'Control 端口不能与 Overlay 端口相同' } }),
    }),
  });
  await flush();

  const cb = w.document.querySelector('.field[data-path="features.obs"] input[type="checkbox"]');
  cb.checked = true;
  cb.dispatchEvent(new w.Event('change', { bubbles: true }));

  const saveBtn = w.document.getElementById('btnSave');
  assert.equal(saveBtn.disabled, false, '有修改时保存按钮应启用');

  // 触发保存 → 服务端报 server.controlPort 错 → 自动切到系统分类并标红字段
  saveBtn.click();
  await flush();
  const errField = w.document.querySelector('.field[data-path="server.controlPort"]');
  assert.ok(errField && errField.classList.contains('error'), '应自动切到报错字段所在分类并标红');
  assert.match(errField.querySelector('.err').textContent, /不能与 Overlay 端口相同/);

  // 放弃修改恢复干净状态
  const discardBtn = [...w.document.querySelectorAll('.save-bar button')].find((b) => b.textContent === '放弃修改');
  discardBtn.click();
  assert.equal(saveBtn.disabled, true, '放弃修改后保存按钮应禁用');

  dom.window.close();
});
