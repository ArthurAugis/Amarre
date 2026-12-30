//! SSH connection, terminal session and SFTP session. No dependency on Tauri: testable on its own.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::KeyboardInteractiveAuthResponse as Asked;
use russh::keys::{self, HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate, known_hosts};
use russh::{ChannelMsg, Disconnect, MethodKind, client};
use serde::Serialize;
use tokio::sync::mpsc;

use crate::fsys::RemoteFs;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

// No `Debug` on these types: they carry secrets.
pub enum Auth {
    Password {
        password: String,
    },
    Key {
        path: String,
        passphrase: Option<String>,
    },
    /// The keys of a running SSH agent, which signs for them: the private halves never come here.
    Agent,
}

type Agent = keys::agent::client::AgentClient<Box<dyn keys::agent::client::AgentStream + Send + Unpin>>;

/// The agent whose socket `SSH_AUTH_SOCK` names, as `ssh` does.
#[cfg(not(windows))]
async fn running_agent() -> Result<Agent, ConnectError> {
    use keys::agent::client::AgentClient;
    let agent = AgentClient::connect_env().await;
    agent.map(AgentClient::dynamic).map_err(|_| ConnectError::other("No SSH agent is running: SSH_AUTH_SOCK names no agent that answers"))
}

/// The OpenSSH agent of Windows (or the pipe `SSH_AUTH_SOCK` names), failing that Pageant.
#[cfg(windows)]
async fn running_agent() -> Result<Agent, ConnectError> {
    use keys::agent::client::AgentClient;
    let pipe = std::env::var("SSH_AUTH_SOCK").unwrap_or_else(|_| String::from(r"\\.\pipe\openssh-ssh-agent"));
    if let Ok(agent) = AgentClient::connect_named_pipe(&pipe).await {
        return Ok(agent.dynamic());
    }
    let pageant = AgentClient::connect_pageant().await;
    pageant
        .map(AgentClient::dynamic)
        .map_err(|_| ConnectError::other("No SSH agent is running: start the OpenSSH Authentication Agent service, or Pageant"))
}

/// Offers each key of the agent in turn, as `ssh` does, until the server takes one.
/// Limitation: a server counts each refused key as a failed attempt (`MaxAuthTries`, 6 by default):
/// with many keys in the agent, the right one may never be reached.
async fn agent_auth(session: &mut Connection, user: &str, agent: &mut Agent) -> Result<client::AuthResult, ConnectError> {
    let agent_error = |error: &dyn std::fmt::Display| ConnectError::other(format!("SSH agent: {error}"));
    let identities = agent.request_identities().await.map_err(|error| agent_error(&error))?;
    let mut last = None;
    for identity in identities {
        let hash = session.best_supported_rsa_hash().await.map_err(ConnectError::other)?.flatten();
        let result = session.authenticate_publickey_with(user, identity.public_key().into_owned(), hash, agent).await;
        let result = result.map_err(|error| agent_error(&error))?;
        if result.success() {
            return Ok(result);
        }
        last = Some(result);
    }
    last.ok_or_else(|| ConnectError::other("The SSH agent holds no key: add one with ssh-add, or load one in Pageant"))
}

pub struct Target {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: Auth,
    /// SHA256 fingerprint the user has just accepted for an unknown host.
    pub trust_fingerprint: Option<String>,
    /// What the user answered to the questions of the server (one-time code and the like), in the order asked.
    pub answers: Vec<String>,
    /// Jump host (`ssh -J`): the connection is made from there instead of from this machine.
    pub via: Option<Box<Target>>,
    /// Remote forwarding (`ssh -R`): the port of this machine that receives what the server forwards.
    pub reverse: Option<u16>,
}

/// A question the server asks at login; `echo`: the answer may be shown while typed.
#[derive(Debug, PartialEq, Serialize)]
pub struct Question {
    pub prompt: String,
    pub echo: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ConnectError {
    UnknownHost {
        fingerprint: String,
        /// `address:port` of the server showing this key: the host asked for, or one of its jump hosts.
        address: String,
    },
    HostKeyChanged {
        line: usize,
    },
    AuthFailed,
    /// The server asks questions nobody answered yet: connect again with the answers.
    Interactive {
        name: String,
        instructions: String,
        questions: Vec<Question>,
    },
    Other {
        message: String,
    },
}

/// Reason given when a session ends without the shell exiting or the app closing it: the interface reconnects.
pub const LOST: &str = "Connection closed by server";

impl ConnectError {
    pub fn other(error: impl std::fmt::Display) -> Self {
        Self::Other { message: error.to_string() }
    }
}

pub enum Event {
    Data(Vec<u8>),
    Closed(String),
}

pub enum Cmd {
    Write(Vec<u8>),
    Resize(u32, u32),
    Close,
}

pub fn default_known_hosts() -> Option<PathBuf> {
    std::env::home_dir().map(|home| home.join(".ssh").join("known_hosts"))
}

fn expand_home(path: &str) -> PathBuf {
    match (path.strip_prefix('~'), std::env::home_dir()) {
        (Some(rest), Some(home)) => home.join(rest.trim_start_matches(['/', '\\'])),
        _ => PathBuf::from(path),
    }
}

/// Accepts a known key, or an unknown key whose fingerprint the user approved
/// (it is then saved). A changed key is always refused.
fn judge_host_key(host: &str, port: u16, key: &PublicKey, trust_fingerprint: Option<&str>, known_hosts_file: &Path) -> Result<(), ConnectError> {
    let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
    match known_hosts::check_known_hosts_path(host, port, key, known_hosts_file) {
        Ok(true) => Ok(()),
        Ok(false) if trust_fingerprint == Some(fingerprint.as_str()) => {
            known_hosts::learn_known_hosts_path(host, port, key, known_hosts_file).map_err(ConnectError::other)
        }
        Ok(false) => Err(ConnectError::UnknownHost { fingerprint, address: format!("{host}:{port}") }),
        Err(keys::Error::KeyChanged { line }) => Err(ConnectError::HostKeyChanged { line }),
        Err(error) => Err(ConnectError::other(error)),
    }
}

pub struct Handler {
    host: String,
    port: u16,
    trust_fingerprint: Option<String>,
    known_hosts_file: PathBuf,
    rejection: Arc<Mutex<Option<ConnectError>>>,
    /// Connection to the jump host: it must live as long as the one that goes through it.
    _via: Option<Connection>,
    reverse: Option<u16>,
}

impl client::Handler for Handler {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let verdict = judge_host_key(&self.host, self.port, &key.public_key(), self.trust_fingerprint.as_deref(), &self.known_hosts_file);
        Ok(match verdict {
            Ok(()) => true,
            Err(error) => {
                *self.rejection.lock().unwrap() = Some(error);
                false
            }
        })
    }

    /// A connection made to the port the server listens on for us (`ssh -R`): it is handed to the local port.
    /// Without a remote tunnel on this connection, nothing was asked for: the channel is refused.
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<client::Msg>,
        _connected_address: &str,
        _connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let Some(port) = self.reverse else { return Ok(()) };
        reply.accept().await;
        tokio::spawn(async move {
            if let Ok(mut local) = tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
                let _ = tokio::io::copy_bidirectional(&mut local, &mut channel.into_stream()).await;
            }
        });
        Ok(())
    }
}

pub type Connection = client::Handle<Handler>;

/// Opens the connection, checks the host key and authenticates.
pub async fn open(target: Target, known_hosts_file: PathBuf) -> Result<Connection, ConnectError> {
    let (via, tunnel) = match target.via {
        Some(jump) => {
            let jump = Box::pin(open(*jump, known_hosts_file.clone())).await.map_err(through_jump)?;
            let reached = jump.channel_open_direct_tcpip(target.host.clone(), target.port.into(), "127.0.0.1", 0).await;
            let channel =
                reached.map_err(|error| ConnectError::other(format!("The jump host cannot reach {}:{}: {error}", target.host, target.port)))?;
            (Some(jump), Some(channel.into_stream()))
        }
        None => (None, None),
    };
    let rejection = Arc::new(Mutex::new(None));
    let handler = Handler {
        host: target.host.clone(),
        port: target.port,
        trust_fingerprint: target.trust_fingerprint,
        known_hosts_file,
        rejection: rejection.clone(),
        _via: via,
        reverse: target.reverse,
    };
    // Field by field: from russh 0.67 on, the struct cannot be written out here.
    #[allow(clippy::field_reassign_with_default)]
    let config = {
        let mut config = client::Config::default();
        // A silent server is given up after three unanswered requests: a dead connection shows within a minute or so.
        config.keepalive_interval = Some(Duration::from_secs(15));
        Arc::new(config)
    };
    // A refused host key comes back from russh as a generic error:
    // the real reason is the one left in `rejection`.
    let explain = |error: russh::Error| rejection.lock().unwrap().take().unwrap_or_else(|| ConnectError::other(error));

    let connecting = async {
        match tunnel {
            Some(stream) => client::connect_stream(config, stream, handler).await,
            None => client::connect(config, (target.host.as_str(), target.port), handler).await,
        }
    };
    let mut session =
        tokio::time::timeout(CONNECT_TIMEOUT, connecting).await.map_err(|_| ConnectError::other("Connection timed out"))?.map_err(explain)?;

    let mut saved_password = None;
    let auth = match target.auth {
        Auth::Password { password } => {
            saved_password = Some(password.clone());
            session.authenticate_password(&target.user, password).await.map_err(explain)?
        }
        Auth::Agent => agent_auth(&mut session, &target.user, &mut running_agent().await?).await?,
        Auth::Key { path, passphrase } => {
            let key = keys::load_secret_key(expand_home(&path), passphrase.as_deref())
                .map_err(|error| ConnectError::other(format!("Cannot read key: {error}")))?;
            let hash = session.best_supported_rsa_hash().await.map_err(explain)?.flatten();
            session.authenticate_publickey(&target.user, PrivateKeyWithHashAlg::new(Arc::new(key), hash)).await.map_err(explain)?
        }
    };
    match auth {
        client::AuthResult::Success => Ok(session),
        // Password or key alone is not enough (one-time code), or the server only takes passwords as questions (PAM).
        client::AuthResult::Failure { remaining_methods, .. } if remaining_methods.contains(&MethodKind::KeyboardInteractive) => {
            answer_questions(&mut session, &target.user, saved_password, target.answers).await.map_err(|error| match error {
                Refusal::Transport(error) => explain(error),
                Refusal::Known(error) => error,
            })?;
            Ok(session)
        }
        client::AuthResult::Failure { .. } => Err(ConnectError::AuthFailed),
    }
}

/// A failure of the jump host, told apart from one of the host asked for. Host key questions pass as they are: they name their server.
fn through_jump(error: ConnectError) -> ConnectError {
    match error {
        ConnectError::AuthFailed => ConnectError::other("Jump host: authentication refused"),
        // Limitation: answers typed by the user go to the host asked for only.
        ConnectError::Interactive { .. } => ConnectError::other("Jump host: it asks for a code at login, which is not supported for a jump host"),
        ConnectError::Other { message } if !message.starts_with("Jump host: ") => ConnectError::other(format!("Jump host: {message}")),
        known => known,
    }
}

enum Refusal {
    Transport(russh::Error),
    Known(ConnectError),
}

/// Keyboard-interactive authentication. The saved password answers a lone password question by itself;
/// every other question takes the next of `answers`, and when they run out the questions go back to the user.
async fn answer_questions(session: &mut Connection, user: &str, mut password: Option<String>, answers: Vec<String>) -> Result<(), Refusal> {
    let mut answers = answers.into_iter();
    let mut asked = session.authenticate_keyboard_interactive_start(user, None).await.map_err(Refusal::Transport)?;
    loop {
        let responses = match asked {
            Asked::Success => return Ok(()),
            Asked::Failure { .. } => return Err(Refusal::Known(ConnectError::AuthFailed)),
            Asked::InfoRequest { name, instructions, prompts } => {
                let for_password = matches!(&prompts[..], [one] if !one.echo && one.prompt.to_lowercase().contains("password"));
                if let Some(password) = password.take_if(|_| for_password) {
                    vec![password]
                } else if answers.len() >= prompts.len() {
                    answers.by_ref().take(prompts.len()).collect()
                } else {
                    let questions = prompts.into_iter().map(|each| Question { prompt: each.prompt, echo: each.echo }).collect();
                    return Err(Refusal::Known(ConnectError::Interactive { name, instructions, questions }));
                }
            }
        };
        asked = session.authenticate_keyboard_interactive_respond(responses).await.map_err(Refusal::Transport)?;
    }
}

/// SFTP session on its own connection. Dropping the `RemoteFs` closes the connection.
pub async fn sftp(target: Target, known_hosts_file: PathBuf) -> Result<RemoteFs, ConnectError> {
    let connection = open(target, known_hosts_file).await?;
    let channel = connection.channel_open_session().await.map_err(ConnectError::other)?;
    channel.request_subsystem(true, "sftp").await.map_err(ConnectError::other)?;
    let sftp = russh_sftp::client::SftpSession::new(channel.into_stream()).await.map_err(ConnectError::other)?;
    Ok(RemoteFs { sftp, connection })
}

/// Runs one command on its own connection and returns its standard output.
pub async fn exec(target: Target, known_hosts_file: PathBuf, command: &str) -> Result<Vec<u8>, ConnectError> {
    Ok(run(target, known_hosts_file, command).await?.stdout)
}

/// What a command left: both streams, and its exit status when the server gave one.
pub struct Output {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub status: Option<u32>,
}

/// Runs one command on its own connection, without a terminal, until it ends.
pub async fn run(target: Target, known_hosts_file: PathBuf, command: &str) -> Result<Output, ConnectError> {
    let connection = open(target, known_hosts_file).await?;
    let mut channel = connection.channel_open_session().await.map_err(ConnectError::other)?;
    channel.exec(true, command).await.map_err(ConnectError::other)?;
    let mut output = Output { stdout: Vec::new(), stderr: Vec::new(), status: None };
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::Data { data } => output.stdout.extend_from_slice(&data),
            // Stream 1 is the standard error; there is no other.
            ChannelMsg::ExtendedData { data, ext: 1 } => output.stderr.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => output.status = Some(exit_status),
            _ => {}
        }
    }
    Ok(output)
}

/// Starts a shell with a PTY. Returns the command sender; output arrives through `on_event`.
pub async fn shell(
    target: Target,
    cols: u32,
    rows: u32,
    known_hosts_file: PathBuf,
    on_event: impl Fn(Event) + Send + 'static,
) -> Result<mpsc::UnboundedSender<Cmd>, ConnectError> {
    let session = open(target, known_hosts_file).await?;
    let mut channel = session.channel_open_session().await.map_err(ConnectError::other)?;
    channel.request_pty(false, "xterm-256color", cols, rows, 0, 0, &[]).await.map_err(ConnectError::other)?;
    channel.request_shell(false).await.map_err(ConnectError::other)?;

    let (commands, mut inbox) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut reason = String::from(LOST);
        loop {
            tokio::select! {
                command = inbox.recv() => match command {
                    Some(Cmd::Write(bytes)) => {
                        if channel.data_bytes(bytes).await.is_err() {
                            break;
                        }
                    }
                    Some(Cmd::Resize(cols, rows)) => {
                        let _ = channel.window_change(cols, rows, 0, 0).await;
                    }
                    Some(Cmd::Close) | None => {
                        reason = String::from("Disconnected");
                        break;
                    }
                },
                message = channel.wait() => match message {
                    Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }) => {
                        on_event(Event::Data(data.to_vec()));
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => {
                        reason = format!("Session ended (code {exit_status})");
                    }
                    Some(ChannelMsg::Close) | None => break,
                    Some(_) => {}
                },
            }
        }
        let _ = session.disconnect(Disconnect::ByApplication, "", "en").await;
        on_event(Event::Closed(reason));
    });
    Ok(commands)
}

#[cfg(test)]
mod tests {
    use russh::keys::PrivateKey;
    use russh::keys::ssh_key::private::Ed25519Keypair;

    use super::*;
    use crate::testserver;

    const HOST: &str = "127.0.0.1";

    fn other_key(seed: u8) -> PrivateKey {
        PrivateKey::from(Ed25519Keypair::from_seed(&[seed; 32]))
    }

    async fn start_server() -> u16 {
        testserver::start(0, testserver::tree(&[])).await
    }

    fn known_hosts_file(test: &str) -> PathBuf {
        let file = std::env::temp_dir().join(format!("amarre-{}-{test}", std::process::id()));
        let _ = std::fs::remove_file(&file);
        file
    }

    fn target(port: u16, password: &str, trust_fingerprint: Option<String>) -> Target {
        Target {
            host: HOST.into(),
            port,
            user: "test".into(),
            auth: Auth::Password { password: password.into() },
            trust_fingerprint,
            answers: Vec::new(),
            via: None,
            reverse: None,
        }
    }

    async fn connect(target: Target, file: PathBuf, on_event: impl Fn(Event) + Send + 'static) -> Result<mpsc::UnboundedSender<Cmd>, ConnectError> {
        shell(target, 80, 24, file, on_event).await
    }

    #[tokio::test]
    async fn unknown_host_is_refused_then_trusted_then_remembered() {
        let port = start_server().await;
        let file = known_hosts_file("trust");

        let refused = connect(target(port, "secret", None), file.clone(), |_| {}).await;
        let Err(ConnectError::UnknownHost { fingerprint, .. }) = refused else {
            panic!("un host inconnu doit être refusé");
        };
        assert!(fingerprint.starts_with("SHA256:"));

        let wrong = Some(String::from("SHA256:autre"));
        assert!(connect(target(port, "secret", wrong), file.clone(), |_| {}).await.is_err());

        let (events, mut received) = mpsc::unbounded_channel();
        let session = connect(target(port, "secret", Some(fingerprint)), file.clone(), move |event| {
            let _ = events.send(event);
        })
        .await
        .expect("empreinte validée : connexion acceptée");

        // The test server first sends its banner, then echoes what it receives.
        session.send(Cmd::Write(b"ping".to_vec())).ok().unwrap();
        let mut output = Vec::new();
        while !output.ends_with(b"ping") {
            let Some(Event::Data(bytes)) = received.recv().await else {
                panic!("données attendues");
            };
            output.extend(bytes);
        }

        session.send(Cmd::Close).ok().unwrap();
        let Some(Event::Closed(reason)) = received.recv().await else {
            panic!("fermeture attendue");
        };
        assert_eq!(reason, "Disconnected");

        // The key has been saved: the fingerprint is no longer needed.
        assert!(connect(target(port, "secret", None), file, |_| {}).await.is_ok());
    }

    #[tokio::test]
    async fn questions_of_the_server_go_to_the_user_and_the_saved_password_answers_its_own() {
        let port = start_server().await;
        let file = known_hosts_file("questions");
        known_hosts::learn_known_hosts_path(HOST, port, testserver::host_key().public_key(), &file).unwrap();
        let attempt = |user: &str, answers: &[&str]| {
            let target = Target { user: user.into(), answers: answers.iter().map(|each| each.to_string()).collect(), ..target(port, "secret", None) };
            let file = file.clone();
            async move { open(target, file).await.err() }
        };
        let code = |name: &str| {
            let questions = vec![Question { prompt: "Verification code: ".into(), echo: true }];
            Some(ConnectError::Interactive { name: name.into(), instructions: String::new(), questions })
        };

        // "otp": the password is accepted, then a one-time code is asked.
        assert_eq!(attempt("otp", &[]).await, code("Two-factor"));
        assert_eq!(attempt("otp", &["000000"]).await, Some(ConnectError::AuthFailed));
        assert_eq!(attempt("otp", &[testserver::CODE]).await, None);

        // "pam": the password itself is a question; the saved one answers it, only the code is left to the user.
        assert_eq!(attempt("pam", &[]).await, code("Two-factor"));
        assert_eq!(attempt("pam", &[testserver::CODE]).await, None);
    }

    #[tokio::test]
    async fn a_host_is_reached_through_its_jump_host_and_each_key_is_checked() {
        let (jump, inner) = (start_server().await, start_server().await);
        let file = known_hosts_file("jump");
        let through = |trust: Option<String>, jump_password: &str| {
            let target = Target { via: Some(Box::new(target(jump, jump_password, trust.clone()))), ..target(inner, "secret", trust) };
            let file = file.clone();
            async move { exec(target, file, "history").await }
        };

        // Both servers are unknown: the jump host is named first, then the host behind it.
        let Err(ConnectError::UnknownHost { fingerprint, address }) = through(None, "secret").await else {
            panic!("the jump host must be refused first");
        };
        assert_eq!(address, format!("{HOST}:{jump}"));
        // The two test servers show the same key: the jump host is recorded by hand, so that only it becomes known.
        known_hosts::learn_known_hosts_path(HOST, jump, testserver::host_key().public_key(), &file).unwrap();
        let Err(ConnectError::UnknownHost { address, .. }) = through(None, "secret").await else {
            panic!("the host behind must be refused next");
        };
        assert_eq!(address, format!("{HOST}:{inner}"));

        // Both trusted: a command runs on the host behind, through the jump host.
        assert!(!through(Some(fingerprint), "secret").await.unwrap().is_empty());
        assert_eq!(through(None, "faux").await.err(), Some(ConnectError::other("Jump host: authentication refused")));
    }

    #[tokio::test]
    async fn a_key_held_by_an_agent_logs_in_and_an_empty_agent_says_so() {
        use keys::agent::client::AgentClient;
        let port = start_server().await;
        let file = known_hosts_file("agent");
        known_hosts::learn_known_hosts_path(HOST, port, testserver::host_key().public_key(), &file).unwrap();

        // An in-memory agent, on a pipe of this process instead of the one of Windows.
        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        let incoming = Box::pin(futures::stream::once(async { Ok(theirs) }));
        tokio::spawn(keys::agent::server::serve(incoming, ()));
        let mut agent = AgentClient::connect(ours).dynamic();

        // A password that would be refused: only the agent can open the session below.
        let mut plain = target(port, "faux", None);
        plain.auth = Auth::Key { path: String::from("C:\\absent"), passphrase: None };
        assert!(open(plain, file.clone()).await.is_err());

        // A session not logged in yet.
        async fn connect(port: u16, file: PathBuf) -> Connection {
            let handler = Handler {
                host: HOST.into(),
                port,
                trust_fingerprint: None,
                known_hosts_file: file,
                rejection: Arc::default(),
                _via: None,
                reverse: None,
            };
            client::connect(Arc::new(client::Config::default()), (HOST, port), handler).await.unwrap()
        }
        let mut session = connect(port, file.clone()).await;
        let empty = agent_auth(&mut session, "test", &mut agent).await;
        assert!(matches!(empty, Err(ConnectError::Other { message }) if message.starts_with("The SSH agent holds no key")));

        agent.add_identity(&other_key(3), &[]).await.unwrap();
        let mut session = connect(port, file).await;
        assert!(agent_auth(&mut session, "test", &mut agent).await.unwrap().success());
        assert!(session.channel_open_session().await.is_ok());
    }

    #[tokio::test]
    async fn a_command_returns_its_output_and_exit_status() {
        let port = start_server().await;
        let file = known_hosts_file("run");
        let fingerprint = testserver::host_key().public_key().fingerprint(Default::default()).to_string();
        let output = run(target(port, "secret", Some(fingerprint)), file, "history").await.unwrap();
        assert!(String::from_utf8_lossy(&output.stdout).contains("php artisan migrate"));
        assert_eq!((output.stderr.len(), output.status), (0, Some(0)));
    }

    #[tokio::test]
    async fn wrong_password_is_auth_failed() {
        let port = start_server().await;
        let file = known_hosts_file("auth");
        known_hosts::learn_known_hosts_path(HOST, port, testserver::host_key().public_key(), &file).unwrap();

        let result = connect(target(port, "faux", None), file, |_| {}).await;
        assert_eq!(result.err(), Some(ConnectError::AuthFailed));
    }

    #[tokio::test]
    async fn key_file_authenticates_and_unreadable_key_is_reported() {
        let port = start_server().await;
        let file = known_hosts_file("key");
        known_hosts::learn_known_hosts_path(HOST, port, testserver::host_key().public_key(), &file).unwrap();

        let key_file = known_hosts_file("key-id");
        let pem = other_key(9).to_openssh(russh::keys::ssh_key::LineEnding::LF).unwrap();
        std::fs::write(&key_file, pem.as_bytes()).unwrap();

        let with_key =
            |path: &Path| Target { auth: Auth::Key { path: path.to_string_lossy().into_owned(), passphrase: None }, ..target(port, "", None) };
        assert!(connect(with_key(&key_file), file.clone(), |_| {}).await.is_ok());

        let missing = connect(with_key(Path::new("absent.key")), file, |_| {}).await;
        let Err(ConnectError::Other { message }) = missing else {
            panic!("une clé absente doit être signalée");
        };
        assert!(message.starts_with("Cannot read key"));
    }

    #[tokio::test]
    async fn changed_host_key_is_refused_even_if_trusted() {
        let port = start_server().await;
        let file = known_hosts_file("changed");
        known_hosts::learn_known_hosts_path(HOST, port, other_key(2).public_key(), &file).unwrap();

        let fingerprint = testserver::host_key().public_key().fingerprint(HashAlg::Sha256).to_string();
        let result = connect(target(port, "secret", Some(fingerprint)), file, |_| {}).await;
        assert!(matches!(result.err(), Some(ConnectError::HostKeyChanged { .. })));
    }
}
