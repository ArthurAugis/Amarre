//! One set of operations for the local disk and for an SFTP server.
//! The transfer engine and the file panes only know `Fs`.

#[cfg(any(windows, test))]
use std::path::Path;
#[cfg(windows)]
use std::path::{Component, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use russh_sftp::client::SftpSession;
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncWrite};

use crate::ssh::Connection;

pub type Reader = Box<dyn AsyncRead + Send + Unpin>;
pub type Writer = Box<dyn AsyncWrite + Send + Unpin>;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    File,
    Dir,
    Symlink,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    pub kind: Kind,
    pub size: u64,
    /// Seconds since 1970.
    pub modified: Option<u64>,
    /// POSIX permission bits; absent on a Windows disk.
    pub mode: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct Entry {
    pub name: String,
    #[serde(flatten)]
    pub meta: Meta,
}

pub struct RemoteFs {
    pub sftp: SftpSession,
    /// The SFTP session lives as long as the SSH connection is not dropped.
    pub connection: Connection,
}

impl RemoteFs {
    /// Writes `bytes` beside the file, then puts the result in its place in one step, with the same permissions.
    /// `false`, with nothing changed, when that would not leave an equivalent file: a link, another owner,
    /// a folder that takes no new file, a server without `posix-rename`. The caller then writes in place.
    // Limitation: the file becomes a new one on the disk. ACLs and hard links do not follow, nor does a container
    // that mounts this single file: it keeps reading the old one until it restarts.
    async fn replace(&self, path: &str, bytes: &[u8]) -> Result<bool, String> {
        let Ok(old) = self.sftp.symlink_metadata(path).await else { return Ok(false) };
        if old.is_symlink() || old.is_dir() {
            return Ok(false);
        }
        let (folder, name) = path.rsplit_once('/').map_or((String::new(), path), |(folder, name)| (format!("{folder}/"), name));
        let stamp = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |age| age.as_nanos());
        let beside = format!("{folder}.{name}.{stamp:x}.amarre");
        // Private until it has the permissions of the original: it may hold secrets.
        let private = FileAttributes { permissions: Some(0o600), ..FileAttributes::empty() };
        let flags = OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE;
        let Ok(file) = self.sftp.open_with_flags_and_attributes(&beside, flags, private).await else { return Ok(false) };
        let result = self.fill_and_swap(file, &beside, path, &old, bytes).await;
        if !matches!(result, Ok(true)) {
            // After a lost connection it stays there, under its own name.
            let _ = self.sftp.remove_file(&beside).await;
        }
        result
    }

    async fn fill_and_swap(
        &self,
        mut file: russh_sftp::client::fs::File,
        beside: &str,
        path: &str,
        old: &FileAttributes,
        bytes: &[u8],
    ) -> Result<bool, String> {
        use tokio::io::AsyncWriteExt;
        file.write_all(bytes).await.map_err(text)?;
        file.shutdown().await.map_err(text)?;
        let mode = FileAttributes { permissions: old.permissions.map(|bits| bits & 0o7777), ..FileAttributes::empty() };
        if self.sftp.set_metadata(beside, mode).await.is_err() {
            return Ok(false);
        }
        let new = self.sftp.symlink_metadata(beside).await.map_err(text)?;
        if (new.uid, new.gid) != (old.uid, old.gid) || new.size != Some(bytes.len() as u64) {
            return Ok(false);
        }
        match self.sftp.posix_rename(beside, path).await {
            Ok(done) => Ok(done),
            Err(SftpError::Status(_)) => Ok(false),
            Err(error) => Err(text(error)),
        }
    }
}

#[derive(Clone)]
pub enum Fs {
    Local,
    Remote(Arc<RemoteFs>),
    /// What the user picked in the file picker of Android: only read, written and listed by the transfers.
    #[cfg(target_os = "android")]
    Phone,
}

/// A whole file chosen in a file dialog. On Android, what the picker gives is no path of the disk.
/// Not on the main thread there (see `phone::open_blocking`).
pub fn read_chosen(path: &std::path::Path) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "android")]
    if let Some(picked) = path.to_str().filter(|path| path.starts_with("content://")) {
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut crate::phone::open_blocking(picked, false)?, &mut bytes).map_err(text)?;
        return Ok(bytes);
    }
    std::fs::read(path).map_err(text)
}

/// Writes a whole file where a file dialog said to; the counterpart of `read_chosen`.
pub fn write_chosen(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    #[cfg(target_os = "android")]
    if let Some(picked) = path.to_str().filter(|path| path.starts_with("content://")) {
        return std::io::Write::write_all(&mut crate::phone::open_blocking(picked, true)?, bytes).map_err(text);
    }
    std::fs::write(path, bytes).map_err(text)
}

/// Largest file the built-in editor opens.
const EDIT_LIMIT: u64 = 2 * 1024 * 1024;

fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

/// Never asked by the interface: the files of the phone have no pane, they are only sent and received.
#[cfg(target_os = "android")]
fn not_on_phone<T>() -> Result<T, String> {
    Err(String::from("not possible in the storage of the phone"))
}

fn absent(error: &SftpError) -> bool {
    matches!(error, SftpError::Status(status) if status.status_code == StatusCode::NoSuchFile)
}

fn remote_meta(attrs: &FileAttributes) -> Meta {
    let kind = if attrs.is_symlink() {
        Kind::Symlink
    } else if attrs.is_dir() {
        Kind::Dir
    } else {
        Kind::File
    };
    Meta { kind, size: attrs.size.unwrap_or(0), modified: attrs.mtime.map(u64::from), mode: attrs.permissions.map(|bits| bits & 0o7777) }
}

fn local_meta(meta: &std::fs::Metadata) -> Meta {
    // A junction counts as a link: `is_symlink` covers both.
    let kind = if meta.file_type().is_symlink() {
        Kind::Symlink
    } else if meta.is_dir() {
        Kind::Dir
    } else {
        Kind::File
    };
    let modified = meta.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok());
    #[cfg(unix)]
    let mode = Some(std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o7777);
    #[cfg(not(unix))]
    let mode = None;
    Meta { kind, size: meta.len(), modified: modified.map(|age| age.as_secs()), mode }
}

fn local_stat(result: std::io::Result<std::fs::Metadata>) -> Result<Option<Meta>, String> {
    match result {
        Ok(meta) => Ok(Some(local_meta(&meta))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(text(error)),
    }
}

/// Resolves `..` without touching the disk.
#[cfg(windows)]
fn lexical(path: &Path) -> PathBuf {
    let mut clean = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                clean.pop();
            }
            Component::CurDir => {}
            other => clean.push(other),
        }
    }
    clean
}

impl Fs {
    pub fn separator(&self) -> &'static str {
        match self {
            Fs::Local => std::path::MAIN_SEPARATOR_STR,
            Fs::Remote(_) => "/",
            #[cfg(target_os = "android")]
            Fs::Phone => "/",
        }
    }

    pub fn join(&self, dir: &str, name: &str) -> String {
        if dir.ends_with(['/', '\\']) { format!("{dir}{name}") } else { format!("{dir}{}{name}", self.separator()) }
    }

    pub async fn home(&self) -> Result<String, String> {
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => not_on_phone(),
            Fs::Local => std::env::home_dir().map(|home| home.to_string_lossy().into_owned()).ok_or_else(|| String::from("User folder not found")),
            Fs::Remote(remote) => remote.sftp.canonicalize(".").await.map_err(text),
        }
    }

    /// Without following links. `None` when the path does not exist.
    pub async fn lstat(&self, path: &str) -> Result<Option<Meta>, String> {
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => crate::phone::stat(path).await,
            Fs::Local => local_stat(tokio::fs::symlink_metadata(path).await),
            Fs::Remote(remote) => match remote.sftp.symlink_metadata(path).await {
                Ok(attrs) => Ok(Some(remote_meta(&attrs))),
                Err(error) if absent(&error) => Ok(None),
                Err(error) => Err(text(error)),
            },
        }
    }

    /// Following links. `None` when the path, or the link target, does not exist.
    pub async fn stat(&self, path: &str) -> Result<Option<Meta>, String> {
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => crate::phone::stat(path).await,
            Fs::Local => local_stat(tokio::fs::metadata(path).await),
            Fs::Remote(remote) => match remote.sftp.metadata(path).await {
                Ok(attrs) => Ok(Some(remote_meta(&attrs))),
                Err(error) if absent(&error) => Ok(None),
                Err(error) => Err(text(error)),
            },
        }
    }

    /// Links are listed as links, not as their target. Locally, an empty path lists the drives (the root, off Windows).
    pub async fn list(&self, dir: &str) -> Result<Vec<Entry>, String> {
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => crate::phone::list(dir).await,
            Fs::Local if dir.is_empty() => {
                #[cfg(windows)]
                let roots = ('A'..='Z').map(|letter| format!("{letter}:\\")).filter(|drive| Path::new(drive).exists());
                #[cfg(not(windows))]
                let roots = std::iter::once(String::from("/"));
                Ok(roots.map(|name| Entry { name, meta: Meta { kind: Kind::Dir, size: 0, modified: None, mode: None } }).collect())
            }
            Fs::Local => {
                let mut entries = Vec::new();
                let mut reader = tokio::fs::read_dir(dir).await.map_err(text)?;
                while let Some(entry) = reader.next_entry().await.map_err(text)? {
                    // `DirEntry::metadata` does not follow links.
                    if let Ok(meta) = entry.metadata().await {
                        entries.push(Entry { name: entry.file_name().to_string_lossy().into_owned(), meta: local_meta(&meta) });
                    }
                }
                Ok(entries)
            }
            Fs::Remote(remote) => Ok(remote
                .sftp
                .read_dir(dir)
                .await
                .map_err(text)?
                .map(|entry| Entry { name: entry.file_name(), meta: remote_meta(&entry.metadata()) })
                .filter(|entry| entry.name != "." && entry.name != "..")
                .collect()),
        }
    }

    pub async fn read_link(&self, path: &str) -> Result<String, String> {
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => not_on_phone(),
            Fs::Local => {
                let target = tokio::fs::read_link(path).await.map_err(text)?;
                let target = target.to_string_lossy();
                // A junction returns its target as `\??\C:\...`.
                Ok(target.strip_prefix("\\??\\").unwrap_or(&target).to_string())
            }
            Fs::Remote(remote) => remote.sftp.read_link(path).await.map_err(text),
        }
    }

    /// No attribute is sent to the server: the remote umask decides the permissions.
    pub async fn make_dir(&self, path: &str) -> Result<(), String> {
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => crate::phone::make_dir(path).await,
            Fs::Local => tokio::fs::create_dir(path).await.map_err(text),
            Fs::Remote(remote) => remote.sftp.create_dir(path).await.map_err(text),
        }
    }

    /// Creates `link` pointing to `target` (path relative to the link's folder). Returns the kind of link created.
    pub async fn make_link(&self, target: &str, link: &str, target_is_dir: bool) -> Result<&'static str, String> {
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => not_on_phone(),
            #[cfg(windows)]
            Fs::Local => {
                use std::os::windows::fs::{symlink_dir, symlink_file};
                let created = if target_is_dir { symlink_dir(target, link) } else { symlink_file(target, link) };
                match created {
                    Ok(()) => Ok("symbolic link"),
                    // Without Developer Mode or administrator rights, Windows refuses symbolic links.
                    // A junction needs no privilege, but only works for a folder and stores an absolute path.
                    Err(_) if target_is_dir => {
                        let folder = Path::new(link).parent().unwrap_or(Path::new(""));
                        junction::create(lexical(&folder.join(target)), link).map(|()| "junction").map_err(text)
                    }
                    Err(error) => Err(format!("{error} (a link to a file requires Windows Developer Mode)")),
                }
            }
            #[cfg(not(windows))]
            Fs::Local => {
                let _ = target_is_dir;
                std::os::unix::fs::symlink(target, link).map(|()| "symbolic link").map_err(text)
            }
            Fs::Remote(remote) => {
                // Note: OpenSSH argument order (target then link), the reverse of the SFTP standard.
                // A server following the standard to the letter would create the link backwards; the read-back below detects it.
                remote.sftp.symlink(target, link).await.map_err(text)?;
                match self.read_link(link).await {
                    Ok(read) if read == target => Ok("symbolic link"),
                    _ => Err(String::from("the server did not create the expected link")),
                }
            }
        }
    }

    /// Removes a link without touching its target.
    pub async fn remove_link(&self, path: &str) -> Result<(), String> {
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => not_on_phone(),
            // A folder link or a junction is removed like an empty folder.
            Fs::Local => match tokio::fs::remove_dir(path).await {
                Ok(()) => Ok(()),
                Err(_) => tokio::fs::remove_file(path).await.map_err(text),
            },
            Fs::Remote(remote) => remote.sftp.remove_file(path).await.map_err(text),
        }
    }

    pub async fn reader(&self, path: &str) -> Result<Reader, String> {
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => Ok(Box::new(crate::phone::open(path, false).await?)),
            Fs::Local => Ok(Box::new(tokio::fs::File::open(path).await.map_err(text)?)),
            Fs::Remote(remote) => Ok(Box::new(remote.sftp.open(path).await.map_err(text)?)),
        }
    }

    /// Creates the file or empties it. An existing remote file keeps its permissions:
    /// it is reopened as it is, with no attribute sent.
    pub async fn writer(&self, path: &str) -> Result<Writer, String> {
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => Ok(Box::new(crate::phone::open(path, true).await?)),
            Fs::Local => Ok(Box::new(tokio::fs::File::create(path).await.map_err(text)?)),
            Fs::Remote(remote) => {
                let flags = OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE;
                Ok(Box::new(remote.sftp.open_with_flags(path, flags).await.map_err(text)?))
            }
        }
    }

    /// A text file, for the built-in editor, with the modification time it had. Refuses what the editor would
    /// damage or choke on: anything but UTF-8, and files over `EDIT_LIMIT`.
    pub async fn read_text(&self, path: &str) -> Result<(String, Option<u64>), String> {
        use tokio::io::AsyncReadExt;
        let too_large = || format!("Too large for the built-in editor ({} MB at most)", EDIT_LIMIT / 1024 / 1024);
        let meta = self.stat(path).await?.ok_or("File not found")?;
        if meta.kind != Kind::File {
            return Err(String::from("Not a file"));
        }
        if meta.size > EDIT_LIMIT {
            return Err(too_large());
        }
        let mut bytes = Vec::new();
        // The announced size is not trusted: reading stops just past the limit.
        self.reader(path).await?.take(EDIT_LIMIT + 1).read_to_end(&mut bytes).await.map_err(text)?;
        if bytes.len() as u64 > EDIT_LIMIT {
            return Err(too_large());
        }
        let content = String::from_utf8(bytes).map_err(|_| String::from("Not a UTF-8 text file: the built-in editor would damage it"))?;
        Ok((content, meta.modified))
    }

    /// Replaces the content of a text file and returns its new modification time. `expected`: the time it had
    /// when it was read; when the file has changed since, nothing is written and `None` is returned.
    /// On a server that can, the file is replaced at once: a connection lost midway leaves the old content whole.
    pub async fn write_text(&self, path: &str, content: &str, expected: Option<Option<u64>>) -> Result<Option<Option<u64>>, String> {
        use tokio::io::AsyncWriteExt;
        if let Some(expected) = expected
            && self.stat(path).await?.and_then(|meta| meta.modified) != expected
        {
            return Ok(None);
        }
        let replaced = match self {
            Fs::Remote(remote) => remote.replace(path, content.as_bytes()).await?,
            _ => false,
        };
        if !replaced {
            let mut file = self.writer(path).await?;
            file.write_all(content.as_bytes()).await.map_err(text)?;
            file.shutdown().await.map_err(text)?;
        }
        Ok(Some(self.stat(path).await?.and_then(|meta| meta.modified)))
    }

    /// Carries over the source's modification time; only times are sent, never permissions.
    pub async fn set_modified(&self, path: &str, seconds: u64) -> Result<(), String> {
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => not_on_phone(),
            Fs::Local => {
                let file = std::fs::File::options().write(true).open(path).map_err(text)?;
                file.set_modified(UNIX_EPOCH + Duration::from_secs(seconds)).map_err(text)
            }
            Fs::Remote(remote) => {
                let stamp = u32::try_from(seconds).ok();
                let attrs = FileAttributes { atime: stamp, mtime: stamp, ..FileAttributes::empty() };
                remote.sftp.set_metadata(path, attrs).await.map_err(text)
            }
        }
    }

    pub async fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        if self.lstat(to).await?.is_some() {
            return Err(String::from("This name is already taken"));
        }
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => not_on_phone(),
            Fs::Local => tokio::fs::rename(from, to).await.map_err(text),
            Fs::Remote(remote) => remote.sftp.rename(from, to).await.map_err(text),
        }
    }

    /// On a server, and on this computer when its disk has POSIX permissions.
    pub async fn chmod(&self, path: &str, mode: u32) -> Result<(), String> {
        match self {
            #[cfg(target_os = "android")]
            Fs::Phone => not_on_phone(),
            #[cfg(unix)]
            Fs::Local => {
                let permissions = std::os::unix::fs::PermissionsExt::from_mode(mode & 0o7777);
                tokio::fs::set_permissions(path, permissions).await.map_err(text)
            }
            #[cfg(not(unix))]
            Fs::Local => Err(String::from("POSIX permissions do not exist locally")),
            Fs::Remote(remote) => {
                let attrs = FileAttributes { permissions: Some(mode & 0o7777), ..FileAttributes::empty() };
                remote.sftp.set_metadata(path, attrs).await.map_err(text)
            }
        }
    }

    /// Total size in bytes and number of the files under the folder `path`. Links are neither followed nor counted.
    // Limitation: one listing per folder, without a way to cancel; a huge remote tree takes as long as it takes.
    pub async fn size(&self, path: &str) -> Result<(u64, u64), String> {
        let mut total = (0, 0);
        for entry in self.list(path).await? {
            match entry.meta.kind {
                Kind::File => total = (total.0 + entry.meta.size, total.1 + 1),
                Kind::Dir => {
                    let inner = Box::pin(self.size(&self.join(path, &entry.name))).await?;
                    total = (total.0 + inner.0, total.1 + inner.1);
                }
                Kind::Symlink => {}
            }
        }
        Ok(total)
    }

    /// Deletion of a file or a whole folder: to the Recycle Bin on this computer, permanent on a server.
    /// A link is removed without its target being visited.
    /// `removed` is called for each file or link deleted on a server; the bin takes a folder at once.
    pub async fn remove(&self, path: &str, removed: &(dyn Fn() + Send + Sync)) -> Result<(), String> {
        // The end-to-end tests set the variable: their files must not pile up in the user's bin.
        if matches!(self, Fs::Local) && std::env::var_os("AMARRE_NO_BIN").is_none() {
            return match self.lstat(path).await? {
                None => Ok(()),
                Some(meta) if meta.kind == Kind::Symlink => self.remove_link(path).await,
                Some(_) => {
                    let path = path.to_owned();
                    tokio::task::spawn_blocking(move || recycle(&path)).await.map_err(text)?
                }
            };
        }
        self.erase(path, removed).await
    }

    /// Recursive and permanent deletion.
    async fn erase(&self, path: &str, removed: &(dyn Fn() + Send + Sync)) -> Result<(), String> {
        let Some(meta) = self.lstat(path).await? else {
            return Ok(());
        };
        let outcome = match (meta.kind, self) {
            (Kind::Symlink, _) => self.remove_link(path).await,
            (Kind::File, Fs::Local) => tokio::fs::remove_file(path).await.map_err(text),
            (Kind::File, Fs::Remote(remote)) => remote.sftp.remove_file(path).await.map_err(text),
            #[cfg(target_os = "android")]
            (_, Fs::Phone) => not_on_phone(),
            (Kind::Dir, _) => {
                for entry in self.list(path).await? {
                    Box::pin(self.erase(&self.join(path, &entry.name), removed)).await?;
                }
                return match self {
                    Fs::Local => tokio::fs::remove_dir(path).await.map_err(text),
                    Fs::Remote(remote) => remote.sftp.remove_dir(path).await.map_err(text),
                    #[cfg(target_os = "android")]
                    Fs::Phone => not_on_phone(),
                };
            }
        };
        outcome.map(|()| removed())
    }
}

/// Sends a file or a folder of this computer to the trash of the desktop (freedesktop.org Trash).
#[cfg(target_os = "linux")]
fn recycle(path: &str) -> Result<(), String> {
    trash::delete(path).map_err(|error| format!("Cannot move to the trash: {error}"))
}

/// Android has no trash: refused, rather than deleted for good behind an interface that promises a trash.
#[cfg(target_os = "android")]
fn recycle(_path: &str) -> Result<(), String> {
    Err(String::from("Android has no trash: this file cannot be deleted from here"))
}

/// Sends a file or a folder of this computer to the Recycle Bin, without any window of the shell.
#[cfg(windows)]
// Limitation: what the bin cannot hold (network drive, item larger than the bin) is deleted for good, as the shell
// does once its warning is accepted; that warning is not shown here.
fn recycle(path: &str) -> Result<(), String> {
    use windows::Win32::UI::Shell::{FO_DELETE, FOF_ALLOWUNDO, FOF_NO_UI, SHFILEOPSTRUCTW, SHFileOperationW};
    // The shell wants a full path with backslashes, ended by two zeros (it is a list of paths).
    let from: Vec<u16> = path.replace('/', "\\").encode_utf16().chain([0, 0]).collect();
    let mut operation = SHFILEOPSTRUCTW {
        wFunc: FO_DELETE,
        pFrom: windows::core::PCWSTR(from.as_ptr()),
        fFlags: (FOF_ALLOWUNDO.0 | FOF_NO_UI.0) as u16,
        ..Default::default()
    };
    let code = unsafe { SHFileOperationW(&mut operation) };
    if code != 0 || operation.fAnyOperationsAborted.as_bool() {
        return Err(format!("Cannot move to the Recycle Bin (shell error {code})"));
    }
    Ok(())
}

/// For the tests: a link to a folder that needs no privilege (a junction on Windows, a symbolic link elsewhere).
#[cfg(test)]
pub fn link_dir(target: &Path, link: &Path) {
    #[cfg(windows)]
    junction::create(target, link).unwrap();
    #[cfg(not(windows))]
    std::os::unix::fs::symlink(target, link).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn text_files_are_read_and_written_back_unless_changed_meanwhile() {
        let dir = std::env::temp_dir().join(format!("amarre-edit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = |name: &str| dir.join(name).to_string_lossy().into_owned();
        std::fs::write(path("a.txt"), "one\r\ntwo").unwrap();
        std::fs::write(path("binary"), [0xff, 0xfe, 0x00]).unwrap();
        std::fs::File::create(path("huge")).unwrap().set_len(EDIT_LIMIT + 1).unwrap();

        let (content, modified) = Fs::Local.read_text(&path("a.txt")).await.unwrap();
        assert_eq!(content, "one\r\ntwo");
        assert!(Fs::Local.read_text(&path("binary")).await.unwrap_err().contains("UTF-8"));
        assert!(Fs::Local.read_text(&path("huge")).await.unwrap_err().contains("Too large"));
        assert!(Fs::Local.read_text(&path("absent")).await.is_err());
        assert!(Fs::Local.read_text(&dir.to_string_lossy()).await.is_err());

        // Changed by someone else since it was read: left alone, then overwritten on demand.
        let stale = Some(modified.map(|seconds| seconds - 60));
        assert_eq!(Fs::Local.write_text(&path("a.txt"), "mine", stale).await.unwrap(), None);
        assert_eq!(std::fs::read_to_string(path("a.txt")).unwrap(), "one\r\ntwo");
        assert!(Fs::Local.write_text(&path("a.txt"), "mine", Some(modified)).await.unwrap().is_some());
        assert!(Fs::Local.write_text(&path("a.txt"), "forced", None).await.unwrap().is_some());
        assert_eq!(std::fs::read_to_string(path("a.txt")).unwrap(), "forced");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn local_removal_is_recursive_and_never_follows_a_link() {
        let dir = std::env::temp_dir().join(format!("amarre-fsys-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("gone/sub")).unwrap();
        std::fs::create_dir_all(dir.join("kept")).unwrap();
        std::fs::write(dir.join("gone/sub/file.txt"), "x").unwrap();
        std::fs::write(dir.join("kept/data.txt"), "x").unwrap();
        link_dir(&dir.join("kept"), &dir.join("gone/link"));

        // Measured before it goes: the two files of the tree, not what the link leads to.
        std::fs::write(dir.join("gone/top.txt"), "four").unwrap();
        assert_eq!(Fs::Local.size(&dir.join("gone").to_string_lossy()).await.unwrap(), (5, 2));
        // Each file and the link are counted as they go, for the progress of the deletion.
        let removed = std::sync::atomic::AtomicU32::new(0);
        let count = || {
            removed.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        };
        Fs::Local.erase(&dir.join("gone").to_string_lossy(), &count).await.unwrap();
        assert_eq!(removed.into_inner(), 3);
        assert!(!dir.join("gone").exists());
        assert!(dir.join("kept/data.txt").exists());

        // To the Recycle Bin (one small folder left there by each run): gone from here, what its link leads to stays.
        std::fs::create_dir_all(dir.join("binned")).unwrap();
        std::fs::write(dir.join("binned/file.txt"), "x").unwrap();
        link_dir(&dir.join("kept"), &dir.join("binned/link"));
        link_dir(&dir.join("kept"), &dir.join("alone"));
        Fs::Local.remove(&dir.join("binned").to_string_lossy(), &|| {}).await.unwrap();
        Fs::Local.remove(&dir.join("alone").to_string_lossy(), &|| {}).await.unwrap();
        Fs::Local.remove(&dir.join("absent").to_string_lossy(), &|| {}).await.unwrap();
        assert!(!dir.join("binned").exists() && !dir.join("alone").exists());
        assert!(dir.join("kept/data.txt").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
