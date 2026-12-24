import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

// —— 最小 DOM 桩：只实现 hitmask 用到的 canvas/window/URL/Image 子集 ——
// 假 canvas 记录每次 drawImage 的目标矩形，并按"落在这个矩形内 → 不透明"生成 alpha，
// 这样测试可以断言：hitmask 把视频按实际 rect 摆放、视口外/视频外不命中
const drawCalls = [];
class FakeCtx {
  clearRect() {}
  drawImage(el, x, y, w, h) { drawCalls.push({ el, x, y, w, h }); }
  getImageData(_x, _y, w, h) {
    const data = new Uint8ClampedArray(w * h * 4);
    const last = drawCalls[drawCalls.length - 1];
    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        // 仅当采样元素存在时，目标矩形内的格子 alpha=255，否则 0
        const inside = last && last.el
          && px >= last.x && px < last.x + last.w
          && py >= last.y && py < last.y + last.h;
        if (inside) data[(py * w + px) * 4 + 3] = 255;
      }
    }
    return { data };
  }
}
class FakeCanvas {
  constructor() { this.ctx = new FakeCtx(); }
  getContext() { return this.ctx; }
}

globalThis.document = { createElement: () => new FakeCanvas() };
// 可控定时器池：setTimeout 只入队不执行，测试手动 drainOne()；
// clearTimeout 真正出队——这样 stop() 之后"采样链终止"才是可断言的
const timers = new Map();
let timerSeq = 0;
globalThis.window = {
  innerWidth: 208, // 真机：275 物理 px ÷ DPR 1.325 ≈ 208，不是 tauri.conf 的 220
  innerHeight: 208,
  setTimeout: (fn) => { timers.set(++timerSeq, fn); return timerSeq; },
  clearTimeout: (id) => { timers.delete(id); },
};
/** 触发池中一个挂起的采样并移除它（模拟 120ms 到期）；没有则返回 false */
function drainOne() {
  const entry = timers.entries().next();
  if (entry.done) return false;
  timers.delete(entry.value[0]);
  entry.value[1]();
  return true;
}
// 只补 createObjectURL/revokeObjectURL（Node 的 URL 本身要保留，后面读源码还要用）
URL.createObjectURL = () => "blob:fake";
URL.revokeObjectURL = () => {};
globalThis.Blob = class { constructor() {} };
globalThis.XMLSerializer = class { serializeToString() { return "<svg/>"; } };
globalThis.Image = class { set src(_v) {} };

const source = await readFile(new URL("../src/pet/hitmask.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { createVideoHitMask, createSvgHitMask, ellipseHit } = await import(
  `data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`
);

/** 每个用例独立：清空采样记录与挂起定时器 */
function reset() {
  drawCalls.length = 0;
  timers.clear();
  window.innerWidth = 208;
  window.innerHeight = 208;
}

// 真机实测：视口 208，200x200 视频在 .pack-stage（inset:0）里居中 → rect (4,4,200,200)
const LIVE_RECT = { x: 4, y: 4, w: 200, h: 200 };

test("视频命中网格：按实际 rect 摆放，只认视频矩形内的像素", () => {
  reset();
  const video = { readyState: 2 };
  const mask = createVideoHitMask({ current: video, rect: LIVE_RECT });
  // 首次采样同步发生（sample() 在创建时立即调用一次）
  assert.ok(drawCalls.length >= 1);
  const d = drawCalls[drawCalls.length - 1];
  // 208 视口 55 格：(4/208*55, 4/208*55, 200/208*55, 200/208*55)
  assert.equal(d.x, (4 / 208) * 55);
  assert.equal(d.y, (4 / 208) * 55);
  assert.equal(d.w, (200 / 208) * 55);
  assert.equal(d.h, (200 / 208) * 55);

  // 身体中心（视口中心）命中
  assert.equal(mask.hit(104, 104), true);
  // 视频矩形外（视口四角 4px 边距）不命中
  assert.equal(mask.hit(1, 1), false);
  assert.equal(mask.hit(206, 206), false);
  // 视口外不命中
  assert.equal(mask.hit(-1, 104), false);
  assert.equal(mask.hit(104, 208), false);
  mask.stop();
});

test("视口尺寸变化后命中查询按新视口换算（不缓存常量）", () => {
  reset();
  const video = { readyState: 2 };
  const rect = { ...LIVE_RECT };
  const mask = createVideoHitMask({ current: video, rect });
  assert.equal(mask.hit(104, 104), true);
  assert.equal(mask.hit(207, 207), false, "208 视口：207 在视口内但视频外");

  // DPI 变化 → 视口变 220（此时 html/body 的 220 恰好等于视口），rect 同步变为 (10,10,200,200)
  window.innerWidth = 220;
  window.innerHeight = 220;
  rect.x = 10; rect.y = 10;
  assert.ok(drainOne(), "重新采样以套用新矩形");
  assert.equal(mask.hit(110, 110), true, "新视口中心命中");
  assert.equal(mask.hit(5, 5), false, "新视口下 (5,5) 在视频外（视频从 10 开始）");
  assert.equal(mask.hit(215, 215), false, "220 视口：215 在视口内但视频外");
  mask.stop();
});

test("没有可见视频时整窗穿透；视频回来后下一次采样自动恢复命中", () => {
  reset();
  const src = { current: null, rect: { x: 0, y: 0, w: 0, h: 0 } };
  const mask = createVideoHitMask(src);
  assert.equal(mask.hit(104, 104), false, "无视频：中心也不命中（整窗穿透）");
  assert.equal(timers.size, 1, "无视频也保持采样链，等视频出现");

  // 换片完成：引擎给出可见视频 → 跑一轮采样后恢复命中
  src.current = { readyState: 2 };
  src.rect = LIVE_RECT;
  assert.ok(drainOne());
  assert.equal(mask.hit(104, 104), true);

  // 引擎销毁（body 为 null）→ 再采样后回到整窗穿透
  src.current = null;
  assert.ok(drainOne());
  assert.equal(mask.hit(104, 104), false);
  mask.stop();
});

test("stop 之后采样链终止且 hit 恒为 false", () => {
  reset();
  const src = { current: { readyState: 2 }, rect: LIVE_RECT };
  const mask = createVideoHitMask(src);
  assert.equal(mask.hit(104, 104), true);
  assert.equal(timers.size, 1, "运行中始终挂着一个待执行的采样");
  mask.stop();
  assert.equal(mask.hit(104, 104), false);
  assert.equal(timers.size, 0, "stop 清掉了挂起的采样：链式续期终止");
  const before = drawCalls.length;
  assert.equal(drainOne(), false, "没有残留定时器可触发");
  assert.equal(drawCalls.length, before);
});

test("SVG 静态掩码：Image 加载后按 rect 栅格化一次", () => {
  reset();
  // 假 Image 把 onload 推到定时器池，drainOne 触发它
  let lastImg = null;
  globalThis.Image = class {
    constructor() { lastImg = this; }
    set src(_v) { timers.set(++timerSeq, () => this.onload?.()); }
  };
  const svg = { cloneNode: () => ({ setAttribute() {} }) };
  const mask = createSvgHitMask(svg, () => ({ x: 0, y: 0, w: 208, h: 208 }));
  assert.equal(mask.hit(104, 104), false, "Image 未加载：空网格");
  assert.ok(drainOne(), "触发 Image.onload");
  const d = drawCalls[drawCalls.length - 1];
  assert.deepEqual([d.x, d.y, d.w, d.h], [0, 0, 55, 55], "SVG 铺满视口 → 整张网格");
  assert.equal(mask.hit(104, 104), true);
  mask.stop();
  assert.equal(mask.hit(104, 104), false);
});

test("椭圆兜底：按视口比例缩放（220 基准 → 208 视口）", () => {
  reset();
  const hit = ellipseHit(104, 152, 60, 64);
  // 中心随 k=208/220 缩放到 (98.3, 143.7)
  assert.equal(hit(104 * (208 / 220), 152 * (208 / 220)), true);
  assert.equal(hit(5, 5), false);
});
