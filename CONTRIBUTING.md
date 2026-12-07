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

## Releasing

1. Set the same version in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `package.json`, then commit and push.
2. Start the Release workflow: push a tag (`git tag v0.2.0` then `git push origin v0.2.0`), or run it by hand from the Actions tab.
3. The workflow builds the installer, signs it and publishes a GitHub release with `latest.json`. Installed copies of Amarre then offer the update.

The workflow needs the repository secret `TAURI_SIGNING_PRIVATE_KEY`: the content of the private key whose public half is in `tauri.conf.json`. Add `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` only if the key has a password. Losing the private key means installed copies can no longer be updated.
