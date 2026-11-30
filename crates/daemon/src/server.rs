use std::collections::HashMap;
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Multipart, Query, State};
use axum::http::{Request, StatusCode};
use axum::middleware::{from_fn_with_state, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{body::Body, Json, Router};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_stream::Stream;
use tracing::{info, warn};

use crate::state::{now_millis, AppState, Client, Draft};
use crate::telegram::Telegram;

async fn auth(State(state): State<Arc<AppState>>, req: Request<Body>, next: Next) -> Response {
    if req.uri().path() == "/health" {
        return next.run(req).await;
    }
    let provided = req
        .headers()
        .get("x-tg-code-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if provided != state.local_token {
        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    }
    next.run(req).await
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true, "service": "tg-code-daemon", "version": env!("CARGO_PKG_VERSION") }))
}

#[derive(Deserialize)]
struct RegisterReq {
    client_id: String,
    directory: String,
    topic_name: String,
    token: String,
    group_id: Option<i64>,
    thread_id: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TopicStatus {
    Open,
    Closed,
    Deleted,
}

impl TopicStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Closed => "closed",
            Self::Deleted => "deleted",
        }
    }
}

#[derive(Serialize, Deserialize)]
struct ProjectTopic {
    name: String,
    id: i64,
    status: String,
}

fn topic_file(directory: &str) -> PathBuf {
    Path::new(directory).join(".tg").join("topic.json")
}

fn legacy_topic_file(directory: &str) -> PathBuf {
    Path::new(directory).join(".tg").join("topics.json")
}

async fn read_project_topic(directory: &str, name: &str) -> Option<ProjectTopic> {
    if let Ok(text) = tokio::fs::read_to_string(topic_file(directory)).await {
        if let Ok(topic) = serde_json::from_str::<ProjectTopic>(&text) {
            if topic.name == name {
                return Some(topic);
            }
        }
    }
    if let Ok(text) = tokio::fs::read_to_string(legacy_topic_file(directory)).await {
        if let Ok(map) = serde_json::from_str::<HashMap<String, i64>>(&text) {
            if let Some(id) = map.get(name) {
                return Some(ProjectTopic {
                    name: name.to_string(),
                    id: *id,
                    status: "open".to_string(),
                });
            }
        }
    }
    None
}

async fn write_project_topic(directory: &str, topic: &ProjectTopic) {
    let path = topic_file(directory);
    if let Some(parent) = path.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    if let Ok(data) = serde_json::to_vec_pretty(topic) {
        let _ = tokio::fs::write(path, data).await;
    }
}

async fn probe_topic(tg: &Telegram, chat_id: i64, thread_id: i64, name: &str) -> TopicStatus {
    match tg
        .call(
            "editForumTopic",
            json!({
                "chat_id": chat_id,
                "message_thread_id": thread_id,
                "name": name,
            }),
        )
        .await
    {
        Ok(_) => TopicStatus::Open,
        Err(error) => {
            let message = error.to_string().to_lowercase();
            if message.contains("closed") {
                TopicStatus::Closed
            } else if message.contains("not_modified") {
                TopicStatus::Open
            } else {
                TopicStatus::Deleted
            }
        }
    }
}

async fn resolve_topic(
    tg: &Telegram,
    directory: &str,
    group_id: i64,
    topic_name: &str,
) -> (Option<i64>, bool) {
    if let Some(saved) = read_project_topic(directory, topic_name).await {
        let status = probe_topic(tg, group_id, saved.id, &saved.name).await;
        if status != TopicStatus::Deleted {
            write_project_topic(
                directory,
                &ProjectTopic {
                    name: saved.name,
                    id: saved.id,
                    status: status.as_str().to_string(),
                },
            )
            .await;
            return (Some(saved.id), false);
        }
        info!(
            "topic {} ({}) for {} is gone, creating a new one",
            saved.name, saved.id, directory
        );
    }

    match tg
        .call(
            "createForumTopic",
            json!({ "chat_id": group_id, "name": topic_name }),
        )
        .await
    {
        Ok(result) => {
            if let Some(id) = result.get("message_thread_id").and_then(Value::as_i64) {
                write_project_topic(
                    directory,
                    &ProjectTopic {
                        name: topic_name.to_string(),
                        id,
                        status: TopicStatus::Open.as_str().to_string(),
                    },
                )
                .await;
                (Some(id), true)
            } else {
                (None, false)
            }
        }
        Err(error) => {
            warn!("failed to create forum topic: {error}");
            (None, false)
        }
    }
}

async fn register(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RegisterReq>,
) -> Result<Json<Value>, (StatusCode, String)> {
    if req.client_id.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "client_id is required".into()));
    }
    state.set_telegram(&req.token).await;

    let mut thread_id = req.thread_id;
    let mut created = false;
    let is_home = dirs::home_dir()
        .map(|home| Path::new(&req.directory) == home)
        .unwrap_or(false);
    if let Some(group) = req.group_id {
        if !is_home {
            if let Some(tg) = state.telegram().await {
                let (resolved, was_created) =
                    resolve_topic(&tg, &req.directory, group, &req.topic_name).await;
                thread_id = resolved;
                created = was_created;
            }
        }
    }

    state.clients.lock().await.insert(
        req.client_id.clone(),
        Client {
            id: req.client_id.clone(),
            group_id: req.group_id,
            thread_id,
            registered_at: {
                let mut seq = state.registration_seq.lock().await;
                *seq += 1;
                *seq
            },
        },
    );
    let mut primary = state.primary.lock().await;
    if primary.is_none() {
        *primary = Some(req.client_id.clone());
    }
    drop(primary);
    info!("registered {} for {}", req.client_id, req.directory);

    if created {
        if let Some(tg) = state.telegram().await {
            if let Some(group) = req.group_id {
                let text = format!("{} created", req.topic_name);
                if let Err(error) = tg
                    .call("sendMessage", json!({ "chat_id": group, "text": text }))
                    .await
                {
                    warn!("failed to announce topic: {error}");
                }
            }
        }
    }

    Ok(Json(json!({ "threadId": thread_id, "created": created })))
}

#[derive(Deserialize)]
struct UnregisterReq {
    client_id: String,
}

async fn unregister(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UnregisterReq>,
) -> Json<Value> {
    state.unregister(&req.client_id).await;
    Json(json!({ "ok": true }))
}

#[derive(Deserialize)]
struct EventsQuery {
    client_id: String,
    #[serde(default)]
    cursor: u64,
}

struct SinkGuard {
    state: Arc<AppState>,
    id: String,
}

impl Drop for SinkGuard {
    fn drop(&mut self) {
        let state = self.state.clone();
        let id = self.id.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                state.drop_sink(&id).await;
            });
        }
    }
}

async fn events(
    State(state): State<Arc<AppState>>,
    Query(query): Query<EventsQuery>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, (StatusCode, String)> {
    if !state.clients.lock().await.contains_key(&query.client_id) {
        return Err((StatusCode::NOT_FOUND, "unknown client".into()));
    }

    let (rx, replay) = {
        let mut sinks = state.sinks.lock().await;
        let queues = state.queues.lock().await;
        let (tx, rx) = mpsc::unbounded_channel();
        sinks.insert(query.client_id.clone(), tx);
        let replay = queues
            .get(&query.client_id)
            .map(|queue| {
                queue
                    .iter()
                    .filter(|item| item.seq > query.cursor)
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        (rx, replay)
    };

    let guard = SinkGuard {
        state: state.clone(),
        id: query.client_id.clone(),
    };
    let stream = async_stream::stream! {
        let _guard = guard;
        let mut last = query.cursor;
        for item in replay {
            last = item.seq;
            let data = serde_json::to_string(&item.value).unwrap_or_default();
            yield Ok(Event::default().id(item.seq.to_string()).event("update").data(data));
        }
        let mut rx = rx;
        loop {
            match tokio::time::timeout(Duration::from_secs(15), rx.recv()).await {
                Ok(Some(item)) if item.seq > last => {
                    last = item.seq;
                    let data = serde_json::to_string(&item.value).unwrap_or_default();
                    yield Ok(Event::default().id(item.seq.to_string()).event("update").data(data));
                }
                Ok(Some(_)) => {}
                Ok(None) => break,
                Err(_) => yield Ok(Event::default().comment("keepalive")),
            }
        }
    };
    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    ))
}

#[derive(Deserialize)]
struct CallReq {
    method: String,
    params: Value,
}

async fn call(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CallReq>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let Some(tg) = state.telegram().await else {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "no telegram token".into()));
    };

    match req.method.as_str() {
        "draftAppend" => {
            let key = req
                .params
                .get("key")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let chat_id = req
                .params
                .get("chatId")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let draft_id = req
                .params
                .get("draftId")
                .and_then(Value::as_i64)
                .unwrap_or(1);
            let delta = req
                .params
                .get("delta")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let mut drafts = state.drafts.lock().await;
            let draft = drafts.entry(key).or_insert(Draft {
                chat_id,
                draft_id,
                text: String::new(),
                last_sent: 0,
            });
            draft.chat_id = chat_id;
            draft.draft_id = draft_id;
            draft.text.push_str(delta);
            Ok(Json(json!({})))
        }
        "draftFlush" => {
            let key = req
                .params
                .get("key")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let draft = state.drafts.lock().await.remove(&key);
            if let Some(draft) = draft {
                send_draft(&tg, &draft)
                    .await
                    .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
            }
            Ok(Json(json!({})))
        }
        "sendMessage"
        | "editMessageText"
        | "deleteMessage"
        | "answerCallbackQuery"
        | "sendChatAction"
        | "sendMessageDraft"
        | "createForumTopic"
        | "setMyCommands" => {
            let result = tg
                .call(&req.method, req.params)
                .await
                .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
            Ok(Json(result))
        }
        other => Err((StatusCode::BAD_REQUEST, format!("unknown method: {other}"))),
    }
}

async fn send_draft(tg: &Telegram, draft: &Draft) -> anyhow::Result<()> {
    if draft.text.is_empty() {
        return Ok(());
    }
    tg.call(
        "sendMessageDraft",
        json!({
            "chat_id": draft.chat_id,
            "draft_id": draft.draft_id,
            "text": draft.text,
        }),
    )
    .await
    .map(|_| ())
}

pub async fn flush_due_drafts(state: Arc<AppState>) {
    loop {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let Some(tg) = state.telegram().await else {
            continue;
        };
        let due: Vec<Draft> = {
            let mut drafts = state.drafts.lock().await;
            let now = now_millis();
            let mut out = Vec::new();
            for draft in drafts.values_mut() {
                if now.saturating_sub(draft.last_sent) >= 1000 && !draft.text.is_empty() {
                    draft.last_sent = now;
                    out.push(draft.clone());
                }
            }
            out
        };
        for draft in due {
            if let Err(error) = send_draft(&tg, &draft).await {
                warn!("failed to send draft: {error}");
            }
        }
    }
}

async fn media(
    State(state): State<Arc<AppState>>,
    multipart: Multipart,
) -> Result<Json<Value>, (StatusCode, String)> {
    let Some(tg) = state.telegram().await else {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "no telegram token".into()));
    };
    let mut chat_id = 0i64;
    let mut thread_id: Option<i64> = None;
    let mut kind = "document".to_string();
    let mut filename = "file".to_string();
    let mut mime = "application/octet-stream".to_string();
    let mut caption: Option<String> = None;
    let mut data: Option<Vec<u8>> = None;
    let mut multipart = multipart;

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?
    {
        match field.name().unwrap_or_default() {
            "chatId" => {
                chat_id = field.text().await.unwrap_or_default().parse().unwrap_or(0);
            }
            "threadId" => {
                thread_id = field.text().await.ok().and_then(|s| s.parse().ok());
            }
            "kind" => kind = field.text().await.unwrap_or_default(),
            "filename" => filename = field.text().await.unwrap_or_default(),
            "mime" => mime = field.text().await.unwrap_or_default(),
            "caption" => caption = field.text().await.ok(),
            "file" => {
                data = Some(
                    field
                        .bytes()
                        .await
                        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?
                        .to_vec(),
                );
            }
            _ => {
                let _ = field.bytes().await;
            }
        }
    }
    let Some(data) = data else {
        return Err((StatusCode::BAD_REQUEST, "missing file".into()));
    };
    let (endpoint, name) = if kind == "photo" {
        ("sendPhoto", "photo")
    } else {
        ("sendDocument", "document")
    };
    let message_id = tg
        .send_media(
            chat_id,
            thread_id,
            endpoint,
            name,
            &filename,
            &mime,
            caption.as_deref(),
            data,
        )
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
    Ok(Json(json!({ "messageId": message_id })))
}

#[derive(Deserialize)]
struct FileReq {
    file_id: String,
}

async fn file(
    State(state): State<Arc<AppState>>,
    Json(req): Json<FileReq>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let Some(tg) = state.telegram().await else {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "no telegram token".into()));
    };
    let (data, path) = tg
        .download_file(&req.file_id)
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
    Ok(Json(json!({
        "data": base64::engine::general_purpose::STANDARD.encode(data),
        "path": path,
    })))
}

pub fn router(state: Arc<AppState>) -> Router {
    let api = Router::new()
        .route("/register", post(register))
        .route("/unregister", post(unregister))
        .route("/events", get(events))
        .route("/call", post(call))
        .route("/media", post(media))
        .route("/file", post(file));

    Router::new()
        .route("/health", get(health))
        .nest("/api", api)
        .layer(from_fn_with_state(state.clone(), auth))
        .with_state(state)
}
