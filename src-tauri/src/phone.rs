//! Files and folders picked in the file picker of Android. They are not paths but documents of other apps,
//! which only the Java side can reach: see PhoneFiles.kt, which also defines the paths used here.

use std::os::fd::FromRawFd;
use std::sync::OnceLock;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::Wry;
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};

use crate::fsys::{Entry, Kind, Meta};

static PLUGIN: OnceLock<PluginHandle<Wry>> = OnceLock::new();

pub fn init() -> TauriPlugin<Wry> {
    Builder::new("phone")
        .setup(|_, api| {
            let _ = PLUGIN.set(api.register_android_plugin("local.amarre", "PhoneFiles")?);
            Ok(())
        })
        .build()
}

async fn call<T: DeserializeOwned>(command: &str, args: serde_json::Value) -> Result<T, String> {
    let plugin = PLUGIN.get().ok_or("The files of the phone are not ready")?;
    plugin.run_mobile_plugin_async(command, args).await.map_err(|error| error.to_string())
}

#[derive(Serialize, Deserialize)]
pub struct Picked {
    path: String,
    name: String,
}

/// Opens the picker for a `folder`, one `file`, any number of `files`, or the place of a `new` file called `name`.
/// Empty when the user gives up.
pub async fn pick(what: &str, name: &str) -> Result<Vec<Picked>, String> {
    #[derive(Deserialize)]
    struct Answer {
        items: Vec<Picked>,
    }
    let (command, args) = match what {
        "folder" => ("pickFolder", json!({})),
        "new" => ("newFile", json!({ "name": name })),
        _ => ("pickFiles", json!({ "multiple": what == "files" })),
    };
    call::<Answer>(command, args).await.map(|answer| answer.items)
}

#[derive(Deserialize)]
struct Document {
    name: String,
    dir: bool,
    size: u64,
    modified: Option<u64>,
}

impl From<Document> for Entry {
    fn from(document: Document) -> Self {
        let kind = if document.dir { Kind::Dir } else { Kind::File };
        Entry { name: document.name, meta: Meta { kind, size: document.size, modified: document.modified, mode: None } }
    }
}

pub async fn stat(path: &str) -> Result<Option<Meta>, String> {
    #[derive(Deserialize)]
    struct Answer {
        entry: Option<Document>,
    }
    Ok(call::<Answer>("stat", json!({ "path": path })).await?.entry.map(|document| Entry::from(document).meta))
}

pub async fn list(path: &str) -> Result<Vec<Entry>, String> {
    #[derive(Deserialize)]
    struct Answer {
        entries: Vec<Document>,
    }
    Ok(call::<Answer>("list", json!({ "path": path })).await?.entries.into_iter().map(Entry::from).collect())
}

pub async fn make_dir(path: &str) -> Result<(), String> {
    call::<serde_json::Value>("makeDir", json!({ "path": path })).await.map(|_| ())
}

#[derive(Deserialize)]
struct Opened {
    fd: i32,
}

impl Opened {
    fn file(self) -> std::fs::File {
        // SAFETY: PhoneFiles.kt detached this descriptor from its Java owner for us alone.
        unsafe { std::fs::File::from_raw_fd(self.fd) }
    }
}

/// For writing, the file is created or emptied.
pub async fn open(path: &str, write: bool) -> Result<tokio::fs::File, String> {
    let opened: Opened = call("open", json!({ "path": path, "write": write })).await?;
    Ok(tokio::fs::File::from_std(opened.file()))
}

/// `open` for code that is not async. Never on the main thread: Java answers through it.
pub fn open_blocking(path: &str, write: bool) -> Result<std::fs::File, String> {
    let plugin = PLUGIN.get().ok_or("The files of the phone are not ready")?;
    let opened: Opened = plugin.run_mobile_plugin("open", json!({ "path": path, "write": write })).map_err(|error| error.to_string())?;
    Ok(opened.file())
}
