//! Keychain: private keys kept as plain files in `%APPDATA%\amarre\keys\`.
//! A host refers to a key by its path, so keys from anywhere else on disk keep working.

use std::path::{Path, PathBuf};

use russh::keys::ssh_key::LineEnding;
use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::keys::{self, HashAlg, PrivateKey};
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyInfo {
    pub name: String,
    pub path: String,
    /// Empty when the key cannot be read without its passphrase (encrypted PEM).
    pub algorithm: String,
    pub public: String,
    pub fingerprint: String,
    pub encrypted: bool,
}

pub fn default_dir() -> Result<PathBuf, String> {
    crate::hosts::default_file().map(|file| file.with_file_name("keys"))
}

/// OpenSSH keys expose their public half even when encrypted; legacy PEM only when unencrypted.
fn parse(text: &str) -> Option<PrivateKey> {
    PrivateKey::from_openssh(text).ok().or_else(|| keys::decode_secret_key(text, None).ok())
}

fn info(file: &Path) -> Option<KeyInfo> {
    let text = std::fs::read_to_string(file).ok()?;
    let key = parse(&text);
    let public = key.as_ref().map(|key| key.public_key());
    Some(KeyInfo {
        name: file.file_name()?.to_string_lossy().into_owned(),
        path: file.to_string_lossy().into_owned(),
        algorithm: public.map(|public| public.algorithm().to_string()).unwrap_or_default(),
        public: public.and_then(|public| public.to_openssh().ok()).unwrap_or_default(),
        fingerprint: public.map(|public| public.fingerprint(HashAlg::Sha256).to_string()).unwrap_or_default(),
        encrypted: key.is_none_or(|key| key.is_encrypted()),
    })
}

pub fn list(dir: &Path) -> Result<Vec<KeyInfo>, String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("Cannot read the keychain: {error}")),
    };
    let mut found: Vec<KeyInfo> = entries.flatten().filter_map(|entry| info(&entry.path())).collect();
    found.sort_by_key(|key| key.name.to_lowercase());
    Ok(found)
}

/// Stores a pasted or imported private key. Never overwrites an existing one.
pub fn add(dir: &Path, name: &str, text: &str) -> Result<KeyInfo, String> {
    let name = crate::bundle::safe_name(name);
    if name.is_empty() {
        return Err(String::from("Key name required (letters, digits, dot, dash, underscore)"));
    }
    let text = format!("{}\n", text.trim().replace("\r\n", "\n"));
    if parse(&text).is_none() && !text.contains("PRIVATE KEY-----") {
        return Err(String::from("Not a private key: OpenSSH or PEM format expected"));
    }
    let file = dir.join(&name);
    if file.exists() {
        return Err(format!("A key named {name} already exists"));
    }
    std::fs::create_dir_all(dir).and_then(|()| std::fs::write(&file, text)).map_err(|error| format!("Cannot write key: {error}"))?;
    info(&file).ok_or_else(|| String::from("Cannot read key"))
}

/// A new Ed25519 key, as `ssh-keygen -t ed25519`. An empty passphrase leaves the file unencrypted;
/// otherwise it is encrypted the OpenSSH way (AES-256-CTR, bcrypt-pbkdf) and the passphrase is kept nowhere.
pub fn generate(dir: &Path, name: &str, passphrase: &str) -> Result<KeyInfo, String> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|error| format!("No system randomness: {error}"))?;
    let key = PrivateKey::from(Ed25519Keypair::from_seed(&seed));
    seed.fill(0);
    let key = match passphrase {
        "" => key,
        passphrase => key.encrypt(&mut keys::key::safe_rng(), passphrase).map_err(|error| format!("Cannot encrypt key: {error}"))?,
    };
    let text = key.to_openssh(LineEnding::LF).map_err(|error| format!("Cannot encode key: {error}"))?;
    add(dir, name, &text)
}

pub fn remove(dir: &Path, name: &str) -> Result<(), String> {
    std::fs::remove_file(dir.join(crate::bundle::safe_name(name))).map_err(|error| format!("Cannot delete key: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_generated_listed_imported_and_removed() {
        let dir = std::env::temp_dir().join(format!("amarre-keys-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(list(&dir).unwrap().is_empty());

        let made = generate(&dir, "prod key", "").unwrap();
        assert_eq!(made.name, "prodkey");
        assert!(made.public.starts_with("ssh-ed25519 ") && made.fingerprint.starts_with("SHA256:") && !made.encrypted);
        assert!(keys::load_secret_key(&made.path, None).is_ok(), "a generated key must be usable to connect");
        assert_ne!(generate(&dir, "other", "").unwrap().public, made.public);

        assert!(generate(&dir, "prodkey", "").is_err(), "never overwrite a key");

        let locked = generate(&dir, "locked", "correct horse").unwrap();
        assert!(locked.encrypted && locked.public.starts_with("ssh-ed25519 "), "an encrypted key still shows its public half");
        assert!(keys::load_secret_key(&locked.path, None).is_err());
        assert!(keys::load_secret_key(&locked.path, Some("wrong")).is_err());
        assert!(keys::load_secret_key(&locked.path, Some("correct horse")).is_ok());
        remove(&dir, "locked").unwrap();
        assert!(add(&dir, "junk", "not a key").is_err());
        assert!(add(&dir, "..", "x").is_err());
        let pasted = std::fs::read_to_string(&made.path).unwrap().replace('\n', "\r\n");
        assert_eq!(add(&dir, "pasted", &pasted).unwrap().fingerprint, made.fingerprint);

        let names: Vec<String> = list(&dir).unwrap().into_iter().map(|key| key.name).collect();
        assert_eq!(names, ["other", "pasted", "prodkey"]);
        remove(&dir, "pasted").unwrap();
        assert_eq!(list(&dir).unwrap().len(), 2);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
