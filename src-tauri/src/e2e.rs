//! Test harness, compiled in debug builds only.
//! When `AMARRE_E2E` names a script, it is run inside the window;
//! each `e2e` event it emits is copied to standard output.

use std::time::Duration;

use tauri::{Listener, Manager};

pub fn install(app: &tauri::App) {
    let Ok(path) = std::env::var("AMARRE_E2E") else {
        return;
    };
    let script = std::fs::read_to_string(&path).expect("script AMARRE_E2E illisible");
    app.listen("e2e", |event| println!("{}", event.payload()));
    let window = app.get_webview_window("main").expect("fenêtre principale absente");
    inject(window, script);
}

/// The scenario also runs in the windows opened later: it tells them apart by their label.
#[cfg(desktop)]
pub fn inject_if_testing(window: tauri::WebviewWindow) {
    if let Some(script) = std::env::var("AMARRE_E2E").ok().and_then(|path| std::fs::read_to_string(path).ok()) {
        inject(window, script);
    }
}

fn inject(window: tauri::WebviewWindow, script: String) {
    std::thread::spawn(move || {
        // Lets the page load before injecting the scenario.
        std::thread::sleep(Duration::from_secs(4));
        window.eval(script).expect("injection du scénario");
    });
}
