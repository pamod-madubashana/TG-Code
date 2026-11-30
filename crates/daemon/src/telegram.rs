use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use reqwest::multipart::{Form, Part};
use reqwest::StatusCode;
use serde_json::{json, Value};
use tokio::sync::Mutex;
use tokio::time::sleep;

const GLOBAL_MIN_INTERVAL: Duration = Duration::from_millis(250);
const CHAT_MIN_INTERVAL: Duration = Duration::from_millis(1000);
const MAX_ATTEMPTS: usize = 5;

#[derive(Default)]
struct LimiterState {
    next_global: Option<Instant>,
    penalty_until: Option<Instant>,
    next_chat: HashMap<i64, Instant>,
}

#[derive(Default)]
struct RateLimiter {
    state: Mutex<LimiterState>,
}

impl RateLimiter {
    async fn acquire(&self, chat_id: Option<i64>) {
        let now = Instant::now();
        let mut state = self.state.lock().await;
        if state.next_chat.len() > 1024 {
            state.next_chat.retain(|_, next| *next > now);
        }
        let mut start = now;
        if let Some(until) = state.penalty_until {
            start = start.max(until);
        }
        if let Some(next) = state.next_global {
            start = start.max(next);
        }
        state.next_global = Some(start + GLOBAL_MIN_INTERVAL);
        if let Some(id) = chat_id {
            let chat_next = state.next_chat.entry(id).or_insert(now);
            let chat_start = start.max(*chat_next);
            *chat_next = chat_start + CHAT_MIN_INTERVAL;
            start = chat_start;
        }
        drop(state);
        let delay = start.saturating_duration_since(now);
        if !delay.is_zero() {
            sleep(delay).await;
        }
    }

    async fn penalize(&self, duration: Duration) {
        let mut state = self.state.lock().await;
        let until = Instant::now() + duration;
        state.penalty_until = Some(state.penalty_until.map_or(until, |cur| cur.max(until)));
    }
}

fn chat_id_of(params: &Value) -> Option<i64> {
    let value = params.get("chat_id")?;
    value
        .as_i64()
        .or_else(|| value.as_str().and_then(|s| s.parse().ok()))
}

fn retry_after(body: &Value) -> Option<Duration> {
    let value = body
        .get("parameters")
        .and_then(|p| p.get("retry_after"))
        .or_else(|| body.get("retry_after"))?;
    let secs = value
        .as_u64()
        .or_else(|| value.as_f64().map(|v| v as u64))
        .unwrap_or(1)
        .clamp(1, 60);
    Some(Duration::from_secs(secs))
}

#[derive(Clone)]
pub struct Telegram {
    http: reqwest::Client,
    token: String,
    api: String,
    limiter: Arc<RateLimiter>,
}

impl Telegram {
    pub fn new(token: &str) -> Self {
        Self {
            http: reqwest::Client::new(),
            token: token.to_string(),
            api: format!("https://api.telegram.org/bot{token}"),
            limiter: Arc::new(RateLimiter::default()),
        }
    }

    fn url(&self, method: &str) -> String {
        format!("{}/{}", self.api, method)
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        let chat_id = chat_id_of(&params);
        for attempt in 1..=MAX_ATTEMPTS {
            self.limiter.acquire(chat_id).await;
            let res = self
                .http
                .post(self.url(method))
                .json(&params)
                .send()
                .await?;
            let status = res.status();
            let body: Value = res.json().await.unwrap_or(Value::Null);
            if status == StatusCode::TOO_MANY_REQUESTS {
                let delay =
                    retry_after(&body).unwrap_or(Duration::from_secs(1)) + Duration::from_millis(250);
                tracing::warn!("telegram {method} rate limited; backing off {:?}", delay);
                self.limiter.penalize(delay).await;
                if attempt < MAX_ATTEMPTS {
                    continue;
                }
                return Err(anyhow!("telegram {method} HTTP {status}: {body}"));
            }
            if !status.is_success() {
                return Err(anyhow!("telegram {method} HTTP {status}: {body}"));
            }
            if body.get("ok").and_then(Value::as_bool) != Some(true) {
                let description = body
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown error");
                return Err(anyhow!("telegram {method} failed: {description}"));
            }
            return Ok(body.get("result").cloned().unwrap_or(Value::Null));
        }
        unreachable!()
    }

    pub async fn get_updates(&self, offset: u64, timeout: u64) -> Result<Vec<Value>> {
        let result = self
            .call(
                "getUpdates",
                json!({
                    "offset": offset,
                    "timeout": timeout,
                    "allowed_updates": ["message", "callback_query", "stopped_message_generation"],
                }),
            )
            .await?;
        Ok(result.as_array().cloned().unwrap_or_default())
    }

    pub async fn send_media(
        &self,
        chat_id: i64,
        thread_id: Option<i64>,
        endpoint: &str,
        field: &str,
        filename: &str,
        mime: &str,
        caption: Option<&str>,
        data: Vec<u8>,
    ) -> Result<i64> {
        Part::bytes(Vec::new())
            .file_name(filename.to_string())
            .mime_str(mime)?;
        let data = Arc::new(data);
        let caption = caption.map(|c| c.chars().take(1024).collect::<String>());
        let form_factory = || {
            let mut form = Form::new().text("chat_id", chat_id.to_string());
            if let Some(thread) = thread_id {
                form = form.text("message_thread_id", thread.to_string());
            }
            let part = Part::bytes((*data).clone())
                .file_name(filename.to_string())
                .mime_str(mime)
                .expect("valid mime");
            form = form.part(field.to_string(), part);
            if let Some(text) = &caption {
                form = form.text("caption", text.clone());
            }
            form.text("parse_mode", "HTML")
        };
        let result = self.call_form(endpoint, form_factory, chat_id).await?;
        result
            .get("message_id")
            .and_then(Value::as_i64)
            .ok_or_else(|| anyhow!("telegram {endpoint} returned no message_id"))
    }

    async fn call_form<F>(&self, endpoint: &str, form: F, chat_id: i64) -> Result<Value>
    where
        F: Fn() -> Form,
    {
        for attempt in 1..=MAX_ATTEMPTS {
            self.limiter.acquire(Some(chat_id)).await;
            let res = self
                .http
                .post(self.url(endpoint))
                .multipart(form())
                .send()
                .await?;
            let status = res.status();
            let body: Value = res.json().await.unwrap_or(Value::Null);
            if status == StatusCode::TOO_MANY_REQUESTS {
                let delay =
                    retry_after(&body).unwrap_or(Duration::from_secs(1)) + Duration::from_millis(250);
                tracing::warn!("telegram {endpoint} rate limited; backing off {:?}", delay);
                self.limiter.penalize(delay).await;
                if attempt < MAX_ATTEMPTS {
                    continue;
                }
                return Err(anyhow!("telegram {endpoint} HTTP {status}: {body}"));
            }
            if !status.is_success() {
                return Err(anyhow!("telegram {endpoint} HTTP {status}: {body}"));
            }
            if body.get("ok").and_then(Value::as_bool) != Some(true) {
                let description = body
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown error");
                return Err(anyhow!("telegram {endpoint} failed: {description}"));
            }
            return Ok(body.get("result").cloned().unwrap_or(Value::Null));
        }
        unreachable!()
    }

    pub async fn download_file(&self, file_id: &str) -> Result<(Vec<u8>, String)> {
        let result = self.call("getFile", json!({ "file_id": file_id })).await?;
        let path = result
            .get("file_path")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("telegram getFile returned no file_path"))?
            .to_string();
        let url = format!("https://api.telegram.org/file/bot{}/{}", self.token, path);
        let bytes = self
            .http
            .get(url)
            .send()
            .await?
            .error_for_status()?
            .bytes()
            .await?;
        Ok((bytes.to_vec(), path))
    }
}
