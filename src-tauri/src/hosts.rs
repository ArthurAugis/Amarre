//! Saved hosts (`hosts.json`) and their secrets (Windows Credential Manager).
//! A secret is never written to `hosts.json`.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use keyring_core::{Entry, Error as KeyringError};
use serde::{Deserialize, Serialize};

const SERVICE: &str = "amarre";

/// Tile colours offered by the interface. Empty means the first one.
const COLORS: [&str; 8] = ["blue", "pink", "green", "orange", "violet", "teal", "red", "grey"];

/// Serialises the read-modify-write cycles of `hosts.json`.
static WRITING: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum HostAuth {
    Password,
    Key {
        path: String,
    },
    /// A key held by the SSH agent running on this machine (OpenSSH agent or Pageant).
    Agent,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    pub id: String,
    pub name: String,
    pub address: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub group: String,
    /// Tile colour: one of the keys of `COLORS`, or empty.
    #[serde(default)]
    pub color: String,
    pub auth: HostAuth,
    /// Identifier of the host to connect through (`ssh -J`), if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jump: Option<String>,
    /// Command typed in every terminal opened on the host, once connected; empty for none.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub startup: String,
    /// Whether AI assistants may use the host through the MCP server (see mcp.rs), once switched on in Settings.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ai: bool,
}

impl Host {
    pub fn validate(&self) -> Result<(), String> {
        let blank = |value: &str| value.trim().is_empty();
        if blank(&self.id) || blank(&self.name) || blank(&self.address) || blank(&self.user) {
            return Err(String::from("Name, address and user are required"));
        }
        if self.jump.as_deref() == Some(self.id.as_str()) {
            return Err(String::from("A host cannot be its own jump host"));
        }
        if self.port == 0 {
            return Err(String::from("Invalid port"));
        }
        if !self.color.is_empty() && !COLORS.contains(&self.color.as_str()) {
            return Err(String::from("Unknown colour"));
        }
        if matches!(&self.auth, HostAuth::Key { path } if blank(path)) {
            return Err(String::from("Key file required"));
        }
        Ok(())
    }
}

/// In `%APPDATA%\amarre` on Windows; elsewhere in `$XDG_CONFIG_HOME/amarre`, `~/.config/amarre` by default.
pub fn default_file() -> Result<PathBuf, String> {
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(not(windows))]
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|home| home.join(".config")));
    base.map(|dir| dir.join("amarre").join("hosts.json")).ok_or_else(|| String::from("Configuration folder not found"))
}

/// Writes a file that holds a private key: readable by its owner only, where the system has such a notion.
pub fn write_private(file: &Path, content: impl AsRef<[u8]>) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut opened = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(file)?;
        // The mode above only counts for a new file.
        opened.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        opened.write_all(content.as_ref())
    }
    #[cfg(not(unix))]
    std::fs::write(file, content)
}

/// A missing file means an empty list; an unreadable file is an error,
/// so that it is never overwritten by an empty list.
pub fn load(file: &Path) -> Result<Vec<Host>, String> {
    match std::fs::read(file) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| format!("Cannot read hosts.json: {error}")),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(format!("Cannot read hosts.json: {error}")),
    }
}

/// Writes to a sibling file then renames: never a half-written `hosts.json`.
fn save(file: &Path, hosts: &[Host]) -> Result<(), String> {
    let write = || -> std::io::Result<()> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let draft = file.with_extension("json.tmp");
        std::fs::write(&draft, serde_json::to_vec_pretty(hosts)?)?;
        std::fs::rename(&draft, file)
    };
    write().map_err(|error| format!("Cannot write hosts.json: {error}"))
}

pub fn find(file: &Path, id: &str) -> Result<Host, String> {
    load(file)?.into_iter().find(|host| host.id == id).ok_or_else(|| String::from("Host not found"))
}

pub fn upsert(file: &Path, host: Host) -> Result<(), String> {
    host.validate()?;
    let _guard = WRITING.lock().unwrap();
    let mut hosts = load(file)?;
    match hosts.iter_mut().find(|known| known.id == host.id) {
        Some(known) => *known = host,
        None => hosts.push(host),
    }
    save(file, &hosts)
}

/// Merges hosts from an import: nothing is removed. A host already known, by its identifier
/// or failing that by its address, port and user, is updated and keeps its local identifier.
/// Returns, for each host received: (received identifier, local identifier, added).
pub fn merge(file: &Path, incoming: Vec<Host>) -> Result<Vec<(String, String, bool)>, String> {
    for host in &incoming {
        host.validate()?;
    }
    let _guard = WRITING.lock().unwrap();
    let mut hosts = load(file)?;
    let mut outcome = Vec::new();
    for mut host in incoming {
        let same_server = |known: &Host| (&known.address, known.port, &known.user) == (&host.address, host.port, &host.user);
        let at = hosts.iter().position(|known| known.id == host.id).or_else(|| hosts.iter().position(same_server));
        let received = host.id.clone();
        match at {
            Some(at) => {
                host.id = hosts[at].id.clone();
                outcome.push((received, host.id.clone(), false));
                hosts[at] = host;
            }
            None => {
                outcome.push((received, host.id.clone(), true));
                hosts.push(host);
            }
        }
    }
    save(file, &hosts)?;
    Ok(outcome)
}

pub fn remove(file: &Path, id: &str) -> Result<(), String> {
    let _guard = WRITING.lock().unwrap();
    let mut hosts = load(file)?;
    hosts.retain(|host| host.id != id);
    save(file, &hosts)
}

fn entry(id: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, id).map_err(|error| format!("System keyring: {error}"))
}

/// The host's password, or its key's passphrase.
pub fn secret(id: &str) -> Result<Option<String>, String> {
    match entry(id)?.get_password() {
        Ok(secret) => Ok(Some(secret)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(error) => Err(format!("System keyring: {error}")),
    }
}

/// An empty string erases the secret.
pub fn set_secret(id: &str, secret: &str) -> Result<(), String> {
    let entry = entry(id)?;
    let result = if secret.is_empty() { entry.delete_credential() } else { entry.set_password(secret) };
    match result {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(error) => Err(format!("System keyring: {error}")),
    }
}

/// Tests share a single mock secret store, installed once.
#[cfg(test)]
pub fn use_mock_store() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| keyring_core::set_default_store(keyring_core::mock::Store::new().unwrap()));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host(id: &str, name: &str) -> Host {
        Host {
            ai: false,
            id: id.into(),
            name: name.into(),
            address: "exemple.fr".into(),
            port: 22,
            user: "root".into(),
            group: String::new(),
            color: String::new(),
            auth: HostAuth::Password,
            jump: None,
            startup: String::new(),
        }
    }

    fn scratch(test: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("amarre-hosts-{}-{test}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir.join("hosts.json")
    }

    #[test]
    fn hosts_are_added_updated_and_removed() {
        let file = scratch("crud");
        assert_eq!(load(&file).unwrap(), Vec::new());

        upsert(&file, host("a", "Prod")).unwrap();
        upsert(&file, host("b", "Préprod")).unwrap();
        upsert(&file, host("a", "Production")).unwrap();
        let names: Vec<String> = load(&file).unwrap().into_iter().map(|host| host.name).collect();
        assert_eq!(names, ["Production", "Préprod"]);
        assert_eq!(find(&file, "b").unwrap().name, "Préprod");

        remove(&file, "a").unwrap();
        assert!(find(&file, "a").is_err());
        assert_eq!(load(&file).unwrap().len(), 1);
    }

    #[test]
    fn invalid_host_is_rejected_and_corrupt_file_is_never_overwritten() {
        let file = scratch("guard");
        assert!(upsert(&file, host("a", "  ")).is_err());
        assert!(upsert(&file, Host { port: 0, ..host("a", "Prod") }).is_err());
        assert!(upsert(&file, Host { jump: Some("a".into()), ..host("a", "Prod") }).is_err());
        assert!(upsert(&file, Host { color: "url(x)".into(), ..host("a", "Prod") }).is_err());
        assert!(upsert(&file, Host { color: "pink".into(), ..host("ok", "Prod") }).is_ok());
        remove(&file, "ok").unwrap();
        let empty_key = HostAuth::Key { path: String::new() };
        assert!(upsert(&file, Host { auth: empty_key, ..host("a", "Prod") }).is_err());

        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "{ pas du json").unwrap();
        assert!(upsert(&file, host("a", "Prod")).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{ pas du json");
    }

    #[test]
    fn secret_is_stored_replaced_and_erased() {
        use_mock_store();
        assert_eq!(secret("h").unwrap(), None);
        set_secret("h", "un").unwrap();
        set_secret("h", "deux").unwrap();
        assert_eq!(secret("h").unwrap().as_deref(), Some("deux"));
        set_secret("h", "").unwrap();
        set_secret("h", "").unwrap();
        assert_eq!(secret("h").unwrap(), None);
    }
}
