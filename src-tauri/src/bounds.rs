//! Place and size of the main window, kept in `window.json` beside `hosts.json` and found again at the next launch.
// Limitation: the main window only; the secondary ones reopen at the default place and size.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{Manager, PhysicalPosition, PhysicalSize};

/// Physical pixels, as the window was when not maximized.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    #[serde(default)]
    maximized: bool,
}

#[derive(Default)]
pub struct Remembered(Mutex<Option<Bounds>>);

fn file() -> Result<std::path::PathBuf, String> {
    Ok(crate::hosts::default_file()?.with_file_name("window.json"))
}

/// Whether the top of the window, where it is grabbed, lies on one of the screens (`(x, y, width, height)` each):
/// a screen unplugged since must not leave the window out of reach.
fn reachable(bounds: &Bounds, screens: &[(i32, i32, u32, u32)]) -> bool {
    let (x, y) = (i64::from(bounds.x) + 100, i64::from(bounds.y) + 10);
    bounds.width >= 200
        && bounds.height >= 100
        && screens.iter().any(|&(left, top, width, height)| {
            (i64::from(left)..i64::from(left) + i64::from(width)).contains(&x) && (i64::from(top)..i64::from(top) + i64::from(height)).contains(&y)
        })
}

/// At launch, before the window is shown: puts it back where it was.
pub fn restore(app: &tauri::App) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let saved = file().ok().and_then(|file| std::fs::read(file).ok()).and_then(|bytes| serde_json::from_slice::<Bounds>(&bytes).ok());
    let screens: Vec<_> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|screen| (screen.position().x, screen.position().y, screen.size().width, screen.size().height))
        .collect();
    if let Some(bounds) = saved.filter(|bounds| reachable(bounds, &screens)) {
        *app.state::<Remembered>().0.lock().unwrap() = Some(bounds);
        let _ = window.set_size(PhysicalSize::new(bounds.width, bounds.height));
        let _ = window.set_position(PhysicalPosition::new(bounds.x, bounds.y));
        if bounds.maximized {
            let _ = window.maximize();
        }
    }
    let _ = window.show();
}

/// The main window moved or changed size: written at once, the app may be closed in any way.
pub fn remember(window: &tauri::Window) {
    if window.label() != "main" || window.is_minimized().unwrap_or(true) {
        return;
    }
    let state = window.state::<Remembered>();
    let mut kept = state.0.lock().unwrap();
    let maximized = window.is_maximized().unwrap_or(false);
    let mut bounds = kept.unwrap_or_default();
    bounds.maximized = maximized;
    // Maximized: the place and size to come back to are those from before.
    if !maximized || kept.is_none() {
        let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) else {
            return;
        };
        bounds = Bounds { x: position.x, y: position.y, width: size.width, height: size.height, maximized };
    }
    if *kept != Some(bounds) {
        *kept = Some(bounds);
        if let (Ok(file), Ok(json)) = (file(), serde_json::to_vec(&bounds)) {
            let _ = std::fs::create_dir_all(file.parent().unwrap()).and_then(|()| std::fs::write(file, json));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_is_put_back_only_where_a_screen_still_shows_its_top() {
        let screens = [(0, 0, 1920, 1080), (-1280, 0, 1280, 1024)];
        let at = |x, y| Bounds { x, y, width: 1100, height: 700, maximized: false };
        assert!(reachable(&at(60, 40), &screens));
        assert!(reachable(&at(-1200, 300), &screens));
        // Screen on the right unplugged, window below every screen, window shrunk to nothing.
        assert!(!reachable(&at(2000, 40), &screens));
        assert!(!reachable(&at(60, 1075), &screens));
        assert!(!reachable(&Bounds { width: 0, ..at(60, 40) }, &screens));
        assert!(!reachable(&at(60, 40), &[]));
        // A file from an older version, without the maximized flag, is still read.
        assert_eq!(serde_json::from_str::<Bounds>(r#"{"x":60,"y":40,"width":1100,"height":700}"#).unwrap(), at(60, 40));
    }
}
