use super::runtime::project_key;
use chrono::{DateTime, SecondsFormat};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Task {
    pub thread_id: String,
    pub group_id: String,
    pub workspace: String,
    pub title: String,
    pub updated_at: String,
    pub session_ids: Vec<String>,
}

#[derive(Deserialize)]
struct StoredGroup {
    id: String,
    cwd: Option<String>,
    tasks: Option<Vec<StoredTask>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredTask {
    thread_id: String,
    title: String,
    updated_at: Option<i64>,
    last_thread_order_at: Option<i64>,
}

// Read the managed sidecar's saved group registry without starting a project runtime.
pub(super) async fn merge_saved_tasks(root: &Path, tasks: &mut HashMap<(String, String), Task>) {
    let Ok(mut projects) = tokio::fs::read_dir(root).await else {
        return;
    };
    let mut known_groups = HashSet::new();
    let mut saved_threads = HashSet::new();
    while let Ok(Some(project)) = projects.next_entry().await {
        let name = project.file_name();
        let Some(key) = name.to_str() else { continue };
        if key.len() != 64 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            continue;
        }
        if !project.file_type().await.is_ok_and(|entry| entry.is_dir()) {
            continue;
        }
        let Ok(bytes) = tokio::fs::read(project.path().join("groups.json")).await else {
            continue;
        };
        let Ok(groups) = serde_json::from_slice::<Vec<StoredGroup>>(&bytes) else {
            continue;
        };
        for group in groups {
            let (Some(workspace), Some(saved)) = (group.cwd, group.tasks) else {
                continue;
            };
            if group.id.is_empty()
                || !Path::new(&workspace).is_absolute()
                || project_key(&workspace) != key
            {
                continue;
            }
            known_groups.insert(group.id.clone());
            for item in saved {
                let title = item.title.trim();
                if item.thread_id.is_empty() || title.is_empty() || title == "New task" {
                    continue;
                }
                let identity = (group.id.clone(), item.thread_id.clone());
                saved_threads.insert(identity.clone());
                let saved_time = item
                    .last_thread_order_at
                    .or(item.updated_at)
                    .and_then(DateTime::from_timestamp_millis)
                    .map(|at| at.to_rfc3339_opts(SecondsFormat::Millis, true))
                    .unwrap_or_default();
                let task = tasks.entry(identity).or_insert_with(|| Task {
                    thread_id: item.thread_id,
                    group_id: group.id.clone(),
                    workspace: workspace.clone(),
                    title: String::new(),
                    updated_at: String::new(),
                    session_ids: Vec::new(),
                });
                task.title = title.to_owned();
                task.workspace.clone_from(&workspace);
                if saved_time > task.updated_at {
                    task.updated_at = saved_time;
                }
            }
        }
    }
    tasks.retain(|identity, task| {
        !known_groups.contains(&task.group_id) || saved_threads.contains(identity)
    });
}
