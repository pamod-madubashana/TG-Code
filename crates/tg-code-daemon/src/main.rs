mod server;
mod state;
mod telegram;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use clap::Parser;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

#[derive(Parser, Debug)]
#[command(
    name = "tg-code-daemon",
    version,
    about = "Single Telegram connection for TG-Code"
)]
struct Args {
    #[arg(long)]
    config_dir: Option<PathBuf>,
    #[arg(long)]
    token: Option<String>,
    #[arg(long)]
    port: Option<u16>,
    #[arg(long)]
    foreground: bool,
    #[arg(long)]
    fingerprint: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct LockFile {
    port: u16,
    token: String,
    pid: u32,
    #[serde(default)]
    fingerprint: String,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let args = Args::parse();
    let root = args.config_dir.unwrap_or_else(|| {
        dirs::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("tg-code")
    });
    tokio::fs::create_dir_all(&root).await?;

    let instance_lock = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(root.join("daemon.lock"))?;
    if instance_lock.try_lock_exclusive().is_err() {
        eprintln!("tg-code-daemon is already running");
        return Ok(());
    }

    let state_path = root.join("state.json");
    let lock_path = root.join("daemon.json");
    let persisted = state::AppState::load(&state_path).await?;
    let local_token = format!("{:032x}", rand::random::<u128>());
    let app_state = Arc::new(state::AppState::new(
        local_token.clone(),
        state_path,
        persisted,
    ));

    if let Some(token) = args
        .token
        .clone()
        .or_else(|| std::env::var("TELEGRAM_BOT_TOKEN").ok())
    {
        app_state.set_telegram(&token).await;
    }

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", args.port.unwrap_or(0))).await?;
    let port = listener.local_addr()?.port();
    let lock = LockFile {
        port,
        token: local_token,
        pid: std::process::id(),
        fingerprint: args.fingerprint.clone().unwrap_or_default(),
    };
    tokio::fs::write(&lock_path, serde_json::to_vec_pretty(&lock)?).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&lock_path, std::fs::Permissions::from_mode(0o600));
    }

    spawn_poll(app_state.clone());
    tokio::spawn(server::flush_due_drafts(app_state.clone()));
    info!(
        "tg-code-daemon listening on 127.0.0.1:{port} (config: {})",
        root.display()
    );

    let shutdown = async {
        #[cfg(unix)]
        {
            let mut sigterm =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("failed to install SIGTERM handler");
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = sigterm.recv() => {}
            }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
        }
    };

    let result = tokio::select! {
        result = axum::serve(listener, server::router(app_state)) => result,
        _ = shutdown => Ok(()),
    };

    let _ = tokio::fs::remove_file(&lock_path).await;
    result?;
    Ok(())
}

fn spawn_poll(state: Arc<state::AppState>) {
    tokio::spawn(async move {
        let mut failures = 0u32;
        loop {
            let Some(tg) = state.telegram().await else {
                tokio::time::sleep(Duration::from_millis(500)).await;
                continue;
            };
            let offset = state.persisted.lock().await.offset;
            match tg.get_updates(offset, 25).await {
                Ok(updates) => {
                    failures = 0;
                    for update in updates {
                        let id =
                            update.get("update_id").and_then(Value::as_i64).unwrap_or(0) as u64;
                        let current = state.persisted.lock().await.offset;
                        if id + 1 > current {
                            state.persisted.lock().await.offset = id + 1;
                            state.persist().await;
                        }
                        state.route(update).await;
                    }
                }
                Err(error) => {
                    failures += 1;
                    let delay = Duration::from_secs(1u64 << failures.min(5));
                    warn!("poll failed ({failures}): {error}; retrying in {delay:?}");
                    tokio::time::sleep(delay).await;
                }
            }
        }
    });
}
