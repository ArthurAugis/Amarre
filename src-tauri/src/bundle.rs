//! Export and import of hosts in a file, the only way to move them from one machine to another.
//!
//! Two forms:
//! - plain JSON: hosts, custom themes, snippets and tunnels, never a secret or a key;
//! - passphrase-encrypted file (age format): the same, plus passwords, passphrases and private keys.
//!
//! Import merges: nothing already saved is removed.

use std::collections::BTreeMap;
use std::path::Path;

use age::secrecy::SecretString;
use serde::{Deserialize, Serialize};

use crate::hosts::{self, Host, HostAuth};

const FORMAT: u32 = 1;
const AGE_HEADER: &[u8] = b"age-encryption.org/v1";
pub const MIN_PASSPHRASE: usize = 8;
/// Cost of turning the passphrase into a key, as a power of two: 18 takes 256 MB of memory.
/// By default age measures the machine, and a fast PC writes files that a phone refuses or has no memory for.
const WORK_FACTOR: u8 = 18;
/// Largest cost accepted: the files written before `WORK_FACTOR` was fixed reach 20 (1 GB) on a fast PC.
const MAX_WORK_FACTOR: u8 = 22;

#[derive(Serialize, Deserialize)]
struct KeyFile {
    name: String,
    content: String,
}

/// A colour theme made in the settings page. The interface owns its meaning; this side only carries it
/// and refuses, on import, anything that is not a plain `#rrggbb` colour.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Theme {
    id: String,
    name: String,
    colors: BTreeMap<String, String>,
}

impl Theme {
    fn validate(&self) -> Result<(), String> {
        let short = |text: &str| !text.is_empty() && text.chars().count() <= 64;
        let hex = |color: &String| color.len() == 7 && color.starts_with('#') && color[1..].bytes().all(|byte| byte.is_ascii_hexdigit());
        if short(&self.id) && short(&self.name) && self.colors.len() <= 32 && self.colors.iter().all(|(key, color)| short(key) && hex(color)) {
            Ok(())
        } else {
            Err(format!("Invalid theme: {}", self.name.chars().take(64).collect::<String>()))
        }
    }
}

/// A saved command. Carried as it is: it only ever runs when the user picks it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Snippet {
    name: String,
    command: String,
}

/// A port forwarding, tied to a host by its identifier. `kind`: `local` (also when empty), `dynamic` or `remote`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tunnel {
    id: String,
    host_id: String,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
    #[serde(default)]
    kind: String,
    /// Started with the application.
    #[serde(default)]
    auto: bool,
}

/// What the interface keeps on its side (local storage): handed over on export, handed back on import.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Extras {
    #[serde(default)]
    pub themes: Vec<Theme>,
    #[serde(default)]
    pub snippets: Vec<Snippet>,
    #[serde(default)]
    pub tunnels: Vec<Tunnel>,
}

impl Extras {
    fn validate(&self) -> Result<(), String> {
        let within = |text: &str, most: usize| !text.is_empty() && text.chars().count() <= most;
        self.themes.iter().try_for_each(Theme::validate)?;
        if !self.snippets.iter().all(|snippet| within(&snippet.name, 200) && within(&snippet.command, 20_000)) {
            return Err(String::from("Invalid snippet"));
        }
        // A SOCKS proxy has no destination of its own, a remote tunnel always leads to this machine.
        let sound = |tunnel: &Tunnel| {
            within(&tunnel.id, 64)
                && within(&tunnel.host_id, 200)
                && tunnel.local_port > 0
                && match tunnel.kind.as_str() {
                    "" | "local" => within(&tunnel.remote_host, 255) && tunnel.remote_port > 0,
                    "dynamic" => true,
                    "remote" => tunnel.remote_port > 0,
                    _ => false,
                }
                && tunnel.remote_host.chars().count() <= 255
        };
        if !self.tunnels.iter().all(sound) {
            return Err(String::from("Invalid tunnel"));
        }
        Ok(())
    }
}

/// `secrets` and `keys` are indexed by host identifier; empty in a plain export.
#[derive(Serialize, Deserialize)]
struct Bundle {
    amarre: u32,
    hosts: Vec<Host>,
    #[serde(default)]
    secrets: BTreeMap<String, String>,
    #[serde(default)]
    keys: BTreeMap<String, KeyFile>,
    #[serde(flatten)]
    extras: Extras,
}

#[derive(Debug, Serialize)]
pub struct Exported {
    pub hosts: usize,
    pub secrets: usize,
    pub keys: usize,
    pub themes: usize,
    pub snippets: usize,
    pub tunnels: usize,
    /// Keys that could not be included, with the reason.
    pub missing: Vec<String>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Imported {
    pub added: usize,
    pub updated: usize,
    pub secrets: usize,
    pub keys: usize,
    /// Handed back to the interface, which stores them. The tunnels name the hosts as they are saved here.
    #[serde(flatten)]
    pub extras: Extras,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ImportError {
    PassphraseRequired,
    WrongPassphrase,
    Other { message: String },
}

impl ImportError {
    fn other(error: impl std::fmt::Display) -> Self {
        Self::Other { message: error.to_string() }
    }
}

fn expand_home(path: &str) -> std::path::PathBuf {
    match (path.strip_prefix('~'), std::env::home_dir()) {
        (Some(rest), Some(home)) => home.join(rest.trim_start_matches(['/', '\\'])),
        _ => path.into(),
    }
}

/// Without a passphrase: plain JSON, without any secret or key. With one: everything, encrypted.
pub fn export(hosts_file: &Path, destination: &Path, passphrase: Option<&str>, extras: Extras) -> Result<Exported, String> {
    let hosts = hosts::load(hosts_file)?;
    let mut bundle = Bundle { amarre: FORMAT, hosts, secrets: BTreeMap::new(), keys: BTreeMap::new(), extras };
    let mut missing = Vec::new();

    let bytes = match passphrase {
        None => serde_json::to_vec_pretty(&bundle).map_err(|error| error.to_string())?,
        Some(passphrase) => {
            if passphrase.chars().count() < MIN_PASSPHRASE {
                return Err(format!("Passphrase too short: at least {MIN_PASSPHRASE} characters"));
            }
            for host in &bundle.hosts {
                if let Some(secret) = hosts::secret(&host.id)? {
                    bundle.secrets.insert(host.id.clone(), secret);
                }
                if let HostAuth::Key { path } = &host.auth {
                    let file = expand_home(path);
                    match std::fs::read_to_string(&file) {
                        Ok(content) => {
                            let name = file.file_name().map_or_else(|| String::from("key"), |name| name.to_string_lossy().into_owned());
                            bundle.keys.insert(host.id.clone(), KeyFile { name, content });
                        }
                        Err(error) => missing.push(format!("{}: key {path} not included ({error})", host.name)),
                    }
                }
            }
            let plain = serde_json::to_vec(&bundle).map_err(|error| error.to_string())?;
            let mut recipient = age::scrypt::Recipient::new(SecretString::from(passphrase.to_owned()));
            recipient.set_work_factor(WORK_FACTOR);
            age::encrypt(&recipient, &plain).map_err(|error| format!("Encryption failed: {error}"))?
        }
    };
    crate::fsys::write_chosen(destination, &bytes).map_err(|error| format!("Cannot write export: {error}"))?;
    Ok(Exported {
        hosts: bundle.hosts.len(),
        secrets: bundle.secrets.len(),
        keys: bundle.keys.len(),
        themes: bundle.extras.themes.len(),
        snippets: bundle.extras.snippets.len(),
        tunnels: bundle.extras.tunnels.len(),
        missing,
    })
}

/// The imported file comes from outside: its names must never be used as paths as they are.
pub(crate) fn safe_name(text: &str) -> String {
    let kept: String = text.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')).collect();
    kept.trim_matches('.').to_string()
}

/// Merges the file into `hosts_file`. Private keys are written to `keys_dir`
/// and the key path of the hosts that use them points there.
pub fn import(hosts_file: &Path, keys_dir: &Path, source: &Path, passphrase: Option<&str>) -> Result<Imported, ImportError> {
    let bytes = crate::fsys::read_chosen(source).map_err(|error| ImportError::other(format!("Cannot read file: {error}")))?;
    let plain = if bytes.starts_with(AGE_HEADER) {
        let passphrase = passphrase.filter(|typed| !typed.is_empty()).ok_or(ImportError::PassphraseRequired)?;
        let mut identity = age::scrypt::Identity::new(SecretString::from(passphrase.to_owned()));
        identity.set_max_work_factor(MAX_WORK_FACTOR);
        age::decrypt(&identity, &bytes).map_err(|error| match error {
            age::DecryptError::DecryptionFailed | age::DecryptError::KeyDecryptionFailed | age::DecryptError::NoMatchingKeys => {
                ImportError::WrongPassphrase
            }
            other => ImportError::other(format!("Decryption failed: {other}")),
        })?
    } else {
        bytes
    };
    let mut bundle: Bundle = serde_json::from_slice(&plain).map_err(|error| ImportError::other(format!("Not an Amarre export: {error}")))?;
    if bundle.amarre != FORMAT {
        return Err(ImportError::other(format!("Export format {} unknown to this version", bundle.amarre)));
    }
    for host in &bundle.hosts {
        host.validate().map_err(|error| ImportError::other(format!("{}: {error}", host.name)))?;
    }
    bundle.extras.validate().map_err(ImportError::other)?;

    let mut keys = 0;
    for host in &mut bundle.hosts {
        let Some(key) = bundle.keys.get(&host.id) else { continue };
        let name = format!("{}-{}", safe_name(&host.id), safe_name(&key.name));
        let file = keys_dir.join(name);
        std::fs::create_dir_all(keys_dir)
            .and_then(|()| crate::hosts::write_private(&file, &key.content))
            .map_err(|error| ImportError::other(format!("Cannot write key: {error}")))?;
        host.auth = HostAuth::Key { path: file.to_string_lossy().into_owned() };
        keys += 1;
    }

    let merged = hosts::merge(hosts_file, bundle.hosts).map_err(ImportError::other)?;
    let mut secrets = 0;
    for (bundle_id, local_id, _) in &merged {
        if let Some(secret) = bundle.secrets.get(bundle_id) {
            hosts::set_secret(local_id, secret).map_err(ImportError::other)?;
            secrets += 1;
        }
    }
    // A host already saved here under another identifier keeps it: its tunnels follow.
    for tunnel in &mut bundle.extras.tunnels {
        if let Some((_, local_id, _)) = merged.iter().find(|(bundle_id, _, _)| *bundle_id == tunnel.host_id) {
            tunnel.host_id = local_id.clone();
        }
    }
    let added = merged.iter().filter(|(_, _, added)| *added).count();
    Ok(Imported { added, updated: merged.len() - added, secrets, keys, extras: bundle.extras })
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    fn scratch(test: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("amarre-bundle-{}-{test}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn host(id: &str, name: &str, address: &str, auth: HostAuth) -> Host {
        Host {
            ai: false,
            id: id.into(),
            name: name.into(),
            address: address.into(),
            port: 22,
            user: "deploy".into(),
            group: "Clients".into(),
            color: "pink".into(),
            auth,
            jump: None,
            startup: String::new(),
        }
    }

    #[test]
    fn encrypted_export_restores_hosts_secrets_and_keys_on_another_machine() {
        hosts::use_mock_store();
        let dir = scratch("roundtrip");
        let key = dir.join("id_ed25519");
        std::fs::write(&key, "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n").unwrap();
        let here = dir.join("ici").join("hosts.json");
        hosts::upsert(&here, host("b-pass", "Mutualisé", "mutu.example", HostAuth::Password)).unwrap();
        hosts::upsert(&here, host("b-key", "Prod", "prod.example", HostAuth::Key { path: key.to_string_lossy().into_owned() })).unwrap();
        hosts::upsert(&here, host("b-lost", "Vieux", "vieux.example", HostAuth::Key { path: "C:\\absente".into() })).unwrap();
        hosts::set_secret("b-pass", "mot de passe").unwrap();
        hosts::set_secret("b-key", "passphrase de clé").unwrap();

        let file = dir.join("export.amarre");
        assert!(export(&here, &file, Some("court"), Extras::default()).is_err());
        let exported = export(&here, &file, Some("une passphrase longue"), Extras::default()).unwrap();
        assert_eq!((exported.hosts, exported.secrets, exported.keys, exported.missing.len()), (3, 2, 1, 1), "{exported:?}");

        // Nothing readable in the file.
        let raw = std::fs::read(&file).unwrap();
        let visible = String::from_utf8_lossy(&raw);
        assert!(raw.starts_with(AGE_HEADER));
        assert!(!visible.contains("mot de passe") && !visible.contains("prod.example") && !visible.contains("OPENSSH"));

        // "Another machine": another hosts.json, no secrets, already one host of its own.
        hosts::set_secret("b-pass", "").unwrap();
        hosts::set_secret("b-key", "").unwrap();
        let there = dir.join("la-bas").join("hosts.json");
        let keys_dir = dir.join("la-bas").join("keys");
        hosts::upsert(&there, host("b-local", "Déjà là", "local.example", HostAuth::Password)).unwrap();

        assert_eq!(import(&there, &keys_dir, &file, None), Err(ImportError::PassphraseRequired));
        assert_eq!(import(&there, &keys_dir, &file, Some("mauvaise passphrase")), Err(ImportError::WrongPassphrase));
        assert_eq!(hosts::load(&there).unwrap().len(), 1);

        let imported = import(&there, &keys_dir, &file, Some("une passphrase longue")).unwrap();
        assert_eq!(imported, Imported { added: 3, updated: 0, secrets: 2, keys: 1, extras: Extras::default() });
        assert_eq!(hosts::load(&there).unwrap().len(), 4);
        assert_eq!(hosts::secret("b-pass").unwrap().as_deref(), Some("mot de passe"));
        assert_eq!(hosts::secret("b-key").unwrap().as_deref(), Some("passphrase de clé"));
        let HostAuth::Key { path } = hosts::find(&there, "b-key").unwrap().auth else { panic!("clé attendue") };
        assert!(Path::new(&path).starts_with(&keys_dir), "{path}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n");

        // Importing again updates, without duplicates.
        let again = import(&there, &keys_dir, &file, Some("une passphrase longue")).unwrap();
        assert_eq!((again.added, again.updated), (0, 3));
        assert_eq!(hosts::load(&there).unwrap().len(), 4);
    }

    #[test]
    fn plain_export_carries_no_secret_and_import_merges() {
        hosts::use_mock_store();
        let dir = scratch("plain");
        let here = dir.join("hosts.json");
        hosts::upsert(&here, host("p-a", "Prod", "prod.example", HostAuth::Password)).unwrap();
        hosts::set_secret("p-a", "tres-secret").unwrap();

        let file = dir.join("hosts-export.json");
        let theme = Theme {
            id: String::from("custom-1"),
            name: String::from("Mine"),
            colors: BTreeMap::from([(String::from("bg"), String::from("#102030"))]),
        };
        let snippet = Snippet { name: String::from("Deploy"), command: String::from("php artisan migrate --force") };
        let tunnel = |host_id: &str| Tunnel {
            id: "t-1".into(),
            host_id: host_id.into(),
            local_port: 5432,
            remote_host: "localhost".into(),
            remote_port: 5432,
            kind: "local".into(),
            auto: true,
        };
        let extras = Extras { themes: vec![theme.clone()], snippets: vec![snippet.clone()], tunnels: vec![tunnel("p-a")] };
        let exported = export(&here, &file, None, extras).unwrap();
        assert_eq!((exported.themes, exported.snippets, exported.tunnels), (1, 1, 1));
        assert_eq!((exported.hosts, exported.secrets, exported.keys), (1, 0, 0));
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("prod.example") && !text.contains("tres-secret"));

        // Same server saved elsewhere under another identifier: updated, not duplicated, local secret kept.
        let there = dir.join("autre").join("hosts.json");
        hosts::upsert(&there, host("p-b", "Ancien nom", "prod.example", HostAuth::Password)).unwrap();
        hosts::upsert(&there, host("p-c", "Sans rapport", "autre.example", HostAuth::Password)).unwrap();
        hosts::set_secret("p-b", "secret local").unwrap();
        let imported = import(&there, &dir.join("keys"), &file, None).unwrap();
        // The tunnel went through "p-a", which is "p-b" on this machine.
        let extras = Extras { themes: vec![theme], snippets: vec![snippet], tunnels: vec![tunnel("p-b")] };
        assert_eq!(imported, Imported { added: 0, updated: 1, secrets: 0, keys: 0, extras });
        let names: Vec<String> = hosts::load(&there).unwrap().into_iter().map(|host| format!("{}={}", host.id, host.name)).collect();
        assert_eq!(names, ["p-b=Prod", "p-c=Sans rapport"]);
        assert_eq!(hosts::secret("p-b").unwrap().as_deref(), Some("secret local"));
    }

    #[test]
    fn foreign_or_hostile_files_are_rejected_without_touching_anything() {
        let dir = scratch("hostile");
        let there = dir.join("hosts.json");
        let keys_dir = dir.join("keys");
        let write = |content: &str| {
            let file = dir.join("entree.json");
            std::fs::write(&file, content).unwrap();
            file
        };
        assert!(matches!(import(&there, &keys_dir, &write("pas du json"), None), Err(ImportError::Other { .. })));
        assert!(matches!(import(&there, &keys_dir, &write(r#"{"amarre":99,"hosts":[]}"#), None), Err(ImportError::Other { .. })));
        let invalid = r#"{"amarre":1,"hosts":[{"id":"x","name":"","address":"a","port":22,"user":"u","auth":{"kind":"password"}}]}"#;
        assert!(matches!(import(&there, &keys_dir, &write(invalid), None), Err(ImportError::Other { .. })));
        // A theme colour ends up in a style sheet: only `#rrggbb` passes.
        let no_port = r#"{"amarre":1,"hosts":[],"tunnels":[{"id":"t","hostId":"h","localPort":0,"remoteHost":"localhost","remotePort":80}]}"#;
        assert!(matches!(import(&there, &keys_dir, &write(no_port), None), Err(ImportError::Other { .. })));
        let odd = r#"{"amarre":1,"hosts":[],"tunnels":[{"id":"t","hostId":"h","localPort":1080,"remoteHost":"","remotePort":0,"kind":"sideways"}]}"#;
        assert!(matches!(import(&there, &keys_dir, &write(odd), None), Err(ImportError::Other { .. })));
        // The same tunnel as a SOCKS proxy is sound: no destination is expected of it.
        let socks = r#"{"tunnels":[{"id":"t","hostId":"h","localPort":1080,"remoteHost":"","remotePort":0,"kind":"dynamic"}]}"#;
        assert!(serde_json::from_str::<Extras>(socks).unwrap().validate().is_ok());
        let styled = r##"{"amarre":1,"hosts":[],"themes":[{"id":"x","name":"x","colors":{"bg":"red;background:url(//example.invalid)"}}]}"##;
        assert!(matches!(import(&there, &keys_dir, &write(styled), None), Err(ImportError::Other { .. })));
        assert!(!there.exists());

        // A malicious identifier or key name never escapes the keys folder.
        let trap = r#"{"amarre":1,"hosts":[{"id":"..\\..\\evil","name":"n","address":"a","port":22,"user":"u","auth":{"kind":"key","path":"x"}}],
            "keys":{"..\\..\\evil":{"name":"..\\..\\..\\piege.txt","content":"k"}}}"#;
        import(&there, &keys_dir, &write(trap), None).unwrap();
        let written: Vec<PathBuf> = std::fs::read_dir(&keys_dir).unwrap().map(|entry| entry.unwrap().path()).collect();
        assert_eq!(written, [keys_dir.join("evil-piege.txt")]);
        assert!(!dir.join("piege.txt").exists() && !dir.parent().unwrap().join("piege.txt").exists());
    }
}
