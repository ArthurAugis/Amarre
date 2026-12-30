#[cfg(desktop)]
mod bounds;
mod bundle;
#[cfg(windows)]
mod drag;
#[cfg(debug_assertions)]
mod e2e;
mod fsys;
mod history;
mod hosts;
mod keys;
mod mcp;
#[cfg(target_os = "android")]
mod phone;
mod ssh;
mod sshconfig;
#[cfg(debug_assertions)]
pub mod testserver;
mod transfer;
mod tunnel;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{Emitter, Manager, State};
use tokio::sync::mpsc::UnboundedSender;

use fsys::{Entry, Fs};
use hosts::{Host, HostAuth};
use ssh::{Auth, Cmd, ConnectError, Event, Target};
use transfer::{Options, Progress, Report};

/// Output kept per session, replayed to the window a terminal is moved to.
const REPLAY_BYTES: usize = 256 * 1024;

/// Where a session's output goes. The channel belongs to one window; moving the terminal swaps it.
struct Sink {
    channel: Channel<InvokeResponseBody>,
    replay: Vec<u8>,
}

#[derive(Default)]
struct Sessions {
    next_id: AtomicU32,
    open: Mutex<HashMap<u32, UnboundedSender<Cmd>>>,
    sinks: Mutex<HashMap<u32, Arc<Mutex<Sink>>>>,
}

impl Sessions {
    fn send(&self, id: u32, command: Cmd) {
        if let Some(session) = self.open.lock().unwrap().get(&id) {
            let _ = session.send(command);
        }
    }
}

#[tauri::command]
fn hosts_list() -> Result<Vec<Host>, String> {
    hosts::load(&hosts::default_file()?)
}

/// `secret`: absent leaves the secret in place, empty erases it, anything else replaces it.
/// `secret_from`: a duplicated host takes the secret of the host it copies, when none was typed for it.
#[tauri::command]
fn host_save(host: Host, secret: Option<String>, secret_from: Option<String>) -> Result<(), String> {
    let id = host.id.clone();
    hosts::upsert(&hosts::default_file()?, host)?;
    let secret = match (secret, secret_from) {
        (None, Some(from)) => hosts::secret(&from)?,
        (secret, _) => secret,
    };
    match secret {
        Some(secret) => hosts::set_secret(&id, &secret),
        None => Ok(()),
    }
}

#[tauri::command]
fn host_delete(id: String) -> Result<(), String> {
    hosts::set_secret(&id, "")?;
    hosts::remove(&hosts::default_file()?, &id)
}

/// The secret is read here, from the Credential Manager: it never goes through the interface.
fn target_for(host_id: &str, trust_fingerprint: Option<String>, answers: Vec<String>) -> Result<(Target, std::path::PathBuf), ConnectError> {
    let known_hosts_file = ssh::default_known_hosts().ok_or_else(|| ConnectError::other("User folder not found"))?;
    Ok((target_through(host_id, trust_fingerprint, answers, 0)?, known_hosts_file))
}

/// The target of a host, with the chain of its jump hosts. `hops`: how many hosts already go through this one.
fn target_through(host_id: &str, trust_fingerprint: Option<String>, answers: Vec<String>, hops: u8) -> Result<Target, ConnectError> {
    if hops > 4 {
        return Err(ConnectError::other("Jump hosts: too many in a row, or they go through each other"));
    }
    let host = hosts::default_file().and_then(|file| hosts::find(&file, host_id)).map_err(ConnectError::other)?;
    let secret = hosts::secret(host_id).map_err(ConnectError::other)?;
    let auth = match host.auth {
        HostAuth::Password => Auth::Password { password: secret.ok_or_else(|| ConnectError::other(format!("No password saved for {}", host.name)))? },
        HostAuth::Key { path } => Auth::Key { path, passphrase: secret },
        HostAuth::Agent => Auth::Agent,
    };
    // The fingerprint the user accepted goes to every hop: it only ever matches the one server that shows this key.
    let via = match host.jump.filter(|jump| !jump.is_empty()) {
        Some(jump) => Some(Box::new(target_through(&jump, trust_fingerprint.clone(), Vec::new(), hops + 1)?)),
        None => None,
    };
    Ok(Target { host: host.address, port: host.port, user: host.user, auth, trust_fingerprint, answers, via, reverse: None })
}

/// Terminal output is sent as raw bytes (an ArrayBuffer on the interface side),
/// the end of the session as JSON: `{ "closed": "<reason>", "lost": <true when the connection dropped> }`.
#[tauri::command]
async fn ssh_connect(
    host_id: String,
    cols: u32,
    rows: u32,
    trust_fingerprint: Option<String>,
    answers: Vec<String>,
    on_event: Channel<InvokeResponseBody>,
    sessions: State<'_, Arc<Sessions>>,
) -> Result<u32, ConnectError> {
    let (target, known_hosts_file) = target_for(&host_id, trust_fingerprint, answers)?;
    let id = sessions.next_id.fetch_add(1, Ordering::Relaxed);
    let registry = Arc::clone(&sessions);

    let sink = Arc::new(Mutex::new(Sink { channel: on_event, replay: Vec::new() }));
    let output = Arc::clone(&sink);

    let session = ssh::shell(target, cols, rows, known_hosts_file, move |event| {
        // The lock orders this output against a window swap: nothing is lost or shown twice.
        let mut sink = output.lock().unwrap();
        let body = match event {
            Event::Data(bytes) => {
                sink.replay.extend_from_slice(&bytes);
                let excess = sink.replay.len().saturating_sub(REPLAY_BYTES);
                sink.replay.drain(..excess);
                InvokeResponseBody::Raw(bytes)
            }
            Event::Closed(reason) => {
                registry.open.lock().unwrap().remove(&id);
                registry.sinks.lock().unwrap().remove(&id);
                InvokeResponseBody::Json(serde_json::json!({ "closed": reason, "lost": reason == ssh::LOST }).to_string())
            }
        };
        let _ = sink.channel.send(body);
    })
    .await?;

    sessions.open.lock().unwrap().insert(id, session);
    sessions.sinks.lock().unwrap().insert(id, sink);
    Ok(id)
}

/// Hands a live session to another window: recent output is replayed there, then output follows.
/// Limitation: a session that ends while its terminal is between two windows is reported as ended,
/// its last lines are not shown. Keep closed sinks until attached if that ever matters.
#[tauri::command]
fn ssh_attach(id: u32, on_event: Channel<InvokeResponseBody>, sessions: State<'_, Arc<Sessions>>) -> Result<(), String> {
    let sink = sessions.sinks.lock().unwrap().get(&id).cloned().ok_or("Session ended during the move")?;
    let mut sink = sink.lock().unwrap();
    let _ = on_event.send(InvokeResponseBody::Raw(sink.replay.clone()));
    sink.channel = on_event;
    Ok(())
}

/// Tabs on their way to a window, by window label: the receiving window takes them when it is ready.
#[derive(Default)]
struct Moves {
    next_window: AtomicU32,
    pending: Mutex<HashMap<String, Vec<String>>>,
    /// Open tabs of each window as it last reported them, by label: what `session.json` is written from.
    saved: Mutex<std::collections::BTreeMap<String, serde_json::Value>>,
    /// Saved tabs that a window reopened at launch has yet to take, by label.
    restores: Mutex<HashMap<String, serde_json::Value>>,
}

#[derive(serde::Serialize)]
struct WindowInfo {
    label: String,
    current: bool,
    /// Outer bounds in physical pixels.
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[tauri::command]
fn windows_list(window: tauri::Window, app: tauri::AppHandle) -> Vec<WindowInfo> {
    let mut windows: Vec<WindowInfo> = app
        .webview_windows()
        .into_iter()
        .map(|(label, other)| {
            let at = other.outer_position().unwrap_or_default();
            let size = other.outer_size().unwrap_or_default();
            WindowInfo { current: label == window.label(), label, x: at.x, y: at.y, width: size.width, height: size.height }
        })
        .collect();
    windows.sort_by(|a, b| a.label.cmp(&b.label));
    windows
}

/// Sends tabs (described by `payload`) to an open window, which is told to take them.
#[tauri::command]
fn move_offer(label: String, payload: String, app: tauri::AppHandle, moves: State<'_, Moves>) -> Result<(), String> {
    let target = app.get_webview_window(&label).ok_or("That window is closed")?;
    moves.pending.lock().unwrap().entry(label.clone()).or_default().push(payload);
    app.emit_to(label.as_str(), "adopt", ()).map_err(|error| error.to_string())?;
    let _ = target.set_focus();
    Ok(())
}

/// A secondary window. `x`, `y`: logical position.
fn build_window(app: &tauri::AppHandle, label: &str, x: Option<f64>, y: Option<f64>) -> Result<(), String> {
    // Limitation: a single window on Android.
    #[cfg(mobile)]
    {
        let _ = (app, label, x, y);
        Err(String::from("Several windows are not available on this system"))
    }
    #[cfg(desktop)]
    {
        let mut builder = tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::App("index.html".into()))
            .title("Amarre")
            .inner_size(1100.0, 700.0)
            .min_inner_size(760.0, 400.0)
            .decorations(false);
        if let (Some(x), Some(y)) = (x, y) {
            builder = builder.position(x, y);
        }
        let _window = builder.build().map_err(|error| error.to_string())?;
        #[cfg(debug_assertions)]
        e2e::inject_if_testing(_window);
        Ok(())
    }
}

fn next_label(moves: &Moves) -> String {
    format!("w-{}", moves.next_window.fetch_add(1, Ordering::Relaxed) + 2)
}

/// Opens a new window that starts with the tabs described by `payload`. `x`, `y`: logical position.
#[tauri::command]
async fn window_open(payload: String, x: Option<f64>, y: Option<f64>, app: tauri::AppHandle, moves: State<'_, Moves>) -> Result<String, String> {
    let label = next_label(&moves);
    moves.pending.lock().unwrap().entry(label.clone()).or_default().push(payload);
    build_window(&app, &label, x, y).inspect_err(|_| {
        moves.pending.lock().unwrap().remove(&label);
    })?;
    Ok(label)
}

/// At launch: reopens a secondary window with the tabs it had (`state`, as it saved them).
// Limitation: the window comes back at the default place and size, unlike the main one; save the bounds with the tabs if asked.
#[tauri::command]
async fn window_restore(state: String, app: tauri::AppHandle, moves: State<'_, Moves>) -> Result<(), String> {
    let state: serde_json::Value = serde_json::from_str(&state).map_err(|error| error.to_string())?;
    let label = next_label(&moves);
    moves.restores.lock().unwrap().insert(label.clone(), state.clone());
    // Known as saved at once: another window writing the file before this one is ready must not drop it.
    moves.saved.lock().unwrap().insert(label.clone(), state);
    build_window(&app, &label, None, None).inspect_err(|_| {
        moves.restores.lock().unwrap().remove(&label);
        moves.saved.lock().unwrap().remove(&label);
    })
}

fn session_file() -> Result<std::path::PathBuf, String> {
    Ok(hosts::default_file()?.with_file_name("session.json"))
}

/// Open tabs and groups of the calling window (`None`: it has nothing to find again), kept for the next launch in
/// `session.json`, beside `hosts.json`: `{ "main": <tabs>, "others": [<tabs of each secondary window>] }`.
/// It holds host identifiers, folders and layout: never a secret.
#[tauri::command]
fn session_save(state: Option<String>, window: tauri::Window, moves: State<'_, Moves>) -> Result<(), String> {
    let mut saved = moves.saved.lock().unwrap();
    match state {
        Some(state) => saved.insert(window.label().to_string(), serde_json::from_str(&state).map_err(|error| error.to_string())?),
        None => saved.remove(window.label()),
    };
    let others: Vec<&serde_json::Value> = saved.iter().filter(|(label, _)| label.as_str() != "main").map(|(_, tabs)| tabs).collect();
    let content = serde_json::json!({ "main": saved.get("main"), "others": others }).to_string();
    let file = session_file()?;
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(file.parent().unwrap_or(&file))?;
        std::fs::write(&file, content)
    };
    write().map_err(|error| format!("Cannot write session.json: {error}"))
}

/// What the calling window opens at launch, as `{ "own": <its tabs or null>, "others": [<tabs>] }`.
/// The main window reads the file and gets `others`, the secondary windows to reopen with `window_restore`.
#[tauri::command]
fn session_load(window: tauri::Window, moves: State<'_, Moves>) -> String {
    if window.label() != "main" {
        return serde_json::json!({ "own": moves.restores.lock().unwrap().remove(window.label()), "others": [] }).to_string();
    }
    let mut file: serde_json::Value =
        session_file().ok().and_then(|file| std::fs::read_to_string(file).ok()).and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
    // Before secondary windows were saved, the file was the main window's tabs alone.
    let (own, others) = if file.get("chunks").is_some() { (file, serde_json::json!([])) } else { (file["main"].take(), file["others"].take()) };
    if !own.is_null() {
        // Kept if a secondary window writes the file before the main one has changed anything.
        moves.saved.lock().unwrap().insert(String::from("main"), own.clone());
    }
    serde_json::json!({ "own": own, "others": if others.is_array() { others } else { serde_json::json!([]) } }).to_string()
}

/// What was sent to the calling window since it last asked.
#[tauri::command]
fn move_take(window: tauri::Window, moves: State<'_, Moves>) -> Vec<String> {
    moves.pending.lock().unwrap().remove(window.label()).unwrap_or_default()
}

/// Past commands of the host's account, most recent first. Read-only, on a connection of its own.
#[tauri::command]
async fn ssh_history(host_id: String, trust_fingerprint: Option<String>, answers: Option<Vec<String>>) -> Result<Vec<String>, ConnectError> {
    let (target, known_hosts_file) = target_for(&host_id, trust_fingerprint, answers.unwrap_or_default())?;
    Ok(history::parse(&ssh::exec(target, known_hosts_file, history::COMMAND).await?))
}

/// Whether AI assistants may use Amarre (see mcp.rs), and the command that adds it to Claude Code.
#[tauri::command]
fn mcp_status() -> Result<serde_json::Value, String> {
    let file = hosts::default_file()?;
    // An AppImage runs from a folder mounted for the time it runs: its own path is the one that stays.
    let exe = match std::env::var_os("APPIMAGE") {
        Some(image) => std::path::PathBuf::from(image),
        None => std::env::current_exe().map_err(|error| error.to_string())?,
    };
    Ok(serde_json::json!({ "enabled": mcp::enabled(&file), "command": format!("claude mcp add amarre -- \"{}\" mcp", exe.display()) }))
}

#[tauri::command]
fn mcp_set(enabled: bool) -> Result<(), String> {
    mcp::set_enabled(&hosts::default_file()?, enabled)
}

/// Running tunnels, by the identifier the interface gave them.
#[derive(Default)]
struct Tunnels(Mutex<HashMap<String, tokio::task::AbortHandle>>);

/// Tells every window which tunnels run; `lost` names the one whose connection has just ended.
fn tunnels_changed(app: &tauri::AppHandle, lost: Option<&str>) {
    let running: Vec<String> = app.state::<Tunnels>().0.lock().unwrap().keys().cloned().collect();
    let _ = app.emit("tunnels", serde_json::json!({ "running": running, "lost": lost }));
}

/// Port forwarding on a connection of its own; the host key must already be trusted. `kind`: `local` (`ssh -L`,
/// `local_port` leads to `remote_host:remote_port`), `dynamic` (`ssh -D`, `local_port` is a SOCKS proxy)
/// or `remote` (`ssh -R`, `remote_port` of the server leads to `local_port`).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn tunnel_start(
    id: String,
    host_id: String,
    kind: Option<String>,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
    trust_fingerprint: Option<String>,
    answers: Option<Vec<String>>,
    app: tauri::AppHandle,
) -> Result<(), ConnectError> {
    let kind = match kind.as_deref() {
        Some("dynamic") => tunnel::Kind::Dynamic,
        Some("remote") => tunnel::Kind::Remote { port: remote_port },
        _ => tunnel::Kind::Local { host: remote_host, port: remote_port },
    };
    if app.state::<Tunnels>().0.lock().unwrap().contains_key(&id) {
        return Ok(());
    }
    let (target, known_hosts_file) = target_for(&host_id, trust_fingerprint, answers.unwrap_or_default())?;
    let tunnel = tunnel::open(target, known_hosts_file, local_port, kind).await?;
    {
        // The lock is held until the task is registered: it cannot remove itself before that.
        let tunnels = app.state::<Tunnels>();
        let mut running = tunnels.0.lock().unwrap();
        let (app, ended) = (app.clone(), id.clone());
        let task = tokio::spawn(async move {
            tunnel.run().await;
            app.state::<Tunnels>().0.lock().unwrap().remove(&ended);
            tunnels_changed(&app, Some(&ended));
        });
        running.insert(id, task.abort_handle());
    }
    tunnels_changed(&app, None);
    Ok(())
}

#[tauri::command]
fn tunnel_stop(id: String, app: tauri::AppHandle) {
    if let Some(task) = app.state::<Tunnels>().0.lock().unwrap().remove(&id) {
        task.abort();
    }
    tunnels_changed(&app, None);
}

#[tauri::command]
fn tunnel_running(tunnels: State<'_, Tunnels>) -> Vec<String> {
    tunnels.0.lock().unwrap().keys().cloned().collect()
}

#[tauri::command]
fn ssh_write(id: u32, data: String, sessions: State<'_, Arc<Sessions>>) {
    sessions.send(id, Cmd::Write(data.into_bytes()));
}

#[tauri::command]
fn ssh_resize(id: u32, cols: u32, rows: u32, sessions: State<'_, Arc<Sessions>>) {
    sessions.send(id, Cmd::Resize(cols, rows));
}

#[tauri::command]
fn ssh_close(id: u32, sessions: State<'_, Arc<Sessions>>) {
    sessions.send(id, Cmd::Close);
}

/// Open SFTP sessions and running transfers.
#[derive(Default)]
struct Files {
    next_id: AtomicU32,
    remotes: Mutex<HashMap<u32, Fs>>,
    cancels: Mutex<HashMap<u32, Arc<AtomicBool>>>,
}

/// Names, from the interface, the local disk, an open SFTP session or what was picked on the phone.
#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum FsRef {
    Local,
    Remote {
        id: u32,
    },
    #[cfg(target_os = "android")]
    Phone,
}

impl Files {
    fn get(&self, fs: &FsRef) -> Result<Fs, String> {
        match fs {
            FsRef::Local => Ok(Fs::Local),
            #[cfg(target_os = "android")]
            FsRef::Phone => Ok(Fs::Phone),
            FsRef::Remote { id } => self.remotes.lock().unwrap().get(id).cloned().ok_or_else(|| String::from("SFTP session closed")),
        }
    }
}

#[derive(serde::Serialize)]
struct SftpOpened {
    id: u32,
    home: String,
}

/// `on_lost` hears once when the connection ends by itself, never after `sftp_close`.
#[tauri::command]
async fn sftp_open(
    host_id: String,
    trust_fingerprint: Option<String>,
    answers: Vec<String>,
    on_lost: Channel<()>,
    files: State<'_, Files>,
) -> Result<SftpOpened, ConnectError> {
    let (target, known_hosts_file) = target_for(&host_id, trust_fingerprint, answers)?;
    let remote = Arc::new(ssh::sftp(target, known_hosts_file).await?);
    // Nothing is read from an idle SFTP session: without this, a dropped connection would only show at the next click.
    let watched = Arc::downgrade(&remote);
    tauri::async_runtime::spawn(async move {
        while let Some(remote) = watched.upgrade() {
            if remote.connection.is_closed() {
                let _ = on_lost.send(());
                return;
            }
            drop(remote);
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }
    });
    let fs = Fs::Remote(remote);
    let home = fs.home().await.map_err(ConnectError::other)?;
    let id = files.next_id.fetch_add(1, Ordering::Relaxed);
    files.remotes.lock().unwrap().insert(id, fs);
    Ok(SftpOpened { id, home })
}

#[tauri::command]
fn sftp_close(id: u32, files: State<'_, Files>) {
    files.remotes.lock().unwrap().remove(&id);
}

#[tauri::command]
async fn fs_home(fs: FsRef, files: State<'_, Files>) -> Result<String, String> {
    files.get(&fs)?.home().await
}

#[tauri::command]
async fn fs_list(fs: FsRef, dir: String, files: State<'_, Files>) -> Result<Vec<Entry>, String> {
    files.get(&fs)?.list(&dir).await
}

#[tauri::command]
async fn fs_mkdir(fs: FsRef, path: String, files: State<'_, Files>) -> Result<(), String> {
    files.get(&fs)?.make_dir(&path).await
}

#[derive(serde::Serialize)]
struct TextFile {
    content: String,
    modified: Option<u64>,
}

/// A text file for the built-in editor.
#[tauri::command]
async fn fs_read_text(fs: FsRef, path: String, files: State<'_, Files>) -> Result<TextFile, String> {
    let (content, modified) = files.get(&fs)?.read_text(&path).await?;
    Ok(TextFile { content, modified })
}

#[derive(serde::Serialize)]
struct TextSaved {
    /// The file changed since it was read: nothing was written.
    conflict: bool,
    modified: Option<u64>,
}

/// Saves the editor's text. `modified`: what `fs_read_text` gave; `force` overwrites a file changed since.
#[tauri::command]
async fn fs_write_text(
    fs: FsRef,
    path: String,
    content: String,
    modified: Option<u64>,
    force: bool,
    files: State<'_, Files>,
) -> Result<TextSaved, String> {
    let written = files.get(&fs)?.write_text(&path, &content, if force { None } else { Some(modified) }).await?;
    Ok(TextSaved { conflict: written.is_none(), modified: written.flatten() })
}

/// Creates an empty file. Never over an existing name: the writer would empty it.
#[tauri::command]
async fn fs_mkfile(fs: FsRef, path: String, files: State<'_, Files>) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    let fs = files.get(&fs)?;
    if fs.lstat(&path).await?.is_some() {
        return Err(String::from("This name is already taken"));
    }
    fs.writer(&path).await?.shutdown().await.map_err(|error| error.to_string())
}

#[tauri::command]
async fn fs_rename(fs: FsRef, from: String, to: String, files: State<'_, Files>) -> Result<(), String> {
    files.get(&fs)?.rename(&from, &to).await
}

fn drag_root() -> std::path::PathBuf {
    std::env::temp_dir().join("amarre-drag")
}

/// A new empty folder, where remote files are downloaded before being dragged out of the window.
/// These folders are removed at the next launch.
#[tauri::command]
fn drag_folder() -> Result<String, String> {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let dir = drag_root().join(format!("{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&dir).map_err(|error| format!("Cannot create a temporary folder: {error}"))?;
    Ok(dir.to_string_lossy().into_owned())
}

/// Drags local files out of the window, from under the pointer. `false`: the mouse button was already released.
#[tauri::command]
async fn drag_out(paths: Vec<String>, app: tauri::AppHandle) -> Result<bool, String> {
    // Under the end-to-end scenario nothing real is dragged: whoever uses the machine meanwhile may be holding the button.
    #[cfg(debug_assertions)]
    if std::env::var_os("AMARRE_E2E").is_some() {
        return Ok(false);
    }
    #[cfg(windows)]
    {
        let (done, result) = tokio::sync::oneshot::channel();
        // OLE drag and drop belongs to the thread that owns the window; its loop keeps the interface alive meanwhile.
        app.run_on_main_thread(move || {
            let _ = done.send(drag::start(&paths));
        })
        .map_err(|error| error.to_string())?;
        result.await.map_err(|error| error.to_string())?
    }
    // Limitation: files are dragged out of the window on Windows only; elsewhere, Transfer and the local pane do the job.
    #[cfg(not(windows))]
    {
        let _ = (paths, app);
        Err(String::from("Dragging files out of the window is only available on Windows: use Transfer"))
    }
}

/// The picker of Android: see `phone::pick`.
#[cfg(target_os = "android")]
#[tauri::command]
async fn phone_pick(what: String, name: String) -> Result<Vec<phone::Picked>, String> {
    phone::pick(&what, &name).await
}

/// `(bytes, files)` under a folder.
#[tauri::command]
async fn fs_size(fs: FsRef, path: String, files: State<'_, Files>) -> Result<(u64, u64), String> {
    files.get(&fs)?.size(&path).await
}

#[tauri::command]
async fn fs_delete(fs: FsRef, path: String, on_progress: Channel<u32>, files: State<'_, Files>) -> Result<(), String> {
    // Files and links deleted so far inside `path`.
    let removed = AtomicU32::new(0);
    files
        .get(&fs)?
        .remove(&path, &|| {
            let count = removed.fetch_add(1, Ordering::Relaxed) + 1;
            let _ = on_progress.send(count);
        })
        .await
}

#[tauri::command]
async fn fs_chmod(fs: FsRef, path: String, mode: u32, files: State<'_, Files>) -> Result<(), String> {
    files.get(&fs)?.chmod(&path, mode).await
}

/// `job` is chosen by the interface, so that it can cancel before the command returns.
#[tauri::command]
async fn transfer_start(
    job: u32,
    source: FsRef,
    destination: FsRef,
    pairs: Vec<(String, String)>,
    options: Options,
    on_progress: Channel<Progress>,
    files: State<'_, Files>,
) -> Result<Report, String> {
    let (source, destination) = (files.get(&source)?, files.get(&destination)?);
    let cancel = Arc::new(AtomicBool::new(false));
    files.cancels.lock().unwrap().insert(job, cancel.clone());
    let report = transfer::run(&source, &destination, pairs, options, &cancel, &|progress| {
        let _ = on_progress.send(progress);
    })
    .await;
    files.cancels.lock().unwrap().remove(&job);
    Ok(report)
}

#[tauri::command]
fn transfer_cancel(job: u32, files: State<'_, Files>) {
    if let Some(cancel) = files.cancels.lock().unwrap().get(&job) {
        cancel.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
fn keys_list() -> Result<Vec<keys::KeyInfo>, String> {
    keys::list(&keys::default_dir()?)
}

#[tauri::command]
fn key_generate(name: String, passphrase: String) -> Result<keys::KeyInfo, String> {
    keys::generate(&keys::default_dir()?, &name, &passphrase)
}

/// Authorises a key of the keychain on a host, with the host's current login. `true`: added; `false`: it was already there.
#[tauri::command]
async fn key_deploy(name: String, host_id: String, trust_fingerprint: Option<String>, answers: Option<Vec<String>>) -> Result<bool, ConnectError> {
    let keys = keys::default_dir().and_then(|dir| keys::list(&dir)).map_err(ConnectError::other)?;
    let key = keys.into_iter().find(|key| key.name == name).ok_or_else(|| ConnectError::other("Key not found"))?;
    let command = keys::deploy_command(&key.public, &key.name).map_err(ConnectError::other)?;
    let (target, known_hosts_file) = target_for(&host_id, trust_fingerprint, answers.unwrap_or_default())?;
    let output = ssh::exec(target, known_hosts_file, &command).await?;
    match String::from_utf8_lossy(&output).trim() {
        "added" => Ok(true),
        "present" => Ok(false),
        other => Err(ConnectError::other(format!("The server did not confirm the key: {}", other.lines().next().unwrap_or("no answer")))),
    }
}

/// A text file chosen in a file dialog.
fn chosen_text(path: &std::path::Path) -> Result<String, String> {
    String::from_utf8(fsys::read_chosen(path)?).map_err(|_| String::from("not a text file"))
}

/// `text` holds a pasted private key; otherwise the key is copied from the file at `path`.
#[tauri::command(async)]
fn key_add(name: String, text: Option<String>, path: Option<String>) -> Result<keys::KeyInfo, String> {
    let text = match (text, path) {
        (Some(text), _) => text,
        (None, Some(path)) => chosen_text(path.as_ref()).map_err(|error| format!("Cannot read file: {error}"))?,
        (None, None) => return Err(String::from("Nothing to import")),
    };
    keys::add(&keys::default_dir()?, &name, &text)
}

/// A key still assigned to a host is kept: deleting it would break that host.
#[tauri::command]
fn key_delete(name: String) -> Result<(), String> {
    let dir = keys::default_dir()?;
    let file = dir.join(&name);
    let users: Vec<String> = hosts::load(&hosts::default_file()?)?
        .into_iter()
        .filter(|host| matches!(&host.auth, HostAuth::Key { path } if std::path::Path::new(path) == file))
        .map(|host| host.name)
        .collect();
    if !users.is_empty() {
        return Err(format!("Still used by {}", users.join(", ")));
    }
    keys::remove(&dir, &name)
}

/// Without a passphrase: hosts, themes, snippets and tunnels, in plain text. With one: secrets and keys too, encrypted.
#[tauri::command(async)]
fn bundle_export(path: String, passphrase: Option<String>, extras: bundle::Extras) -> Result<bundle::Exported, String> {
    bundle::export(&hosts::default_file()?, path.as_ref(), passphrase.as_deref(), extras)
}

#[tauri::command(async)]
fn bundle_import(path: String, passphrase: Option<String>) -> Result<bundle::Imported, bundle::ImportError> {
    let other = |message: String| bundle::ImportError::Other { message };
    let hosts_file = hosts::default_file().map_err(other)?;
    let keys_dir = hosts_file.with_file_name("keys");
    bundle::import(&hosts_file, &keys_dir, path.as_ref(), passphrase.as_deref())
}

#[derive(serde::Serialize)]
struct ConfigImported {
    added: usize,
    skipped: usize,
    /// Hosts without an IdentityFile: their password is still to be typed in.
    passwords: usize,
}

/// Adds the hosts of an OpenSSH config (`~/.ssh/config` when `path` is absent).
/// A server already known (same address, port and user) is left untouched.
#[tauri::command(async)]
fn ssh_config_import(path: Option<String>) -> Result<ConfigImported, String> {
    let source = match path {
        Some(path) => std::path::PathBuf::from(path),
        None => std::env::home_dir().ok_or("User folder not found")?.join(".ssh").join("config"),
    };
    let text = chosen_text(&source).map_err(|error| format!("Cannot read {}: {error}", source.display()))?;
    let user = std::env::var("USERNAME").or_else(|_| std::env::var("USER")).unwrap_or_default();
    let found = sshconfig::parse(&text, &user, source.parent());
    let file = hosts::default_file()?;
    let known = hosts::load(&file)?;
    let total = found.len();
    let same = |host: &Host| {
        known.iter().find(|k| k.id == host.id || (&k.address, k.port, &k.user) == (&host.address, host.port, &host.user)).map(|k| k.id.clone())
    };
    // A jump host already known keeps its own identifier: the hosts behind it must name that one.
    let kept: HashMap<String, String> = found.iter().filter_map(|host| Some((host.id.clone(), same(host)?))).collect();
    let mut fresh: Vec<Host> = found.into_iter().filter(|host| !kept.contains_key(&host.id)).collect();
    for host in &mut fresh {
        host.jump = host.jump.take().map(|jump| kept.get(&jump).cloned().unwrap_or(jump));
    }
    let passwords = fresh.iter().filter(|host| host.auth == HostAuth::Password).count();
    let added = hosts::merge(&file, fresh)?.len();
    Ok(ConfigImported { added, skipped: total - added, passwords })
}

/// A release newer than the running app.
#[derive(serde::Serialize)]
struct UpdateInfo {
    version: String,
    notes: String,
}

/// Asks the project's GitHub releases whether a newer signed version exists.
/// The only request Amarre makes besides SSH connections: at startup unless turned off in Settings, or on demand.
#[tauri::command]
async fn update_check(app: tauri::AppHandle) -> Result<Option<UpdateInfo>, String> {
    // Debug builds never go to the network: the end-to-end scenario names the version to announce.
    // Limitation: Android has no in-app update yet, the updater plugin is for desktops.
    #[cfg(any(debug_assertions, mobile))]
    {
        let _ = app;
        Ok(std::env::var("AMARRE_FAKE_UPDATE").ok().map(|version| UpdateInfo { version, notes: String::new() }))
    }
    #[cfg(not(any(debug_assertions, mobile)))]
    {
        use tauri_plugin_updater::UpdaterExt;
        let update = app.updater().map_err(|error| error.to_string())?.check().await.map_err(|error| error.to_string())?;
        Ok(update.map(|update| UpdateInfo { version: update.version.clone(), notes: update.body.clone().unwrap_or_default() }))
    }
}

/// Downloads the newer release, checks its signature against the key built into the app, installs it and restarts.
#[tauri::command]
async fn update_install(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(any(debug_assertions, mobile))]
    {
        let _ = app;
        Err(String::from("Updates are disabled in debug builds"))
    }
    #[cfg(not(any(debug_assertions, mobile)))]
    {
        use tauri_plugin_updater::UpdaterExt;
        let update = app.updater().map_err(|error| error.to_string())?.check().await.map_err(|error| error.to_string())?;
        let Some(update) = update else {
            return Err(String::from("Amarre is already up to date"));
        };
        update.download_and_install(|_, _| {}, || {}).await.map_err(|error| error.to_string())?;
        app.restart()
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Passwords and passphrases: Windows Credential Manager, or the Secret Service of the Linux desktop
    // (GNOME Keyring, KWallet).
    #[cfg(windows)]
    let store = windows_native_keyring_store::Store::new().expect("Windows Credential Manager unavailable");
    #[cfg(target_os = "linux")]
    let store = zbus_secret_service_keyring_store::Store::new().expect("Secret Service unavailable");
    #[cfg(desktop)]
    keyring_core::set_default_store(store);

    // Started by an AI assistant: no window, a JSON-RPC conversation on the standard input and output.
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        return mcp::serve();
    }

    // What earlier drags to Explorer downloaded on the way.
    let _ = std::fs::remove_dir_all(drag_root());

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::new(Sessions::default()))
        .manage(Files::default())
        .manage(Moves::default())
        .manage(Tunnels::default())
        .invoke_handler(tauri::generate_handler![
            hosts_list,
            host_save,
            host_delete,
            ssh_connect,
            ssh_history,
            mcp_status,
            mcp_set,
            tunnel_start,
            tunnel_stop,
            tunnel_running,
            ssh_attach,
            windows_list,
            move_offer,
            window_open,
            move_take,
            session_save,
            window_restore,
            update_check,
            update_install,
            session_load,
            ssh_write,
            ssh_resize,
            ssh_close,
            sftp_open,
            sftp_close,
            fs_home,
            fs_list,
            fs_mkdir,
            fs_mkfile,
            fs_rename,
            fs_delete,
            fs_size,
            fs_read_text,
            fs_write_text,
            drag_folder,
            drag_out,
            #[cfg(target_os = "android")]
            phone_pick,
            fs_chmod,
            transfer_start,
            transfer_cancel,
            keys_list,
            key_generate,
            key_add,
            key_delete,
            key_deploy,
            bundle_export,
            bundle_import,
            ssh_config_import
        ]);
    #[cfg(desktop)]
    let builder =
        builder.plugin(tauri_plugin_updater::Builder::new().build()).manage(bounds::Remembered::default()).on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_)) {
                bounds::remember(window);
            }
        });
    #[cfg(target_os = "android")]
    let builder = builder.plugin(phone::init());
    let builder = builder.setup(|app| {
        #[cfg(desktop)]
        bounds::restore(app);
        // Encrypted by a key of the Android Keystore. Opened here: the store needs the activity, not there yet in `run`.
        #[cfg(target_os = "android")]
        keyring_core::set_default_store(android_native_keyring_store::Store::new()?);
        #[cfg(debug_assertions)]
        e2e::install(app);
        Ok(())
    });
    builder.run(tauri::generate_context!()).expect("error while running tauri application");
}
