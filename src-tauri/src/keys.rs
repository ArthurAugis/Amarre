//! Keychain: private keys kept as plain files in `%APPDATA%\amarre\keys\`.
//! A host refers to a key by its path, so keys from anywhere else on disk keep working.

use std::path::{Path, PathBuf};

use russh::keys::ssh_key::LineEnding;
use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::keys::{self, HashAlg, PrivateKey, PublicKey};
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

const PPK_HEADER: &str = "PuTTY-User-Key-File-";

/// OpenSSH keys expose their public half even when encrypted; legacy PEM and PuTTY keys are read only when unencrypted.
fn parse(text: &str) -> Option<PrivateKey> {
    PrivateKey::from_openssh(text).ok().or_else(|| keys::decode_secret_key(text, None).ok())
}

/// The public half of a PuTTY key, which stays in clear text even when the private half is encrypted.
fn ppk_public(text: &str) -> Option<PublicKey> {
    let mut lines = text.lines();
    let (_, algorithm) = lines.next()?.strip_prefix(PPK_HEADER)?.split_once(": ")?;
    let count: usize = lines.find_map(|line| line.strip_prefix("Public-Lines: "))?.trim().parse().ok()?;
    let blob: String = lines.take(count).collect();
    PublicKey::from_openssh(&format!("{algorithm} {blob}")).ok()
}

fn info(file: &Path) -> Option<KeyInfo> {
    let text = std::fs::read_to_string(file).ok()?;
    let key = parse(&text);
    let public = key.as_ref().map(|key| key.public_key().clone()).or_else(|| ppk_public(&text));
    let public = public.as_ref();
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
    if parse(&text).is_none() && !text.contains("PRIVATE KEY-----") && ppk_public(&text).is_none() {
        return Err(String::from("Not a private key: OpenSSH, PEM or PuTTY (.ppk) format expected"));
    }
    let file = dir.join(&name);
    if file.exists() {
        return Err(format!("A key named {name} already exists"));
    }
    std::fs::create_dir_all(dir).and_then(|()| crate::hosts::write_private(&file, text)).map_err(|error| format!("Cannot write key: {error}"))?;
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

/// Shell command that authorises `public` for the account it runs as, like `ssh-copy-id`:
/// the key is appended to `~/.ssh/authorized_keys` unless already there. It prints `added` or `present`.
pub fn deploy_command(public: &str, name: &str) -> Result<String, String> {
    // Only what cannot break out of the quotes: the two fields of an OpenSSH public key, and a name already made safe.
    let safe = |text: &str| !text.is_empty() && text.chars().all(|c| c.is_ascii_alphanumeric() || "+/=-@._".contains(c));
    let mut fields = public.split_whitespace();
    let (Some(kind), Some(blob)) = (fields.next(), fields.next()) else {
        return Err(String::from("The public half of this key cannot be read"));
    };
    let name = crate::bundle::safe_name(name);
    if !safe(kind) || !safe(blob) || !safe(&name) {
        return Err(String::from("The public half of this key cannot be read"));
    }
    let file = "~/.ssh/authorized_keys";
    Ok(format!(
        "umask 077; mkdir -p ~/.ssh && touch {file} && if grep -qF '{kind} {blob}' {file}; then echo present; \
         else [ -z \"$(tail -c1 {file})\" ] || echo >> {file}; echo '{kind} {blob} {name}' >> {file} && echo added; fi"
    ))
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

    #[test]
    fn the_deploy_command_quotes_only_what_is_safe() {
        let command = deploy_command("ssh-ed25519 AAAAC3Nza+/= user@pc", "prod key").unwrap();
        assert!(command.contains("grep -qF 'ssh-ed25519 AAAAC3Nza+/=' ~/.ssh/authorized_keys"));
        assert!(command.contains("echo 'ssh-ed25519 AAAAC3Nza+/= prodkey' >> ~/.ssh/authorized_keys"));
        assert!(deploy_command("", "k").is_err(), "an encrypted PEM key has no public half to deploy");
        assert!(deploy_command("ssh-ed25519 AAAA'; rm -rf ~; '", "k").is_err());
        assert!(deploy_command("ssh-ed25519 AAAA$(id)", "k").is_err());
    }

    // Public test keys of the ssh-key crate, written by puttygen. Same key twice; the passphrase of the second is "123".
    const PPK: &str = "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nComment: user@example.com\nPublic-Lines: 2\n\
AAAAC3NzaC1lZDI1NTE5AAAAILM+rvN+ot98qgEN796jTiQfZfG1KaT0PtFDJ/XF\nSqti\nPrivate-Lines: 1\n\
AAAAILYGwiLRDBba4WxwpNRRc0cuxhfgXGVpINJuVsCPtZHt\n\
Private-MAC: 94140d0344fad6aa1bf7b71e9c93db11ccac8a232f8a51e11c024869d608c82d\n";
    const PPK_ENCRYPTED: &str = "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: aes256-cbc\nComment: user@example.com\nPublic-Lines: 2\n\
AAAAC3NzaC1lZDI1NTE5AAAAILM+rvN+ot98qgEN796jTiQfZfG1KaT0PtFDJ/XF\nSqti\nKey-Derivation: Argon2id\nArgon2-Memory: 8192\n\
Argon2-Passes: 34\nArgon2-Parallelism: 1\nArgon2-Salt: 63d1d43f7bf7700720496646a2f5ec17\nPrivate-Lines: 1\n\
DyWtExZ3dxFutnb12tIwXBC6kWdozrvP+r6faHKBGDb4+qEar9XBiC0BmGySMHUi\n\
Private-MAC: 52fd00d4ef47ebc506e4e709486c0c6bc0606e24fe2c6cb1b3d168f4da238a66\n";

    #[test]
    fn putty_keys_are_stored_as_they_are_and_usable_to_connect() {
        let dir = std::env::temp_dir().join(format!("amarre-ppk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        // Pasted from Windows: the line endings do not matter.
        let plain = add(&dir, "plain.ppk", &PPK.replace('\n', "\r\n")).unwrap();
        assert!(plain.public.starts_with("ssh-ed25519 ") && plain.algorithm == "ssh-ed25519" && !plain.encrypted);
        assert!(keys::load_secret_key(&plain.path, None).is_ok());

        // Encrypted: the public half is still listed, the private one needs the passphrase.
        let locked = add(&dir, "locked.ppk", PPK_ENCRYPTED).unwrap();
        assert!(locked.encrypted);
        assert_eq!(locked.fingerprint, plain.fingerprint);
        assert!(keys::load_secret_key(&locked.path, None).is_err());
        assert!(keys::load_secret_key(&locked.path, Some("wrong")).is_err());
        let opened = keys::load_secret_key(&locked.path, Some("123")).unwrap();
        assert_eq!(opened.public_key().fingerprint(HashAlg::Sha256).to_string(), plain.fingerprint);

        assert!(add(&dir, "cut.ppk", "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\n").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
