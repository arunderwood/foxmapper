//! A report body comes back as the bytes the client wrote.
//!
//! The log must be identical on every device (Principle IV). The authoring device keeps its own
//! text, so a relay that reprints a body hands every other device a different report: a coordinate
//! one ulp off draws a different region on the author's screen than on everyone else's. It also
//! breaks the size bound, because a reprinted number can be far longer than the one that was sent.
//!
//! These compare JSON text, never a parsed `Value`. Parsing in the test could alter both sides the
//! same way and hide the difference.

mod common;

use common::TestDb;
use foxmapper_server::router;
use std::{net::SocketAddr, time::Duration};
use tokio::io::{AsyncBufReadExt, BufReader};
use uuid::Uuid;

const CODE: &str = "quiet-fox-8821-h7k2";

/// Everything here is legal JSON that parsing and reprinting would change: spacing, key order, a
/// repeated key, escapes, and numbers whose spelling, precision or length a parser does not keep.
fn body_text(id: Uuid) -> String {
    format!(
        r#"{{ "v":1,
	"id":"{id}", "kind":"fix",
	"position":{{"lon":-122.57812663477081,"lat":48.59532872157967}},
	"numbers":[1.0,-0.0,1E5,0.1000,1e308,5e-324,12345678901234567890123],
	"escapes":"\u00e9 \/ \u0000 é",
	"b":1,"a":2,"b":3 }}"#
    )
}

async fn serve(db: &TestDb) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let app = router(db.state());
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    format!("http://{addr}")
}

async fn append(base: &str, request: String) {
    let appended = reqwest::Client::new()
        .post(format!("{base}/api/hunts/{CODE}/reports"))
        .header("content-type", "application/json")
        .body(request)
        .send()
        .await
        .expect("append");
    assert_eq!(appended.status(), 202);
}

/// The `data` of the first `count` report events, decoded as the SSE specification says a browser
/// does it: one `data:` field per line, joined with newlines.
async fn streamed(base: &str, count: usize) -> Vec<String> {
    let response = reqwest::Client::new()
        .get(format!("{base}/api/hunts/{CODE}/stream"))
        .send()
        .await
        .expect("stream");
    let mut reader = BufReader::new(tokio_util::io::StreamReader::new(
        futures::TryStreamExt::map_err(response.bytes_stream(), std::io::Error::other),
    ));

    let read = async {
        let mut events = Vec::new();
        let mut data: Vec<String> = Vec::new();
        while events.len() < count {
            let mut raw = Vec::new();
            reader.read_until(b'\n', &mut raw).await.expect("read");
            let raw = String::from_utf8(raw).expect("utf-8");
            let raw = raw.strip_suffix('\n').expect("the stream ended early");
            // A lone carriage return ends a line too.
            for line in raw.split('\r') {
                if let Some(value) = line.strip_prefix("data: ") {
                    data.push(value.to_string());
                } else if line.is_empty() && !data.is_empty() {
                    events.push(std::mem::take(&mut data).join("\n"));
                }
            }
        }
        events
    };
    tokio::time::timeout(Duration::from_secs(5), read)
        .await
        .expect("the stream did not deliver every report")
}

#[tokio::test]
async fn a_body_survives_append_and_catch_up_byte_for_byte() {
    let db = TestDb::new().await;
    db.seed_hunt(CODE).await;
    let base = serve(&db).await;

    let alone = body_text(Uuid::new_v4());
    let batched = [body_text(Uuid::new_v4()), body_text(Uuid::new_v4())];
    append(&base, alone.clone()).await;
    append(&base, format!("[ {} ,\n{}]", batched[0], batched[1])).await;

    let synced = reqwest::get(format!("{base}/api/hunts/{CODE}/reports?since=0"))
        .await
        .expect("sync")
        .text()
        .await
        .expect("sync body");

    for body in [&alone, &batched[0], &batched[1]] {
        assert!(
            synced.contains(&format!(r#""body":{body}}}"#)),
            "sent {body}\nreceived {synced}"
        );
    }

    db.cleanup().await;
}

#[tokio::test]
async fn a_body_survives_the_stream_byte_for_byte() {
    let db = TestDb::new().await;
    db.seed_hunt(CODE).await;
    let base = serve(&db).await;

    let body = body_text(Uuid::new_v4());
    append(&base, body.clone()).await;

    let events = streamed(&base, 1).await;
    assert!(
        events[0].ends_with(&format!(r#""body":{body}}}"#)),
        "sent {body}\nreceived {}",
        events[0]
    );

    db.cleanup().await;
}

/// The one byte an event stream cannot carry: a carriage return ends a line there. JSON allows it
/// only as spacing between tokens, so the report that arrives still means the same.
#[tokio::test]
async fn a_carriage_return_does_not_break_the_stream() {
    let db = TestDb::new().await;
    db.seed_hunt(CODE).await;
    let base = serve(&db).await;

    let first = format!("{{\"id\":\"{}\",\r\r\n\"kind\":\"fix\"}}", Uuid::new_v4());
    let second = body_text(Uuid::new_v4());
    append(&base, first.clone()).await;
    append(&base, second.clone()).await;

    let events = streamed(&base, 2).await;
    let received: serde_json::Value = serde_json::from_str(&events[0]).expect("valid JSON");
    let sent: serde_json::Value = serde_json::from_str(&first).expect("valid JSON");
    assert_eq!(received["body"], sent);
    assert!(
        events[1].ends_with(&format!(r#""body":{second}}}"#)),
        "the event after it was damaged: {}",
        events[1]
    );

    db.cleanup().await;
}
