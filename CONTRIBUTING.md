# Contributing

## Setup

Requirements: Windows 10 or 11, Rust (stable, MSVC toolchain), Node.js 20 or later, Microsoft C++ Build Tools.

```powershell
npm install
npm run tauri dev
```

## Before opening a pull request

```powershell
npm run check
cargo fmt --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
powershell -ExecutionPolicy Bypass -File e2e\run.ps1
```

The end-to-end scenario drives the real window against a built-in test server, in a sandboxed profile. A change to the interface or to a command should come with a step in `e2e/scenario.js`.

## Conventions

- Code, comments and interface text are in English.
- The interface is plain TypeScript and CSS: no UI framework, no new dependency for what a few lines can do.
- Secrets never go to a configuration file or a log. Passwords and passphrases belong in the Windows Credential Manager.
