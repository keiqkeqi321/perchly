/**
 * 像素级命中掩码（alpha 网格）。
 *
 * 目标：桌宠的点击/拖拽/右键只在"真正看得见的像素"上生效，视频里透明的部分
 * 照样让鼠标穿过去。此前视频模式是整窗矩形命中（220x220 全拦截）、SVG 模式是
 * 比身体大一圈的椭圆，都挡鼠标。
 *
 * 两种采样源：
 *   - 视频（宠物包皮肤）：定时把当前可见的 <video> 帧画到一个不入 DOM 的小 canvas，
 *     读 alpha 通道。采样是 setTimeout 链（120ms 一次，≈8fps），不是 rAF 常驻循环；
 *     没有可见视频时网格清空（整窗穿透），有视频后自动恢复采样。
 *   - SVG（自绘皮肤）：SVG 不接受 drawImage，改为序列化 → Image → 画一次得到静态网格
 *     （SVG 的动作都是 CSS transform，不改变形状；呼吸/跳跃的缩放幅度 ≤3%，
 *     在 4px/格 的容差带内，无需重采样）。
 *
 * 坐标系（重要）：一律用 **视口 CSS px**（clientX/clientY 同系）。
 *   - 视口边长不等于 tauri.conf 的 220：窗口物理 275px ÷ WebView 实际 DPR（本机 1.325）
 *     ≈ 208。html/body 写死的 220px 是固定 CSS，会溢出视口。所以视口尺寸每次查询
 *     实时读 innerWidth/innerHeight，不缓存常量。
 *   - 采样矩形也按实际布局量取（video.getBoundingClientRect()），不硬编码：
 *     .pack-stage 是 inset:0 铺满视口，200x200 视频在其中居中 → 实际偏移是
 *     (视口-200)/2，随视口变化。
 *
 * 内存与 CPU：55x55 的 ImageData ≈ 12KB；一次 drawImage(到 55x55) + getImageData
 * 远小于 1ms，8fps 常驻，不影响 ≤70MB / 空闲 CPU≈0 的硬指标。
 *
 * 降采样容差：每格约 4px。drawImage 缩小时浏览器做区域平均，边缘格的 alpha 是
 * 该区域的平均值——alpha ≥ 24 即算命中，等价于轮廓外扩不到 1 格的容差带，
 * 手感上不会"看着在身上却点不中"。
 */

/** 网格边长（格数）。208px 视口 → 每格约 3.8px */
const GRID = 55;
/** 采样间隔（ms） */
const SAMPLE_MS = 120;
/** alpha ≥ 该值视为不透明（0~255）。边缘抗锯齿半透明像素也算命中 */
const ALPHA_SOLID = 24;
/** 连续采样失败（drawImage 抛错，例如跨源污染）次数达到此值即放弃采样 */
const MAX_FAILURES = 3;

/** 视口内矩形（CSS px） */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 命中测试：视口逻辑坐标（CSS px，原点在视口左上）→ 是否落在不透明像素上 */
export type HitTest = (x: number, y: number) => boolean;

export interface HitMask {
  /** 命中查询（O(1) 查表） */
  hit: HitTest;
  /** 停止采样 / 释放（皮肤切换时调用，之后 hit 恒为 false） */
  stop(): void;
}

/** 视频采样源：current/rect 都是活 getter，每次采样重新读取——换片/缩放无需重建 */
export interface VideoMaskSource {
  readonly current: HTMLVideoElement | null;
  /** 采样元素在视口内的位置与尺寸（CSS px）；要按实际布局量取，不要硬编码 */
  readonly rect: Rect;
}

/** 视口逻辑尺寸（CSS px）。实时读取——窗口 DPI 缩放变化时不能缓存 */
export function viewportSize(): { w: number; h: number } {
  const w = Math.max(1, Math.round(window.innerWidth || 220));
  const h = Math.max(1, Math.round(window.innerHeight || 220));
  return { w, h };
}

/** 元素在视口内的矩形（CSS px，四舍五入到整数，避免亚像素抖动） */
export function elementRect(el: Element): Rect {
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
}

/** 把网格封装成 O(1) 命中查询（视口坐标 → 网格坐标）。
 *  网格通过 getter 取：采样是整体替换 cells 引用，闭包捕获旧数组会永远查到空网格。
 *  视口尺寸也通过 getter 取：每次查询实时读，DPI 变化不用重建掩码 */
function gridHit(getCells: () => Uint8Array<ArrayBufferLike>): HitTest {
  return (x: number, y: number): boolean => {
    const { w, h } = viewportSize();
    if (x < 0 || y < 0 || x >= w || y >= h) return false;
    const gx = Math.min(GRID - 1, ((x / w) * GRID) | 0);
    const gy = Math.min(GRID - 1, ((y / h) * GRID) | 0);
    return getCells()[gy * GRID + gx] === 1;
  };
}

/** 从 canvas 像素提取 alpha 布尔网格 */
function alphaGrid(data: Uint8ClampedArray): Uint8Array<ArrayBufferLike> {
  const cells = new Uint8Array(GRID * GRID);
  for (let i = 0; i < cells.length; i++) cells[i] = data[i * 4 + 3] >= ALPHA_SOLID ? 1 : 0;
  return cells;
}

/** 把视口内的矩形换算到 55x55 网格坐标 */
function toGridRect(rect: Rect): Rect {
  const { w, h } = viewportSize();
  return {
    x: (rect.x / w) * GRID,
    y: (rect.y / h) * GRID,
    w: (rect.w / w) * GRID,
    h: (rect.h / h) * GRID,
  };
}

/**
 * 创建视频 alpha 网格采样器。
 *
 * @param source 采样源（活 getter：current=当前可见 body 视频，rect=其在视口内的矩形）
 */
export function createVideoHitMask(source: VideoMaskSource): HitMask {
  const canvas = document.createElement("canvas");
  canvas.width = GRID;
  canvas.height = GRID;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  let cells: Uint8Array<ArrayBufferLike> = new Uint8Array(GRID * GRID);
  let failures = 0;
  let timer = 0;
  let stopped = false;

  /** 重新采样一帧；失败累计到阈值后停采（网格清空 → 整窗穿透） */
  function sample(): void {
    timer = 0;
    if (stopped) return;
    const el = source.current;
    if (!el || el.readyState < 2 || !ctx) {
      cells.fill(0); // 没有可见内容：清空，整窗穿透
      schedule();
      return;
    }
    try {
      // 按视频在视口里的实际位置/尺寸画（实时量取，视口/布局变化自动跟随）
      const g = toGridRect(source.rect);
      ctx.clearRect(0, 0, GRID, GRID);
      ctx.drawImage(el, g.x, g.y, g.w, g.h);
      cells = alphaGrid(ctx.getImageData(0, 0, GRID, GRID).data);
      failures = 0;
    } catch {
      // 读像素失败（极少见：视频帧尚未就绪 / 跨源受限）→ 下次再试，连续失败则停
      if (++failures >= MAX_FAILURES) {
        cells.fill(0);
        return; // 不再续期：整窗穿透
      }
    }
    schedule();
  }

  function schedule(): void {
    if (timer) return;
    timer = window.setTimeout(sample, SAMPLE_MS);
  }

  sample();
  return {
    hit: gridHit(() => cells),
    stop(): void {
      stopped = true;
      window.clearTimeout(timer);
      timer = 0;
      cells.fill(0);
    },
  };
}

/**
 * 创建 SVG 静态命中网格：把 <svg> 序列化成 Image 画一次，读 alpha。
 * 就绪前 hit 恒为 false（整窗穿透——SVG 挂载后首帧本来也还没画出来）。
 *
 * @param svg   已挂载的 SVG 根元素（viewBox 0 0 220 220，铺满 .pet-inner）
 * @param getRect SVG 在视口内的矩形 getter（.pet-inner 是 inset:0 → 铺满视口）
 */
export function createSvgHitMask(svg: SVGSVGElement, getRect: () => Rect): HitMask {
  let cells: Uint8Array<ArrayBufferLike> = new Uint8Array(GRID * GRID);
  let stopped = false;
  let img: HTMLImageElement | null = null;

  // 命中是按 alpha 判定的，SVG 里没有命中区元素；直接序列化整个 SVG
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const blob = new Blob([new XMLSerializer().serializeToString(clone)], {
    type: "image/svg+xml;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  img = new Image();
  img.onload = (): void => {
    if (stopped || !img) return;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = GRID;
      canvas.height = GRID;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.clearRect(0, 0, GRID, GRID);
      const g = toGridRect(getRect());
      ctx.drawImage(img, g.x, g.y, g.w, g.h);
      cells = alphaGrid(ctx.getImageData(0, 0, GRID, GRID).data);
    } catch {
      /* 读像素失败：保持空网格（整窗穿透），桌宠此时点不了但不挡鼠标 */
    } finally {
      URL.revokeObjectURL(url);
    }
  };
  img.onerror = (): void => URL.revokeObjectURL(url);
  img.src = url;

  return {
    hit: gridHit(() => cells),
    stop(): void {
      stopped = true;
      cells.fill(0);
      img = null;
    },
  };
}

/**
 * 椭圆命中（兜底：canvas 不可用 / 采样失败时用），视口坐标 → 是否在椭圆内。
 * 椭圆按视口比例缩放：参数以 220 画布为基准，实际视口更小时等比缩小。
 */
export function ellipseHit(cx: number, cy: number, rx: number, ry: number): HitTest {
  return (x, y): boolean => {
    const { w } = viewportSize();
    const k = w / 220;
    const dx = (x - cx * k) / (rx * k);
    const dy = (y - cy * k) / (ry * k);
    return dx * dx + dy * dy <= 1;
  };
}
