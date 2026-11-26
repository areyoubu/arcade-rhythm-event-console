/**
 * 看板娘素材规范化 —— 把**已经抠好图**的立绘整理成待机画面用的 PNG。
 *
 * 输入：带 alpha 的 PNG（背景已透明）
 * 输出：assets/mascot/standby-mascot.png
 *
 * 做三件事：
 *   1. 按 alpha 包围盒裁掉四周多余的透明边（美术给的图常带大片留白）；
 *   2. 等比缩放到目标高度（默认 1780px ≈ 待机画面显示高度 890px 的 2 倍，
 *      OBS 4K 画布或放大源时也不糊）；
 *   3. 加一点点内边距，避免角色贴到图片边缘被裁掉。
 *
 * 为什么不在运行时直接用原图：原图 4400×5000 / 4.3 MB，
 * 页面里既当 <img> 又当 CSS mask 用，会让 OBS 浏览器源多解码一张巨图。
 *
 * 如果源图是**纯色底（例如灰底）没有 alpha**，请用 tools/make-mascot-cutout.mjs 先抠图。
 *
 * 用法：
 *   node tools/make-mascot.mjs <源图>
 *   node tools/make-mascot.mjs <源图> --height 2200
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const args = process.argv.slice(2);
const SRC = args.find((a) => !a.startsWith('--'));
if (!SRC) {
  console.error('用法：node tools/make-mascot.mjs <源图> [--height 1780]');
  process.exit(1);
}
const hi = args.indexOf('--height');
const TARGET_H = hi >= 0 ? Math.round(Number(args[hi + 1])) || 1780 : 1780;

const OUT = path.join(process.cwd(), 'assets', 'mascot', 'standby-mascot.png');
const PAD = 6;   // 输出图四周留白（px，按输出尺寸算）

async function main() {
  const meta = await sharp(SRC).metadata();
  if (!meta.hasAlpha) {
    console.error(`源图没有 alpha 通道（${meta.format}）。纯色底请先用 tools/make-mascot-cutout.mjs 抠图。`);
    process.exit(1);
  }

  // 1. 裁掉多余的透明边
  const trimmed = await sharp(SRC).ensureAlpha().trim({ threshold: 1 }).toBuffer({ resolveWithObject: true });
  const tw = trimmed.info.width;
  const th = trimmed.info.height;
  console.log(`源图 ${meta.width}×${meta.height} → 裁边后 ${tw}×${th}`);

  // 2. 等比缩放到目标高度
  const scale = Math.min(1, TARGET_H / th);
  const rw = Math.max(1, Math.round(tw * scale));
  const rh = Math.max(1, Math.round(th * scale));

  // 3. 缩放 + 加内边距
  const out = await sharp(trimmed.data)
    .resize(rw, rh, { fit: 'fill', kernel: 'lanczos3' })
    .extend({ top: PAD, bottom: PAD, left: PAD, right: PAD, background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer({ resolveWithObject: true });

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, out.data);

  const ow = out.info.width;
  const oh = out.info.height;
  console.log(`已写出 ${path.relative(process.cwd(), OUT)} · ${ow}×${oh} · 长宽比 ${(ow / oh).toFixed(4)} · ${(out.data.length / 1024).toFixed(0)} KB`);
}

main().catch((e) => { console.error(e); process.exit(1); });
