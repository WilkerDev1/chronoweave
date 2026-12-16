use std::net::SocketAddr;

use tracing_subscriber::EnvFilter;
use tracker_server::{AppState, Config, bootstrap_admin, build_app, spawn_pomodoro_sweeper};
use tracker_storage::Store;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("info,tower_http=info")),
        )
        .init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("--promote-admin") => match args.get(1) {
            Some(email) if args.len() == 2 => promote_admin(email).await,
            _ => Err("usage: tracker-server --promote-admin <email>".into()),
        },
        Some("--help" | "-h") => {
            println!(
                "usage: tracker-server                         run the server (configured by environment)\n       tracker-server --promote-admin <email>  make an existing account administrator and exit"
            );
            Ok(())
        }
        Some(other) => Err(format!("unknown argument {other:?} (see --help)")),
        None => run().await,
    };
    if let Err(e) = result {
        tracing::error!("{e}");
        std::process::exit(1);
    }
}

/// `--promote-admin <email>`: grants the admin role in SQLite and exits.
async fn promote_admin(email: &str) -> Result<(), String> {
    let config = Config::from_env()?;
    let store = Store::open(&config.db_path)
        .await
        .map_err(|e| format!("cannot open database: {e}"))?;
    let promoted = store
        .promote_admin_by_email(email)
        .await
        .map_err(|e| format!("cannot promote {email}: {e}"));
    store.close().await;
    match promoted? {
        Some(user) => {
            tracing::info!(user = %user.id, email = %user.email, "account is now administrator");
            Ok(())
        }
        None => Err(format!("no account with email {email:?}")),
    }
}

async fn run() -> Result<(), String> {
    let config = Config::from_env()?;
    let store = Store::open(&config.db_path)
        .await
        .map_err(|e| format!("cannot open database: {e}"))?;
    tracing::info!(
        db = %config.db_path.display(),
        google = config.google.is_some(),
        web = ?config.web_dir,
        "storage ready"
    );
    let listener = tokio::net::TcpListener::bind(&config.bind)
        .await
        .map_err(|e| format!("cannot bind {}: {e}", config.bind))?;
    tracing::info!("listening on http://{}", config.bind);
    let state = AppState::new(store.clone(), config)?;
    if bootstrap_admin(&state).await? {
        tracing::info!("CHRONOWEAVE_ADMIN_EMAIL account is administrator");
    }
    // Close Pomodoro blocks that expired while the server was down, then keep
    // sweeping every second.
    match store.resolve_due_pomodoros().await {
        Ok(0) => {}
        Ok(n) => tracing::info!(sessions = n, "resolved due Pomodoro sessions at startup"),
        Err(e) => tracing::warn!(error = %e, "startup Pomodoro sweep failed"),
    }
    let sweeper = spawn_pomodoro_sweeper(&state);
    let app = build_app(state);
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown())
    .await
    .map_err(|e| e.to_string())?;
    sweeper.abort();
    store.close().await;
    tracing::info!("bye");
    Ok(())
}

async fn shutdown() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = term => {} }
}
