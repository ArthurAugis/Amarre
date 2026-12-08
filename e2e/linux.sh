#!/bin/sh
# Smoke test of the Linux build, meant for a container (no Linux machine needed):
#
#   docker run --rm -v "<this repository>:/app" -v amarre-target:/target -v amarre-cargo:/usr/local/cargo/registry \
#     rust:1-bookworm sh /app/e2e/linux.sh
#
# Builds the debug application with the interface of dist/ embedded (run `npm run build` first), then runs
# e2e/linux.js in its real window: a virtual screen, a session bus and an unlocked GNOME Keyring stand for the desktop.
set -e
export DEBIAN_FRONTEND=noninteractive CARGO_TARGET_DIR=/target
apt-get update -qq
apt-get install -y -qq libwebkit2gtk-4.1-dev librsvg2-dev pkg-config xvfb xauth dbus gnome-keyring >/dev/null

cd /app/src-tauri
# custom-protocol: the interface comes from dist/, not from the development server.
cargo build --quiet --features tauri/custom-protocol
cargo build --quiet --example echo_server

export HOME=/tmp/amarre-home
rm -rf "$HOME" && mkdir -p "$HOME"
/target/debug/examples/echo_server &
server=$!
sleep 2

# The web view cannot sandbox itself inside a container, and has no graphics card there.
export WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1
export AMARRE_E2E=/app/e2e/linux.js
log=/tmp/amarre-smoke.log
: > "$log"
xvfb-run -a dbus-run-session -- sh -c 'printf "\n" | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1; exec /target/debug/amarre' > "$log" 2>&1 &
app=$!
for second in $(seq 1 120); do
    sleep 1
    grep -q '^"DONE"$' "$log" && break
    kill -0 "$app" 2>/dev/null || break
done
kill "$server" 2>/dev/null || true
pkill -f /target/debug/amarre 2>/dev/null || true

sed 's/^"//; s/"$//' "$log"
grep -q '^"DONE"$' "$log" || { echo "FAIL the scenario did not reach the DONE line"; exit 1; }
! grep -q '^"FAIL' "$log"
