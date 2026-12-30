//! Append and catch-up.
//!
//! The relay interprets nothing and bounds everything, and this is where the bounds are: a request
//! becomes a [`Batch`] or goes no further.

use axum::{
    extract::{ConnectInfo, Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::{de::IgnoredAny, Deserialize, Serialize};
use serde_json::value::RawValue;
use std::{net::SocketAddr, num::NonZeroUsize};

use crate::{
    model::{IncomingReport, ParseError, ReportEnvelope},
    now_ms, store, AppState,
};

/// Reports per request. **Must equal `FLUSH_BATCH_SIZE` in `web/src/log/sync.ts`.**
///
/// One token per report against a bucket capped at 600, so a batch above that capacity is
/// undeliverable at any refill rate: it 429s, the client keeps the queue, the next flush rebuilds
/// the same batch, and the device is stuck with reports nobody else can see.
pub const MAX_BATCH: usize = 200;

/// Bytes per report, measured on the text as sent, which is also the text stored and returned.
///
/// Eight times the worst case the format allows (~1 KB: signed, with a raw APRS frame), so it
/// bounds storage without firing in the field — the doctrine the rate limit is held to. Size is a
/// property of the envelope, not a foot in the door for reading the body (Principle IV).
pub const MAX_REPORT_BYTES: usize = 8 * 1024;

#[derive(Debug, Serialize)]
pub struct AppendResponse {
    pub accepted: Vec<String>,
}

/// What one append may carry: 1 to [`MAX_BATCH`] reports, each within [`MAX_REPORT_BYTES`].
///
/// Bounded but not yet validated, because the two are paid for differently: a request that breaks a
/// bound costs its sender nothing, and parsing the reports in one that does not is charged for.
#[derive(Debug)]
struct Batch {
    bodies: Vec<Box<RawValue>>,
    len: NonZeroUsize,
}

#[derive(Debug, thiserror::Error)]
enum BatchError {
    #[error("batch is not readable JSON: {0}")]
    Unreadable(#[from] serde_json::Error),
    #[error("batch is empty")]
    Empty,
    #[error("batch holds {0} reports")]
    TooManyReports(usize),
    #[error("batch holds a report of {0} bytes")]
    ReportTooLarge(usize),
}

impl BatchError {
    fn status(&self) -> StatusCode {
        match self {
            Self::Unreadable(_) | Self::Empty => StatusCode::BAD_REQUEST,
            Self::TooManyReports(_) | Self::ReportTooLarge(_) => StatusCode::PAYLOAD_TOO_LARGE,
        }
    }
}

impl TryFrom<Box<RawValue>> for Batch {
    type Error = BatchError;

    /// One report, or an array of them for a queue flush.
    fn try_from(request: Box<RawValue>) -> Result<Self, BatchError> {
        let bodies: Vec<Box<RawValue>> = if request.get().starts_with('[') {
            // Counted before it is collected. `IgnoredAny` is zero-sized, so an array of a million
            // elements is refused without allocating for any of them.
            let count = serde_json::from_str::<Vec<IgnoredAny>>(request.get())?.len();
            if count > MAX_BATCH {
                return Err(BatchError::TooManyReports(count));
            }
            serde_json::from_str(request.get())?
        } else {
            vec![request]
        };

        let len = NonZeroUsize::new(bodies.len()).ok_or(BatchError::Empty)?;
        if let Some(bytes) = bodies
            .iter()
            .map(|body| body.get().len())
            .find(|n| *n > MAX_REPORT_BYTES)
        {
            return Err(BatchError::ReportTooLarge(bytes));
        }
        Ok(Self { bodies, len })
    }
}

impl Batch {
    fn len(&self) -> NonZeroUsize {
        self.len
    }

    /// All or nothing: one malformed report refuses the batch.
    fn into_reports(self) -> Result<Vec<IncomingReport>, ParseError> {
        self.bodies.into_iter().map(IncomingReport::parse).collect()
    }
}

/// `POST /api/hunts/{code}/reports`. Idempotent by report `id`.
pub async fn append(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(code): Path<String>,
    Json(request): Json<Box<RawValue>>,
) -> Result<(StatusCode, Json<AppendResponse>), StatusCode> {
    // Before any token is spent, so the cost stays proportional to what gets stored: a caller who
    // stores nothing must not be able to drain the bucket others are sharing with them.
    let batch = Batch::try_from(request).map_err(|error| {
        tracing::debug!(%error, "rejecting a batch");
        error.status()
    })?;

    if !state
        .rate_limiter
        .allow(state.client_ip.resolve(&headers, peer), batch.len())
    {
        // The client must treat this as retryable and keep the report queued. A dropped report is
        // the one unacceptable outcome.
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }

    let reports = batch.into_reports().map_err(|error| {
        tracing::debug!(%error, "rejecting malformed report");
        StatusCode::BAD_REQUEST
    })?;

    match store::append_reports(&state.pool, &code, &reports, now_ms()).await {
        Ok(accepted) => Ok((
            StatusCode::ACCEPTED,
            Json(AppendResponse {
                accepted: accepted.into_iter().map(|id| id.to_string()).collect(),
            }),
        )),
        // The client keeps the report locally rather than discarding it.
        Err(store::StoreError::HuntNotFound) => Err(StatusCode::NOT_FOUND),
        Err(error) => {
            tracing::error!(%error, "append failed");
            Err(StatusCode::INTERNAL_SERVER_ERROR)
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct SinceQuery {
    #[serde(default)]
    pub since: i64,
}

#[derive(Debug, Serialize)]
pub struct SyncResponse {
    pub reports: Vec<ReportEnvelope>,
    /// The highest `seq` in `reports`, or `since` when the page is empty. What the client sends
    /// back as `since` to continue.
    pub cursor: i64,
    /// There is more of the log above `cursor`, so the client should come straight back for it
    /// instead of waiting for the next tick.
    ///
    /// Stated rather than left to be inferred from the response being page-sized. Inferring it
    /// would make the page size a number the client has to agree with the server about, and the
    /// cost of disagreeing is a client that stops early and calls a truncated log complete — a
    /// silently dropped report, which is the one unacceptable outcome. A client that has never
    /// heard of the page size reads this field and cannot make that mistake.
    pub more: bool,
}

/// `GET /api/hunts/{code}/reports?since={seq}`.
///
/// Returns at most one page ([`store::CATCH_UP_PAGE`]) of the log above `since`. **A client reads
/// the whole log by walking `cursor` while `more` is set**, which is what `since=0` is for: the
/// recovery path after storage eviction, and why eviction costs a re-download rather than a lost
/// hunt. The bound is what keeps the recovery read a sequence of small queries rather than one
/// query proportional to the hunt.
pub async fn sync(
    State(state): State<AppState>,
    Path(code): Path<String>,
    Query(query): Query<SinceQuery>,
) -> Result<Json<SyncResponse>, StatusCode> {
    match store::get_hunt(&state.pool, &code).await {
        Ok(None) => return Err(StatusCode::NOT_FOUND),
        Err(error) => {
            tracing::error!(%error, "hunt lookup failed");
            return Err(StatusCode::INTERNAL_SERVER_ERROR);
        }
        Ok(Some(_)) => {}
    }

    match store::reports_page(&state.pool, &code, query.since).await {
        Ok(page) => {
            // The highest seq actually in the response, not the highest in the log: the client
            // resumes from here, so a cursor ahead of what it was handed would skip the gap.
            let cursor = page.reports.last().map_or(query.since, |r| r.seq);
            Ok(Json(SyncResponse {
                reports: page.reports,
                cursor,
                more: page.filled,
            }))
        }
        Err(error) => {
            tracing::error!(%error, "sync failed");
            Err(StatusCode::INTERNAL_SERVER_ERROR)
        }
    }
}
