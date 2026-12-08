//! Export and import of hosts in a file, the only way to move them from one machine to another.
//!
//! Two forms:
//! - plain JSON: hosts and custom themes, never a secret or a key;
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

/// `secrets` and `keys` are indexed by host identifier; empty in a plain export.
#[derive(Serialize, Deserialize)]
struct Bundle {
    amarre: u32,
    hosts: Vec<Host>,
    #[serde(default)]
    secrets: BTreeMap<String, String>,
    #[serde(default)]
    keys: BTreeMap<String, KeyFile>,
    #[serde(default)]
    themes: Vec<Theme>,
}

#[derive(Debug, Serialize)]
pub struct Exported {
    pub hosts: usize,
    pub secrets: usize,
    pub keys: usize,
    pub themes: usize,
    /// Keys that could not be included, with the reason.
    pub missing: Vec<String>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Imported {
    pub added: usize,
    pub updated: usize,
    pub secrets: usize,
    pub keys: usize,
    /// Handed back to the interface, which stores them.
    pub themes: Vec<Theme>,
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

/// Without a passphrase: plain JSON, hosts and themes only. With one: everything, encrypted.
pub fn export(hosts_file: &Path, destination: &Path, passphrase: Option<&str>, themes: Vec<Theme>) -> Result<Exported, String> {
    let hosts = hosts::load(hosts_file)?;
    let mut bundle = Bundle { amarre: FORMAT, hosts, secrets: BTreeMap::new(), keys: BTreeMap::new(), themes };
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
            let recipient = age::scrypt::Recipient::new(SecretString::from(passphrase.to_owned()));
            age::encrypt(&recipient, &plain).map_err(|error| format!("Encryption failed: {error}"))?
        }
    };
    std::fs::write(destination, bytes).map_err(|error| format!("Cannot write export: {error}"))?;
    Ok(Exported { hosts: bundle.hosts.len(), secrets: bundle.secrets.len(), keys: bundle.keys.len(), themes: bundle.themes.len(), missing })
}

/// The imported file comes from outside: its names must never be used as paths as they are.
pub(crate) fn safe_name(text: &str) -> String {
    let kept: String = text.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')).collect();
    kept.trim_matches('.').to_string()
}

/// Merges the file into `hosts_file`. Private keys are written to `keys_dir`
/// and the key path of the hosts that use them points there.
pub fn import(hosts_file: &Path, keys_dir: &Path, source: &Path, passphrase: Option<&str>) -> Result<Imported, ImportError> {
    let bytes = std::fs::read(source).map_err(|error| ImportError::other(format!("Cannot read file: {error}")))?;
    let plain = if bytes.starts_with(AGE_HEADER) {
        let passphrase = passphrase.filter(|typed| !typed.is_empty()).ok_or(ImportError::PassphraseRequired)?;
        let identity = age::scrypt::Identity::new(SecretString::from(passphrase.to_owned()));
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
    for theme in &bundle.themes {
        theme.validate().map_err(ImportError::other)?;
    }

    let mut keys = 0;
    for host in &mut bundle.hosts {
        let Some(key) = bundle.keys.get(&host.id) else { continue };
        let name = format!("{}-{}", safe_name(&host.id), safe_name(&key.name));
        let file = keys_dir.join(name);
        std::fs::create_dir_all(keys_dir)
            .and_then(|()| std::fs::write(&file, &key.content))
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
    let added = merged.iter().filter(|(_, _, added)| *added).count();
    Ok(Imported { added, updated: merged.len() - added, secrets, keys, themes: bundle.themes })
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
            id: id.into(),
            name: name.into(),
            address: address.into(),
            port: 22,
            user: "deploy".into(),
            group: "Clients".into(),
            color: "pink".into(),
            auth,
            jump: None,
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
        assert!(export(&here, &file, Some("court"), Vec::new()).is_err());
        let exported = export(&here, &file, Some("une passphrase longue"), Vec::new()).unwrap();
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
        assert_eq!(imported, Imported { added: 3, updated: 0, secrets: 2, keys: 1, themes: Vec::new() });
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
        let exported = export(&here, &file, None, vec![theme.clone()]).unwrap();
        assert_eq!(exported.themes, 1);
        assert_eq!((exported.hosts, exported.secrets, exported.keys), (1, 0, 0));
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("prod.example") && !text.contains("tres-secret"));

        // Same server saved elsewhere under another identifier: updated, not duplicated, local secret kept.
        let there = dir.join("autre").join("hosts.json");
        hosts::upsert(&there, host("p-b", "Ancien nom", "prod.example", HostAuth::Password)).unwrap();
        hosts::upsert(&there, host("p-c", "Sans rapport", "autre.example", HostAuth::Password)).unwrap();
        hosts::set_secret("p-b", "secret local").unwrap();
        let imported = import(&there, &dir.join("keys"), &file, None).unwrap();
        assert_eq!(imported, Imported { added: 0, updated: 1, secrets: 0, keys: 0, themes: vec![theme] });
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
