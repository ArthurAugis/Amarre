//! Reads hosts from an OpenSSH client config (`~/.ssh/config`), with the files it includes and its jump hosts.
//! Limitation: `Match` blocks are ignored, and so are the wildcards in the folders of an `Include` (not in its file name).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::hosts::{Host, HostAuth};

/// How deep files may include one another, as in OpenSSH.
const MAX_DEPTH: u8 = 16;

#[derive(Clone)]
struct Block {
    patterns: Vec<String>,
    options: HashMap<String, String>,
}

impl Block {
    /// As in OpenSSH: one pattern must match, and none of those that start with `!`.
    fn applies(&self, alias: &str) -> bool {
        !self.patterns.iter().any(|pattern| pattern.strip_prefix('!').is_some_and(|pattern| matches(pattern, alias)))
            && self.patterns.iter().any(|pattern| matches(pattern, alias))
    }
}

/// `*`: any characters, `?`: a single one.
fn matches(pattern: &str, name: &str) -> bool {
    match pattern.chars().next() {
        None => name.is_empty(),
        Some('*') => (0..=name.len()).filter(|at| name.is_char_boundary(*at)).any(|at| matches(&pattern[1..], &name[at..])),
        Some(first) => {
            name.chars().next().is_some_and(|c| (first == '?' || first == c) && matches(&pattern[first.len_utf8()..], &name[c.len_utf8()..]))
        }
    }
}

/// Words of a value; quotes keep spaces together.
fn words(value: &str) -> Vec<String> {
    let mut words = vec![String::new()];
    let mut quoted = false;
    for c in value.chars() {
        match c {
            '"' => quoted = !quoted,
            c if c.is_whitespace() && !quoted => words.push(String::new()),
            c => words.last_mut().unwrap().push(c),
        }
    }
    words.retain(|word| !word.is_empty());
    words
}

/// The files an `Include` names, in order. A relative path starts from `folder`, that of the config.
fn included(value: &str, folder: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for word in words(value) {
        let path = match (word.strip_prefix('~'), std::env::home_dir()) {
            (Some(rest), Some(home)) => home.join(rest.trim_start_matches(['/', '\\'])),
            _ => folder.join(&word),
        };
        let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        if !name.contains(['*', '?']) {
            files.push(path);
            continue;
        }
        let listed = path.parent().and_then(|parent| std::fs::read_dir(parent).ok()).into_iter().flatten().flatten();
        let mut found: Vec<PathBuf> = listed
            .filter(|entry| matches(&name, &entry.file_name().to_string_lossy()))
            .map(|entry| entry.path())
            .filter(|path| path.is_file())
            .collect();
        found.sort();
        files.extend(found);
    }
    files
}

fn read(text: &str, folder: Option<&Path>, depth: u8, blocks: &mut Vec<Block>) {
    for line in text.lines().map(str::trim).filter(|line| !line.is_empty() && !line.starts_with('#')) {
        let (key, value) = line.split_once(|c: char| c.is_whitespace() || c == '=').unwrap_or((line, ""));
        let value = value.trim_start_matches(|c: char| c.is_whitespace() || c == '=').trim();
        match key.to_lowercase().as_str() {
            "host" => blocks.push(Block { patterns: words(value), options: HashMap::new() }),
            "match" => blocks.push(Block { patterns: Vec::new(), options: HashMap::new() }),
            "include" => {
                let Some(folder) = folder.filter(|_| depth < MAX_DEPTH) else { continue };
                // What follows the line still belongs to the block the line is in.
                let around = blocks.last().unwrap().patterns.clone();
                for file in included(value, folder) {
                    // As OpenSSH does, a file that cannot be read is passed over.
                    let Ok(text) = std::fs::read_to_string(&file) else { continue };
                    blocks.push(Block { patterns: around.clone(), options: HashMap::new() });
                    read(&text, Some(folder), depth + 1, blocks);
                }
                blocks.push(Block { patterns: around, options: HashMap::new() });
            }
            // As in OpenSSH, the first value obtained for an option wins.
            key => {
                blocks.last_mut().unwrap().options.entry(key.to_string()).or_insert_with(|| value.trim_matches('"').to_string());
            }
        }
    }
}

/// One host per plain alias; aliases with wildcards or negations only describe defaults.
/// `default_user` stands in for the local user name OpenSSH would use. `folder`: where the config is, for its includes.
pub fn parse(text: &str, default_user: &str, folder: Option<&Path>) -> Vec<Host> {
    // Options written before the first `Host` line apply to every host.
    let mut blocks = vec![Block { patterns: vec![String::from("*")], options: HashMap::new() }];
    read(text, folder, 0, &mut blocks);

    let option = |alias: &str, key: &str| blocks.iter().filter(|block| block.applies(alias)).find_map(|block| block.options.get(key)).cloned();
    let host = |alias: &str| Host {
        ai: false,
        id: format!("ssh-config-{alias}"),
        name: alias.to_string(),
        address: option(alias, "hostname").map_or_else(|| alias.to_string(), |address| address.replace("%h", alias)),
        port: option(alias, "port").and_then(|port| port.parse().ok()).unwrap_or(22),
        user: option(alias, "user").unwrap_or_else(|| default_user.to_string()),
        group: String::new(),
        color: String::new(),
        auth: match option(alias, "identityfile") {
            Some(path) => HostAuth::Key { path },
            None => HostAuth::Password,
        },
        jump: None,
        startup: String::new(),
    };

    let mut hosts: Vec<Host> = Vec::new();
    for alias in blocks.iter().flat_map(|block| &block.patterns).filter(|pattern| !pattern.contains(['*', '?', '!'])) {
        let host = host(alias);
        if host.validate().is_ok() && hosts.iter().all(|known| known.name != host.name) {
            hosts.push(host);
        }
    }

    // `ProxyJump a,b`: through a, then b. A jump host written in place (`user@address:port`) becomes a host of its own.
    // Limitation: a hop has one way in: with `a,b`, every host behind b then goes through a as well.
    // Those added at the end are visited too: OpenSSH reads the config for a jump host as for any other.
    let mut at = 0;
    while at < hosts.len() {
        let jumps = option(&hosts[at].name, "proxyjump").filter(|jumps| !jumps.eq_ignore_ascii_case("none")).unwrap_or_default();
        let mut behind = at;
        for hop in jumps.split(',').map(|hop| hop.trim().trim_start_matches("ssh://")).filter(|hop| !hop.is_empty()).rev() {
            let position = hosts.iter().position(|known| known.name == hop).or_else(|| {
                let (user, place) = hop.rsplit_once('@').map_or((None, hop), |(user, place)| (Some(user), place));
                // An IPv6 address is in brackets when a port follows it.
                let (name, port) = match place.rsplit_once(':') {
                    Some((name, port)) if !name.contains(':') || name.ends_with(']') => (name, port.parse().ok()),
                    _ => (place, None),
                };
                let mut added = host(name.trim_matches(['[', ']']));
                added.id = format!("ssh-config-{hop}");
                added.name = hop.to_string();
                added.user = user.map_or(added.user, str::to_string);
                added.port = port.unwrap_or(added.port);
                added.validate().ok()?;
                hosts.push(added);
                Some(hosts.len() - 1)
            });
            let Some(position) = position else { break };
            // `Host *` often names a jump host for all, itself included: it is reached directly, and no two hosts go through each other.
            let mut through = Some(position);
            while through.is_some_and(|through| through != behind) {
                through = hosts[through.unwrap()].jump.as_ref().and_then(|jump| hosts.iter().position(|known| known.id == *jump));
            }
            if through.is_some() || hosts[behind].jump.is_some() {
                break;
            }
            hosts[behind].jump = Some(hosts[position].id.clone());
            behind = position;
        }
        at += 1;
    }
    hosts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_are_read_with_defaults_and_wildcards_are_skipped() {
        let config = "
            # production
            Host prod staging
              HostName 203.0.113.10
              User deploy
              IdentityFile ~/.ssh/id_prod
              IdentityFile ~/.ssh/ignored

            Host hostinger
              HostName=198.51.100.7
              Port 65002
              user u123456

            Host *.internal !bastion
              User nobody

            Host bare

            Match host prod
              User hijacked

            Host *
              User fallback
              Port 2200
              IdentityFile \"C:\\Users\\me\\.ssh\\id_ed25519\"
        ";
        let hosts = parse(config, "local", None);
        let names: Vec<&str> = hosts.iter().map(|host| host.name.as_str()).collect();
        assert_eq!(names, ["prod", "staging", "hostinger", "bare"]);

        let prod = &hosts[0];
        assert_eq!((prod.address.as_str(), prod.port, prod.user.as_str()), ("203.0.113.10", 2200, "deploy"));
        assert_eq!(prod.auth, HostAuth::Key { path: "~/.ssh/id_prod".into() });
        assert_eq!((hosts[2].port, hosts[2].user.as_str()), (65002, "u123456"));

        let bare = &hosts[3];
        assert_eq!((bare.address.as_str(), bare.user.as_str()), ("bare", "fallback"));
        assert_eq!(bare.auth, HostAuth::Key { path: "C:\\Users\\me\\.ssh\\id_ed25519".into() });

        let alone = parse("Host solo\n", "local", None);
        assert_eq!((alone[0].user.as_str(), alone[0].port, &alone[0].auth), ("local", 22, &HostAuth::Password));
        assert!(parse("Host solo\n", "", None).is_empty(), "a host without any user is not importable");
    }

    #[test]
    fn included_files_are_read_and_the_block_goes_on_after_them() {
        let dir = std::env::temp_dir().join(format!("amarre-include-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("config.d")).unwrap();
        std::fs::write(dir.join("config.d/20-b.conf"), "Host b\n  User second\n").unwrap();
        std::fs::write(dir.join("config.d/10-a.conf"), "Host a b\n  User first\nInclude ../loop\n").unwrap();
        std::fs::write(dir.join("config.d/notes.txt"), "Host no\n").unwrap();
        // Two files that include each other: read a few times, not for ever.
        std::fs::write(dir.join("loop"), "Include loop\n").unwrap();
        std::fs::write(dir.join("user"), "User shared\n").unwrap();
        let config = "Include config.d/*.conf absent\nHost c\n  Include user\n  Port 2222\nHost d\n";
        let hosts = parse(config, "local", Some(&dir));
        let read: Vec<(&str, &str, u16)> = hosts.iter().map(|host| (host.name.as_str(), host.user.as_str(), host.port)).collect();
        assert_eq!(read, [("a", "first", 22), ("b", "first", 22), ("c", "shared", 2222), ("d", "local", 22)]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn jump_hosts_are_kept_and_those_written_in_place_become_hosts() {
        let config = "
            Host web
              ProxyJump bastion
            Host db
              ProxyJump admin@203.0.113.9:2200,bastion
            Host far
              ProxyJump ops@[2001:db8::1]:22
            Host open
              ProxyJump none
            Host bastion
              HostName %h.example.com
            Host *
              User me
              ProxyJump bastion
        ";
        let hosts = parse(config, "local", None);
        let find = |name: &str| hosts.iter().find(|host| host.name == name).unwrap();
        assert_eq!(find("web").jump.as_deref(), Some("ssh-config-bastion"));
        assert_eq!(find("db").jump.as_deref(), Some("ssh-config-bastion"));
        assert_eq!(find("bastion").address, "bastion.example.com");
        // Its own `Host *` jump is itself; the first hop of `db` leads to it.
        assert_eq!(find("bastion").jump.as_deref(), Some("ssh-config-admin@203.0.113.9:2200"));
        let hop = find("admin@203.0.113.9:2200");
        assert_eq!((hop.address.as_str(), hop.port, hop.user.as_str()), ("203.0.113.9", 2200, "admin"));
        let far = find("ops@[2001:db8::1]:22");
        assert_eq!((far.address.as_str(), far.port, far.user.as_str()), ("2001:db8::1", 22, "ops"));
        assert_eq!(find("open").jump, None);
    }
}
