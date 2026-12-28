//! A deploy stops the relay with SIGTERM while hunters are connected.
//!
//! These run the real binary, because the signal handling lives in `main`. The open connection is
//! the point: a graceful shutdown waits for every one, and neither an SSE stream nor a half-sent
//! request ever ends by itself.

mod common;

use common::{report_body, TestDb};
use std::{
    process::{Child, Command, ExitStatus},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    net::TcpStream,
};
use uuid::Uuid;

/// Kills the relay when a failed assertion unwinds past it.
struct Relay {
    child: Child,
    base: String,
}

impl Relay {
    async fn start(db: &TestDb) -> Self {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .and_then(|l| l.local_addr())
            .expect("free port")
            .port();
        let child = Command::new(env!("CARGO_BIN_EXE_foxmapper-server"))
            .env("DATABASE_URL", db.url())
            .env("BIND_ADDR", format!("127.0.0.1:{port}"))
            .env_remove("WEB_DIR")
            .spawn()
            .expect("start the relay");
        let relay = Self {
            child,
            base: format!("http://127.0.0.1:{port}"),
        };

        let health = format!("{}/health", relay.base);
        tokio::time::timeout(Duration::from_secs(15), async {
            while reqwest::get(&health).await.is_err() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("the relay never came up");
        relay
    }

    fn signal(&self, name: &str) {
        let sent = Command::new("kill")
            .args([format!("-{name}"), self.child.id().to_string()])
            .status()
            .expect("run kill");
        assert!(sent.success(), "could not send SIG{name}");
    }

    async fn exit_within(&mut self, limit: Duration) -> ExitStatus {
        tokio::time::timeout(limit, async {
            loop {
                if let Some(status) = self.child.try_wait().expect("wait") {
                    return status;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("the relay was still running {limit:?} after the signal"))
    }

    /// Over the API rather than `seed_hunt`, whose fixed timestamp is old enough for the relay's
    /// startup purge to delete.
    async fn create_hunt(&self) -> String {
        let hunt: serde_json::Value = reqwest::Client::new()
            .post(format!("{}/api/hunts", self.base))
            .json(&serde_json::json!({ "target": { "frequency": "146.52", "label": "fox" } }))
            .send()
            .await
            .expect("create")
            .json()
            .await
            .expect("json");
        hunt["code"].as_str().expect("code").to_owned()
    }

    async fn append(&self, code: &str) {
        let response = reqwest::Client::new()
            .post(format!("{}/api/hunts/{code}/reports", self.base))
            .json(&report_body(Uuid::new_v4(), "fix"))
            .send()
            .await
            .expect("append");
        assert!(response.status().is_success());
    }

    async fn stream(
        &self,
        code: &str,
        last_event_id: Option<i64>,
    ) -> Lines<impl AsyncBufReadExt + Unpin> {
        let mut request =
            reqwest::Client::new().get(format!("{}/api/hunts/{code}/stream", self.base));
        if let Some(id) = last_event_id {
            request = request.header("Last-Event-ID", id);
        }
        let response = request.send().await.expect("stream");
        assert_eq!(response.status(), 200);
        BufReader::new(tokio_util::io::StreamReader::new(
            futures::TryStreamExt::map_err(response.bytes_stream(), std::io::Error::other),
        ))
        .lines()
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

async fn next_id(lines: &mut Lines<impl AsyncBufReadExt + Unpin>) -> i64 {
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(line) = lines.next_line().await.expect("read the stream") {
            if let Some(id) = line.strip_prefix("id:") {
                return id.trim().parse().expect("seq");
            }
        }
        panic!("the stream ended before the next report");
    })
    .await
    .expect("no report arrived")
}

async fn exits_cleanly_with_a_stream_open(signal: &str) {
    let db = TestDb::new().await;
    let mut relay = Relay::start(&db).await;
    let code = relay.create_hunt().await;
    relay.append(&code).await;
    let mut lines = relay.stream(&code, None).await;
    let seen = next_id(&mut lines).await;

    relay.signal(signal);
    let status = relay.exit_within(Duration::from_secs(5)).await;
    assert_eq!(status.code(), Some(0), "SIG{signal} ended it with {status}");

    // An orderly end of body, not a reset: `next_line` errors on a connection cut mid-response.
    let mut retry = None;
    while let Some(line) = lines
        .next_line()
        .await
        .expect("the stream must end cleanly")
    {
        if let Some(ms) = line.strip_prefix("retry:") {
            retry = Some(ms.trim().parse::<u32>().expect("milliseconds"));
        }
    }
    assert!(
        retry.is_some_and(|ms| ms < 1_000),
        "the stream must end by telling the browser to come straight back, got {retry:?}"
    );

    // What a browser does next: reconnect with the last id it saw, and miss nothing.
    let relay = Relay::start(&db).await;
    relay.append(&code).await;
    let mut lines = relay.stream(&code, Some(seen)).await;
    assert_eq!(next_id(&mut lines).await, seen + 1);

    drop(relay);
    db.cleanup().await;
}

#[tokio::test]
async fn sigterm_ends_open_streams_and_exits_cleanly() {
    exits_cleanly_with_a_stream_open("TERM").await;
}

#[tokio::test]
async fn ctrl_c_ends_open_streams_and_exits_cleanly() {
    exits_cleanly_with_a_stream_open("INT").await;
}

#[tokio::test]
async fn a_stalled_request_does_not_hold_the_relay_open() {
    let db = TestDb::new().await;
    let mut relay = Relay::start(&db).await;

    let mut phone = TcpStream::connect(relay.base.trim_start_matches("http://"))
        .await
        .expect("connect");
    phone
        .write_all(
            b"POST /api/hunts HTTP/1.1\r\nHost: relay\r\nContent-Type: application/json\r\n\
              Content-Length: 500\r\n\r\n{",
        )
        .await
        .expect("send half a request");
    // The relay has to have read the request for it to count as one in flight.
    tokio::time::sleep(Duration::from_millis(500)).await;

    relay.signal("TERM");
    // Inside the 30 s Render allows before it kills the process.
    let status = relay.exit_within(Duration::from_secs(20)).await;
    assert_eq!(status.code(), Some(0), "SIGTERM ended it with {status}");

    drop(phone);
    db.cleanup().await;
}
