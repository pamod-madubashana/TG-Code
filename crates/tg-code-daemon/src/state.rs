use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{mpsc, Mutex};

use crate::telegram::Telegram;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PersistedState {
    pub offset: u64,
}

#[derive(Debug, Clone)]
pub struct Client {
    pub id: String,
    pub group_id: Option<i64>,
    pub thread_id: Option<i64>,
    pub registered_at: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct QueuedUpdate {
    pub seq: u64,
    pub value: Value,
}

#[derive(Debug, Clone)]
pub struct Draft {
    pub chat_id: i64,
    pub draft_id: i64,
    pub text: String,
    pub last_sent: u128,
}

pub struct AppState {
    pub local_token: String,
    pub telegram: Mutex<Option<Telegram>>,
    pub persisted: Mutex<PersistedState>,
    pub clients: Mutex<HashMap<String, Client>>,
    pub queues: Mutex<HashMap<String, VecDeque<QueuedUpdate>>>,
    pub sinks: Mutex<HashMap<String, mpsc::UnboundedSender<QueuedUpdate>>>,
    pub seq: Mutex<u64>,
    pub registration_seq: Mutex<u64>,
    pub primary: Mutex<Option<String>>,
    pub drafts: Mutex<HashMap<String, Draft>>,
    state_path: PathBuf,
}

impl AppState {
    pub fn new(local_token: String, state_path: PathBuf, persisted: PersistedState) -> Self {
        Self {
            local_token,
            telegram: Mutex::new(None),
            persisted: Mutex::new(persisted),
            clients: Mutex::new(HashMap::new()),
            queues: Mutex::new(HashMap::new()),
            sinks: Mutex::new(HashMap::new()),
            seq: Mutex::new(0),
            registration_seq: Mutex::new(0),
            primary: Mutex::new(None),
            drafts: Mutex::new(HashMap::new()),
            state_path,
        }
    }

    pub async fn load(path: &PathBuf) -> Result<PersistedState> {
        let text = tokio::fs::read_to_string(path).await.unwrap_or_default();
        Ok(serde_json::from_str(&text).unwrap_or_default())
    }

    pub async fn persist(&self) {
        let data = {
            let persisted = self.persisted.lock().await;
            serde_json::to_vec_pretty(&*persisted).unwrap_or_default()
        };
        let tmp = self.state_path.with_extension("tmp");
        if tokio::fs::write(&tmp, data).await.is_err() {
            return;
        }
        let _ = tokio::fs::remove_file(&self.state_path).await;
        let _ = tokio::fs::rename(&tmp, &self.state_path).await;
    }

    pub async fn set_telegram(&self, token: &str) {
        let mut slot = self.telegram.lock().await;
        if slot.is_none() {
            *slot = Some(Telegram::new(token));
        }
    }

    pub async fn telegram(&self) -> Option<Telegram> {
        self.telegram.lock().await.clone()
    }

    pub async fn drop_sink(&self, id: &str) {
        self.sinks.lock().await.remove(id);
    }

    pub async fn unregister(&self, id: &str) {
        self.clients.lock().await.remove(id);
        self.queues.lock().await.remove(id);
        self.sinks.lock().await.remove(id);
        let next = {
            let clients = self.clients.lock().await;
            clients.keys().next().cloned()
        };
        let mut primary = self.primary.lock().await;
        if primary.as_deref() == Some(id) {
            *primary = next;
        }
    }

    pub async fn route(&self, update: Value) {
        let targets: Vec<String> = {
            let clients = self.clients.lock().await;
            let mut ids: Vec<String> = Vec::new();

            if let Some(cq) = update.get("callback_query") {
                let raw = cq.get("data").and_then(Value::as_str).unwrap_or("");
                if let Some((owner, _)) = raw.split_once('|') {
                    if clients.contains_key(owner) {
                        ids.push(owner.to_string());
                    }
                }
                if ids.is_empty() {
                    let chat = cq
                        .get("message")
                        .and_then(|m| m.get("chat"))
                        .and_then(|c| c.get("id"))
                        .and_then(Value::as_i64);
                    ids.extend(route_by_chat(&clients, chat, None));
                }
            } else if let Some(msg) = update.get("message") {
                let thread = msg.get("message_thread_id").and_then(Value::as_i64);
                let chat = msg
                    .get("chat")
                    .and_then(|c| c.get("id"))
                    .and_then(Value::as_i64);
                ids.extend(route_by_chat(&clients, chat, thread));
            }

            if ids.is_empty() {
                if let Some(id) = self.primary.lock().await.clone() {
                    ids.push(id);
                }
            }
            ids.sort();
            ids.dedup();
            ids
        };

        if targets.is_empty() {
            return;
        }
        let mut seq = self.seq.lock().await;
        let mut queues = self.queues.lock().await;
        let sinks = self.sinks.lock().await;
        for id in targets {
            *seq += 1;
            let queued = QueuedUpdate {
                seq: *seq,
                value: update.clone(),
            };
            let queue = queues.entry(id.clone()).or_default();
            queue.push_back(queued.clone());
            while queue.len() > 1000 {
                queue.pop_front();
            }
            if let Some(tx) = sinks.get(&id) {
                let _ = tx.send(queued);
            }
        }
    }
}

fn route_by_chat(
    clients: &HashMap<String, Client>,
    chat: Option<i64>,
    thread: Option<i64>,
) -> Vec<String> {
    let Some(chat) = chat else {
        return Vec::new();
    };
    let mut matches: Vec<&Client> = if let Some(thread) = thread {
        clients
            .values()
            .filter(|c| c.thread_id == Some(thread))
            .collect()
    } else {
        clients
            .values()
            .filter(|c| c.group_id == Some(chat) && c.thread_id.is_none())
            .collect()
    };
    matches.sort_by_key(|c| c.registered_at);
    matches.first().map(|c| c.id.clone()).into_iter().collect()
}

pub fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}
