//! Copies trees between two `Fs`, in either direction.
//!
//! Rules:
//! - an error on one file never stops the transfer, it is recorded;
//! - a folder is merged with what exists, nothing is removed at the destination;
//! - a symbolic link is recreated, never followed by default;
//! - no permission is sent (see `Fs::writer` and `Fs::make_dir`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::fsys::{Fs, Kind, Meta};

/// Beyond this depth, a folder containing itself through a followed link is suspected.
const MAX_DEPTH: usize = 64;

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OnConflict {
    Overwrite,
    Skip,
    Newer,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Symlinks {
    Recreate,
    Follow,
    Skip,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    pub on_conflict: OnConflict,
    pub symlinks: Symlinks,
}

#[derive(Clone, Debug, Serialize)]
pub struct Note {
    pub path: String,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct Failure {
    pub source: String,
    pub destination: String,
    pub error: String,
}

#[derive(Debug, Default, Serialize)]
pub struct Report {
    /// Files copied.
    pub copied: u32,
    /// Files left as they were by the conflict rule.
    pub kept: u32,
    /// Links recreated.
    pub links: Vec<Note>,
    /// Links not recreated, with the reason.
    pub ignored: Vec<Note>,
    /// Failed items, replayable as they are.
    pub failed: Vec<Failure>,
    pub cancelled: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub copied: u32,
    /// Files dealt with: copied, kept or failed. Can pass `total` when links are followed.
    pub done: u32,
    /// Files counted before the copy starts.
    pub total: u32,
    pub bytes: u64,
    pub current: String,
    pub current_bytes: u64,
    pub current_size: u64,
}

fn should_write(policy: OnConflict, source: &Meta, existing: Option<&Meta>) -> bool {
    match (policy, existing) {
        (_, None) | (OnConflict::Overwrite, _) => true,
        (OnConflict::Skip, Some(_)) => false,
        // Time unknown on one side: when in doubt, copy.
        (OnConflict::Newer, Some(existing)) => match (source.modified, existing.modified) {
            (Some(ours), Some(theirs)) => ours > theirs,
            _ => true,
        },
    }
}

// Limitation: a remote file name containing `\` is read as two components. Rare on POSIX;
// handle it per file system if it ever comes up.
fn components(path: &str) -> Vec<&str> {
    path.split(['/', '\\']).filter(|part| !part.is_empty() && *part != ".").collect()
}

fn is_absolute(path: &str) -> bool {
    path.starts_with(['/', '\\']) || path.as_bytes().get(1) == Some(&b':')
}

/// Relative path (from the link's folder) to give the recreated link,
/// or `None` when the target leaves the transferred tree `root`.
fn relative_target(root: &str, link: &str, target: &str) -> Option<Vec<String>> {
    let root = components(root);
    let mut link_dir = components(link);
    link_dir.pop();

    let mut resolved = if is_absolute(target) { Vec::new() } else { link_dir.clone() };
    for part in components(target) {
        if part == ".." {
            resolved.pop()?;
        } else {
            resolved.push(part);
        }
    }
    if !resolved.starts_with(&root) {
        return None;
    }

    let shared = link_dir.iter().zip(&resolved).take_while(|(ours, theirs)| ours == theirs).count();
    let mut relative: Vec<String> = vec![String::from(".."); link_dir.len() - shared];
    relative.extend(resolved[shared..].iter().map(|part| part.to_string()));
    if relative.is_empty() {
        relative.push(String::from("."));
    }
    Some(relative)
}

struct PendingLink {
    source: String,
    link: String,
    target: String,
    target_is_dir: bool,
}

struct Job<'a> {
    source: &'a Fs,
    destination: &'a Fs,
    options: Options,
    cancel: &'a AtomicBool,
    on_progress: &'a (dyn Fn(Progress) + Send + Sync),
    report: Report,
    bytes: u64,
    total: u32,
    last_tick: Instant,
    /// Created last, once their targets are copied.
    links: Vec<PendingLink>,
    /// Items still to process: (source, destination).
    queue: Vec<(String, String)>,
}

impl Job<'_> {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    fn tick(&mut self, current: &str, current_bytes: u64, current_size: u64, force: bool) {
        if force || self.last_tick.elapsed() >= Duration::from_millis(100) {
            self.last_tick = Instant::now();
            let done = self.report.copied + self.report.kept + self.report.failed.len() as u32;
            (self.on_progress)(Progress {
                copied: self.report.copied,
                done,
                total: self.total,
                bytes: self.bytes,
                current: current.to_string(),
                current_bytes,
                current_size,
            });
        }
    }

    /// Processes one item; a folder adds its content to the queue.
    async fn item(&mut self, root: &str, from: &str, to: &str) -> Result<(), String> {
        let Some(mut meta) = self.source.lstat(from).await? else {
            return Err(String::from("source not found"));
        };

        if meta.kind == Kind::Symlink {
            match self.options.symlinks {
                Symlinks::Skip => {
                    self.report.ignored.push(Note { path: from.to_string(), detail: String::from("link skipped (setting)") });
                    return Ok(());
                }
                Symlinks::Follow => {
                    if components(to).len() > MAX_DEPTH {
                        return Err(String::from("too deep: probably a link loop"));
                    }
                    meta = self.source.stat(from).await?.ok_or("broken link: its target does not exist")?;
                }
                Symlinks::Recreate => {
                    let target = self.source.read_link(from).await?;
                    match relative_target(root, from, &target) {
                        Some(parts) => {
                            let followed = self.source.stat(from).await?;
                            self.links.push(PendingLink {
                                source: from.to_string(),
                                link: to.to_string(),
                                target: parts.join(self.destination.separator()),
                                target_is_dir: matches!(followed, Some(Meta { kind: Kind::Dir, .. })),
                            });
                        }
                        None => self.report.ignored.push(Note {
                            path: from.to_string(),
                            detail: format!("link skipped: its target {target} is outside the transferred folder"),
                        }),
                    }
                    return Ok(());
                }
            }
        }

        // The destination is examined following links: writing into a linked folder is legitimate.
        let existing = self.destination.stat(to).await?;
        if meta.kind == Kind::Dir {
            match existing {
                None => self.destination.make_dir(to).await?,
                Some(Meta { kind: Kind::Dir, .. }) => {} // merge: what is already there is kept
                Some(_) => return Err(String::from("the destination exists and is not a folder")),
            }
            for entry in self.source.list(from).await? {
                self.queue.push((self.source.join(from, &entry.name), self.destination.join(to, &entry.name)));
            }
            return Ok(());
        }

        if matches!(existing, Some(Meta { kind: Kind::Dir, .. })) {
            return Err(String::from("a folder already has this name at the destination"));
        }
        if !should_write(self.options.on_conflict, &meta, existing.as_ref()) {
            self.report.kept += 1;
            self.tick(from, 0, 0, false);
            return Ok(());
        }
        self.copy(from, to, &meta).await
    }

    async fn copy(&mut self, from: &str, to: &str, meta: &Meta) -> Result<(), String> {
        let mut reader = self.source.reader(from).await?;
        let mut writer = self.destination.writer(to).await?;
        let mut buffer = vec![0u8; 64 * 1024];
        let mut done = 0u64;
        loop {
            if self.cancelled() {
                return Err(String::from("transfer cancelled: incomplete file at destination"));
            }
            let read = reader.read(&mut buffer).await.map_err(|error| error.to_string())?;
            if read == 0 {
                break;
            }
            writer.write_all(&buffer[..read]).await.map_err(|error| error.to_string())?;
            done += read as u64;
            self.bytes += read as u64;
            self.tick(from, done, meta.size, false);
        }
        writer.shutdown().await.map_err(|error| error.to_string())?;
        drop(writer);
        if let Some(modified) = meta.modified {
            // Harmless if the server refuses: only the "if newer" rule loses some precision.
            let _ = self.destination.set_modified(to, modified).await;
        }
        self.report.copied += 1;
        self.tick(from, done, meta.size, true);
        Ok(())
    }

    async fn link(&mut self, pending: PendingLink) {
        let outcome = async {
            match self.destination.lstat(&pending.link).await? {
                None => {}
                Some(Meta { kind: Kind::Symlink, .. }) => self.destination.remove_link(&pending.link).await?,
                Some(_) => return Err(String::from("a real file or folder already occupies this location")),
            }
            self.destination.make_link(&pending.target, &pending.link, pending.target_is_dir).await
        }
        .await;
        match outcome {
            Ok(nature) => self.report.links.push(Note { path: pending.link, detail: format!("{nature} to {}", pending.target) }),
            Err(error) => self.report.ignored.push(Note { path: pending.source, detail: format!("link not recreated: {error}") }),
        }
    }
}

/// Copies each (source, destination) pair. Stops only on cancellation.
pub async fn run(
    source: &Fs,
    destination: &Fs,
    pairs: Vec<(String, String)>,
    options: Options,
    cancel: &AtomicBool,
    on_progress: &(dyn Fn(Progress) + Send + Sync),
) -> Report {
    let mut job = Job {
        source,
        destination,
        options,
        cancel,
        on_progress,
        report: Report::default(),
        bytes: 0,
        total: 0,
        last_tick: Instant::now(),
        links: Vec::new(),
        queue: Vec::new(),
    };

    // Counted first, so that the progress reads "done of total". Links are left out, as the folder size does.
    // Limitation: one more listing of every folder before the copy; it cannot be cancelled.
    for (root, _) in &pairs {
        job.total += match source.lstat(root).await {
            Ok(Some(Meta { kind: Kind::Dir, .. })) => source.size(root).await.map_or(0, |(_, files)| files as u32),
            Ok(Some(Meta { kind: Kind::File, .. })) => 1,
            _ => 0,
        };
    }
    job.tick("", 0, 0, true);

    'pairs: for (root, target) in pairs {
        job.queue.push((root.clone(), target));
        while let Some((from, to)) = job.queue.pop() {
            if job.cancelled() {
                job.queue.clear();
                break 'pairs;
            }
            if let Err(error) = job.item(&root, &from, &to).await {
                job.report.failed.push(Failure { source: from, destination: to, error });
            }
        }
    }

    job.tick("", 0, 0, true);
    job.report.cancelled = job.cancelled();
    if !job.report.cancelled {
        for pending in std::mem::take(&mut job.links) {
            job.link(pending).await;
        }
    }
    job.report
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::{Duration, UNIX_EPOCH};

    use super::*;
    use crate::ssh::{self, Auth, Target};
    use crate::testserver::{self, Node, Tree};

    const DEFAULTS: Options = Options { on_conflict: OnConflict::Overwrite, symlinks: Symlinks::Recreate };

    fn scratch(test: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("amarre-transfer-{}-{test}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn put(path: PathBuf, content: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }

    fn read(path: PathBuf) -> String {
        std::fs::read_to_string(path).unwrap()
    }

    fn text(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    async fn transfer(source: &Fs, destination: &Fs, from: String, to: String, options: Options) -> Report {
        run(source, destination, vec![(from, to)], options, &AtomicBool::new(false), &|_| {}).await
    }

    async fn local(from: &Path, to: &Path, options: Options) -> Report {
        transfer(&Fs::Local, &Fs::Local, text(from), text(to), options).await
    }

    async fn remote(tree: Tree) -> Fs {
        let port = testserver::start(0, tree).await;
        let known_hosts = scratch(&format!("known-{port}")).join("known_hosts");
        russh::keys::known_hosts::learn_known_hosts_path("127.0.0.1", port, testserver::host_key().public_key(), &known_hosts).unwrap();
        let target = Target {
            host: "127.0.0.1".into(),
            port,
            user: "test".into(),
            auth: Auth::Password { password: testserver::PASSWORD.into() },
            trust_fingerprint: None,
            answers: Vec::new(),
            via: None,
            reverse: None,
        };
        Fs::Remote(Arc::new(ssh::sftp(target, known_hosts).await.unwrap()))
    }

    fn mode(tree: &Tree, path: &str) -> u32 {
        match tree.lock().unwrap().get(path) {
            Some(Node::File { mode, .. } | Node::Dir { mode }) => *mode,
            other => panic!("{path} : {other:?}"),
        }
    }

    fn content(tree: &Tree, path: &str) -> String {
        match tree.lock().unwrap().get(path) {
            Some(Node::File { data, .. }) => String::from_utf8(data.clone()).unwrap(),
            other => panic!("{path} : {other:?}"),
        }
    }

    // ---- pure rules

    #[test]
    fn link_target_is_rewritten_relative_or_rejected_when_outside() {
        let relative = |root, link, target| relative_target(root, link, target).map(|parts| parts.join("/"));
        // Laravel: `php artisan storage:link` writes an absolute target.
        assert_eq!(
            relative("/home/u/site", "/home/u/site/public/storage", "/home/u/site/storage/app/public").as_deref(),
            Some("../storage/app/public")
        );
        assert_eq!(relative("/home/u/site", "/home/u/site/public/storage", "../storage/app/public").as_deref(), Some("../storage/app/public"));
        assert_eq!(relative("/site", "/site/current", "releases/42").as_deref(), Some("releases/42"));
        assert_eq!(relative("/site", "/site/a/self", ".").as_deref(), Some("."));
        assert_eq!(relative("C:\\proj", "C:\\proj\\public\\storage", "C:\\proj\\storage\\app\\public").as_deref(), Some("../storage/app/public"));
        // Outside the transferred tree.
        assert_eq!(relative("/home/u/site", "/home/u/site/shared", "/var/shared"), None);
        assert_eq!(relative("/home/u/site", "/home/u/site/up", "../../other"), None);
        assert_eq!(relative("/home/u/site", "/home/u/site/public/x", "/home/u/site2/x"), None);
        assert_eq!(relative("/a", "/a/l", "../../../.."), None);
    }

    #[test]
    fn conflict_policy_decides_whether_to_write() {
        let at = |modified| Meta { kind: Kind::File, size: 1, modified, mode: None };
        assert!(should_write(OnConflict::Skip, &at(Some(1)), None));
        assert!(should_write(OnConflict::Overwrite, &at(Some(1)), Some(&at(Some(9)))));
        assert!(!should_write(OnConflict::Skip, &at(Some(9)), Some(&at(Some(1)))));
        assert!(should_write(OnConflict::Newer, &at(Some(9)), Some(&at(Some(1)))));
        assert!(!should_write(OnConflict::Newer, &at(Some(1)), Some(&at(Some(1)))));
        assert!(should_write(OnConflict::Newer, &at(None), Some(&at(Some(1)))));
    }

    // ---- editor

    #[tokio::test]
    async fn a_remote_save_replaces_the_file_at_once_and_keeps_what_it_was() {
        let tree = testserver::laravel();
        let remote = remote(tree.clone()).await;
        let env = "/home/test/site/.env";
        remote.write_text(env, "APP_KEY=new", None).await.unwrap().unwrap();
        let link = "/home/test/site/public/current.txt";
        tree.lock().unwrap().insert(link.into(), Node::Link { target: "/home/test/site/storage/app/public/logo.txt".into() });
        remote.write_text(link, "through the link", None).await.unwrap().unwrap();

        let map = tree.lock().unwrap();
        let file = |path: &str| match &map[path] {
            Node::File { data, mode, .. } => (String::from_utf8_lossy(data).into_owned(), *mode),
            other => panic!("{path}: {other:?}"),
        };
        assert_eq!(file(env), (String::from("APP_KEY=new"), 0o600));
        assert_eq!(file("/home/test/site/storage/app/public/logo.txt"), (String::from("through the link"), 0o664));
        assert!(matches!(map[link], Node::Link { .. }), "the link stays a link");
        assert!(map.keys().all(|path| !path.ends_with(".amarre")), "nothing is left beside");
    }

    // ---- local to local

    #[tokio::test]
    async fn folder_is_merged_never_emptied() {
        let dir = scratch("merge");
        put(dir.join("src/resources/a.txt"), "neuf");
        put(dir.join("src/resources/b.txt"), "b");
        put(dir.join("src/resources/sub/c.txt"), "c");
        put(dir.join("dst/resources/a.txt"), "vieux");
        put(dir.join("dst/resources/garde.txt"), "intact");
        put(dir.join("dst/resources/sub/garde.txt"), "intact");

        let report = local(&dir.join("src/resources"), &dir.join("dst/resources"), DEFAULTS).await;
        assert_eq!((report.copied, report.kept, report.failed.len()), (3, 0, 0));
        assert_eq!(read(dir.join("dst/resources/a.txt")), "neuf");
        assert_eq!(read(dir.join("dst/resources/sub/c.txt")), "c");
        assert_eq!(read(dir.join("dst/resources/garde.txt")), "intact");
        assert_eq!(read(dir.join("dst/resources/sub/garde.txt")), "intact");
    }

    #[tokio::test]
    async fn conflicts_follow_the_chosen_policy() {
        let dir = scratch("conflict");
        put(dir.join("src/a.txt"), "source");
        put(dir.join("src/new.txt"), "nouveau");
        put(dir.join("dst/a.txt"), "destination");

        let skip = Options { on_conflict: OnConflict::Skip, ..DEFAULTS };
        let report = local(&dir.join("src"), &dir.join("dst"), skip).await;
        assert_eq!((report.copied, report.kept), (1, 1));
        assert_eq!(read(dir.join("dst/a.txt")), "destination");

        // Newer destination: "if newer" keeps it. Newer source: it goes through.
        let stamp = |path: PathBuf, seconds| {
            std::fs::File::options().write(true).open(path).unwrap().set_modified(UNIX_EPOCH + Duration::from_secs(seconds)).unwrap()
        };
        let newer = Options { on_conflict: OnConflict::Newer, ..DEFAULTS };
        stamp(dir.join("src/a.txt"), 1_000);
        stamp(dir.join("dst/a.txt"), 2_000);
        assert_eq!(local(&dir.join("src/a.txt"), &dir.join("dst/a.txt"), newer).await.kept, 1);
        stamp(dir.join("src/a.txt"), 3_000);
        assert_eq!(local(&dir.join("src/a.txt"), &dir.join("dst/a.txt"), newer).await.copied, 1);
        assert_eq!(read(dir.join("dst/a.txt")), "source");
        // The source's time is carried over: a second run copies nothing.
        assert_eq!(local(&dir.join("src/a.txt"), &dir.join("dst/a.txt"), newer).await.kept, 1);
    }

    #[tokio::test]
    async fn progress_counts_every_file_out_of_the_total() {
        let dir = scratch("progress");
        put(dir.join("src/a.txt"), "source");
        put(dir.join("src/sub/b.txt"), "b");
        put(dir.join("dst/a.txt"), "destination");
        let seen = std::sync::Mutex::new(Vec::new());
        let skip = Options { on_conflict: OnConflict::Skip, ..DEFAULTS };
        let pairs = vec![(text(&dir.join("src")), text(&dir.join("dst")))];
        run(&Fs::Local, &Fs::Local, pairs, skip, &AtomicBool::new(false), &|step: Progress| seen.lock().unwrap().push((step.done, step.total))).await;
        let seen = seen.into_inner().unwrap();
        // Kept files count as done, like copied ones.
        assert_eq!((seen.first(), seen.last()), (Some(&(0, 2)), Some(&(2, 2))));
    }

    #[tokio::test]
    async fn one_failure_never_stops_the_rest() {
        let dir = scratch("errors");
        put(dir.join("src/a.txt"), "a");
        put(dir.join("src/bloque"), "fichier");
        put(dir.join("src/z.txt"), "z");
        // At the destination, a folder has the name of a source file: that file cannot go through.
        std::fs::create_dir_all(dir.join("dst/bloque")).unwrap();

        let report = local(&dir.join("src"), &dir.join("dst"), DEFAULTS).await;
        assert_eq!(report.copied, 2);
        assert_eq!(report.failed.len(), 1);
        assert!(report.failed[0].source.ends_with("bloque"));
        assert_eq!(read(dir.join("dst/a.txt")), "a");
        assert_eq!(read(dir.join("dst/z.txt")), "z");

        // The failure can be replayed as it is once its cause is removed.
        std::fs::remove_dir(dir.join("dst/bloque")).unwrap();
        let retry = &report.failed[0];
        let again = transfer(&Fs::Local, &Fs::Local, retry.source.clone(), retry.destination.clone(), DEFAULTS).await;
        assert_eq!((again.copied, again.failed.len()), (1, 0));
    }

    #[tokio::test]
    async fn cancelled_transfer_copies_nothing_and_says_so() {
        let dir = scratch("cancel");
        put(dir.join("src/a.txt"), "a");
        let cancel = AtomicBool::new(true);
        let pairs = vec![(text(&dir.join("src")), text(&dir.join("dst")))];
        let report = run(&Fs::Local, &Fs::Local, pairs, DEFAULTS, &cancel, &|_| {}).await;
        assert!(report.cancelled);
        assert_eq!(report.copied, 0);
        assert!(!dir.join("dst").exists());
    }

    #[tokio::test]
    async fn local_link_is_recreated_inside_the_copy() {
        let dir = scratch("locallink");
        put(dir.join("src/storage/app/public/logo.txt"), "logo");
        std::fs::create_dir_all(dir.join("src/public")).unwrap();
        // A junction needs no privilege: it is what an earlier download would have left.
        crate::fsys::link_dir(&dir.join("src/storage/app/public"), &dir.join("src/public/storage"));

        let report = local(&dir.join("src"), &dir.join("dst"), DEFAULTS).await;
        assert_eq!((report.copied, report.links.len(), report.ignored.len(), report.failed.len()), (1, 1, 0, 0), "{report:?}");
        assert!(std::fs::symlink_metadata(dir.join("dst/public/storage")).unwrap().file_type().is_symlink());
        // The recreated link leads to the copy, not to the original.
        assert_eq!(
            std::fs::canonicalize(dir.join("dst/public/storage")).unwrap(),
            std::fs::canonicalize(dir.join("dst/storage/app/public")).unwrap()
        );
        assert_eq!(read(dir.join("dst/public/storage/logo.txt")), "logo");

        // Replaying the transfer replaces the link without error or duplication.
        let again = local(&dir.join("src"), &dir.join("dst"), DEFAULTS).await;
        assert_eq!((again.links.len(), again.ignored.len(), again.failed.len()), (1, 0, 0), "{again:?}");
    }

    // ---- with an SFTP server

    use testserver::laravel;

    #[tokio::test]
    async fn download_recreates_the_laravel_storage_link_and_keeps_going() {
        let tree = laravel();
        let server = remote(tree).await;
        let dir = scratch("download");

        let report = transfer(&server, &Fs::Local, "/home/test/site".into(), text(&dir.join("site")), DEFAULTS).await;
        assert_eq!(report.failed.len(), 0, "{report:?}");
        assert_eq!(report.copied, 3);
        assert_eq!(read(dir.join("site/.env")), "APP_KEY=x");
        assert_eq!(read(dir.join("site/public/index.php")), "<?php");

        // public/storage is recreated locally and leads to the copy of storage/app/public.
        assert_eq!(report.links.len(), 1, "{report:?}");
        // Written with the separator of this computer: the link is created on its disk.
        let target = ["..", "storage", "app", "public"].join(std::path::MAIN_SEPARATOR_STR);
        assert!(report.links[0].detail.ends_with(&format!("to {target}")), "{:?}", report.links);
        assert_eq!(read(dir.join("site/public/storage/logo.txt")), "logo");
        assert_eq!(
            std::fs::canonicalize(dir.join("site/public/storage")).unwrap(),
            std::fs::canonicalize(dir.join("site/storage/app/public")).unwrap()
        );

        // The link leaving the project is skipped and recorded, without blocking anything.
        assert_eq!(report.ignored.len(), 1);
        assert!(report.ignored[0].path.ends_with("shared") && report.ignored[0].detail.contains("/var/shared"));
        assert!(!dir.join("site/shared").exists());
    }

    #[tokio::test]
    async fn download_can_copy_link_content_or_skip_links() {
        let server = remote(laravel()).await;
        let dir = scratch("download-modes");

        let follow = Options { symlinks: Symlinks::Follow, ..DEFAULTS };
        let report = transfer(&server, &Fs::Local, "/home/test/site/public".into(), text(&dir.join("suivi")), follow).await;
        assert_eq!((report.copied, report.links.len()), (2, 0), "{report:?}");
        assert!(dir.join("suivi/storage").is_dir() && !std::fs::symlink_metadata(dir.join("suivi/storage")).unwrap().file_type().is_symlink());
        assert_eq!(read(dir.join("suivi/storage/logo.txt")), "logo");

        let skip = Options { symlinks: Symlinks::Skip, ..DEFAULTS };
        let report = transfer(&server, &Fs::Local, "/home/test/site/public".into(), text(&dir.join("saute")), skip).await;
        assert_eq!((report.copied, report.ignored.len()), (1, 1));
        assert!(!dir.join("saute/storage").exists());
    }

    #[tokio::test]
    async fn upload_keeps_existing_permissions_and_lets_the_server_set_new_ones() {
        let tree = laravel();
        let server = remote(tree.clone()).await;
        let dir = scratch("upload");
        put(dir.join("site/.env"), "APP_KEY=nouveau");
        put(dir.join("site/public/index.php"), "<?php // v2");
        put(dir.join("site/public/build/app.js"), "js");

        let report = transfer(&Fs::Local, &server, text(&dir.join("site")), "/home/test/site".into(), DEFAULTS).await;
        assert_eq!((report.copied, report.failed.len()), (3, 0), "{report:?}");

        // Existing files and folders: content replaced, permissions untouched.
        assert_eq!(content(&tree, "/home/test/site/.env"), "APP_KEY=nouveau");
        assert_eq!(mode(&tree, "/home/test/site/.env"), 0o600);
        assert_eq!(mode(&tree, "/home/test/site/public/index.php"), 0o644);
        assert_eq!(mode(&tree, "/home/test/site"), 0o750);
        assert_eq!(mode(&tree, "/home/test/site/storage"), 0o775);
        // New ones: the server decides (umask), no mode imposed by the client.
        assert_eq!(mode(&tree, "/home/test/site/public/build"), testserver::NEW_DIR_MODE);
        assert_eq!(mode(&tree, "/home/test/site/public/build/app.js"), testserver::NEW_FILE_MODE);
        // Merge: what was not in the upload is still there.
        assert_eq!(content(&tree, "/home/test/site/storage/app/public/logo.txt"), "logo");
        assert!(matches!(tree.lock().unwrap().get("/home/test/site/public/storage"), Some(Node::Link { .. })));
    }

    #[tokio::test]
    async fn upload_of_three_files_leaves_the_rest_of_the_remote_folder_alone() {
        let tree = testserver::tree(&[
            ("/home/test/resources", Node::Dir { mode: 0o755 }),
            ("/home/test/resources/views", Node::Dir { mode: 0o755 }),
            ("/home/test/resources/views/home.blade.php", Node::file("ancien", 0o640)),
            ("/home/test/resources/views/garde.blade.php", Node::file("intact", 0o640)),
            ("/home/test/resources/css", Node::Dir { mode: 0o755 }),
            ("/home/test/resources/css/app.css", Node::file("intact", 0o644)),
        ]);
        let server = remote(tree.clone()).await;
        let dir = scratch("upload-merge");
        put(dir.join("resources/views/home.blade.php"), "neuf");
        put(dir.join("resources/views/about.blade.php"), "neuf");
        put(dir.join("resources/js/app.js"), "neuf");

        let report = transfer(&Fs::Local, &server, text(&dir.join("resources")), "/home/test/resources".into(), DEFAULTS).await;
        assert_eq!((report.copied, report.failed.len()), (3, 0), "{report:?}");
        assert_eq!(content(&tree, "/home/test/resources/views/home.blade.php"), "neuf");
        assert_eq!(mode(&tree, "/home/test/resources/views/home.blade.php"), 0o640);
        assert_eq!(content(&tree, "/home/test/resources/views/garde.blade.php"), "intact");
        assert_eq!(content(&tree, "/home/test/resources/css/app.css"), "intact");
        assert_eq!(content(&tree, "/home/test/resources/js/app.js"), "neuf");
    }

    #[tokio::test]
    async fn upload_turns_a_local_link_into_a_relative_remote_symlink() {
        let tree = testserver::tree(&[]);
        let server = remote(tree.clone()).await;
        let dir = scratch("upload-link");
        put(dir.join("site/storage/app/public/logo.txt"), "logo");
        std::fs::create_dir_all(dir.join("site/public")).unwrap();
        crate::fsys::link_dir(&dir.join("site/storage/app/public"), &dir.join("site/public/storage"));

        let report = transfer(&Fs::Local, &server, text(&dir.join("site")), "/home/test/site".into(), DEFAULTS).await;
        assert_eq!((report.copied, report.links.len(), report.ignored.len(), report.failed.len()), (1, 1, 0, 0), "{report:?}");
        assert_eq!(tree.lock().unwrap().get("/home/test/site/public/storage"), Some(&Node::Link { target: "../storage/app/public".into() }));
    }

    #[tokio::test]
    async fn remote_folders_copy_between_two_servers() {
        let from = remote(laravel()).await;
        let tree = testserver::tree(&[]);
        let to = remote(tree.clone()).await;

        let report = transfer(&from, &to, "/home/test/site".into(), "/home/test/copie".into(), DEFAULTS).await;
        assert_eq!((report.copied, report.links.len(), report.ignored.len(), report.failed.len()), (3, 1, 1, 0), "{report:?}");
        assert_eq!(content(&tree, "/home/test/copie/storage/app/public/logo.txt"), "logo");
        assert_eq!(tree.lock().unwrap().get("/home/test/copie/public/storage"), Some(&Node::Link { target: "../storage/app/public".into() }));
    }
}
