//! Linux の Wayland セッションでのウィンドウサイズの保存と復元（#169）。
//!
//! ## 何が起きていたか
//!
//! tao 0.37 の Linux 版 `inner_size` は `configure-event` のサイズを返す。GTK の CSD（Wayland）
//! では、これは中身より大きい（影とヘッダーバーの分を含む）。tauri-plugin-window-state は
//! 終了時にこの値を保存し、起動時に `set_size`（`gtk_window_resize`＝CSD を含まないサイズ）で
//! 戻すため、終了→起動のたびにウィンドウが大きくなった。
//!
//! ## 直し方
//!
//! Wayland のときだけ window-state の `SIZE` を外し、GTK の `gtk_window_get_size`
//! （`gtk_window_resize` と対になる値）を自前で保存・復元する。X11・Windows・macOS は
//! 従来どおり window-state が `SIZE` も扱う。
//!
//! `gtk_window_resize` を呼ぶ時期にも条件がある。起動直後（`setup`）のウィンドウはまだ装飾なしで、
//! この時点で呼ぶと、装飾が付いた後のサイズが影の分（入れ子 sway の実測で幅・高さとも 52px）
//! 大きくなる。全画面で起動して後からウィンドウモードにした場合は、逆にヘッダーバーの分だけ
//! 中身が小さくなる。そのため復元は「装飾ありの通常のウィンドウ」に初めてなった後に適用する
//! （[`SizeTracker`]）。
//!
//! 値は専用のファイル（[`FILE_NAME`]）に持つ。window-state のファイルにある `width`/`height` は
//! 修正前に膨らんだ値かどうか区別できないので Wayland では読まない。そのため修正後の最初の
//! 起動は `tauri.conf.json` の既定サイズになる。

use serde::{Deserialize, Serialize};
use std::path::Path;
use tauri_plugin_window_state::StateFlags;

/// アプリの設定ディレクトリに置くファイル名。
pub const FILE_NAME: &str = "wayland-window-size.json";

/// ウィンドウモードのサイズ（GTK の論理ピクセル。CSD の影とヘッダーバーを含まない）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowSize {
    pub width: i32,
    pub height: i32,
}

/// window-state プラグインに扱わせる項目。
///
/// `VISIBLE` は常に対象外（非表示のまま復元される事故を避ける、#78）。Wayland では
/// `SIZE` も外し、このモジュールが扱う。
pub fn window_state_flags(is_wayland: bool) -> StateFlags {
    let flags = StateFlags::all() & !StateFlags::VISIBLE;
    if is_wayland {
        flags & !StateFlags::SIZE
    } else {
        flags
    }
}

/// 装飾ありの通常のウィンドウ（ウィンドウモード）か。全画面・最大化・タイル配置のサイズは
/// 画面やコンポジタが決めたもの。装飾なしの状態は、起動直後や全画面との切替の途中で現れる。
pub fn is_plain_window(decorated: bool, fullscreen: bool, maximized: bool, tiled: bool) -> bool {
    decorated && !fullscreen && !maximized && !tiled
}

/// ウィンドウモードのサイズの追跡。
#[derive(Debug, Default)]
pub struct SizeTracker {
    /// まだウィンドウに適用していない保存済みのサイズ。
    pending: Option<WindowSize>,
    /// 終了時に保存するサイズ。
    current: Option<WindowSize>,
}

impl SizeTracker {
    pub fn new(saved: Option<WindowSize>) -> Self {
        Self {
            pending: saved,
            current: saved,
        }
    }

    /// サイズの割り当てのたびに呼ぶ。通常のウィンドウでなければ何もしない（直前の値を残す）。
    /// 保存済みのサイズが未適用なら、それを返す（呼び出し側が `resize` する）。
    /// 適用の後は、今のサイズを覚える。
    pub fn observe(&mut self, plain_window: bool, size: WindowSize) -> Option<WindowSize> {
        if !plain_window {
            return None;
        }
        if let Some(saved) = self.pending.take() {
            return Some(saved);
        }
        self.current = Some(size);
        None
    }

    pub fn current(&self) -> Option<WindowSize> {
        self.current
    }
}

/// 保存したサイズを読む。ファイルが無い・壊れている・0 以下の値なら `None`。
pub fn load(path: &Path) -> Option<WindowSize> {
    let bytes = std::fs::read(path).ok()?;
    let size: WindowSize = serde_json::from_slice(&bytes).ok()?;
    (size.width > 0 && size.height > 0).then_some(size)
}

/// サイズを保存する。
pub fn save(path: &Path, size: WindowSize) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(path, serde_json::to_vec(&size)?)
}

/// この起動の GDK バックエンドが Wayland か。プラグインの登録（イベントループ作成の前）で
/// 使うため、ここで GTK を初期化する（`gtk::init` は何度呼んでもよく、後で tao も呼ぶ）。
/// 初期化に失敗した場合は `false`（失敗の扱いは tao に任せる）。
#[cfg(target_os = "linux")]
pub fn is_wayland_session() -> bool {
    use gtk::prelude::*;

    gtk::init().is_ok() && gtk::gdk::Display::default().is_some_and(|d| d.backend().is_wayland())
}

/// Linux 以外は常に `false`。
#[cfg(not(target_os = "linux"))]
pub fn is_wayland_session() -> bool {
    false
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use tauri::{Manager, RunEvent, Runtime};

    /// 追跡中のサイズと保存先。
    struct Persistence {
        path: PathBuf,
        tracker: Arc<Mutex<SizeTracker>>,
    }

    /// ウィンドウモードのサイズの追跡を始め、保存済みのサイズがあれば、通常のウィンドウに
    /// なった時点で適用する。GTK の呼び出しなのでメインスレッド（`setup` 内）から呼ぶ。
    pub fn restore_and_track<R: Runtime>(window: &tauri::WebviewWindow<R>) {
        use gtk::prelude::*;

        let (gtk_window, dir) = match (window.gtk_window(), window.path().app_config_dir()) {
            (Ok(w), Ok(d)) => (w, d),
            (Err(e), _) | (_, Err(e)) => {
                eprintln!("Failed to set up window size persistence: {e}");
                return;
            }
        };
        let path = dir.join(FILE_NAME);

        let tracker = Arc::new(Mutex::new(SizeTracker::new(load(&path))));
        let tracked = tracker.clone();
        gtk_window.connect_size_allocate(move |w, _| {
            use gtk::gdk::WindowState;
            let state = w
                .window()
                .map(|g| g.state())
                .unwrap_or_else(WindowState::empty);
            let plain = is_plain_window(
                w.is_decorated(),
                state.contains(WindowState::FULLSCREEN),
                state.contains(WindowState::MAXIMIZED),
                state.contains(WindowState::TILED),
            );
            let (width, height) = w.size();
            let restore = tracked
                .lock()
                .ok()
                .and_then(|mut t| t.observe(plain, WindowSize { width, height }));
            if let Some(saved) = restore {
                // サイズ割り当ての最中には resize せず、レイアウトが済んでから呼ぶ。
                let w = w.clone();
                gtk::glib::idle_add_local_once(move || w.resize(saved.width, saved.height));
            }
        });

        window.manage(Persistence { path, tracker });
    }

    /// 終了時にサイズを書き出すプラグイン。追跡を始めていなければ何もしない。
    pub fn plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
        tauri::plugin::Builder::new("wayland-window-size")
            .on_event(|app, event| {
                if !matches!(event, RunEvent::Exit) {
                    return;
                }
                let Some(persistence) = app.try_state::<Persistence>() else {
                    return;
                };
                let size = persistence.tracker.lock().ok().and_then(|t| t.current());
                if let Some(size) = size {
                    if let Err(e) = save(&persistence.path, size) {
                        eprintln!("Failed to save window size: {e}");
                    }
                }
            })
            .build()
    }
}

#[cfg(target_os = "linux")]
pub use linux::{plugin, restore_and_track};

/// Linux 以外では何もしない。
#[cfg(not(target_os = "linux"))]
pub fn restore_and_track<R: tauri::Runtime>(_window: &tauri::WebviewWindow<R>) {}

/// Linux 以外では何もしないプラグイン。
#[cfg(not(target_os = "linux"))]
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("wayland-window-size").build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_wayland_drops_size_from_window_state() {
        let base = StateFlags::all() & !StateFlags::VISIBLE;
        // X11・Windows・macOS は従来のまま
        assert_eq!(window_state_flags(false).bits(), base.bits());
        // Wayland は SIZE だけを外し、位置・最大化・装飾・全画面は残す
        assert_eq!(
            window_state_flags(true).bits(),
            (base & !StateFlags::SIZE).bits()
        );
    }

    #[test]
    fn plain_window_is_decorated_and_unconstrained() {
        assert!(is_plain_window(true, false, false, false));
        // 装飾なし（起動直後・全画面との切替の途中）
        assert!(!is_plain_window(false, false, false, false));
        assert!(!is_plain_window(true, true, false, false));
        assert!(!is_plain_window(true, false, true, false));
        assert!(!is_plain_window(true, false, false, true));
    }

    const SAVED: WindowSize = WindowSize {
        width: 1200,
        height: 800,
    };
    const OTHER: WindowSize = WindowSize {
        width: 1920,
        height: 1080,
    };

    #[test]
    fn saved_size_waits_for_plain_window_and_is_kept_until_then() {
        let mut tracker = SizeTracker::new(Some(SAVED));
        // 全画面のまま起動・終了しても、保存済みの値は変わらない
        assert_eq!(tracker.observe(false, OTHER), None);
        assert_eq!(tracker.current(), Some(SAVED));
        // 最初に通常のウィンドウになった時に一度だけ適用し、その時点のサイズは覚えない
        assert_eq!(tracker.observe(true, OTHER), Some(SAVED));
        assert_eq!(tracker.current(), Some(SAVED));
    }

    #[test]
    fn after_restore_only_plain_window_sizes_are_remembered() {
        let mut tracker = SizeTracker::new(Some(SAVED));
        tracker.observe(true, OTHER);
        let resized = WindowSize {
            width: 1000,
            height: 700,
        };
        assert_eq!(tracker.observe(true, resized), None);
        assert_eq!(tracker.observe(false, OTHER), None);
        assert_eq!(tracker.current(), Some(resized));
    }

    #[test]
    fn without_saved_size_nothing_is_restored() {
        let mut tracker = SizeTracker::new(None);
        assert_eq!(tracker.observe(false, OTHER), None);
        assert_eq!(tracker.current(), None);
        assert_eq!(tracker.observe(true, SAVED), None);
        assert_eq!(tracker.current(), Some(SAVED));
    }

    #[test]
    fn saved_size_round_trips() {
        let dir = std::env::temp_dir().join(format!("sss-window-size-{}", std::process::id()));
        let path = dir.join("nested").join(FILE_NAME);
        let size = WindowSize {
            width: 1200,
            height: 800,
        };
        save(&path, size).unwrap();
        assert_eq!(load(&path), Some(size));

        // 壊れた内容・0 以下の値は使わない
        for bad in [
            "",
            "{",
            r#"{"width":0,"height":800}"#,
            r#"{"width":1200,"height":-1}"#,
        ] {
            std::fs::write(&path, bad).unwrap();
            assert_eq!(load(&path), None, "{bad}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(load(&path), None);
    }
}
