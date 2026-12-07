fn main() {
    // tauri-build does not watch the icon: without this, a regenerated icon.ico is never re-embedded.
    println!("cargo:rerun-if-changed=icons/icon.ico");
    tauri_build::build()
}
