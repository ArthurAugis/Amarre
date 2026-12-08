//! Command history of the remote account, read from the shell's own history files.
//! Limitation: a shell writes its history file when it exits (bash, by default), so the commands typed
//! in the terminals still open are not there yet. Track typed lines client-side if that gap matters.

/// Read-only. Whatever shell is installed, missing files are skipped silently.
pub const COMMAND: &str = "cat ~/.bash_history ~/.zsh_history ~/.local/share/fish/fish_history 2>/dev/null | tail -n 3000";

const KEPT: usize = 500;

/// Most recent first, each command once. Understands plain lines (bash), `: time:0;command` (zsh)
/// and `- cmd: command` (fish); timestamps and fish metadata are dropped.
pub fn parse(output: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(output);
    let mut commands: Vec<String> = Vec::new();
    for line in text.lines().rev() {
        let line = line.trim_end();
        let command = if let Some(fish) = line.strip_prefix("- cmd: ") {
            fish
        } else if line.starts_with("  when: ") || line.starts_with("  paths:") || line.starts_with("    - ") || line.starts_with('#') {
            continue;
        } else if let Some((stamp, zsh)) = line.strip_prefix(": ").and_then(|rest| rest.split_once(';')) {
            if stamp.chars().all(|c| c.is_ascii_digit() || c == ':') { zsh } else { line }
        } else {
            line
        }
        .trim();
        if !command.is_empty() && !commands.iter().any(|known| known == command) {
            commands.push(command.to_string());
            if commands.len() == KEPT {
                break;
            }
        }
    }
    commands
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_is_newest_first_deduplicated_and_shell_agnostic() {
        let output = "cd /var/www\n#1700000000\nphp artisan migrate\ncd /var/www\n: 1700000001:0;git pull\n: not a stamp;x\n- cmd: ls -la\n  when: 1700000002\n  paths:\n    - /tmp\n\n";
        assert_eq!(parse(output.as_bytes()), ["ls -la", ": not a stamp;x", "git pull", "cd /var/www", "php artisan migrate"]);
        assert!(parse(b"").is_empty());
    }
}
