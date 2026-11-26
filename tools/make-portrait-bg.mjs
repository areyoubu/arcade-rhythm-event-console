/**
 * 明亮风格 · 竖版底图（PNG）。
 *
 * 和 16:9 的 light-bg 是同一套视觉语言（冰蓝渐变 + 柔光斑 + 同心环 + 斜向网格 +
 * 扫光 + 暗角），但按竖屏比例重新排布，不是把横图拉伸/裁切出来的。
 *
 * 默认输出：assets/backgrounds/light/light-bg-768x1052.png
 *
 * 用法：
 *   node tools/make-portrait-bg.mjs                 # 768×1052
 *   node tools/make-portrait-bg.mjs 1080 1920       # 自定义尺寸
 *   node tools/make-portrait-bg.mjs 768 1052 out.png
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const W = Math.round(Number(process.argv[2])) || 768;
const H = Math.round(Number(process.argv[3])) || 1052;
const OUT = process.argv[4]
  ? path.resolve(process.argv[4])
  : path.join(process.cwd(), 'assets', 'backgrounds', 'light', `light-bg-${W}x${H}.png`);

/** 确定性伪随机：同样尺寸每次生成结果一致 */
function rand(seed) {
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

/** 全部尺寸按画布边长等比缩放，换尺寸也不会跑版 */
const S = Math.min(W, H) / 768;

const BOKEH_COUNT = 9;
const BOKEH = Array.from({ length: BOKEH_COUNT }, (_, i) => ({
  x: W * (0.08 + rand(i + 5) * 0.84),
  y: H * (0.06 + rand(i + 71) * 0.88),
  r: (70 + rand(i + 131) * 130) * S,
  warm: rand(i + 359) > 0.55,
}));

const SPARKS = Array.from({ length: 34 }, (_, i) => ({
  x: rand(i + 3) * W,
  y: rand(i + 57) * H,
  r: (0.8 + rand(i + 101) * 2.0) * S,
  warm: rand(i + 263) > 0.76,
}));

function svg() {
  // 斜向细网格：竖屏用更密的间距，不然会显得空
  const spacing = 110 * S;
  const grid = [];
  for (let i = -12; i < Math.ceil(W / spacing) + 12; i++) {
    const x = i * spacing;
    grid.push(`<line x1="${x.toFixed(1)}" y1="-100" x2="${(x + H * 0.9).toFixed(1)}" y2="${(H + 100).toFixed(1)}"
      stroke="#2b7ea6" stroke-opacity=".07" stroke-width="1"/>`);
  }

  // 柔光斑（径向渐变，避免变成一颗颗实心圆点）
  const bokeh = BOKEH.map((b) => (
    `<circle cx="${b.x.toFixed(1)}" cy="${b.y.toFixed(1)}" r="${b.r.toFixed(0)}"
      fill="url(#${b.warm ? 'bokehWarm' : 'bokehBlue'})" fill-opacity=".22"/>`
  )).join('');

  // 同心环：放在偏上位置，给标题区一点「目标环」的感觉
  const cx = W * 0.72;
  const cy = H * 0.28;
  const rings = [0, 1, 2].map((i) => {
    const r = (150 + i * 58) * S;
    return `<circle cx="${cx.toFixed(0)}" cy="${cy.toFixed(0)}" r="${r.toFixed(0)}" fill="none"
      stroke="#4f9cc4" stroke-opacity="${(0.16 - i * 0.04).toFixed(3)}" stroke-width="${i === 0 ? 2 : 1}"
      stroke-dasharray="${(8 + i * 5)} ${(14 + i * 8)}"/>`;
  }).join('');

  // 几条横贯细线 + 金点，和横版同一个语汇
  const lines = [0, 1, 2].map((i) => {
    const y = H * (0.18 + i * 0.26);
    const w = W * (0.34 + rand(i + 900) * 0.22);
    const x = i % 2 ? W - w - W * 0.08 : W * 0.08;
    return `<rect x="${x.toFixed(0)}" y="${y.toFixed(0)}" width="${w.toFixed(0)}" height="1.5"
        fill="#2f8fbc" fill-opacity=".14"/>
      <rect x="${x.toFixed(0)}" y="${y.toFixed(0)}" width="${(36 * S).toFixed(0)}" height="1.5"
        fill="#e0b26a" fill-opacity=".55"/>`;
  }).join('');

  // 斜向扫光：一条宽光带，静帧里落在画面中上
  const sweep = `<g transform="rotate(-18 ${W / 2} ${H / 2})">
      <rect x="${(-W * 0.15).toFixed(0)}" y="-${H}" width="${(W * 0.42).toFixed(0)}" height="${H * 3}"
        fill="url(#sweep)"/>
    </g>`;

  const sparks = SPARKS.map((s) => (
    `<circle cx="${s.x.toFixed(1)}" cy="${s.y.toFixed(1)}" r="${s.r.toFixed(1)}"
      fill="${s.warm ? '#e9b975' : '#63b4d8'}" fill-opacity=".28"/>`
  )).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="base" x1="0" y1="0" x2="0.35" y2="1">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="34%" stop-color="#f3fafe"/>
      <stop offset="70%" stop-color="#e6f2fa"/>
      <stop offset="100%" stop-color="#d9ebf6"/>
    </linearGradient>
    <linearGradient id="sweep" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0"/>
      <stop offset="46%" stop-color="#ffffff" stop-opacity=".5"/>
      <stop offset="56%" stop-color="#bfe6ff" stop-opacity=".22"/>
      <stop offset="100%" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <radialGradient id="bokehBlue" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#7cc3e8" stop-opacity=".9"/>
      <stop offset="55%" stop-color="#9fd6f2" stop-opacity=".35"/>
      <stop offset="100%" stop-color="#c8ebfb" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="bokehWarm" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#f6cf94" stop-opacity=".85"/>
      <stop offset="55%" stop-color="#f8ddb0" stop-opacity=".32"/>
      <stop offset="100%" stop-color="#fdf0d8" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="vig" cx="50%" cy="42%" r="74%">
      <stop offset="58%" stop-color="#0a2540" stop-opacity="0"/>
      <stop offset="100%" stop-color="#0a2540" stop-opacity=".12"/>
    </radialGradient>
  </defs>

  <rect width="${W}" height="${H}" fill="url(#base)"/>
  ${bokeh}
  <g>${grid.join('')}</g>
  ${rings}
  ${lines}
  ${sparks}
  ${sweep}
  <rect width="${W}" height="${H}" fill="url(#vig)"/>
</svg>`;
}

async function main() {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const png = await sharp(Buffer.from(svg())).png({ compressionLevel: 9 }).toBuffer();
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, png);
  console.log(`generated: ${path.relative(process.cwd(), OUT)} · ${W}×${H} · ${(png.length / 1024).toFixed(0)} KB`);
}

main().catch((e) => { console.error(e); process.exit(1); });
