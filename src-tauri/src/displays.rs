//! 显示拓扑监视：屏幕模式切换（扩展↔复制）、插拔显示器、分辨率/DPI 变化时，
//! 把跑出所有可见区域的桌宠窗口拉回屏幕。
//!
//! 背景（Windows 双屏实测 bug）：
//!   扩展模式下副屏位于 (1920,0)，桌宠拖到副屏后 petPos=(2400,600) 落盘。
//!   系统设置切「复制」时虚拟桌面收缩为单屏 (0,0)-(1920,1080)，
//!   x=2400 的窗口悬在任何可见矩形之外——两个屏幕都看不到，
//!   切回扩展又出现。桌宠窗口本身没挂，只是坐标失效。
//!
//! 方案：
//!   - Windows：常驻消息窗口监听 WM_DISPLAYCHANGE（拓扑变化即时感知），
//!     800ms 合并抖动（切模式时系统连发多条，同一拍只处理一次）
//!   - 其他平台/建窗失败兜底：3s 轮询显示器拓扑签名，变化才处理
//!   - 检查逻辑（对可见性保守，不误伤挂边习惯）：
//!     1) 窗口完全在所有显示器矩形之外 → 归位（relocate）：
//!        落点=鼠标所在显示器（拿不到光标用主屏）右下角内侧留边距
//!     2) 窗口只是探出屏边（部分可见）→ 原地夹回（clamp）到重叠最大的显示器
//!     3) 全部可见 → 不动
//!   - 拖拽中跳过（用户正在操作，窗口物理坐标实时变化，别抢）
//!   - 归位/夹回后把新坐标写回设置（下次启动不会又出现在虚空里）；
//!     归位时 emit `pet-relocated` 事件（前端可做「我回来啦」反馈）
//!
//! 线程模型（Windows）：
//!   - pump 线程：注册窗口类 + 创建 0x0 消息窗口 + GetMessageW 泵（永生）
//!   - watchdog 线程：持有 channel 接收端，收到信号 → 静默合并 → 修正
//!   窗口查询/操作（available_monitors/set_position 等）跨线程安全：
//!   tauri-runtime 经 event loop proxy 转发到主线程执行并回传（getter 宏），
//!   不要求调用方在事件循环线程上。

use crate::settings::SettingsStore;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition};

/// 窗口完全出界归位时，与屏幕右/下边缘的留白（物理 px）
const RELOCATE_MARGIN: i32 = 24;

/// 桌宠窗口边长（tauri.conf.json: width=height=220；按物理像素计）
const PET_SIZE: i32 = 220;

/// 兜底轮询间隔（非 Windows 或消息窗口创建失败时）
const POLL_INTERVAL_MS: u64 = 3_000;

/// WM_DISPLAYCHANGE 合并抖动的静默期：最后一次信号后再等这么久才动手
const SETTLE_MS: u64 = 800;

// ============================================================
// 几何纯逻辑（单元测试覆盖）
// ============================================================

/// 物理像素矩形
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct RectPx {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl RectPx {
    fn left(&self) -> i32 { self.x }
    fn top(&self) -> i32 { self.y }
    fn right(&self) -> i32 { self.x + self.w }
    fn bottom(&self) -> i32 { self.y + self.h }
    fn contains_point(&self, px: i32, py: i32) -> bool {
        px >= self.x && px < self.right() && py >= self.y && py < self.bottom()
    }
    /// 与另一矩形的公共面积（px²）
    fn intersect_area(&self, other: &RectPx) -> i64 {
        let l = self.left().max(other.left());
        let t = self.top().max(other.top());
        let r = self.right().min(other.right());
        let b = self.bottom().min(other.bottom());
        if r > l && b > t { ((r - l) as i64) * ((b - t) as i64) } else { 0 }
    }
}

/// 窗口相对显示器集合的覆盖关系
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Coverage {
    /// 完全可见（判据取「重叠 ≥ 窗口面积」，复制屏双计入只会更宽松，无妨）
    Full,
    /// 部分可见（探出屏边）
    Partial,
    /// 完全不可见（悬在虚空——复制模式切换的典型现场）
    None,
}

pub(crate) fn coverage(win: &RectPx, displays: &[RectPx]) -> Coverage {
    let total = (win.w as i64) * (win.h as i64);
    let vis: i64 = displays.iter().map(|d| win.intersect_area(d)).sum();
    if vis >= total {
        Coverage::Full
    } else if vis > 0 {
        Coverage::Partial
    } else {
        Coverage::None
    }
}

/// 部分可见时：夹进与窗口重叠面积最大的显示器（保持原屏方向，仅回收越界部分）
pub(crate) fn clamp_into(win: &RectPx, displays: &[RectPx]) -> (i32, i32) {
    let best = displays
        .iter()
        .max_by_key(|d| win.intersect_area(d))
        .expect("调用方保证 displays 非空");
    let nx = win.left().clamp(best.left(), (best.right() - win.w).max(best.left()));
    let ny = win.top().clamp(best.top(), (best.bottom() - win.h).max(best.top()));
    (nx, ny)
}

/// 完全出界时：归位到光标所在显示器（无光标/出界 → 主屏）右下角内侧
pub(crate) fn relocate_target(
    cursor: Option<(i32, i32)>,
    displays: &[RectPx],
    primary_idx: usize,
    win_w: i32,
    win_h: i32,
) -> (i32, i32) {
    let idx = cursor
        .and_then(|(cx, cy)| displays.iter().position(|d| d.contains_point(cx, cy)))
        .unwrap_or(primary_idx)
        .min(displays.len() - 1);
    let d = &displays[idx];
    let nx = (d.right() - win_w - RELOCATE_MARGIN).max(d.left());
    let ny = (d.bottom() - win_h - RELOCATE_MARGIN).max(d.top());
    (nx, ny)
}

// ============================================================
// 运行时查询与修正
// ============================================================

struct DisplayInfo {
    rects: Vec<RectPx>,
    /// 归位目标屏下标 = 光标所在屏（不可得时已折算为主屏）
    cursor_screen: usize,
    cursor: Option<(i32, i32)>,
}

fn query_displays(app: &AppHandle) -> Option<DisplayInfo> {
    let monitors = app.available_monitors().ok()?;
    if monitors.is_empty() {
        return None;
    }
    // tauri Monitor 无 PartialEq：按位置坐标识别主屏（overlay.rs 同款做法）
    let mut primary_idx = 0usize;
    if let Ok(Some(pm)) = app.primary_monitor() {
        let pp = *pm.position();
        if let Some(i) = monitors.iter().position(|m| *m.position() == pp) {
            primary_idx = i;
        }
    }
    let rects: Vec<RectPx> = monitors
        .iter()
        .map(|m| {
            let p = m.position();
            let s = m.size();
            RectPx { x: p.x, y: p.y, w: s.width as i32, h: s.height as i32 }
        })
        .collect();
    let cursor = app.cursor_position().ok().map(|c| (c.x as i32, c.y as i32));
    let cursor_screen = cursor
        .and_then(|(cx, cy)| rects.iter().position(|d| d.contains_point(cx, cy)))
        .unwrap_or(primary_idx);
    Some(DisplayInfo { rects, cursor_screen, cursor })
}

/// 单次检查并修正（幂等；拖拽中跳过）。返回是否实际移动了窗口。
pub(crate) fn check_and_fix(app: &AppHandle, store: &Arc<Mutex<SettingsStore>>) -> bool {
    if crate::idle::dragging_now() {
        return false; // 用户正拖着，别抢
    }
    let Some(win) = app.get_webview_window("pet") else { return false };
    let Some(info) = query_displays(app) else { return false };
    let pos = match win.outer_position() {
        Ok(p) => p,
        Err(_) => return false,
    };
    let win_rect = RectPx { x: pos.x, y: pos.y, w: PET_SIZE, h: PET_SIZE };

    let (nx, ny, relocated) = match coverage(&win_rect, &info.rects) {
        Coverage::Full => return false,
        Coverage::Partial => {
            let (x, y) = clamp_into(&win_rect, &info.rects);
            (x, y, false)
        }
        Coverage::None => {
            let (x, y) = relocate_target(
                info.cursor,
                &info.rects,
                info.cursor_screen,
                win_rect.w,
                win_rect.h,
            );
            (x, y, true)
        }
    };

    if win.set_position(PhysicalPosition::new(nx, ny)).is_err() {
        return false;
    }
    if let Ok(mut g) = store.lock() {
        if let Err(e) = g.update(serde_json::json!({ "petPosX": nx, "petPosY": ny })) {
            eprintln!("perchly: 桌宠归位坐标落盘失败: {e}");
        }
    }
    if relocated {
        // 「从虚空捞回」才广播；探边夹回属微调，不打扰
        let _ = app.emit("pet-relocated", serde_json::json!({ "x": nx, "y": ny }));
    }
    true
}

// ============================================================
// 启动入口（lib.rs setup 调用；线程自管理）
// ============================================================

pub fn start(app: AppHandle, store: Arc<Mutex<SettingsStore>>) {
    std::thread::Builder::new()
        .name("perchly-displays".into())
        .spawn(move || {
            #[cfg(target_os = "windows")]
            {
                let (tx, rx) = std::sync::mpsc::channel::<()>();
                let (ready_tx, ready_rx) = std::sync::mpsc::channel::<bool>();
                // 泵线程：建消息窗口（成功发 ready=true 后进 GetMessage 循环）
                let pump = std::thread::Builder::new()
                    .name("perchly-display-pump".into())
                    .spawn(move || win32::run_message_window(tx, ready_tx));
                match (pump, ready_rx.recv()) {
                    (Ok(_), Ok(true)) => {
                        // 启动即查一次：上次退出时的拓扑可能与现在不同
                        //（如双屏关机→单屏开机），落盘坐标可能已在虚空
                        check_and_fix(&app, &store);
                        loop {
                            if rx.recv().is_err() {
                                break; // 泵线程意外退出（tx 全 drop）
                            }
                            // 合并抖动：持续收到的信号全部并入本次，静默后执行
                            while rx
                                .recv_timeout(std::time::Duration::from_millis(SETTLE_MS))
                                .is_ok()
                            {}
                            check_and_fix(&app, &store);
                        }
                    }
                    _ => {
                        // 建窗失败（罕见）：退轮询，功能不缺只是慢半拍
                        poll_loop(&app, &store);
                    }
                }
            }
            #[cfg(not(target_os = "windows"))]
            poll_loop(&app, &store);
        })
        .ok();
}

/// 兜底轮询：显示器拓扑签名变化才触发检查（复制↔扩展必然改变签名）
fn poll_loop(app: &AppHandle, store: &Arc<Mutex<SettingsStore>>) {
    let mut last_sig: Option<String> = None;
    loop {
        let sig = query_displays(app).map(|i| {
            i.rects
                .iter()
                .map(|r| format!("{}x{}+{}+{}", r.w, r.h, r.x, r.y))
                .collect::<Vec<_>>()
                .join("|")
        });
        match sig {
            Some(s) => {
                if last_sig.as_deref() != Some(&s) {
                    last_sig = Some(s.clone());
                    check_and_fix(app, store);
                }
            }
            None => {
                // 查询失败（会话切换/锁屏等）：丢弃基线，下轮重建
                last_sig = None;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(POLL_INTERVAL_MS));
    }
}

// ============================================================
// Windows：WM_DISPLAYCHANGE 消息窗口
// ============================================================

#[cfg(target_os = "windows")]
mod win32 {
    use std::sync::{Mutex, OnceLock};

    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, RegisterClassW,
        TranslateMessage, MSG, WM_DISPLAYCHANGE, WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        WS_POPUP,
    };

    /// wnd_proc → watchdog 的信号通道。
    /// Sender 是 Send 但非 Sync，包 Mutex 后整体可作 static（Mutex<T: Send> 是 Sync）。
    /// 泵线程建窗成功后填入；窗口与进程同生命周期，永不清理。
    static TX: OnceLock<Mutex<std::sync::mpsc::Sender<()>>> = OnceLock::new();

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_DISPLAYCHANGE {
            if let Some(cell) = TX.get() {
                if let Ok(tx) = cell.lock() {
                    let _ = tx.send(());
                }
            }
            return LRESULT(0);
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    /// 建消息窗口并常驻泵消息。返回前先经 ready 通道告知建窗结果；
    /// 建窗失败立即返回（本线程结束，调用方转轮询兜底）。
    pub(super) fn run_message_window(
        tx: std::sync::mpsc::Sender<()>,
        ready: std::sync::mpsc::Sender<bool>,
    ) {
        let fail = |ready: &std::sync::mpsc::Sender<bool>| {
            let _ = ready.send(false);
        };

        let hinstance = match unsafe { GetModuleHandleW(PCWSTR::null()) } {
            Ok(h) => h,
            Err(e) => {
                eprintln!("perchly: GetModuleHandleW 失败，显示监视退化为轮询: {e}");
                fail(&ready);
                return;
            }
        };
        let class_name = w!("perchly_display_watcher");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinstance.into(),
            lpszClassName: class_name,
            ..Default::default()
        };
        // 重复启动（理论不可能，单实例插件兜底）下 ERROR_CLASS_ALREADY_EXISTS：
        // atom!=0 视为成功，沿用已有类
        if unsafe { RegisterClassW(&wc) } == 0 {
            eprintln!("perchly: RegisterClassW 失败，显示监视退化为轮询");
            fail(&ready);
            return;
        }

        // 0x0 不可见窗口：仅作消息接收器（经典 message-only 风格，
        // 不用 HWND_MESSAGE parent 是为了也能收到广播型 WM_DISPLAYCHANGE）
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, // 不进任务栏/Alt+Tab、永不抢焦点
                class_name,
                w!("Perchly Display Watcher"),
                WS_POPUP,
                0, 0, 0, 0,
                None, // hwndparent：top-level（HWND_MESSAGE 会漏部分广播消息）
                None, // hmenu
                hinstance,
                None, // lpparam
            )
        };
        match hwnd {
            Ok(_) => {
                let _ = TX.set(Mutex::new(tx));
                let _ = ready.send(true);
            }
            Err(e) => {
                eprintln!("perchly: 显示监视窗口创建失败，退化为轮询: {e}");
                fail(&ready);
                return;
            }
        }

        // 常驻泵：GetMessageW 阻塞（WM_DISPLAYCHANGE 由 wnd_proc 转 channel）
        let mut msg = MSG::default();
        loop {
            // -1=错误（过滤器矛盾等，此处不会发生）；0=WM_QUIT（进程退出，防御性退出）
            let r = unsafe { GetMessageW(&mut msg, None, 0, 0) };
            if !r.as_bool() || r.0 == -1 {
                break;
            }
            let _ = unsafe { TranslateMessage(&msg) };
            unsafe { DispatchMessageW(&msg) };
        }
    }
}

// ============================================================
// 单元测试：几何纯逻辑（显示模式切换的各典型场景）
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;

    const W: i32 = PET_SIZE;

    fn rect(x: i32, y: i32, w: i32, h: i32) -> RectPx {
        RectPx { x, y, w, h }
    }

    /// bug 复现场景：扩展双屏 → 切复制（只剩主屏）
    #[test]
    fn duplicate_mode_makes_secondary_pet_invisible() {
        let extended = [rect(0, 0, 1920, 1080), rect(1920, 0, 1920, 1080)];
        let duplicated = [rect(0, 0, 1920, 1080)];
        // 桌宠在副屏中央
        let pet = rect(2400, 600, W, W);
        assert_eq!(coverage(&pet, &extended), Coverage::Full);
        assert_eq!(coverage(&pet, &duplicated), Coverage::None); // 复制模式下消失
    }

    #[test]
    fn full_visible_untouched() {
        let displays = [rect(0, 0, 1920, 1080), rect(1920, 0, 1920, 1080)];
        let pet = rect(100, 100, W, W);
        assert_eq!(coverage(&pet, &displays), Coverage::Full);
    }

    /// 跨屏摆放（部分在 A 屏部分在 B 屏）= Full：不会误伤用户的跨屏挂法
    #[test]
    fn spanning_both_screens_counts_full() {
        let displays = [rect(0, 0, 1920, 1080), rect(1920, 0, 1920, 1080)];
        let pet = rect(1820, 500, W, W); // 左 100px 在主屏，右 120px 在副屏
        assert_eq!(coverage(&pet, &displays), Coverage::Full);
    }

    /// 探出屏边：Partial → 原地夹回同一屏，不整体搬家
    #[test]
    fn overhanging_edge_clamps_in_place() {
        let displays = [rect(0, 0, 1920, 1080), rect(1920, 0, 1920, 1080)];
        let pet = rect(1780, 500, W, W); // 主屏内但右侧探出 40px 到副屏——跨屏 Full 不触发
        assert_eq!(coverage(&pet, &displays), Coverage::Full);

        // 真正探边：窗口右缘越出联合区域外（副屏被拔掉后的场景）
        let single = [rect(0, 0, 1920, 1080)];
        let over = rect(1800, 500, W, W); // 右缘 2020 > 1920
        assert_eq!(coverage(&over, &single), Coverage::Partial);
        let (nx, ny) = clamp_into(&over, &single);
        assert_eq!((nx, ny), (1920 - W, 500)); // 贴右缘，y 不动
    }

    /// 完全出界：归位到光标屏右下角（含边距），x/y 都不越界
    #[test]
    fn lost_pet_relocates_to_cursor_screen_bottom_right() {
        let duplicated = [rect(0, 0, 1920, 1080)];
        let pet = rect(2400, 600, W, W);
        assert_eq!(coverage(&pet, &duplicated), Coverage::None);

        let (nx, ny) = relocate_target(Some((500, 300)), &duplicated, 0, W, W);
        assert_eq!(nx, 1920 - W - RELOCATE_MARGIN);
        assert_eq!(ny, 1080 - W - RELOCATE_MARGIN);
        // 落点窗口完全在屏内
        let placed = rect(nx, ny, W, W);
        assert_eq!(coverage(&placed, &duplicated), Coverage::Full);
    }

    /// 光标不可得/在屏外 → 主屏兜底；主屏非 0 号屏（副屏设为主）
    #[test]
    fn fallback_to_primary_when_cursor_unknown() {
        let displays = [rect(-1920, 0, 1920, 1080), rect(0, 0, 2560, 1440)];
        // 光标位置无效（在虚空）：应落主屏（下标 1，右下角）
        let (nx, ny) = relocate_target(Some((-9999, -9999)), &displays, 1, W, W);
        assert_eq!((nx, ny), (2560 - W - RELOCATE_MARGIN, 1440 - W - RELOCATE_MARGIN));

        let (nx, ny) = relocate_target(None, &displays, 1, W, W);
        assert_eq!((nx, ny), (2560 - W - RELOCATE_MARGIN, 1440 - W - RELOCATE_MARGIN));
    }

    /// 光标在副屏（多屏扩展）→ 归位到副屏而不是主屏
    #[test]
    fn relocates_to_cursor_screen_not_primary() {
        let displays = [rect(0, 0, 1920, 1080), rect(1920, 0, 1920, 1080)];
        let (nx, ny) = relocate_target(Some((3000, 500)), &displays, 0, W, W);
        assert_eq!((nx, ny), (1920 + 1920 - W - RELOCATE_MARGIN, 1080 - W - RELOCATE_MARGIN));
    }

    /// 小屏（窗口尺寸几乎等于屏宽）：max() 兜底不产生负坐标/越界
    #[test]
    fn tiny_display_stays_nonnegative() {
        let displays = [rect(0, 0, 240, 240)];
        let (nx, ny) = relocate_target(Some((10, 10)), &displays, 0, W, W);
        assert!((nx, ny) == (0, 0) || (nx >= 0 && ny >= 0));
        let placed = rect(nx, ny, W, W);
        assert_eq!(coverage(&placed, &displays), Coverage::Full); // 完全在屏内（可能探边但全覆盖）
    }

    /// 复制模式（两屏同矩形）下 overlap 双计入：主屏坐标窗口判 Full
    #[test]
    fn duplicate_screens_full_coverage() {
        let displays = [rect(0, 0, 1920, 1080), rect(0, 0, 1920, 1080)];
        let pet = rect(1699, 859, W, W); // 右缘 1919 底缘 1079，仍在屏内
        assert_eq!(coverage(&pet, &displays), Coverage::Full);
    }
}
