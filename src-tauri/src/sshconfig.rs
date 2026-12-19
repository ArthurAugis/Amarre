//! Reads hosts from an OpenSSH client config (`~/.ssh/config`).
//! Limitation: `Include` and `Match` blocks are ignored, and only `Host *` provides defaults.
//! Follow includes if a real config ever needs it.

use std::collections::HashMap;

use crate::hosts::{Host, HostAuth};

struct Block {
    patterns: Vec<String>,
    options: HashMap<String, String>,
}

/// One host per plain alias; aliases with wildcards or negations only describe defaults.
/// `default_user` stands in for the local user name OpenSSH would use.
pub fn parse(text: &str, default_user: &str) -> Vec<Host> {
    // Options written before the first `Host` line apply to every host.
    let mut blocks = vec![Block { patterns: vec![String::from("*")], options: HashMap::new() }];
    for line in text.lines().map(str::trim).filter(|line| !line.is_empty() && !line.starts_with('#')) {
        let (key, value) = line.split_once(|c: char| c.is_whitespace() || c == '=').unwrap_or((line, ""));
        let value = value.trim_start_matches(|c: char| c.is_whitespace() || c == '=').trim();
        match key.to_lowercase().as_str() {
            "host" => {
                blocks.push(Block { patterns: value.split_whitespace().map(|p| p.trim_matches('"').to_string()).collect(), options: HashMap::new() })
            }
            "match" => blocks.push(Block { patterns: Vec::new(), options: HashMap::new() }),
            // As in OpenSSH, the first value obtained for an option wins.
            key => {
                blocks.last_mut().unwrap().options.entry(key.to_string()).or_insert_with(|| value.trim_matches('"').to_string());
            }
        }
    }

    let mut defaults: HashMap<&str, &str> = HashMap::new();
    for block in blocks.iter().filter(|block| block.patterns.iter().any(|pattern| pattern == "*")) {
        for (key, value) in &block.options {
            defaults.entry(key).or_insert(value);
        }
    }

    let mut hosts: Vec<Host> = Vec::new();
    for block in &blocks {
        let option = |key: &str| block.options.get(key).map(String::as_str).or_else(|| defaults.get(key).copied());
        for alias in block.patterns.iter().filter(|pattern| !pattern.contains(['*', '?', '!'])) {
            let host = Host {
                ai: false,
                id: format!("ssh-config-{alias}"),
                name: alias.clone(),
                address: option("hostname").unwrap_or(alias).to_string(),
                port: option("port").and_then(|port| port.parse().ok()).unwrap_or(22),
                user: option("user").unwrap_or(default_user).to_string(),
                group: String::new(),
                color: String::new(),
                auth: match option("identityfile") {
                    Some(path) => HostAuth::Key { path: path.to_string() },
                    None => HostAuth::Password,
                },
                jump: None,
                startup: String::new(),
            };
            if host.validate().is_ok() && hosts.iter().all(|known| known.name != host.name) {
                hosts.push(host);
            }
        }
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
        let hosts = parse(config, "local");
        let names: Vec<&str> = hosts.iter().map(|host| host.name.as_str()).collect();
        assert_eq!(names, ["prod", "staging", "hostinger", "bare"]);

        let prod = &hosts[0];
        assert_eq!((prod.address.as_str(), prod.port, prod.user.as_str()), ("203.0.113.10", 2200, "deploy"));
        assert_eq!(prod.auth, HostAuth::Key { path: "~/.ssh/id_prod".into() });
        assert_eq!((hosts[2].port, hosts[2].user.as_str()), (65002, "u123456"));

        let bare = &hosts[3];
        assert_eq!((bare.address.as_str(), bare.user.as_str()), ("bare", "fallback"));
        assert_eq!(bare.auth, HostAuth::Key { path: "C:\\Users\\me\\.ssh\\id_ed25519".into() });

        let alone = parse("Host solo\n", "local");
        assert_eq!((alone[0].user.as_str(), alone[0].port, &alone[0].auth), ("local", 22, &HostAuth::Password));
        assert!(parse("Host solo\n", "").is_empty(), "a host without any user is not importable");
    }
}
