/**
 * 交互层：拖拽 / 点击判定 / 右键菜单 / 鼠标穿透。
 *
 * 命中判定（像素级）：
 *   "在鹦鹉身上" 不再由 DOM 元素范围（旧的 .pet-hit 椭圆 / #pet-video-hit 整窗矩形）
 *   决定，而是由 hitTest(x, y) 统一回答——查询 alpha 网格（hitmask.ts）：当前视频帧
 *   （或 SVG）在光标处的像素是否不透明。透明像素 = 不在身上 = 鼠标穿透。
 *   穿透轮询（物理光标 → 窗口逻辑坐标）、接收模式下的 mousemove 快速路径、
 *   pointerdown / contextmenu 都走同一个函数，一处定义、处处一致。
 *
 * 穿透策略：
 *   本机 @tauri-apps/api 2.12.4 的 setIgnoreCursorEvents 只有单参数版本，
 *   不存在 Electron 式的 forward 选项；穿透后本窗口收不到任何鼠标事件。
 *   因此采用两段式：
 *     1) 穿透期间：以 250ms 轮询 cursorPosition()（物理坐标），
 *        换算成窗口逻辑坐标后查 alpha 网格；
 *     2) 命中 → setIgnoreCursorEvents(false) 切回接收模式，挂 mousemove 快速路径：
 *        光标落到透明像素上立刻恢复穿透。
 *   API 报错（平台不支持/无权限）则降级为常驻可点击。
 *
 * 点击 / 拖拽 / 右键：
 *   pointerdown（命中）记录起点；move 位移 ≥ 5px 判定拖拽 → startDragging()
 *   （Windows 上该调用阻塞至松开），resolve 后用 outerPosition()（物理坐标）
 *   invoke("save_pet_position") 持久化；pointerup 位移 < 5px 计为点击。
 *   右键（contextmenu，命中）→ 回调 onContextMenu，由 pet.ts invoke 弹托盘同款菜单。
 *   按下未松（pressed）期间绝不切回穿透——否则窗口会在鼠标底下变成穿透，拖拽中断。
 */

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow, cursorPosition } from "@tauri-apps/api/window";
import type { PetDom } from "./dom";
import type { HitTest } from "./hitmask";

/** 区分点击与拖拽的位移阈值（px） */
const DRAG_THRESHOLD_PX = 5;
/** 穿透期间探测光标的轮询间隔（ms）。非 rAF，仅 4 次/秒的轻量 IPC 轮询 */
const HOVER_POLL_MS = 250;

/** 当前命中测试（像素级；由 pet.ts 在皮肤就绪/切换时通过 setHitTest 注入）。
 *  默认全不命中：皮肤就绪前整个窗口穿透（启动面纱期间本来也看不见任何东西） */
let hitTest: HitTest = () => false;
/** 穿透子系统注入的"立即重新评估"钩子（hitTest 变化时调用，不等下一次轮询） */
let reevaluate: (() => void) | null = null;

/** 皮肤切换 / 命中层就绪时由 pet.ts 调用：替换命中测试并立即重新评估穿透状态 */
export function setHitTest(test: HitTest): void {
  hitTest = test;
  reevaluate?.();
}

/** 逻辑坐标是否落在桌宠可见像素上（窗口逻辑坐标，CSS px） */
export function isOnPet(x: number, y: number): boolean {
  return hitTest(x, y);
}

export interface PointerHandlers {
  /** 有效单击（非拖拽；快速连点每次都算，5 连击彩蛋依赖于此） */
  onClick(): void;
  /** 右键 → 弹出与托盘一致的菜单 */
  onContextMenu?(): void;
  /** 拖拽判定成立（位移过阈值，startDragging 前） */
  onDragStart?(): void;
  /** 系统拖拽结束（savePosition 之后） */
  onDragEnd?(): void;
}

/** 穿透子系统当前模式 */
type PassthroughMode = "passthrough" | "interactive" | "unsupported";

export async function setupPointer(_dom: PetDom, handlers: PointerHandlers): Promise<void> {
  const win = getCurrentWindow();

  /* =========================================================
   * 鼠标穿透
   * ========================================================= */
  let mode: PassthroughMode = "passthrough";
  let pollTimer = 0; // 穿透期间的轮询句柄
  let mousemoveBound = false; // 接收模式下 mousemove 快速路径是否挂着
  let switching = 0; // 进行中的 setIgnore 调用数（防重入 / 竞态）
  let pressed = false; // 左键按下中（拖拽/点击流程未结束）
  /** 最近一次 mousemove 的窗口逻辑坐标（接收模式下由事件持续更新） */
  const lastMouse = { x: -1, y: -1 };

  /** 物理坐标 → 窗口内逻辑坐标（÷devicePixelRatio，与 webview 缩放一致） */
  function physicalToWindowLogical(
    cursor: { x: number; y: number },
    origin: { x: number; y: number },
    dpr: number,
  ): { x: number; y: number } {
    return { x: (cursor.x - origin.x) / dpr, y: (cursor.y - origin.y) / dpr };
  }

  /** 物理光标是否落在桌宠身上（IPC 查询；失败返回 false） */
  async function cursorOnPet(): Promise<boolean> {
    try {
      const [cursor, origin] = await Promise.all([cursorPosition(), win.outerPosition()]);
      const dpr = window.devicePixelRatio || 1;
      const local = physicalToWindowLogical(cursor, origin, dpr);
      return hitTest(local.x, local.y);
    } catch {
      return false;
    }
  }

  /** 穿透模式：轮询光标，命中 → 切接收模式 */
  function startPolling(): void {
    stopPolling();
    const tick = (): void => {
      pollTimer = window.setTimeout(async () => {
        pollTimer = 0;
        if (mode !== "passthrough") return;
        if (await cursorOnPet()) {
          await enterInteractive();
          if (mode !== "passthrough") return; // 已切走（或降级），不再续期
        }
        tick(); // 链式续期
      }, HOVER_POLL_MS);
    };
    tick();
  }

  function stopPolling(): void {
    window.clearTimeout(pollTimer);
    pollTimer = 0;
  }

  /** 进入接收模式（可点击） */
  async function enterInteractive(): Promise<void> {
    if (mode !== "passthrough" || switching) return;
    switching++;
    try {
      await win.setIgnoreCursorEvents(false);
      mode = "interactive";
      stopPolling();
      lastMouse.x = -1; // 作废旧坐标：等真实 mousemove 再决定是否离开
      lastMouse.y = -1;
      setCursor("interactive");
      bindMousemove();
    } catch (err) {
      console.warn("[pet] 关闭穿透失败，降级为常驻可点击:", err);
      await degradeToAlwaysInteractive();
    } finally {
      switching--;
    }
  }

  /** 回到穿透模式 */
  async function enterPassthrough(): Promise<void> {
    if (mode !== "interactive" || switching) return;
    switching++;
    try {
      await win.setIgnoreCursorEvents(true);
      mode = "passthrough";
      unbindMousemove();
      setCursor("default");
      startPolling();
    } catch (err) {
      console.warn("[pet] 恢复穿透失败，降级为常驻可点击:", err);
      await degradeToAlwaysInteractive();
    } finally {
      switching--;
    }
  }

  /** 降级：常驻可点击（穿透 API 不可用） */
  async function degradeToAlwaysInteractive(): Promise<void> {
    mode = "unsupported";
    stopPolling();
    unbindMousemove();
    setCursor("interactive");
    try {
      await win.setIgnoreCursorEvents(false);
    } catch {
      /* 连 false 都设置不了，说明本来就没开穿透，保持现状 */
    }
  }

  /** 光标形态（pet.css：html.pet-interactive → grab，.pet-dragging → grabbing） */
  function setCursor(state: "default" | "interactive" | "dragging"): void {
    const root = document.documentElement.classList;
    root.toggle("pet-interactive", state !== "default");
    root.toggle("pet-dragging", state === "dragging");
  }

  /** hitTest 变化（换皮肤/换片）→ 立即重新评估，不等下一次轮询 */
  reevaluate = (): void => {
    if (mode === "passthrough" && !pollTimer) {
      // 让链式轮询立刻走一轮（不等 250ms）
      startPolling();
    }
  };

  /** 接收模式下：按 lastMouse 判断是否已离开桌宠 → 恢复穿透 */
  function leaveIfOffPet(): void {
    if (mode !== "interactive" || pressed || switching) return;
    if (lastMouse.x < 0) return; // 尚无真实 mousemove 坐标
    if (!hitTest(lastMouse.x, lastMouse.y)) void enterPassthrough();
  }

  function onFastMousemove(e: MouseEvent): void {
    lastMouse.x = e.clientX;
    lastMouse.y = e.clientY;
    leaveIfOffPet();
  }

  function bindMousemove(): void {
    if (mousemoveBound) return;
    mousemoveBound = true;
    document.addEventListener("mousemove", onFastMousemove, { capture: true });
  }

  function unbindMousemove(): void {
    if (!mousemoveBound) return;
    mousemoveBound = false;
    document.removeEventListener("mousemove", onFastMousemove, { capture: true });
  }

  /* =========================================================
   * 点击 / 拖拽 / 右键
   * ========================================================= */
  let downX = 0;
  let downY = 0;
  let dragged = false; // 本轮按下是否已判定为拖拽

  function savePositionAfterDrag(): void {
    // startDragging() 在 Windows 上阻塞至松开；resolve 后再取位置就是拖拽终点
    win
      .outerPosition()
      .then((pos) => invoke("save_pet_position", { x: pos.x, y: pos.y }))
      .catch((err) => console.warn("[pet] save_pet_position 失败:", err));
  }

  // pointerdown：记录起点；等 move 超阈值再 startDragging，< 5px 仍算点击。
  // 命中直接查 alpha 网格：按在透明像素上不算按下（接收模式下透明区理论上已被
  // mousemove 快速路径恢复穿透，这里是双保险）
  document.addEventListener("pointerdown", (e: PointerEvent) => {
    if (e.button !== 0) return; // 只处理左键
    if (!hitTest(e.clientX, e.clientY)) return;
    pressed = true;
    dragged = false;
    downX = e.clientX;
    downY = e.clientY;
  });
  // move/up 不做命中判定：拖拽/点击过程中指针允许离开身体，跟踪不能断
  document.addEventListener("pointermove", (e: PointerEvent) => {
    lastMouse.x = e.clientX;
    lastMouse.y = e.clientY;
    if (!pressed || dragged) return;
    if (Math.hypot(e.clientX - downX, e.clientY - downY) >= DRAG_THRESHOLD_PX) {
      dragged = true;
      setCursor("dragging");
      handlers.onDragStart?.();
      void invoke("set_pet_drag", { active: true }).catch(() => {});
      win
        .startDragging()
        .then(() => void confirmDragEnd())
        .catch((err) => {
          console.warn("[pet] startDragging 失败:", err);
          void finishDrag();
        });
    }
  });

  /** 拖动结束确认：startDragging 可能因事件竞争提前 resolve（人还按着），
   *  用左键物理状态确认真正松手后才触发 onDragEnd（防飞翔被提前切走） */
  async function confirmDragEnd(): Promise<void> {
    for (let i = 0; i < 125; i++) { // 最多 ~10s 保险
      try {
        const down = await invoke<boolean>("left_button_down");
        if (!down) break; // 左键真的抬起了
      } catch {
        break; // 查询失败（非 Windows 真机）：退化为立即结束
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    await finishDrag();
  }

  async function finishDrag(): Promise<void> {
    savePositionAfterDrag();
    void invoke("set_pet_drag", { active: false }).catch(() => {});
    pressed = false;
    setCursor("interactive");
    handlers.onDragEnd?.();
    // 拖完窗口挪了位置：按物理光标重新评估是否恢复穿透（此时没有新 mousemove 可依赖）
    lastMouse.x = -1;
    lastMouse.y = -1;
    if (mode === "interactive" && !(await cursorOnPet())) await enterPassthrough();
  }

  document.addEventListener("pointerup", (e: PointerEvent) => {
    if (!pressed) return;
    pressed = false;
    if (dragged) return; // 拖拽结束不算点击
    if (Math.hypot(e.clientX - downX, e.clientY - downY) >= DRAG_THRESHOLD_PX) return; // 保险
    handlers.onClick();
  });
  document.addEventListener("pointercancel", () => {
    pressed = false;
    dragged = false;
  });
  // 右键：托盘同款菜单（preventDefault 防 WebView2 默认菜单/选中文案）
  document.addEventListener("contextmenu", (e: MouseEvent) => {
    if (!hitTest(e.clientX, e.clientY)) return;
    e.preventDefault();
    handlers.onContextMenu?.();
  });

  // 初始化：尝试整窗穿透；失败则降级
  try {
    await win.setIgnoreCursorEvents(true);
    startPolling();
  } catch (err) {
    console.warn("[pet] setIgnoreCursorEvents 不可用，降级为常驻可点击:", err);
    await degradeToAlwaysInteractive();
  }
}
