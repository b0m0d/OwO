//! 插件 HTTP API（§12：从 lib.rs 机械外移的 plugins 域）。
//!
//! 路由面（`GET /plugins`、`POST /plugins/{id}/enabled`）与 /openapi.json 登记
//! 保持不变，零行为变化。启停的 MCP 进程级热卸载/重连语义原样保留。
//!
//! 独立编译约束（沿 notes_api 惯例）：不使用 `crate::`/`super::`；引用 server
//! 类型一律写全限定名 `owo_agent_server::AppState`。

use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

use owo_agent_server::AppState;

#[derive(Deserialize)]
pub(super) struct PluginEnabledRequest {
    enabled: bool,
}

pub(super) async fn plugins_list(State(state): State<Arc<AppState>>) -> Json<Value> {
    let plugins = owo_agent_core::discover_plugins(&state.workspace, &state.data_root);
    let plugin_state = state
        .plugin_state
        .lock()
        .map(|guard| guard.disabled_ids())
        .unwrap_or_default();
    let trust = state.trust_store.status(&state.workspace);
    let items: Vec<Value> = plugins
        .into_iter()
        .map(|(path, manifest)| {
            let enabled = !plugin_state.contains(&manifest.id);
            let configured = owo_agent_core::plugin_mcp_configs(&path, &manifest);
            let connected = state.agent.mcp_clients().names();
            let connected_servers: Vec<_> = configured
                .iter()
                .map(|mcp| &mcp.name)
                .filter(|name| connected.contains(name))
                .collect();
            let tools_hidden = !enabled
                || (!configured.is_empty()
                    && configured.iter().all(|mcp| {
                        state
                            .agent
                            .tool_disabled(&owo_agent_core::tools::mcp_tool_prefix(&mcp.name))
                    }));
            let hook_source = format!("plugin:{}", manifest.id);
            let active_hooks = state
                .hook_sources
                .lock()
                .map(|sources| {
                    sources
                        .plugins
                        .iter()
                        .filter(|hook| hook.source.as_deref() == Some(hook_source.as_str()))
                        .count()
                })
                .unwrap_or(0);
            // 签名状态：历史格式看清单字段；规范包看包根是否有 plugin.sig.json
            // （只报告"有无"，不在此处重算摘要——验签发生在安装/更新/check）。
            let signed = manifest.signature.is_some()
                || (path.file_name().and_then(|name| name.to_str())
                    == Some(owo_agent_core::agent_plugins::AGENT_PLUGINS_MANIFEST_FILE)
                    && path
                        .parent()
                        .map(|dir| {
                            dir.join(owo_agent_core::agent_plugins::AGENT_PLUGIN_SIGNATURE_FILE)
                                .exists()
                        })
                        .unwrap_or(false));
            json!({
                "id": manifest.id,
                "name": manifest.name,
                "version": manifest.version,
                "description": manifest.description,
                "enabled": enabled,
                "signed": signed,
                "tools_hidden": tools_hidden,
                "runtime": {
                    "configured_servers": configured.len(),
                    "connected_servers": connected_servers,
                    "active_hooks": active_hooks,
                    "trust_blocked": trust.gated && !trust.trusted,
                },
                "permissions": manifest.permissions,
                // 历史单服务器字段（保留兼容）；Agent Plugins 包见 mcp_servers。
                "mcp": manifest.mcp.as_ref().map(|mcp| json!({
                    "name": mcp.name,
                    "transport": mcp.transport,
                    "command": mcp.command,
                    "args": mcp.args,
                })),
                // 只暴露可展示的连接信息；env/headers 可能含凭据，绝不出网。
                "mcp_servers": manifest.mcp_servers.iter().map(|mcp| json!({
                    "name": mcp.name,
                    "transport": mcp.transport,
                    "command": mcp.command,
                    "args": mcp.args,
                    "url": mcp.url,
                })).collect::<Vec<_>>(),
                // 插件注入的 hooks：事件/匹配器可见（透明性），命令路径不外泄。
                "hooks": manifest.hooks.iter().map(|hook| json!({
                    "event": hook.event,
                    "matcher": hook.matcher,
                    "fail_mode": hook.fail_mode,
                })).collect::<Vec<_>>(),
                "format": if path.file_name().and_then(|name| name.to_str())
                    == Some(owo_agent_core::agent_plugins::AGENT_PLUGINS_MANIFEST_FILE) {
                    "agent-plugins-1.0.0"
                } else {
                    "owo-manifest"
                },
                "manifest_path": path.to_string_lossy(),
            })
        })
        .collect();
    Json(json!({ "count": items.len(), "plugins": items }))
}

type PluginError = (StatusCode, String);

fn persist_enabled(state: &AppState, id: &str, enabled: bool) -> Result<(), PluginError> {
    state
        .plugin_state
        .lock()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "插件状态不可用".into()))?
        .set_enabled(id, enabled)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error))
}

pub(super) async fn plugin_enabled(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(request): Json<PluginEnabledRequest>,
) -> Result<Json<Value>, PluginError> {
    let _lifecycle = state.plugin_lifecycle.lock().await;
    let plugins = owo_agent_core::discover_plugins(&state.workspace, &state.data_root);
    let Some((path, manifest)) = plugins.iter().find(|(_, manifest)| manifest.id == id) else {
        // Keep the historical idempotent disable response, without creating orphan state.
        if request.enabled {
            return Err((StatusCode::NOT_FOUND, "未找到插件".into()));
        }
        owo_agent_server::event_stream::hub()
            .publish_invalidate(owo_agent_server::event_stream::InvalidateDomain::Plugins);
        return Ok(Json(
            json!({"ok":true,"id":id,"enabled":false,"tools":0,"process_killed":false}),
        ));
    };
    let trust = state.trust_store.status(&state.workspace);
    if request.enabled && trust.gated && !trust.trusted {
        return Err((StatusCode::FORBIDDEN, "工作区未受信任；未启动插件".into()));
    }

    let configs = owo_agent_core::plugin_mcp_configs(path, manifest);
    let prefix = |name: &str| owo_agent_core::tools::mcp_tool_prefix(name);
    let manual = std::fs::read_to_string(state.data_root.join("mcp-servers.json"))
        .ok()
        .and_then(|data| serde_json::from_str::<Vec<owo_agent_core::McpServerConfig>>(&data).ok())
        .unwrap_or_default();
    let mut occupied: std::collections::HashSet<_> =
        manual.iter().map(|config| prefix(&config.name)).collect();
    for (other_path, other) in plugins.iter().filter(|(_, other)| other.id != id) {
        occupied.extend(
            owo_agent_core::plugin_mcp_configs(other_path, other)
                .iter()
                .map(|config| prefix(&config.name)),
        );
    }
    let mut own = std::collections::HashSet::new();
    if configs.iter().any(|config| {
        let namespace = prefix(&config.name);
        occupied.contains(&namespace) || !own.insert(namespace)
    }) {
        return Err((
            StatusCode::CONFLICT,
            "MCP 工具命名冲突；未修改插件状态".into(),
        ));
    }

    // Deny model dispatch until the entire set connects. A partial failure
    // must not leave a running or visible subset presented as enabled.
    persist_enabled(&state, &id, false)?;
    for config in &configs {
        state
            .agent
            .set_tool_prefix_enabled(&prefix(&config.name), false);
    }
    state.set_plugin_hooks_for(&id, Vec::new());
    let mut process_killed = false;
    for config in &configs {
        process_killed |= state
            .agent
            .shutdown_mcp_server(&config.name)
            .await
            .map_err(|_| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "插件已禁用，但进程关闭未确认；请重启核心".into(),
                )
            })?;
    }
    let mut tools = 0usize;
    if request.enabled {
        let activate = async {
            for config in &configs {
                tools += state.agent.connect_mcp_server(config).await.map_err(|_| {
                    (
                        StatusCode::BAD_GATEWAY,
                        format!("MCP 连接失败：{}", config.name),
                    )
                })?;
            }
            persist_enabled(&state, &id, true)
        }
        .await;
        if let Err(error) = activate {
            for config in &configs {
                let _ = state.agent.shutdown_mcp_server(&config.name).await;
            }
            return Err(error);
        }
        for config in &configs {
            state
                .agent
                .set_tool_prefix_enabled(&prefix(&config.name), true);
        }
        state.set_plugin_hooks_for(
            &id,
            owo_agent_core::hooks::plugin_hook_configs(&id, &manifest.hooks),
        );
    }
    if let Ok(mut audit) = state.agent.audit_log().lock() {
        audit.record(
            "plugin",
            "set-enabled",
            Some(id.clone()),
            Some(true),
            format!(
                "enabled={}, servers={}, tools={}",
                request.enabled,
                configs.len(),
                tools
            ),
        );
    }
    owo_agent_server::event_stream::hub()
        .publish_invalidate(owo_agent_server::event_stream::InvalidateDomain::Plugins);
    let restart_required = path
        .parent()
        .is_some_and(|root| root.join("skills").is_dir());
    Ok(Json(json!({
        "ok": true,
        "id": id,
        "enabled": request.enabled,
        "process_killed": process_killed,
        "tools": tools,
        "restart_required": restart_required,
    })))
}
