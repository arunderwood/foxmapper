use std::{future::IntoFuture, net::SocketAddr, sync::Arc, time::Duration};

use foxmapper_server::{
    rate_limit, rate_limit::ClientIpSource, rate_limit::RateLimiter, router, spawn_listener, store,
    AppState,
};
use sqlx::postgres::PgPoolOptions;
use tokio::{
    signal::unix::{signal, SignalKind},
    sync::broadcast,
};
use tokio_util::sync::CancellationToken;
use tower_http::trace::TraceLayer;

const PURGE_INTERVAL: Duration = Duration::from_secs(60 * 60);
const EVICT_INTERVAL: Duration = Duration::from_secs(60 * 60);
/// An IP that has not appended for an hour has a full bucket anyway, so forgetting it enforces
/// nothing less and stops the map growing for the life of the process.
const EVICT_IDLE_AFTER: Duration = Duration::from_secs(60 * 60);

/// Names the header the proxy in front of the relay writes the caller's address into. Unset means
/// the peer address, which behind a proxy is the proxy. See `ClientIpSource` and `render.yaml`.
const TRUSTED_CLIENT_IP_HEADER: &str = "TRUSTED_CLIENT_IP_HEADER";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "foxmapper_server=info,tower_http=info".into()),
        )
        .init();

    let database_url = std::env::var("DATABASE_URL")?;
    let bind_addr: SocketAddr = std::env::var("BIND_ADDR")
        .unwrap_or_else(|_| "0.0.0.0:8080".into())
        .parse()?;

    let pool = PgPoolOptions::new()
        .max_connections(16)
        .connect(&database_url)
        .await?;
    sqlx::migrate!("./migrations").run(&pool).await?;

    let (notify_tx, _) = broadcast::channel(1024);
    spawn_listener(database_url.clone(), notify_tx.clone(), None);
    store::purge::spawn(pool.clone(), PURGE_INTERVAL);

    let rate_limiter = Arc::new(RateLimiter::default());
    rate_limit::spawn_eviction(rate_limiter.clone(), EVICT_INTERVAL, EVICT_IDLE_AFTER);

    let shutdown = CancellationToken::new();
    let state = AppState {
        pool,
        notify_tx,
        rate_limiter,
        client_ip: Arc::new(ClientIpSource::from_env(TRUSTED_CLIENT_IP_HEADER)),
        shutdown: shutdown.clone(),
    };

    // Serve the PWA alongside the API when a build is present. In development the two run apart
    // (Vite proxies /api), so its absence is normal rather than an error.
    let mut app = router(state);
    if let Ok(dir) = std::env::var("WEB_DIR") {
        if std::path::Path::new(&dir).is_dir() {
            tracing::info!(%dir, "serving the app");
            app = foxmapper_server::with_static(app, &dir);
        } else {
            tracing::warn!(%dir, "WEB_DIR is set but missing; serving the API only");
        }
    }

    let app = app.layer(TraceLayer::new_for_http());
    let listener = tokio::net::TcpListener::bind(bind_addr).await?;
    tracing::info!(%bind_addr, "relay listening");

    // into_make_service_with_connect_info: the rate limit needs the peer address, as its key when
    // no trusted header is configured and as its fallback when one is but does not arrive.
    let server = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown({
        let shutdown = shutdown.clone();
        async move {
            shutdown_signal().await;
            tracing::info!("shutting down");
            shutdown.cancel();
        }
    });

    tokio::select! {
        result = server.into_future() => result?,
        () = drain_deadline(&shutdown) => {
            tracing::warn!("connections still open at the drain deadline; closing them");
        }
    }

    Ok(())
}

/// Resolves on Ctrl-C, or on the SIGTERM a platform stops a container with.
///
/// SIGTERM needs a handler to do anything at all in production: the relay is PID 1 there, which
/// the kernel exempts from the signal's default action.
async fn shutdown_signal() {
    let mut sigterm = signal(SignalKind::terminate()).expect("install the SIGTERM handler");
    tokio::select! {
        result = tokio::signal::ctrl_c() => result.expect("install the Ctrl-C handler"),
        _ = sigterm.recv() => {}
    }
}

/// How long open requests get to finish once the relay is stopping. Long enough for a full batch
/// over a poor link, and short of the 30 s after which Render kills the process.
const DRAIN_DEADLINE: Duration = Duration::from_secs(10);

/// Resolves once the relay has been stopping for `DRAIN_DEADLINE`.
///
/// Graceful shutdown waits for every request that has started, and a phone that lost signal
/// halfway through sending one never finishes it.
async fn drain_deadline(shutdown: &CancellationToken) {
    shutdown.cancelled().await;
    tokio::time::sleep(DRAIN_DEADLINE).await;
}
