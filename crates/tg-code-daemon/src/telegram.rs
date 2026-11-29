use anyhow::{anyhow, Result};
use reqwest::multipart::{Form, Part};
use serde_json::{json, Value};

#[derive(Clone)]
pub struct Telegram {
    http: reqwest::Client,
    token: String,
    api: String,
}

impl Telegram {
    pub fn new(token: &str) -> Self {
        Self {
            http: reqwest::Client::new(),
            token: token.to_string(),
            api: format!("https://api.telegram.org/bot{token}"),
        }
    }

    fn url(&self, method: &str) -> String {
        format!("{}/{}", self.api, method)
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        let res = self
            .http
            .post(self.url(method))
            .json(&params)
            .send()
            .await?;
        let status = res.status();
        let body: Value = res.json().await.unwrap_or(Value::Null);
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
        Ok(body.get("result").cloned().unwrap_or(Value::Null))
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
        let mut form = Form::new().text("chat_id", chat_id.to_string());
        if let Some(thread) = thread_id {
            form = form.text("message_thread_id", thread.to_string());
        }
        let part = Part::bytes(data)
            .file_name(filename.to_string())
            .mime_str(mime)?;
        form = form.part(field.to_string(), part);
        if let Some(caption) = caption {
            form = form.text("caption", caption.chars().take(1024).collect::<String>());
        }
        form = form.text("parse_mode", "HTML");
        let result = self.call_form(endpoint, form).await?;
        result
            .get("message_id")
            .and_then(Value::as_i64)
            .ok_or_else(|| anyhow!("telegram {endpoint} returned no message_id"))
    }

    async fn call_form(&self, endpoint: &str, form: Form) -> Result<Value> {
        let res = self
            .http
            .post(self.url(endpoint))
            .multipart(form)
            .send()
            .await?;
        let status = res.status();
        let body: Value = res.json().await.unwrap_or(Value::Null);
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
        Ok(body.get("result").cloned().unwrap_or(Value::Null))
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
