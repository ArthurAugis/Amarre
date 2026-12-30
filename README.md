# Amarre

A local-first SSH and SFTP client for Windows and Linux, with an early Android version, built with Rust and Tauri 2.

No account, no cloud, no sync. Hosts, keys and settings stay on your machine, and they only leave it in a file you export yourself.

![Hosts page](docs/screenshots/hosts.png)

## Features

**Terminal**
- SSH sessions in tabs, with horizontal and vertical splits and preset layouts
- Tab groups with names and colours, drag to reorder, collapse, and move tabs or whole groups to another window without dropping the session
- Automatic reconnection when a connection drops (optional), for terminals and file panes, which come back to the same folder; a strip over the pane says what is wrong, when the next attempt is, or that it is connecting, and a dot on the tab says it from afar
- Search in the terminal output (Ctrl+Shift+F)
- Keyboard shortcuts for tabs and splits, listed in Settings
- Snippets: saved commands you can edit, typed at the prompt or run at once, in one terminal or in every terminal of the tab
- Command history panel, including what you just ran in the open terminals: click a command to place it on the prompt, ready to run
- Open tabs, groups, splits and folders are restored at the next launch, in every window; the main window comes back at its place and size

**Files**
- SFTP and local file panes, side by side in the same tab
- Recursive transfers between panes with progress, cancel, a report, and retry of failures
- Conflict policy (overwrite, keep, overwrite if older) and symlink policy (recreate, copy contents, skip)
- Transfers and deletions show how many files are done out of the total
- Optional MCP server, off by default: an AI assistant such as Claude Code runs commands and transfers files on the hosts you allow
- Drag and drop files and folders from the file manager onto a remote pane, and, on Windows, from a pane out to Explorer
- Right-click menu: new file, new folder, rename, copy, cut and paste on the server itself, permissions, delete, folder size
- Built-in editor for text files, local or remote: double-click, edit, Ctrl+S; on a server that allows it, a save replaces the file in one step, so a connection lost midway never leaves it cut short
- Sort by name, size, date or permissions

**Hosts and keys**
- Login with the keys of a running SSH agent: the OpenSSH agent of Windows or Pageant, `ssh-agent` on Linux
- Jump hosts (`ssh -J`): a host can be reached through another one, itself through another
- Two-factor logins: one-time codes and other questions of the server (keyboard-interactive) are asked in a dialog
- Hosts as cards, with groups, colours and search; groups and the hosts inside them are dragged by their grip into any order (or moved from their right-click menu); a host can be duplicated, password included
- Startup command per host, typed in every terminal opened on it
- Keychain: generate Ed25519 keys, with an optional passphrase, paste or import existing private keys (OpenSSH, PEM or PuTTY `.ppk`), assign them to hosts
- Authorise a key on a host in one click, like `ssh-copy-id`
- Import from `~/.ssh/config`, with the files it includes (`Include`) and its jump hosts (`ProxyJump`)
- Tunnels through a host: local (`ssh -L`), remote (`ssh -R`) and SOCKS proxy (`ssh -D`), started by hand or with the app; like a terminal, they ask before trusting a new host and pass on the codes its login asks for, and so do the history and the key deployment
- Encrypted export and import of hosts, keys, passwords, custom themes, snippets and tunnels in a single file

**Interface**
- Five built-in themes, plus custom themes with editable colours
- Interface size from 80 % to 150 %
- Terminal font, font size and scrollback; terminal colours follow the theme, light ones included
- Built-in updates from GitHub releases, checked at startup (optional) or on demand
- Custom title bar, menus, dropdowns and tooltips
- Interface in English or French; another language is one file to add (see Translations)

![Split terminals with the command history panel](docs/screenshots/terminal.png)

![File transfer between two panes](docs/screenshots/files.png)

![Settings: themes and interface size](docs/screenshots/settings.png)

## Security

- Passwords and key passphrases are stored in the keyring of the system (Windows Credential Manager; on Linux the Secret Service: GNOME Keyring, KWallet), never in configuration files.
- The server host key is checked on every connection against a `known_hosts` file. An unknown key is shown with its fingerprint and must be accepted; a changed key blocks the connection.
- Export files that contain keys or passwords are always encrypted with a passphrase ([age](https://age-encryption.org)).
- Besides the SSH connections you open, the app makes a single request: it asks this repository's GitHub releases whether a newer version exists. It sends nothing about you or your hosts, and can be turned off in Settings. On Android it asks the GitHub API the same thing.
- Updates are signed; the app refuses one whose signature does not match the key it was built with.

## Installation

Download the latest `Amarre_x.y.z_x64-setup.exe` from the [releases page](https://github.com/ArthurAugis/Amarre/releases) and run it, or build it from source (see below). Later versions install from Settings, under Updates.

The installer is not code-signed, so Windows SmartScreen shows a warning on first run.

Requirements: Windows 10 or 11 with the WebView2 runtime (included in Windows 11).

On Linux, the same page offers a `.deb` (Debian, Ubuntu), a `.rpm` (Fedora, openSUSE) and an AppImage, built on Ubuntu 22.04. Requirements: WebKitGTK 4.1, and a running Secret Service (GNOME Keyring or KWallet) to store passwords.

On Android, download `Amarre_x.y.z_android-arm64.apk` from the same page on the phone and open it; Android first asks to allow installs from the browser. Requirements: a 64-bit ARM phone with Android 7 or later and an up-to-date Android System WebView. A new version is announced in Settings, with a button that opens its page; it is installed the same way, over the version in place.

## Building from source

Prerequisites:

- [Rust](https://rustup.rs) (stable; MSVC toolchain on Windows)
- [Node.js](https://nodejs.org) 20 or later
- On Windows: Microsoft C++ Build Tools
- On Linux (Debian, Ubuntu): `sudo apt install libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf build-essential`

```powershell
npm install
```

Run in development mode:

```powershell
npm run tauri dev
```

Build the release executable and the NSIS installer. The bundler signs the update artifacts, so it needs the signing key; without it, use `--no-bundle` to get the executable alone:

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = Get-Content "$env:USERPROFILE\.tauri\amarre.key" -Raw; $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""; npm run tauri build -- --bundles nsis
```

Output:

- `src-tauri\target\release\amarre.exe`
- `src-tauri\target\release\bundle\nsis\Amarre_x.y.z_x64-setup.exe`

On Linux, the same command with `--bundles deb,rpm,appimage` writes the packages under `src-tauri/target/release/bundle/`.

### Android (prototype)

The Android version is a work in progress: hosts, saved passwords (encrypted by a key of the Android Keystore), terminals and the files of the server work, on an interface made for touch: navigation at the bottom, a row of keys above the keyboard (Esc, Tab, Ctrl, Alt, arrows, Paste), a long press for the menus or, in a terminal, to select text and copy it, one pane at a time. Files and folders of the phone are sent to the server, and those of the server saved to the phone, through the file picker of Android: Amarre asks for no storage permission and only reaches what you pick. Export, import and private key files go through the same picker: an export made on the PC brings its hosts to the phone. A `~/.ssh/config` picked there comes without the files it includes. While a session, a tunnel or a transfer is open, a notification says so and keeps Android from ending it in the background; swiping the app away from the recent apps closes everything. It needs JDK 17 or later, the Android SDK with NDK 28.2, and the Rust target of the phone:

```powershell
rustup target add aarch64-linux-android
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"; $env:NDK_HOME = "$env:ANDROID_HOME\ndk\28.2.13676358"; npm run tauri android build -- --debug --apk --target aarch64
```

The APK is written to `src-tauri/gen/android/app/build/outputs/apk/universal/debug/`. For the emulator, use the target `x86_64`.

The APK of the releases is signed with a key of its own, alias `amarre`. Without `--debug`, the build takes it from two variables, `ANDROID_KEYSTORE` (path of the keystore) and `ANDROID_KEYSTORE_PASSWORD`; the release workflow takes it from two secrets of the repository, `ANDROID_KEYSTORE_BASE64` and `ANDROID_KEYSTORE_PASSWORD`. To create the key and store both secrets (the first and the last command ask for the password):

```powershell
keytool -genkeypair -keystore "$env:USERPROFILE\.tauri\amarre-android.jks" -alias amarre -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Amarre"
[Convert]::ToBase64String([IO.File]::ReadAllBytes("$env:USERPROFILE\.tauri\amarre-android.jks")) | gh secret set ANDROID_KEYSTORE_BASE64
gh secret set ANDROID_KEYSTORE_PASSWORD
```

Keep a copy of that file and its password: Android only installs an update signed with the same key, so losing it means every user has to uninstall Amarre, hosts included, to get the next version. The debug APK has another signature: uninstall it before installing one from the releases.

## Tests

Type check:

```powershell
npm run check
```

Rust unit tests:

```powershell
cargo test --manifest-path src-tauri/Cargo.toml
```

End-to-end scenario, driven inside the real application window against a built-in test SSH server:

```powershell
powershell -ExecutionPolicy Bypass -File e2e\run.ps1
```

The scenario runs in a sandbox: its own `USERPROFILE` and `APPDATA`, so it never touches your hosts, `known_hosts` or credentials. It launches the app twice to check that tabs and settings survive a restart.

That scenario is Windows only. The Linux build has a shorter one, run in a container with a virtual screen and a GNOME Keyring, so that no Linux machine is needed: saving a host and its password, connecting, the local file pane, permissions and the trash.

```powershell
npm run build; docker run --rm -v "${PWD}:/app" -v amarre-target:/target -v amarre-cargo:/usr/local/cargo/registry rust:1-bookworm sh /app/e2e/linux.sh
```

The Android version has its own scenario, run with real taps on an emulator or a phone plugged in. It erases the data of the debug app on that device and leaves a folder `amarre-e2e` in its downloads; the commands to start it are at the top of [e2e/android.mjs](e2e/android.mjs).

## Translations

The interface is written in English. Every other language is one file, `src/locales/<code>.json`, that maps each English text to its translation. To add a language, German for example:

```powershell
npm run i18n -- de
```

This creates `src/locales/de.json` with every text of the interface. Then:

1. Set `"@language"` to the name shown in Settings (`"Deutsch"`).
2. Fill in the translations. `{0}`, `{1}` stand for values (a name, a number): keep them, in any order. A text left empty shows in English.
3. Run `npm run i18n` again: it lists what is still to translate, and fails as long as something is missing.

The language then shows in Settings by itself; choosing it there applies at once. Nothing is to be declared in the code.

After changing texts in the code, `npm run i18n` updates every locale file: new texts are added empty, those no longer used are removed. In TypeScript, a text of the interface goes through `t("Delete {0}?", name)` (see `src/i18n.ts`); the texts of `index.html` are picked up as written, and so are the messages of the Rust side, which the interface translates when it shows them.

## AI assistants (MCP)

Amarre can act as an [MCP](https://modelcontextprotocol.io) server, so that an AI assistant such as Claude Code runs commands and transfers files on your hosts. It is off by default, and takes two steps:

1. Settings, AI assistants: switch on "Let AI assistants use the hosts you allow". Settings then shows the command that adds Amarre to Claude Code, for example `claude mcp add amarre -- "C:\Program Files\Amarre\amarre.exe" mcp`.
2. In the form of each host the assistant may use, tick "AI assistants may use this host".

The assistant then has five tools: `list_hosts`, `run_command` (exit status, standard output and standard error, 120 s by default), `list_directory`, `upload` and `download` (files and folders over SFTP; existing files are overwritten, folders merged).

- The server is `amarre mcp`: the same program, without a window, talking JSON-RPC on its standard input and output. The app does not need to be open.
- It connects with the saved login of the host. A host key that is not trusted yet is refused, as are servers that ask questions at login: connect once from Amarre first.
- Switching off in Settings, or unticking a host, applies to the next call.
- Claude Code asks before each tool call unless you allowed the tool for good: a command run this way can do anything the host's user can.

## Where data is stored

On Windows. On Linux, `%APPDATA%\amarre` reads `$XDG_CONFIG_HOME/amarre` (`~/.config/amarre` by default) and `%USERPROFILE%` reads `~`.

| Data | Location |
| --- | --- |
| Hosts | `%APPDATA%\amarre\hosts.json` |
| Private keys | `%APPDATA%\amarre\keys\` |
| Open tabs and groups of each window | `%APPDATA%\amarre\session.json` |
| Place and size of the main window | `%APPDATA%\amarre\window.json` |
| AI assistants switched on or off | `%APPDATA%\amarre\mcp.json` |
| Passwords and passphrases | Windows Credential Manager; Secret Service on Linux; encrypted by the Android Keystore on Android |
| Known host keys | `%USERPROFILE%\.ssh\known_hosts` |
| Themes, interface size, terminal settings, snippets and tunnels | WebView local storage |

## Tech stack

- [Tauri 2](https://tauri.app) for the desktop shell
- [russh](https://github.com/Eugeny/russh) and russh-sftp for SSH and SFTP
- [xterm.js](https://xtermjs.org) for the terminal
- TypeScript and Vite for the interface, with no UI framework

## Project layout

```
src/              Interface (TypeScript, CSS)
src/locales/      Translations of the interface, one file per language
scripts/          Check and update of the translation files
src-tauri/src/    Backend (Rust): SSH, SFTP, transfers, keychain, import and export
e2e/              End-to-end scenario and its runner
docs/screenshots/ Images of this README
```

## Known limitations

- Messages written by Windows or by the server (the reason of a refused connection, of a file error) are shown as received; file sizes and dates keep one format in every language.

- Linux: files cannot be dragged out of the window; on Wayland the window does not come back at its place (the size does); only the AppImage updates itself from Settings. No macOS or iOS version.
- Android (prototype): no selection of text in the terminal, some manufacturers end apps in the background whatever they ask (turn off the battery optimisation of Amarre there), Android refuses the Download folder itself as a place to save (pick or create a folder inside), files saved to the phone take the current date, no in-app update, a single window.
- `Include`, `Match` and wildcard `Host` entries of `~/.ssh/config` are ignored on import, and so is `ProxyJump`.
- A jump host that asks for a one-time code is not supported; the host behind it can ask for one.
- Only the main window reopens where it was, with its size; the other windows reopen at the default place and size.
- A remote tunnel listens on the loopback address of the server and leads to this computer only; the SOCKS proxy speaks SOCKS5 without authentication.
- Deleting in the local file pane sends to the Recycle Bin, except what the bin cannot hold (network drive, item too large), deleted for good without a warning. Deleting on a server is always permanent.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
