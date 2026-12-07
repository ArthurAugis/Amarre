//! Local test SSH server: `cargo run --example echo_server`.
//! Listens on 127.0.0.1:2222 and accepts any user with the password "secret".
//! The shell echoes what it receives; SFTP serves a fake in-memory Laravel project.
//! Lets the interface be tried without touching a real server.

use amarre_lib::testserver;

#[tokio::main]
async fn main() {
    let port = testserver::start(2222, testserver::laravel()).await;
    println!("Serveur de test sur 127.0.0.1:{port} (mot de passe : {})", testserver::PASSWORD);
    std::future::pending::<()>().await;
}
