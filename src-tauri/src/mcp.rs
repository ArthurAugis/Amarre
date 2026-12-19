//! MCP server (Model Context Protocol) on the standard input and output: `amarre mcp`, started by an AI assistant
//! such as Claude Code. It does nothing unless switched on in Settings, and then only on the hosts whose form allows
//! it. Connections use what the app knows, the saved logins and the trusted host keys: nothing is ever asked.

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use serde_json::{Value, json};

use crate::fsys::{Fs, Kind};
use crate::hosts::{self, Host};
use crate::ssh::{self, ConnectError};
use crate::transfer::{self, OnConflict, Options, Symlinks};

/// Answered when the client gives none.
const PROTOCOL: &str = "2025-06-18";
const OFF: &str = "AI assistants are switched off in the Settings of Amarre";
/// What a command may return to the assistant, per stream: its end is kept.
const MAX_OUTPUT: usize = 50_000;

/// Beside hosts.json: `{"enabled": true}` once switched on in Settings.
fn switch_file(hosts_file: &Path) -> PathBuf {
    hosts_file.with_file_name("mcp.json")
}

pub fn enabled(hosts_file: &Path) -> bool {
    std::fs::read_to_string(switch_file(hosts_file))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value["enabled"].as_bool())
        .unwrap_or(false)
}

pub fn set_enabled(hosts_file: &Path, on: bool) -> Result<(), String> {
    let file = switch_file(hosts_file);
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    }
    std::fs::write(file, json!({ "enabled": on }).to_string()).map_err(|error| error.to_string())
}

/// Reads one JSON-RPC message per line until the client closes the input.
// Limitation: one request at a time; a long command holds the next ones back.
pub fn serve() {
    let runtime = tokio::runtime::Runtime::new().expect("Tokio runtime");
    let hosts_file = hosts::default_file();
    let mut out = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(message) => runtime.block_on(answer(&hosts_file, &message)),
            Err(error) => Some(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": error.to_string() } })),
        };
        if let Some(reply) = reply {
            let _ = writeln!(out, "{reply}");
            let _ = out.flush();
        }
    }
}

async fn answer(hosts_file: &Result<PathBuf, String>, message: &Value) -> Option<Value> {
    // A notification has no identifier and gets no answer.
    let id = message.get("id")?.clone();
    let params = &message["params"];
    let result = match message["method"].as_str().unwrap_or("") {
        // The version the client speaks is answered as is: the few methods used here are the same in all of them.
        "initialize" => json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or(PROTOCOL),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "amarre", "version": env!("CARGO_PKG_VERSION") },
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tools() }),
        "tools/call" => call(hosts_file, params["name"].as_str().unwrap_or(""), &params["arguments"]).await,
        other => return Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("Unknown method: {other}") } })),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn tools() -> Value {
    let host = json!({ "type": "string", "description": "Name of the host in Amarre, as list_hosts gives it" });
    let path = |what: &str| json!({ "type": "string", "description": what });
    json!([
        {
            "name": "list_hosts",
            "description": "Lists the SSH hosts saved in Amarre that AI assistants may use.",
            "inputSchema": { "type": "object", "properties": {} },
        },
        {
            "name": "run_command",
            "description": "Runs a shell command on a host over SSH, without a terminal, and returns its exit status, standard output and standard error.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "host": host,
                    "command": { "type": "string" },
                    "timeout_seconds": { "type": "integer", "description": "Time given to the command, 120 by default" },
                },
                "required": ["host", "command"],
            },
        },
        {
            "name": "list_directory",
            "description": "Lists a folder of a host over SFTP: folders end with a slash, files give their size.",
            "inputSchema": { "type": "object", "properties": { "host": host, "path": path("Folder on the host") }, "required": ["host", "path"] },
        },
        {
            "name": "upload",
            "description": "Copies a file or a folder of this computer to a host over SFTP. remote_path is the full path of the copy, not the folder that receives it. Existing files are overwritten; folders are merged.",
            "inputSchema": {
                "type": "object",
                "properties": { "host": host, "local_path": path("File or folder of this computer"), "remote_path": path("Full path of the copy on the host") },
                "required": ["host", "local_path", "remote_path"],
            },
        },
        {
            "name": "download",
            "description": "Copies a file or a folder of a host to this computer over SFTP. local_path is the full path of the copy, not the folder that receives it. Existing files are overwritten; folders are merged.",
            "inputSchema": {
                "type": "object",
                "properties": { "host": host, "remote_path": path("File or folder on the host"), "local_path": path("Full path of the copy on this computer") },
                "required": ["host", "remote_path", "local_path"],
            },
        },
    ])
}

async fn call(hosts_file: &Result<PathBuf, String>, name: &str, args: &Value) -> Value {
    let outcome = match hosts_file {
        Err(error) => Err(error.clone()),
        Ok(file) => match name {
            "list_hosts" => list_hosts(file),
            "run_command" => run_command(file, args).await,
            "list_directory" => list_directory(file, args).await,
            "upload" => copy(file, args, true).await,
            "download" => copy(file, args, false).await,
            _ => Err(format!("Unknown tool: {name}")),
        },
    };
    let (text, failed) = match outcome {
        Ok(text) => (text, false),
        Err(text) => (text, true),
    };
    json!({ "content": [{ "type": "text", "text": text }], "isError": failed })
}

fn argument<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args[key].as_str().filter(|value| !value.is_empty()).ok_or_else(|| format!("Missing argument: {key}"))
}

/// The host named (or identified) by `wanted`, when AI assistants may use it.
fn allowed(hosts_file: &Path, wanted: &str) -> Result<Host, String> {
    if !enabled(hosts_file) {
        return Err(OFF.into());
    }
    let host = hosts::load(hosts_file)?
        .into_iter()
        .find(|host| host.id == wanted || host.name.eq_ignore_ascii_case(wanted))
        .ok_or_else(|| format!("No host named {wanted} in Amarre"))?;
    if !host.ai {
        return Err(format!("{} is not open to AI assistants: tick \"AI assistants may use this host\" in its form in Amarre", host.name));
    }
    Ok(host)
}

fn why(error: ConnectError) -> String {
    match error {
        ConnectError::UnknownHost { fingerprint, address } => {
            format!("Unknown host key for {address} ({fingerprint}): connect once from Amarre to trust it")
        }
        ConnectError::HostKeyChanged { line } => format!("The host key changed (line {line} of known_hosts): connection refused"),
        ConnectError::AuthFailed => String::from("Authentication failed"),
        ConnectError::Interactive { .. } => String::from("The server asks questions at login: connect from Amarre"),
        ConnectError::Other { message } => message,
    }
}

async fn remote_fs(host: &Host) -> Result<Fs, String> {
    let (target, known_hosts) = crate::target_for(&host.id, None, Vec::new()).map_err(why)?;
    Ok(Fs::Remote(Arc::new(ssh::sftp(target, known_hosts).await.map_err(why)?)))
}

fn list_hosts(hosts_file: &Path) -> Result<String, String> {
    if !enabled(hosts_file) {
        return Err(OFF.into());
    }
    let open: Vec<String> = hosts::load(hosts_file)?
        .into_iter()
        .filter(|host| host.ai)
        .map(|host| {
            let group = if host.group.is_empty() { String::new() } else { format!(", group {}", host.group) };
            format!("{} ({}@{}:{}){group}", host.name, host.user, host.address, host.port)
        })
        .collect();
    if open.is_empty() {
        return Err(String::from("No host is open to AI assistants: tick \"AI assistants may use this host\" in the form of a host in Amarre"));
    }
    Ok(open.join("\n"))
}

/// The end of an output, which says how the command ended, within `MAX_OUTPUT` bytes.
fn tail(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    if text.len() <= MAX_OUTPUT {
        return text.into_owned();
    }
    let mut at = text.len() - MAX_OUTPUT;
    while !text.is_char_boundary(at) {
        at += 1;
    }
    format!("[first {at} bytes left out]\n{}", &text[at..])
}

async fn run_command(hosts_file: &Path, args: &Value) -> Result<String, String> {
    let host = allowed(hosts_file, argument(args, "host")?)?;
    let command = argument(args, "command")?;
    let limit = args["timeout_seconds"].as_u64().unwrap_or(120).clamp(1, 3600);
    let (target, known_hosts) = crate::target_for(&host.id, None, Vec::new()).map_err(why)?;
    let output = tokio::time::timeout(Duration::from_secs(limit), ssh::run(target, known_hosts, command))
        .await
        .map_err(|_| format!("No end after {limit} s: the command may still be running on the server"))?
        .map_err(why)?;
    let status = output.status.map_or_else(|| String::from("unknown"), |status| status.to_string());
    Ok(format!("exit status: {status}\n--- standard output\n{}\n--- standard error\n{}", tail(&output.stdout), tail(&output.stderr)))
}

async fn list_directory(hosts_file: &Path, args: &Value) -> Result<String, String> {
    let host = allowed(hosts_file, argument(args, "host")?)?;
    let entries = remote_fs(&host).await?.list(argument(args, "path")?).await?;
    Ok(entries
        .iter()
        .map(|entry| match entry.meta.kind {
            Kind::Dir => format!("{}/", entry.name),
            Kind::Symlink => format!("{} (link)", entry.name),
            Kind::File => format!("{} ({} bytes)", entry.name, entry.meta.size),
        })
        .collect::<Vec<_>>()
        .join("\n"))
}

async fn copy(hosts_file: &Path, args: &Value, upload: bool) -> Result<String, String> {
    let host = allowed(hosts_file, argument(args, "host")?)?;
    let (local_path, remote_path) = (argument(args, "local_path")?, argument(args, "remote_path")?);
    let (local, remote) = (Fs::Local, remote_fs(&host).await?);
    let options = Options { on_conflict: OnConflict::Overwrite, symlinks: Symlinks::Recreate };
    let (source, destination, pair) =
        if upload { (&local, &remote, (local_path, remote_path)) } else { (&remote, &local, (remote_path, local_path)) };
    let report = transfer::run(source, destination, vec![(pair.0.to_string(), pair.1.to_string())], options, &AtomicBool::new(false), &|_| {}).await;
    let mut lines = vec![format!("{} files copied, {} links recreated, {} links skipped", report.copied, report.links.len(), report.ignored.len())];
    lines.extend(report.failed.iter().map(|failure| format!("failed: {}: {}", failure.source, failure.error)));
    if report.failed.is_empty() { Ok(lines.join("\n")) } else { Err(lines.join("\n")) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(test: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("amarre-mcp-{}-{test}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("hosts.json")
    }

    #[tokio::test]
    async fn speaks_the_protocol_and_answers_notifications_with_nothing() {
        let file = Ok(scratch("protocol"));
        let ask = |method: &str| json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": { "protocolVersion": "2025-03-26" } });
        let started = answer(&file, &ask("initialize")).await.unwrap();
        assert_eq!(
            (started["result"]["serverInfo"]["name"].as_str(), started["result"]["protocolVersion"].as_str()),
            (Some("amarre"), Some("2025-03-26"))
        );
        assert_eq!(answer(&file, &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await, None);
        assert_eq!(answer(&file, &ask("tools/list")).await.unwrap()["result"]["tools"].as_array().unwrap().len(), 5);
        assert_eq!(answer(&file, &ask("resources/list")).await.unwrap()["error"]["code"], -32601);
    }

    #[tokio::test]
    async fn nothing_is_reached_unless_switched_on_and_allowed_by_the_host() {
        let file = scratch("access");
        let host = |name: &str, ai: bool| json!({ "id": name, "name": name, "address": "192.0.2.1", "port": 22, "user": "root", "auth": { "kind": "agent" }, "ai": ai });
        std::fs::write(&file, json!([host("Closed", false), host("Open", true)]).to_string()).unwrap();
        async fn tool(file: &Path, name: &str, args: Value) -> (bool, String) {
            let reply = call(&Ok(file.to_path_buf()), name, &args).await;
            (reply["isError"].as_bool().unwrap(), reply["content"][0]["text"].as_str().unwrap().to_owned())
        }

        assert_eq!(tool(&file, "list_hosts", json!({})).await, (true, OFF.to_owned()));
        assert_eq!(tool(&file, "run_command", json!({ "host": "Open", "command": "id" })).await, (true, OFF.to_owned()));
        set_enabled(&file, true).unwrap();
        assert_eq!(tool(&file, "list_hosts", json!({})).await, (false, String::from("Open (root@192.0.2.1:22)")));
        let (failed, text) = tool(&file, "run_command", json!({ "host": "closed", "command": "id" })).await;
        assert!(failed && text.starts_with("Closed is not open to AI assistants"), "{text}");
        assert_eq!(allowed(&file, "open").unwrap().name, "Open");
        set_enabled(&file, false).unwrap();
        assert!(allowed(&file, "Open").is_err());
    }

    #[test]
    fn a_long_output_keeps_its_end() {
        let long = format!("{}end", "x".repeat(MAX_OUTPUT));
        let kept = tail(long.as_bytes());
        assert!(kept.starts_with("[first 3 bytes left out]") && kept.ends_with("end"));
        assert_eq!(tail(b"short"), "short");
    }
}
