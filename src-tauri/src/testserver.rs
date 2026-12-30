//! In-memory test SSH server: a shell that echoes what it receives, and an SFTP server
//! that behaves like OpenSSH on a POSIX disk (permissions, links, umask).
//! Compiled in debug builds only; shared by the tests and by `examples/echo_server.rs`.

use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use russh::keys::PrivateKey;
use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::server::{self, Msg, Server as _, Session};
use russh::{Channel, ChannelId, Disconnect, MethodKind, MethodSet};
use russh_sftp::protocol::{
    Attrs, Data, File, FileAttributes, FileMode, Handle, Name, OpenFlags, Packet, SftpHandle, SftpString, Status, StatusCode, Version,
};
use tokio::net::TcpListener;

pub const PASSWORD: &str = "secret";
/// One-time code asked from the users "otp" (after the password) and "pam" (after a password question).
pub const CODE: &str = "123456";
pub const HOME: &str = "/home/test";
/// What a 022 umask gives a file or folder created without an explicit mode.
pub const NEW_FILE_MODE: u32 = 0o644;
pub const NEW_DIR_MODE: u32 = 0o755;

#[derive(Clone, Debug, PartialEq)]
pub enum Node {
    File { data: Vec<u8>, mode: u32, mtime: u32 },
    Dir { mode: u32 },
    Link { target: String },
}

impl Node {
    pub fn file(content: &str, mode: u32) -> Self {
        Node::File { data: content.as_bytes().to_vec(), mode, mtime: 1_700_000_000 }
    }
}

/// Normalised absolute path to node. The root is `/`.
pub type Tree = Arc<Mutex<BTreeMap<String, Node>>>;

pub fn host_key() -> PrivateKey {
    PrivateKey::from(Ed25519Keypair::from_seed(&[7; 32]))
}

/// Tree holding `nodes`, their parent folders and the user's home folder.
pub fn tree(nodes: &[(&str, Node)]) -> Tree {
    let mut map = BTreeMap::from([(String::from("/"), Node::Dir { mode: 0o755 })]);
    for (path, node) in [(HOME, Node::Dir { mode: 0o755 })].iter().chain(nodes) {
        let mut parent = String::new();
        for part in path.split('/').filter(|part| !part.is_empty()) {
            parent = format!("{parent}/{part}");
            map.entry(parent.clone()).or_insert(Node::Dir { mode: 0o755 });
        }
        map.insert(path.to_string(), node.clone());
    }
    Arc::new(Mutex::new(map))
}

/// A Laravel project: `public/storage` is a link with an absolute target, as created by
/// `php artisan storage:link`, and `shared` points outside the project.
pub fn laravel() -> Tree {
    tree(&[
        ("/home/test/site", Node::Dir { mode: 0o750 }),
        ("/home/test/site/.env", Node::file("APP_KEY=x", 0o600)),
        ("/home/test/site/public", Node::Dir { mode: 0o755 }),
        ("/home/test/site/public/index.php", Node::file("<?php", 0o644)),
        ("/home/test/site/public/storage", Node::Link { target: "/home/test/site/storage/app/public".into() }),
        ("/home/test/site/storage", Node::Dir { mode: 0o775 }),
        ("/home/test/site/storage/app", Node::Dir { mode: 0o775 }),
        ("/home/test/site/storage/app/public", Node::Dir { mode: 0o775 }),
        ("/home/test/site/storage/app/public/logo.txt", Node::file("logo", 0o664)),
        ("/home/test/site/shared", Node::Link { target: "/var/shared".into() }),
    ])
}

/// Listens on 127.0.0.1 (`port` 0: any free port) and returns the port in use.
pub async fn start(port: u16, tree: Tree) -> u16 {
    // Field by field: from russh 0.67 on, the struct cannot be written out here.
    #[allow(clippy::field_reassign_with_default)]
    let config = {
        let mut config = server::Config::default();
        config.auth_rejection_time = Duration::ZERO;
        config.keys = vec![host_key()];
        Arc::new(config)
    };
    let socket = TcpListener::bind(("127.0.0.1", port)).await.expect("port occupé");
    let port = socket.local_addr().unwrap().port();
    tokio::spawn(async move { Listener(tree).run_on_socket(config, &socket).await });
    port
}

// ---- SSH

struct Listener(Tree);

struct Client {
    tree: Tree,
    /// Open channels not yet known to be for the shell or for SFTP.
    channels: HashMap<ChannelId, Channel<Msg>>,
    /// Only shell channels echo what they receive.
    shells: Vec<ChannelId>,
    /// What this user has proven so far: nothing, the password, or everything.
    password_given: bool,
}

impl server::Server for Listener {
    type Handler = Client;
    fn new_client(&mut self, _: Option<SocketAddr>) -> Client {
        Client { tree: self.0.clone(), channels: HashMap::new(), shells: Vec::new(), password_given: false }
    }
}

impl server::Handler for Client {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<server::Auth, Self::Error> {
        let questions = Some(MethodSet::from(&[MethodKind::KeyboardInteractive][..]));
        Ok(match user {
            // PAM style: passwords are only taken as answers to a question.
            "pam" => server::Auth::Reject { proceed_with_methods: questions, partial_success: false },
            _ if password != PASSWORD => server::Auth::reject(),
            "otp" => {
                self.password_given = true;
                server::Auth::Reject { proceed_with_methods: questions, partial_success: true }
            }
            _ => server::Auth::Accept,
        })
    }

    /// Questions of the users "pam" (password, then code) and "otp" (code, once the password was accepted).
    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        user: &str,
        _submethods: &str,
        response: Option<server::Response<'a>>,
    ) -> Result<server::Auth, Self::Error> {
        let ask = |name: &'static str, prompt: &'static str, echo: bool| server::Auth::Partial {
            name: name.into(),
            instructions: "".into(),
            prompts: vec![(prompt.into(), echo)].into(),
        };
        let answer = response.and_then(|mut answers| answers.next()).map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
        Ok(match (user, self.password_given, answer.as_deref()) {
            ("pam", false, None) => ask("Password", "Password: ", false),
            ("pam", false, Some(PASSWORD)) | ("otp", true, None) => {
                self.password_given = true;
                ask("Two-factor", "Verification code: ", true)
            }
            ("pam" | "otp", true, Some(CODE)) => server::Auth::Accept,
            _ => server::Auth::reject(),
        })
    }

    // russh has already verified the signature: any proven key is accepted.
    async fn auth_publickey(&mut self, _user: &str, _key: server::VerifiedPublicKey<'_>) -> Result<server::Auth, Self::Error> {
        Ok(server::Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channels.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }

    /// Forwarding (`ssh -L`, `ssh -J`). Towards this machine, the connection is really made, so one test server can be
    /// the jump host of another. Any other destination is only named on the channel, which then echoes: nothing goes out.
    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        let greeting = format!("{host_to_connect}:{port_to_connect}\n");
        if host_to_connect == "127.0.0.1" {
            if let Ok(mut local) = tokio::net::TcpStream::connect(("127.0.0.1", port_to_connect as u16)).await {
                tokio::spawn(async move { tokio::io::copy_bidirectional(&mut local, &mut channel.into_stream()).await });
            }
            return Ok(());
        }
        tokio::spawn(async move {
            let (mut incoming, mut outgoing) = tokio::io::split(channel.into_stream());
            if tokio::io::AsyncWriteExt::write_all(&mut outgoing, greeting.as_bytes()).await.is_ok() {
                let _ = tokio::io::copy(&mut incoming, &mut outgoing).await;
            }
        });
        Ok(())
    }

    /// Remote forwarding (`ssh -R`): listens on this machine and hands each connection back to the client.
    async fn tcpip_forward(&mut self, address: &str, port: &mut u32, session: &mut Session) -> Result<bool, Self::Error> {
        let Ok(listener) = TcpListener::bind(("127.0.0.1", *port as u16)).await else {
            return Ok(false);
        };
        *port = listener.local_addr().map_or(*port, |bound| bound.port().into());
        let (handle, address, port) = (session.handle(), address.to_string(), *port);
        tokio::spawn(async move {
            // Ends, and frees the port, at the first connection that comes after the client left.
            while let Ok((mut socket, origin)) = listener.accept().await {
                let opened = handle.channel_open_forwarded_tcpip(address.clone(), port, origin.ip().to_string(), origin.port().into()).await;
                let Ok(channel) = opened else { break };
                tokio::spawn(async move { tokio::io::copy_bidirectional(&mut socket, &mut channel.into_stream()).await });
            }
        });
        Ok(true)
    }

    async fn shell_request(&mut self, channel: ChannelId, session: &mut Session) -> Result<(), Self::Error> {
        self.channels.remove(&channel);
        self.shells.push(channel);
        session.data(channel, "Amarre test server. What you type is echoed back.\r\n")?;
        Ok(())
    }

    /// A command about `authorized_keys` records the key it quotes in the tree, as the real command would
    /// (`added`, or `present` the second time). Any other one answers with a small shell history, for the history panel.
    async fn exec_request(&mut self, channel: ChannelId, command: &[u8], session: &mut Session) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        let command = String::from_utf8_lossy(command);
        let answer = match command.split('\'').nth(1).filter(|_| command.contains("authorized_keys")) {
            Some(key) => {
                let mut tree = self.tree.lock().unwrap();
                tree.entry(format!("{HOME}/.ssh")).or_insert(Node::Dir { mode: 0o700 });
                let file = tree.entry(format!("{HOME}/.ssh/authorized_keys")).or_insert(Node::file("", 0o600));
                let Node::File { data, .. } = file else { unreachable!("created as a file") };
                if String::from_utf8_lossy(data).contains(key) {
                    "present\n"
                } else {
                    data.extend_from_slice(format!("{key}\n").as_bytes());
                    "added\n"
                }
            }
            None => "cd /var/www/site\nphp artisan migrate --force\ncd /var/www/site\ntail -f storage/logs/laravel.log\n",
        };
        session.data(channel, answer)?;
        session.exit_status_request(channel, 0)?;
        session.eof(channel)?;
        session.close(channel)?;
        Ok(())
    }

    async fn subsystem_request(&mut self, channel: ChannelId, name: &str, session: &mut Session) -> Result<(), Self::Error> {
        match self.channels.remove(&channel) {
            Some(stream) if name == "sftp" => {
                session.channel_success(channel)?;
                let sftp = Sftp { tree: self.tree.clone(), handles: HashMap::new(), next_handle: 0, connection: session.handle() };
                tokio::spawn(russh_sftp::server::run(stream.into_stream(), sftp));
            }
            _ => session.channel_failure(channel)?,
        }
        Ok(())
    }

    async fn data(&mut self, channel: ChannelId, data: &[u8], session: &mut Session) -> Result<(), Self::Error> {
        if !self.shells.contains(&channel) {
            return Ok(());
        }
        // Test hooks: `!drop` cuts the channel as a lost connection would, `!exit` ends the shell as `exit` does.
        if data == b"!drop" || data == b"!exit" {
            if data == b"!exit" {
                session.exit_status_request(channel, 0)?;
            }
            session.close(channel)?;
            return Ok(());
        }
        // Input is echoed as it is; Enter becomes a real line break.
        let echoed = if data == b"\r" { b"\r\n".to_vec() } else { data.to_vec() };
        session.data(channel, echoed)?;
        Ok(())
    }
}

// ---- SFTP

type Map = BTreeMap<String, Node>;
type Reply<T> = Result<T, StatusCode>;

fn now() -> u32 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |age| age.as_secs() as u32)
}

fn ok(id: u32) -> Status {
    Status { id, status_code: StatusCode::Ok, error_message: String::from("Ok"), language_tag: String::from("en-US") }
}

fn parts(path: &str) -> impl DoubleEndedIterator<Item = String> + '_ {
    path.split('/').filter(|part| !part.is_empty() && *part != ".").map(String::from)
}

fn absolute(done: &[String]) -> String {
    format!("/{}", done.join("/"))
}

fn parent(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) | None => "/",
        Some(at) => &path[..at],
    }
}

/// Absolute path, links of intermediate folders followed; the last component
/// is followed only when `follow`. The last component may not exist.
fn resolve(map: &Map, path: &SftpString, follow: bool) -> Reply<String> {
    let path = path.to_string();
    let mut pending: Vec<String> = parts(&path).rev().collect();
    if !path.starts_with('/') {
        pending.extend(parts(HOME).rev());
    }
    let mut done: Vec<String> = Vec::new();
    let mut hops = 0;
    while let Some(part) = pending.pop() {
        if part == ".." {
            done.pop();
            continue;
        }
        done.push(part);
        match map.get(&absolute(&done)) {
            Some(Node::Link { target }) if follow || !pending.is_empty() => {
                hops += 1;
                if hops > 40 {
                    return Err(StatusCode::Failure);
                }
                done.pop();
                if target.starts_with('/') {
                    done.clear();
                }
                pending.extend(parts(target).rev());
            }
            Some(Node::Dir { .. }) => {}
            _ if !pending.is_empty() => return Err(StatusCode::NoSuchFile),
            _ => {}
        }
    }
    Ok(absolute(&done))
}

fn children<'a>(map: &'a Map, dir: &str) -> impl Iterator<Item = (&'a str, &'a Node)> {
    let prefix = if dir == "/" { String::from("/") } else { format!("{dir}/") };
    map.iter().filter_map(move |(path, node)| {
        let name = path.strip_prefix(&prefix)?;
        (!name.is_empty() && !name.contains('/')).then_some((name, node))
    })
}

fn attrs(node: &Node) -> FileAttributes {
    let mut attrs = FileAttributes::empty();
    let (kind, mode, size, mtime) = match node {
        Node::File { data, mode, mtime } => (FileMode::REG, *mode, data.len() as u64, Some(*mtime)),
        Node::Dir { mode } => (FileMode::DIR, *mode, 0, None),
        Node::Link { target } => (FileMode::LNK, 0o777, target.len() as u64, None),
    };
    attrs.size = Some(size);
    attrs.permissions = Some(mode);
    attrs.atime = mtime;
    attrs.mtime = mtime;
    attrs.set_type(kind);
    attrs
}

fn apply(node: &mut Node, attrs: &FileAttributes) {
    match node {
        Node::File { mode, mtime, .. } => {
            if let Some(bits) = attrs.permissions {
                *mode = bits & 0o7777;
            }
            if let Some(stamp) = attrs.mtime {
                *mtime = stamp;
            }
        }
        Node::Dir { mode } => {
            if let Some(bits) = attrs.permissions {
                *mode = bits & 0o7777;
            }
        }
        Node::Link { .. } => {}
    }
}

struct Sftp {
    tree: Tree,
    /// Handle to (path, folder already listed).
    handles: HashMap<Vec<u8>, (String, bool)>,
    next_handle: u32,
    connection: server::Handle,
}

impl Sftp {
    fn handle(&mut self, id: u32, path: String) -> Handle {
        self.next_handle += 1;
        let name = self.next_handle.to_string().into_bytes();
        self.handles.insert(name.clone(), (path, false));
        Handle { id, handle: SftpHandle::from(name) }
    }

    fn path_of(&self, handle: &SftpHandle) -> Reply<String> {
        self.handles.get(handle.as_bytes()).map(|(path, _)| path.clone()).ok_or(StatusCode::Failure)
    }

    fn stat_path(&self, id: u32, path: &SftpString, follow: bool) -> Reply<Attrs> {
        let map = self.tree.lock().unwrap();
        let node = map.get(&resolve(&map, path, follow)?).ok_or(StatusCode::NoSuchFile)?;
        Ok(Attrs { id, attrs: attrs(node) })
    }

    fn set_attrs(&self, id: u32, path: &str, attrs: &FileAttributes) -> Reply<Status> {
        apply(self.tree.lock().unwrap().get_mut(path).ok_or(StatusCode::NoSuchFile)?, attrs);
        Ok(ok(id))
    }
}

impl russh_sftp::server::Handler for Sftp {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn init(&mut self, _version: u32, _extensions: HashMap<String, String>) -> Reply<Version> {
        let mut version = Version::new();
        version.extensions.insert(String::from("posix-rename@openssh.com"), String::from("1"));
        Ok(version)
    }

    /// `posix-rename`: as `rename`, over the file that has the name. Two strings, each after its length.
    async fn extended(&mut self, id: u32, request: String, data: Vec<u8>) -> Reply<Packet> {
        if request != "posix-rename@openssh.com" {
            return Err(StatusCode::OpUnsupported);
        }
        let string = |at: usize| {
            let length = u32::from_be_bytes(data.get(at..at + 4)?.try_into().ok()?) as usize;
            Some((String::from_utf8(data.get(at + 4..at + 4 + length)?.to_vec()).ok()?, at + 4 + length))
        };
        let (from, next) = string(0).ok_or(StatusCode::BadMessage)?;
        let (to, _) = string(next).ok_or(StatusCode::BadMessage)?;
        {
            let mut map = self.tree.lock().unwrap();
            let to = resolve(&map, &SftpString::from(to.clone()), false)?;
            if matches!(map.get(&to), Some(Node::File { .. } | Node::Link { .. })) {
                map.remove(&to);
            }
        }
        self.rename(id, SftpString::from(from), SftpString::from(to)).await.map(Packet::Status)
    }

    async fn open(&mut self, id: u32, filename: SftpString, pflags: OpenFlags, attrs: FileAttributes) -> Reply<Handle> {
        let path = {
            let mut map = self.tree.lock().unwrap();
            let path = resolve(&map, &filename, true)?;
            let folder_exists = matches!(map.get(parent(&path)), Some(Node::Dir { .. }));
            match map.get_mut(&path) {
                Some(Node::File { data, mtime, .. }) => {
                    if pflags.contains(OpenFlags::EXCLUDE) {
                        return Err(StatusCode::Failure);
                    }
                    // As on a real disk: emptying a file does not change its permissions.
                    if pflags.contains(OpenFlags::TRUNCATE) {
                        data.clear();
                        *mtime = now();
                    }
                }
                Some(_) => return Err(StatusCode::Failure),
                None if pflags.contains(OpenFlags::CREATE) && folder_exists => {
                    let mode = attrs.permissions.map_or(NEW_FILE_MODE, |bits| bits & 0o7777);
                    map.insert(path.clone(), Node::File { data: Vec::new(), mode, mtime: now() });
                }
                None => return Err(StatusCode::NoSuchFile),
            }
            path
        };
        Ok(self.handle(id, path))
    }

    async fn close(&mut self, id: u32, handle: SftpHandle) -> Reply<Status> {
        self.handles.remove(handle.as_bytes());
        Ok(ok(id))
    }

    async fn read(&mut self, id: u32, handle: SftpHandle, offset: u64, len: u32) -> Reply<Data> {
        let path = self.path_of(&handle)?;
        let map = self.tree.lock().unwrap();
        let Some(Node::File { data, .. }) = map.get(&path) else {
            return Err(StatusCode::Failure);
        };
        let start = offset as usize;
        if start >= data.len() {
            return Err(StatusCode::Eof);
        }
        let end = data.len().min(start + len as usize);
        Ok(Data { id, data: data[start..end].to_vec() })
    }

    async fn write(&mut self, id: u32, handle: SftpHandle, offset: u64, bytes: Vec<u8>) -> Reply<Status> {
        let path = self.path_of(&handle)?;
        let mut map = self.tree.lock().unwrap();
        let Some(Node::File { data, mtime, .. }) = map.get_mut(&path) else {
            return Err(StatusCode::Failure);
        };
        let start = offset as usize;
        if data.len() < start + bytes.len() {
            data.resize(start + bytes.len(), 0);
        }
        data[start..start + bytes.len()].copy_from_slice(&bytes);
        *mtime = now();
        Ok(ok(id))
    }

    async fn lstat(&mut self, id: u32, path: SftpString) -> Reply<Attrs> {
        self.stat_path(id, &path, false)
    }

    async fn stat(&mut self, id: u32, path: SftpString) -> Reply<Attrs> {
        self.stat_path(id, &path, true)
    }

    async fn fstat(&mut self, id: u32, handle: SftpHandle) -> Reply<Attrs> {
        let path = self.path_of(&handle)?;
        self.stat_path(id, &SftpString::from(path), true)
    }

    async fn setstat(&mut self, id: u32, path: SftpString, attrs: FileAttributes) -> Reply<Status> {
        let path = resolve(&self.tree.lock().unwrap(), &path, true)?;
        self.set_attrs(id, &path, &attrs)
    }

    async fn fsetstat(&mut self, id: u32, handle: SftpHandle, attrs: FileAttributes) -> Reply<Status> {
        let path = self.path_of(&handle)?;
        self.set_attrs(id, &path, &attrs)
    }

    async fn opendir(&mut self, id: u32, path: SftpString) -> Reply<Handle> {
        let path = {
            let map = self.tree.lock().unwrap();
            let path = resolve(&map, &path, true)?;
            match map.get(&path) {
                Some(Node::Dir { .. }) => path,
                Some(_) => return Err(StatusCode::Failure),
                None => return Err(StatusCode::NoSuchFile),
            }
        };
        Ok(self.handle(id, path))
    }

    async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Reply<Name> {
        let Some((path, listed)) = self.handles.get_mut(handle.as_bytes()) else {
            return Err(StatusCode::Failure);
        };
        if std::mem::replace(listed, true) {
            return Err(StatusCode::Eof);
        }
        let map = self.tree.lock().unwrap();
        Ok(Name { id, files: children(&map, path).map(|(name, node)| File::new(name, attrs(node))).collect() })
    }

    async fn remove(&mut self, id: u32, filename: SftpString) -> Reply<Status> {
        let mut map = self.tree.lock().unwrap();
        let path = resolve(&map, &filename, false)?;
        match map.get(&path) {
            Some(Node::File { .. } | Node::Link { .. }) => map.remove(&path),
            Some(Node::Dir { .. }) => return Err(StatusCode::Failure),
            None => return Err(StatusCode::NoSuchFile),
        };
        Ok(ok(id))
    }

    async fn mkdir(&mut self, id: u32, path: SftpString, attrs: FileAttributes) -> Reply<Status> {
        // Test hook: a folder named `!drop` ends the whole connection, as a server or a network that went away.
        if path.to_string().ends_with("/!drop") {
            let _ = self.connection.disconnect(Disconnect::ByApplication, String::new(), String::new()).await;
        }
        let mut map = self.tree.lock().unwrap();
        let path = resolve(&map, &path, false)?;
        if map.contains_key(&path) {
            return Err(StatusCode::Failure);
        }
        if !matches!(map.get(parent(&path)), Some(Node::Dir { .. })) {
            return Err(StatusCode::NoSuchFile);
        }
        map.insert(path, Node::Dir { mode: attrs.permissions.map_or(NEW_DIR_MODE, |bits| bits & 0o7777) });
        Ok(ok(id))
    }

    async fn rmdir(&mut self, id: u32, path: SftpString) -> Reply<Status> {
        let mut map = self.tree.lock().unwrap();
        let path = resolve(&map, &path, false)?;
        match map.get(&path) {
            Some(Node::Dir { .. }) if children(&map, &path).next().is_none() => map.remove(&path),
            Some(_) => return Err(StatusCode::Failure),
            None => return Err(StatusCode::NoSuchFile),
        };
        Ok(ok(id))
    }

    async fn realpath(&mut self, id: u32, path: SftpString) -> Reply<Name> {
        let path = resolve(&self.tree.lock().unwrap(), &path, true)?;
        Ok(Name { id, files: vec![File::new(path, FileAttributes::empty())] })
    }

    async fn rename(&mut self, id: u32, oldpath: SftpString, newpath: SftpString) -> Reply<Status> {
        let mut map = self.tree.lock().unwrap();
        let from = resolve(&map, &oldpath, false)?;
        let to = resolve(&map, &newpath, false)?;
        if !map.contains_key(&from) {
            return Err(StatusCode::NoSuchFile);
        }
        if map.contains_key(&to) {
            return Err(StatusCode::Failure);
        }
        let inside = format!("{from}/");
        let moved: Vec<String> = map.keys().filter(|path| **path == from || path.starts_with(&inside)).cloned().collect();
        for path in moved {
            let node = map.remove(&path).unwrap();
            map.insert(format!("{to}{}", &path[from.len()..]), node);
        }
        Ok(ok(id))
    }

    async fn readlink(&mut self, id: u32, path: SftpString) -> Reply<Name> {
        let map = self.tree.lock().unwrap();
        match map.get(&resolve(&map, &path, false)?) {
            Some(Node::Link { target }) => Ok(Name { id, files: vec![File::new(target.clone(), FileAttributes::empty())] }),
            Some(_) => Err(StatusCode::Failure),
            None => Err(StatusCode::NoSuchFile),
        }
    }

    /// Like OpenSSH, and unlike the standard: the first argument received is the target, the second the link.
    async fn symlink(&mut self, id: u32, linkpath: SftpString, targetpath: SftpString) -> Reply<Status> {
        let (target, link) = (linkpath, targetpath);
        let mut map = self.tree.lock().unwrap();
        let link = resolve(&map, &link, false)?;
        if map.contains_key(&link) {
            return Err(StatusCode::Failure);
        }
        if !matches!(map.get(parent(&link)), Some(Node::Dir { .. })) {
            return Err(StatusCode::NoSuchFile);
        }
        map.insert(link, Node::Link { target: target.to_string() });
        Ok(ok(id))
    }
}
