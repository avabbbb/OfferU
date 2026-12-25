// OfferU Tauri desktop launcher
// 启动时 spawn TS 本机伴侣（backend-ts，Node）@ :8766：
//   release: 打包的 offeru-node + <resources>/backend-ts/server.mjs（scripts/build_sidecar.mjs 生成）
//   dev:     node --import tsx backend-ts/src/server-main.ts
// frontend Vite dev @ :7410 由 tauri.conf.json 的 beforeDevCommand 负责，避免重复启动。
// dev WebView 加载 http://127.0.0.1:7410；release WebView 直接加载嵌入的 dist。
// 后端启动失败或运行中崩溃时由看门狗带退避自动重启（端口被别的程序占用时不重启，提示 port_in_use）；
// 前端「重新检查」调用 restart_desktop_backend 重新拉起。关窗时 kill 后端子进程

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

mod process_lifecycle;

use process_lifecycle::{ProcessSnapshot, ProcessState, ProcessTree};

#[derive(Default)]
struct Children(Arc<Mutex<Option<ProcessTree>>>);

#[derive(Default)]
struct DesktopRuntimeIdentityState(Mutex<Option<DesktopRuntimeIdentity>>);

#[derive(Clone, serde::Serialize)]
struct DesktopBackendStatus {
    state: &'static str,
    reason: Option<&'static str>,
    pid: Option<u32>,
    exit_code: Option<i32>,
}

impl Default for DesktopBackendStatus {
    fn default() -> Self {
        Self {
            state: "starting",
            reason: None,
            pid: None,
            exit_code: None,
        }
    }
}

#[derive(Default)]
struct DesktopBackendStatusState(Mutex<DesktopBackendStatus>);

#[tauri::command]
fn get_desktop_backend_status(
    state: tauri::State<'_, DesktopBackendStatusState>,
) -> Result<DesktopBackendStatus, String> {
    state
        .0
        .lock()
        .map(|value| value.clone())
        .map_err(|_| "Desktop backend status is unavailable".to_string())
}

fn set_desktop_backend_status(app: &AppHandle, status: DesktopBackendStatus) {
    if let Ok(mut value) = app.state::<DesktopBackendStatusState>().0.lock() {
        *value = status;
    }
}

#[derive(Clone, serde::Serialize)]
struct DesktopRuntimeIdentity {
    runtime_instance_id: String,
    version: String,
    commit: Option<String>,
    build_timestamp: Option<String>,
    dirty: Option<bool>,
    source_fingerprint: Option<String>,
    data_root: String,
    runtime_type: String,
}

struct UiApprovalCapability(String);

#[tauri::command]
fn get_desktop_runtime_identity(
    state: tauri::State<'_, DesktopRuntimeIdentityState>,
) -> Result<DesktopRuntimeIdentity, String> {
    state
        .0
        .lock()
        .map_err(|_| "Desktop Runtime identity is unavailable".to_string())?
        .clone()
        .ok_or_else(|| "Desktop Runtime has not initialized its identity".to_string())
}

async fn post_approval_request(
    app: AppHandle,
    path: String,
    body: serde_json::Value,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    let token = app.state::<UiApprovalCapability>().0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(timeout)
            .build()
            .map_err(|_| "无法连接 OfferU 本地服务".to_string())?;
        let response = client
            .post(format!("http://127.0.0.1:8766{path}"))
            .bearer_auth(token)
            .json(&body)
            .send()
            .map_err(|_| "无法提交 OfferU 提案决定".to_string())?;
        if !response.status().is_success() {
            return Err(format!(
                "OfferU 未接受该提案决定（HTTP {}）",
                response.status()
            ));
        }
        response
            .json::<serde_json::Value>()
            .map_err(|_| "OfferU 返回了无效的提案决定结果".to_string())
    })
    .await
    .map_err(|_| "OfferU 提案决定任务中断".to_string())?
}

/// Agent action decisions (packages/core/src/agent/runtime.ts,
/// backend-ts/src/routes/agent.ts) and timeline undo. Only this desktop
/// command holds the approval capability.
fn validate_action_input(action_id: String, decision: String) -> Result<(String, String), String> {
    let valid_id = action_id.strip_prefix("act_").is_some_and(|suffix| {
        suffix.len() == 24
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    });
    if !valid_id || !matches!(decision.as_str(), "confirm" | "reject" | "undo") {
        return Err("操作标识或处理方式无效".to_string());
    }
    Ok((action_id, decision))
}

#[tauri::command]
async fn decide_agent_action(
    app: AppHandle,
    action_id: String,
    decision: String,
) -> Result<serde_json::Value, String> {
    let (action_id, decision) = validate_action_input(action_id, decision)?;
    let timeout = if decision == "reject" { 15 } else { 240 };
    post_approval_request(
        app,
        format!("/api/agent/runtime/actions/{action_id}/{decision}"),
        serde_json::json!({}),
        Duration::from_secs(timeout),
    )
    .await
}

/// Board ids follow packages/core/src/agent-board.ts ID; anything else never reaches a URL path.
fn validate_agent_id(agent_id: &str) -> Result<(), String> {
    let bytes = agent_id.as_bytes();
    let valid = !bytes.is_empty()
        && bytes.len() <= 40
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-');
    if valid {
        Ok(())
    } else {
        Err("Agent 标识无效".to_string())
    }
}

/// 打开对话 runs a program, so the desktop sends it with the approval capability.
#[tauri::command]
async fn launch_agent(app: AppHandle, agent_id: String) -> Result<serde_json::Value, String> {
    validate_agent_id(&agent_id)?;
    post_approval_request(
        app,
        format!("/api/agent-board/{agent_id}/launch"),
        serde_json::json!({}),
        Duration::from_secs(20),
    )
    .await
}

#[cfg(test)]
mod launch_agent_tests {
    use super::validate_agent_id;

    #[test]
    fn accepts_board_ids_and_rejects_path_injection() {
        for id in ["codex", "claude-code", "my_agent2"] {
            assert!(validate_agent_id(id).is_ok(), "{id}");
        }
        for bad in ["", "-x", "Codex", "a/launch", "../codex", "a b", &"a".repeat(41)] {
            assert!(validate_agent_id(bad).is_err(), "{bad}");
        }
    }
}

#[cfg(test)]
mod approval_tests {
    use super::validate_action_input;

    #[test]
    fn accepts_action_ids_and_rejects_path_injection() {
        let id = "act_0123456789abcdef01234567";
        for decision in ["confirm", "reject", "undo"] {
            assert!(validate_action_input(id.into(), decision.into()).is_ok());
        }
        assert!(validate_action_input(id.into(), "approve".into()).is_err());
        for bad in [
            "act_0123456789abcdef01234567/confirm",
            "../act_0123456789abcdef01234567",
            "act_0123456789ABCDEF01234567",
            "act_short",
            "run_0123456789abcdef01234567",
        ] {
            assert!(validate_action_input(bad.into(), "confirm".into()).is_err(), "{bad}");
        }
    }
}

#[cfg(test)]
mod desktop_runtime_tests {
    use super::{
        build_commit, build_dirty, build_source_fingerprint, build_timestamp,
        expected_build_mode, health_response_matches, runtime_mode,
        validate_data_root_override,
    };
    use std::ffi::OsString;
    use std::process::Command;
    #[test]
    fn watchdog_backs_off_and_stops_on_port_conflicts() {
        assert_eq!(super::restart_delay(1), std::time::Duration::from_secs(1));
        assert_eq!(super::restart_delay(3), std::time::Duration::from_secs(4));
        assert_eq!(super::restart_delay(9), std::time::Duration::from_secs(16));
        assert!(super::should_auto_restart(&["RuntimeError"], 0));
        assert!(!super::should_auto_restart(&[], super::WATCHDOG_MAX_RESTARTS));
        // Another program on :8766: restarting our backend cannot help.
        assert!(!super::should_auto_restart(&["Address already in use"], 0));
    }

    #[test]
    fn data_root_override_requires_an_absolute_path() {
        assert!(validate_data_root_override(Some(OsString::from("relative/data"))).is_err());
        assert_eq!(validate_data_root_override(None).unwrap(), None);

        let absolute = std::env::temp_dir().join("offeru-test-data");
        assert_eq!(
            validate_data_root_override(Some(absolute.clone().into_os_string())).unwrap(),
            Some(absolute)
        );
    }

    #[test]
    fn desktop_backend_is_bound_to_the_selected_data_root() {
        let selected_root = std::env::temp_dir().join("offeru-native-selected-root");
        let mut command = Command::new("node");
        command.env("OFFERU_DB_PATH", "/synthetic/foreign-root/offeru.db");

        super::configure_backend_command(
            &mut command,
            &selected_root,
            "b0ca9cba-3f8f-4a16-b1db-d607b4e2cb38",
            "synthetic-approval-token",
        );

        // An inherited OFFERU_DB_PATH would point the companion at another database.
        assert!(command
            .get_envs()
            .any(|(key, value)| key == std::ffi::OsStr::new("OFFERU_DB_PATH") && value.is_none()));
        assert_eq!(
            command
                .get_envs()
                .find(|(key, _)| *key == std::ffi::OsStr::new("OFFERU_PORT"))
                .and_then(|(_, value)| value),
            Some(std::ffi::OsStr::new("8766"))
        );
        assert_eq!(
            command
                .get_envs()
                .find(|(key, _)| *key == std::ffi::OsStr::new("OFFERU_DATA_DIR"))
                .and_then(|(_, value)| value),
            Some(selected_root.as_os_str())
        );
        assert_eq!(
            command
                .get_envs()
                .find(|(key, _)| *key == std::ffi::OsStr::new("OFFERU_BUILD_MODE"))
                .and_then(|(_, value)| value),
            Some(std::ffi::OsStr::new(expected_build_mode()))
        );
        assert_eq!(
            command
                .get_envs()
                .find(|(key, _)| *key == std::ffi::OsStr::new("OFFERU_RUNTIME_MODE"))
                .and_then(|(_, value)| value),
            Some(std::ffi::OsStr::new(runtime_mode()))
        );
        assert_eq!(
            command
                .get_envs()
                .find(|(key, _)| *key == std::ffi::OsStr::new("OFFERU_VERSION"))
                .and_then(|(_, value)| value),
            Some(std::ffi::OsStr::new(env!("CARGO_PKG_VERSION")))
        );
        if cfg!(debug_assertions) {
            assert_eq!(expected_build_mode(), "local-development");
            assert_eq!(runtime_mode(), "local");
        }
    }

    #[test]
    fn backend_ready_requires_this_instance_and_build_identity() {
        let data_root = std::env::temp_dir();
        let expected_id = "b0ca9cba-3f8f-4a16-b1db-d607b4e2cb38";
        let health = serde_json::json!({
            "status": "ok",
            "service": "OfferU",
            "runtime": "node",
            "build_mode": expected_build_mode(),
            "runtime_mode": runtime_mode(),
            "version": env!("CARGO_PKG_VERSION"),
            "runtime_instance_id": expected_id,
            "build_identity": {
                "version": env!("CARGO_PKG_VERSION"),
                "commit": build_commit(),
                "build_timestamp": build_timestamp(),
                "data_root": data_root.to_string_lossy(),
                "runtime_type": runtime_mode(),
                "dirty": build_dirty(),
                "source_fingerprint": build_source_fingerprint()
            }
        });
        let release_identity_known = expected_build_mode() != "release"
            || (build_commit().is_some()
                && build_timestamp().is_some()
                && build_dirty().is_some()
                && build_source_fingerprint().is_some());

        assert_eq!(
            health_response_matches(&health, &data_root, expected_id, runtime_mode()),
            release_identity_known
        );
        assert!(!health_response_matches(
            &health,
            &data_root,
            "a17f6393-6a53-4656-9f21-3798dcc39670",
            runtime_mode()
        ));

        let mut python = health.clone();
        python["runtime"] = serde_json::Value::String("python".to_string());
        assert!(!health_response_matches(
            &python,
            &data_root,
            expected_id,
            runtime_mode()
        ));

        let mut legacy = health.clone();
        legacy
            .as_object_mut()
            .unwrap()
            .remove("runtime_instance_id");
        assert!(!health_response_matches(
            &legacy,
            &data_root,
            expected_id,
            runtime_mode()
        ));

        let mut stale_fingerprint = health.clone();
        stale_fingerprint["build_identity"]["source_fingerprint"] =
            serde_json::Value::String("sha256:stale".to_string());
        assert!(!health_response_matches(
            &stale_fingerprint,
            &data_root,
            expected_id,
            runtime_mode()
        ));
    }

    #[test]
    fn unbuilt_identity_fields_serialize_as_null() {
        let identity = super::DesktopRuntimeIdentity {
            runtime_instance_id: "b0ca9cba-3f8f-4a16-b1db-d607b4e2cb38".to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            commit: build_commit().map(str::to_string),
            build_timestamp: build_timestamp().map(str::to_string),
            dirty: build_dirty(),
            source_fingerprint: build_source_fingerprint().map(str::to_string),
            data_root: std::env::temp_dir().to_string_lossy().into_owned(),
            runtime_type: runtime_mode().to_string(),
        };
        let serialized = serde_json::to_value(identity).unwrap();
        if build_timestamp().is_none() {
            assert!(serialized["build_timestamp"].is_null());
        }
        if build_source_fingerprint().is_none() {
            assert!(serialized["source_fingerprint"].is_null());
        }
    }

}

fn find_packaged_file(
    resource_dir: &std::path::Path,
    names: &[&str],
) -> Option<std::path::PathBuf> {
    let executable_dir = std::env::current_exe()
        .ok()
        .and_then(|executable| executable.parent().map(|directory| directory.to_path_buf()));
    executable_dir
        .into_iter()
        .chain(std::iter::once(resource_dir.to_path_buf()))
        .flat_map(|directory| names.iter().map(move |name| directory.join(name)))
        .find(|path| path.is_file())
}

fn project_root_from_exe() -> std::path::PathBuf {
    // dev: target/debug/app.exe -> 向上直到含 frontend/ 和 backend-ts/ 的目录
    let mut d = std::env::current_exe().unwrap();
    for _ in 0..8 {
        if d.join("frontend").is_dir() && d.join("backend-ts").is_dir() {
            return d;
        }
        if !d.pop() {
            break;
        }
    }
    std::env::current_dir().unwrap_or_default()
}

fn build_commit() -> Option<&'static str> {
    option_env!("OFFERU_BUILD_COMMIT").filter(|value| !value.is_empty() && *value != "unknown")
}

fn build_timestamp() -> Option<&'static str> {
    option_env!("OFFERU_BUILD_TIMESTAMP").filter(|value| !value.is_empty() && *value != "unknown")
}

fn build_dirty() -> Option<bool> {
    match option_env!("OFFERU_BUILD_DIRTY") {
        Some("true") => Some(true),
        Some("false") => Some(false),
        _ => None,
    }
}

fn build_source_fingerprint() -> Option<&'static str> {
    option_env!("OFFERU_BUILD_SOURCE_FINGERPRINT")
        .filter(|value| !value.is_empty() && *value != "unknown")
}

fn validate_data_root_override(value: Option<OsString>) -> Result<Option<PathBuf>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return Err("OFFERU_DATA_DIR must be an absolute path".to_string());
    }
    Ok(Some(path))
}

fn resolve_data_root(app: &AppHandle) -> Result<PathBuf, String> {
    let configured = validate_data_root_override(std::env::var_os("OFFERU_DATA_DIR"))?;
    let data_root = match configured {
        Some(path) => path,
        None if cfg!(debug_assertions) => project_root_from_exe().join("backend-ts").join(".data"),
        None => app
            .path()
            .app_data_dir()
            .map_err(|error| format!("cannot resolve app data directory: {error}"))?,
    };
    fs::create_dir_all(&data_root)
        .map_err(|error| format!("cannot create app data directory: {error}"))?;
    Ok(data_root)
}

fn runtime_mode() -> &'static str {
    if cfg!(debug_assertions) {
        "local"
    } else {
        "desktop-sidecar"
    }
}

fn configure_backend_command(
    command: &mut Command,
    data_root: &Path,
    runtime_instance_id: &str,
    approval_token: &str,
) {
    command
        .env("OFFERU_DATA_DIR", data_root)
        // The desktop-selected data root is the authority for the database
        // (<data>/offeru.db); an inherited OFFERU_DB_PATH would override it.
        .env_remove("OFFERU_DB_PATH")
        .env_remove("OFFERU_TS_PORT")
        // node:sqlite prints an ExperimentalWarning on every start; keep stderr for real failures.
        .env("NODE_NO_WARNINGS", "1")
        .env("OFFERU_RUNTIME_INSTANCE_ID", runtime_instance_id)
        .env(
            "OFFERU_BUILD_MODE",
            if cfg!(debug_assertions) {
                "local-development"
            } else {
                "release"
            },
        )
        .env("OFFERU_RUNTIME_MODE", runtime_mode())
        .env("OFFERU_APPROVAL_TOKEN", approval_token)
        .env("OFFERU_VERSION", env!("CARGO_PKG_VERSION"))
        .env("OFFERU_PORT", "8766")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    if let Some(commit) = build_commit() {
        command.env("OFFERU_BUILD_COMMIT", commit);
    } else {
        command.env_remove("OFFERU_BUILD_COMMIT");
    }
    if let Some(timestamp) = build_timestamp() {
        command.env("OFFERU_BUILD_TIMESTAMP", timestamp);
    } else {
        command.env_remove("OFFERU_BUILD_TIMESTAMP");
    }
    if let Some(dirty) = build_dirty() {
        command.env("OFFERU_BUILD_DIRTY", dirty.to_string());
    } else {
        command.env_remove("OFFERU_BUILD_DIRTY");
    }
    if let Some(source_fingerprint) = build_source_fingerprint() {
        command.env("OFFERU_BUILD_SOURCE_FINGERPRINT", source_fingerprint);
    } else {
        command.env_remove("OFFERU_BUILD_SOURCE_FINGERPRINT");
    }
}

fn spawn_dev_backend(
    root: &Path,
    data_root: &Path,
    runtime_instance_id: &str,
    approval_token: &str,
) -> Command {
    // Dev runs the TypeScript source through tsx (backend-ts devDependency); `npm --prefix backend-ts ci` first.
    let node = std::env::var_os("OFFERU_NODE_PATH").unwrap_or_else(|| OsString::from("node"));
    let cwd = root.join("backend-ts");

    println!("[OfferU] spawning TS backend on :8766: backend-ts/src/server-main.ts");

    let mut cmd = Command::new(node);
    cmd.args(["--import", "tsx", "src/server-main.ts"]).current_dir(&cwd);
    configure_backend_command(&mut cmd, data_root, runtime_instance_id, approval_token);
    cmd
}

fn spawn_release_sidecar(
    app: &AppHandle,
    data_root: &Path,
    runtime_instance_id: &str,
    approval_token: &str,
) -> Result<Command, String> {
    let resource_dir = match app.path().resource_dir() {
        Ok(path) => path,
        Err(error) => return Err(format!("cannot resolve resource directory: {error}")),
    };
    #[cfg(windows)]
    let node_names = [
        "offeru-node.exe",
        "offeru-node-x86_64-pc-windows-msvc.exe",
        "offeru-node-aarch64-pc-windows-msvc.exe",
    ];
    #[cfg(target_os = "macos")]
    let node_names = [
        "offeru-node",
        "offeru-node-aarch64-apple-darwin",
        "offeru-node-x86_64-apple-darwin",
    ];
    #[cfg(target_os = "linux")]
    let node_names = [
        "offeru-node",
        "offeru-node-x86_64-unknown-linux-gnu",
        "offeru-node-aarch64-unknown-linux-gnu",
    ];
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    let node_names = ["offeru-node"];

    let Some(node) = find_packaged_file(&resource_dir, &node_names) else {
        return Err("packaged Node runtime (offeru-node) was not found beside the app executable or in the resource directory".to_string());
    };
    let companion = resource_dir.join("backend-ts");
    let server = companion.join("server.mjs");
    if !server.is_file() {
        return Err("packaged TS backend (backend-ts/server.mjs) was not found in the resource directory".to_string());
    }

    println!("[OfferU] spawning packaged TS backend sidecar on :8766");
    let mut cmd = Command::new(&node);
    cmd.arg(&server)
        .env("OFFERU_BUILD_IDENTITY_PATH", companion.join("offeru-build-identity.json"))
        .env("OFFERU_SCHOOL_LOGO_DIR", companion.join("assets").join("school_logos"))
        .env("OFFERU_SKILL_PATH", companion.join("skill").join("SKILL.md"))
        // The Skill's <offeru> command: the bundled Node running the bundled CLI against this data root.
        .env("OFFERU_CLI_PATH", companion.join("cli.mjs"))
        .current_dir(data_root);
    configure_backend_command(&mut cmd, data_root, runtime_instance_id, approval_token);
    let browsers = companion.join("resume-browsers");
    if browsers.is_dir() {
        cmd.env("PLAYWRIGHT_BROWSERS_PATH", browsers);
    }

    Ok(cmd)
}

fn spawn_backend(
    app: &AppHandle,
    data_root: &Path,
    runtime_instance_id: &str,
    approval_token: &str,
) -> Result<Command, String> {
    if cfg!(debug_assertions) {
        return Ok(spawn_dev_backend(
            &project_root_from_exe(),
            data_root,
            runtime_instance_id,
            approval_token,
        ));
    }
    spawn_release_sidecar(app, data_root, runtime_instance_id, approval_token)
}

fn expected_build_mode() -> &'static str {
    let expected_build_mode = if cfg!(debug_assertions) {
        "local-development"
    } else {
        "release"
    };
    expected_build_mode
}

fn optional_string_matches(
    identity: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    expected: Option<&str>,
) -> bool {
    match expected {
        Some(expected) => identity.get(key).and_then(|value| value.as_str()) == Some(expected),
        None => identity.get(key).is_some_and(serde_json::Value::is_null),
    }
}

fn optional_bool_matches(
    identity: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    expected: Option<bool>,
) -> bool {
    match expected {
        Some(expected) => identity.get(key).and_then(|value| value.as_bool()) == Some(expected),
        None => identity.get(key).is_some_and(serde_json::Value::is_null),
    }
}

fn normalized_data_root(value: &str) -> String {
    value
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase()
}

fn build_identity_matches(
    object: &serde_json::Map<String, serde_json::Value>,
    data_root: &Path,
    expected_runtime_type: &str,
) -> bool {
    let Some(identity) = object
        .get("build_identity")
        .and_then(|value| value.as_object())
    else {
        return false;
    };
    let expected_data_root = data_root.to_string_lossy();
    let release_identity_known = expected_build_mode() != "release"
        || (build_commit().is_some()
            && build_timestamp().is_some()
            && build_dirty().is_some()
            && build_source_fingerprint().is_some());

    identity.get("version").and_then(|value| value.as_str()) == Some(env!("CARGO_PKG_VERSION"))
        && optional_string_matches(&identity, "commit", build_commit())
        && optional_string_matches(&identity, "build_timestamp", build_timestamp())
        && optional_bool_matches(&identity, "dirty", build_dirty())
        && optional_string_matches(&identity, "source_fingerprint", build_source_fingerprint())
        && identity
            .get("data_root")
            .and_then(|value| value.as_str())
            .is_some_and(|value| {
                normalized_data_root(value) == normalized_data_root(&expected_data_root)
            })
        && identity
            .get("runtime_type")
            .and_then(|value| value.as_str())
            == Some(expected_runtime_type)
        && release_identity_known
}

fn health_response_matches(
    payload: &serde_json::Value,
    data_root: &Path,
    runtime_instance_id: &str,
    expected_runtime_type: &str,
) -> bool {
    let Some(object) = payload.as_object() else {
        return false;
    };
    object.get("status").and_then(|value| value.as_str()) == Some("ok")
        && object.get("service").and_then(|value| value.as_str()) == Some("OfferU")
        && object.get("runtime").and_then(|value| value.as_str()) == Some("node")
        && object.get("build_mode").and_then(|value| value.as_str()) == Some(expected_build_mode())
        && object.get("runtime_mode").and_then(|value| value.as_str())
            == Some(expected_runtime_type)
        && object.get("version").and_then(|value| value.as_str()) == Some(env!("CARGO_PKG_VERSION"))
        && object
            .get("runtime_instance_id")
            .and_then(|value| value.as_str())
            == Some(runtime_instance_id)
        && build_identity_matches(object, data_root, expected_runtime_type)
}

struct BackendStartupReport {
    ready: bool,
    state: &'static str,
    process: Option<ProcessSnapshot>,
    elapsed_ms: u128,
}

fn owned_backend_snapshot(children: &Arc<Mutex<Option<ProcessTree>>>) -> Option<ProcessSnapshot> {
    children
        .lock()
        .ok()
        .and_then(|mut children| children.as_mut().map(ProcessTree::snapshot))
}

fn terminate_owned_backend(children: &Arc<Mutex<Option<ProcessTree>>>) {
    let child = children
        .lock()
        .ok()
        .and_then(|mut children| children.take());
    drop(child);
}

fn wait_for_backend(
    children: &Arc<Mutex<Option<ProcessTree>>>,
    data_root: &Path,
    runtime_instance_id: &str,
    expected_runtime_type: &str,
    timeout_secs: u64,
) -> BackendStartupReport {
    let started = std::time::Instant::now();
    let report = |ready, state, process| BackendStartupReport {
        ready,
        state,
        process,
        elapsed_ms: started.elapsed().as_millis(),
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(timeout_secs);
    let client = match reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(client) => client,
        Err(_) => {
            return report(
                false,
                "health_probe_client_error",
                owned_backend_snapshot(children),
            )
        }
    };
    loop {
        let Some(process) = owned_backend_snapshot(children) else {
            return report(false, "process_unavailable", None);
        };
        match process.state {
            ProcessState::Running => {}
            ProcessState::Exited(_) => {
                return report(false, exited_job_state(&process), Some(process))
            }
            ProcessState::WaitError(_) => return report(false, "try_wait_error", Some(process)),
        }
        if let Ok(response) = client
            .get("http://127.0.0.1:8766/api/health")
            .timeout(Duration::from_secs(1))
            .send()
        {
            let response_ok = response.status().is_success();
            let health_identity_ok = response
                .text()
                .ok()
                .and_then(|body| serde_json::from_str::<serde_json::Value>(&body).ok())
                .is_some_and(|payload| {
                    health_response_matches(
                        &payload,
                        data_root,
                        runtime_instance_id,
                        expected_runtime_type,
                    )
                });
            if response_ok && health_identity_ok {
                if let Some(process) = owned_backend_snapshot(children) {
                    if process.state == ProcessState::Running {
                        return report(true, "ready", Some(process));
                    }
                    if let ProcessState::Exited(_) = process.state {
                        return report(false, exited_job_state(&process), Some(process));
                    }
                    if let ProcessState::WaitError(_) = process.state {
                        return report(false, "try_wait_error", Some(process));
                    }
                } else {
                    return report(false, "process_unavailable", None);
                }
            }
        }
        if std::time::Instant::now() >= deadline {
            return report(false, "startup_timeout", owned_backend_snapshot(children));
        }
        thread::sleep(Duration::from_millis(700));
    }
}

/// What every (re)launch of the backend needs; set once the data root is resolved in setup.
struct BackendLaunch {
    data_root: PathBuf,
    expected_runtime_type: String,
}

#[derive(Default)]
struct BackendLaunchState(Mutex<Option<BackendLaunch>>);

/// Watchdog bookkeeping: each launch gets a new generation, and a supervising thread stops as
/// soon as a newer launch exists (manual restart) or the app is closing.
#[derive(Default)]
struct BackendSupervisor {
    generation: AtomicU64,
    shutting_down: AtomicBool,
}

/// Consecutive automatic restarts before the watchdog gives up and shows the failure; the count
/// starts over once the backend has stayed up for `WATCHDOG_HEALTHY_RESET`.
const WATCHDOG_MAX_RESTARTS: u32 = 5;
const WATCHDOG_POLL: Duration = Duration::from_secs(2);
const WATCHDOG_HEALTHY_RESET: Duration = Duration::from_secs(60);
const PORT_IN_USE_MARKER: &str = "Address already in use";

/// 1s, 2s, 4s, 8s, then 16s between automatic restarts.
fn restart_delay(restart: u32) -> Duration {
    Duration::from_secs(1u64 << restart.saturating_sub(1).min(4))
}

/// Another program on :8766 is not fixed by restarting our backend: say so instead (reason port_in_use).
fn should_auto_restart(stderr_markers: &[&'static str], restarts_so_far: u32) -> bool {
    !stderr_markers.contains(&PORT_IN_USE_MARKER) && restarts_so_far < WATCHDOG_MAX_RESTARTS
}

fn supervision_current(handle: &AppHandle, generation: u64) -> bool {
    let supervisor = handle.state::<BackendSupervisor>();
    supervisor.generation.load(Ordering::SeqCst) == generation
        && !supervisor.shutting_down.load(Ordering::SeqCst)
}

/// 「重新检查」: start the backend again (killing a stuck one), with a fresh restart budget.
#[tauri::command]
fn restart_desktop_backend(app: AppHandle) -> Result<(), String> {
    let initialized = app
        .state::<BackendLaunchState>()
        .0
        .lock()
        .map(|launch| launch.is_some())
        .unwrap_or(false);
    if !initialized {
        return Err("OfferU 数据目录不可用，无法启动本地服务".to_string());
    }
    thread::spawn(move || launch_backend(app, Uuid::new_v4().to_string(), 0));
    Ok(())
}

/// Spawn the backend (replacing any previous one) and supervise it on its own thread.
fn launch_backend(handle: AppHandle, runtime_instance_id: String, restarts: u32) {
    let generation = {
        let supervisor = handle.state::<BackendSupervisor>();
        if supervisor.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        supervisor.generation.fetch_add(1, Ordering::SeqCst) + 1
    };
    let launch = handle
        .state::<BackendLaunchState>()
        .0
        .lock()
        .ok()
        .and_then(|launch| {
            launch
                .as_ref()
                .map(|launch| (launch.data_root.clone(), launch.expected_runtime_type.clone()))
        });
    let Some((data_root, expected_runtime_type)) = launch else {
        return;
    };
    let children = handle.state::<Children>().0.clone();
    terminate_owned_backend(&children);
    // The health check of the new process is matched against this id.
    if let Ok(mut identity) = handle.state::<DesktopRuntimeIdentityState>().0.lock() {
        if let Some(identity) = identity.as_mut() {
            identity.runtime_instance_id = runtime_instance_id.clone();
        }
    }
    set_desktop_backend_status(
        &handle,
        DesktopBackendStatus {
            state: "starting",
            reason: if restarts > 0 { Some("restarting") } else { None },
            ..Default::default()
        },
    );
    let approval_token = handle.state::<UiApprovalCapability>().0.clone();
    let startup = spawn_backend(&handle, &data_root, &runtime_instance_id, &approval_token)
        .and_then(|command| {
            ProcessTree::spawn(command)
                .map_err(|error| format!("cannot start owned backend process tree: {error}"))
        });
    match startup {
        Ok(child) => {
            *children.lock().unwrap() = Some(child);
            thread::spawn(move || {
                supervise_backend(
                    handle,
                    generation,
                    children,
                    data_root,
                    runtime_instance_id,
                    expected_runtime_type,
                    restarts,
                )
            });
        }
        Err(error) => {
            eprintln!("[OfferU] backend startup failed: {error}");
            set_desktop_backend_status(
                &handle,
                DesktopBackendStatus {
                    state: "failed",
                    reason: Some("spawn_failed"),
                    ..Default::default()
                },
            );
            handle.emit("offeru-ready", false).ok();
        }
    }
}

fn schedule_restart(handle: AppHandle, generation: u64, restarts: u32) {
    set_desktop_backend_status(
        &handle,
        DesktopBackendStatus {
            state: "starting",
            reason: Some("restarting"),
            ..Default::default()
        },
    );
    thread::sleep(restart_delay(restarts));
    if supervision_current(&handle, generation) {
        launch_backend(handle, Uuid::new_v4().to_string(), restarts);
    }
}

fn supervise_backend(
    handle: AppHandle,
    generation: u64,
    children: Arc<Mutex<Option<ProcessTree>>>,
    data_root: PathBuf,
    runtime_instance_id: String,
    expected_runtime_type: String,
    restarts: u32,
) {
    let startup = wait_for_backend(
        &children,
        &data_root,
        &runtime_instance_id,
        &expected_runtime_type,
        45,
    );
    if !supervision_current(&handle, generation) {
        return;
    }
    let process = startup.process.as_ref();
    let exit_code = match process.map(|process| process.state) {
        Some(ProcessState::Exited(code)) => code,
        _ => None,
    };
    let error_kind = process.and_then(|process| match process.state {
        ProcessState::WaitError(kind) => Some(format!("{kind:?}")),
        _ => process.job_query_error_kind.map(|kind| format!("{kind:?}")),
    });
    let owned_job_state = match process {
        None => "unavailable",
        Some(process) if process.job_query_error_kind.is_some() => "query_error",
        Some(process) => match process.job_live_process_ids.as_deref() {
            None => "unavailable",
            Some(process_ids) if process_ids.iter().any(|pid| *pid != process.pid) => {
                "payload_alive"
            }
            Some(process_ids) if process_ids.contains(&process.pid) => "root_alive",
            Some(_) => "empty",
        },
    };
    println!(
        "[OfferU] backend_startup={}",
        serde_json::json!({
            "pid": process.map(|process| process.pid),
            "status": startup.state,
            "root_status": process.map(|process| process.state.name()),
            "exit_code": exit_code,
            "error_kind": error_kind,
            "elapsed_ms": startup.elapsed_ms,
            "stderr_bytes": process.map(|process| process.stderr.bytes),
            "stderr_markers": process.map(|process| &process.stderr.markers),
            "restarts": restarts,
            "owned_job": {
                "status": owned_job_state,
                "active_process_count_snapshot": process.and_then(|process| process.job_active_process_count_snapshot),
            },
        })
    );
    if !startup.ready {
        let markers: Vec<&'static str> = process
            .map(|process| process.stderr.markers.clone())
            .unwrap_or_default();
        let pid = process.map(|process| process.pid);
        terminate_owned_backend(&children);
        if should_auto_restart(&markers, restarts) {
            schedule_restart(handle, generation, restarts + 1);
            return;
        }
        let reason = if markers.contains(&PORT_IN_USE_MARKER) {
            "port_in_use"
        } else {
            startup.state
        };
        set_desktop_backend_status(
            &handle,
            DesktopBackendStatus {
                state: "failed",
                reason: Some(reason),
                pid,
                exit_code,
            },
        );
        handle.emit("offeru-ready", false).ok();
        return;
    }
    set_desktop_backend_status(
        &handle,
        DesktopBackendStatus {
            state: "ready",
            reason: None,
            pid: process.map(|process| process.pid),
            exit_code: None,
        },
    );
    handle.emit("offeru-ready", true).ok();

    // Watchdog: a backend that dies after it was ready (crash, OOM) is started again with backoff.
    let ready_at = std::time::Instant::now();
    loop {
        thread::sleep(WATCHDOG_POLL);
        if !supervision_current(&handle, generation) {
            return;
        }
        let Some(snapshot) = owned_backend_snapshot(&children) else {
            return;
        };
        if snapshot.state == ProcessState::Running {
            continue;
        }
        let exit_code = match snapshot.state {
            ProcessState::Exited(code) => code,
            _ => None,
        };
        println!(
            "[OfferU] backend_exited={}",
            serde_json::json!({
                "pid": snapshot.pid,
                "exit_code": exit_code,
                "stderr_markers": &snapshot.stderr.markers,
                "uptime_ms": ready_at.elapsed().as_millis(),
            })
        );
        terminate_owned_backend(&children);
        let so_far = if ready_at.elapsed() >= WATCHDOG_HEALTHY_RESET {
            0
        } else {
            restarts
        };
        if so_far < WATCHDOG_MAX_RESTARTS {
            schedule_restart(handle, generation, so_far + 1);
        } else {
            set_desktop_backend_status(
                &handle,
                DesktopBackendStatus {
                    state: "failed",
                    reason: Some("crashed"),
                    pid: Some(snapshot.pid),
                    exit_code,
                },
            );
            handle.emit("offeru-ready", false).ok();
        }
        return;
    }
}

fn exited_job_state(process: &ProcessSnapshot) -> &'static str {
    let Some(process_ids) = process.job_live_process_ids.as_ref() else {
        return "process_exited_job_state_unknown";
    };
    if process_ids.iter().any(|pid| *pid != process.pid) {
        "process_exited_job_payload_alive"
    } else if process_ids.contains(&process.pid) {
        "process_exited_job_root_only"
    } else {
        "process_exited_job_empty"
    }
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let parsed = tauri::Url::parse(&url).map_err(|_| "外部链接无效".to_string())?;
    match parsed.scheme() {
        "http" | "https" | "mailto" | "tel" => {}
        _ => return Err("不支持此外部链接协议".to_string()),
    }

    let target = parsed.as_str();

    #[cfg(windows)]
    {
        let mut command = Command::new("rundll32.exe");
        command.arg("url.dll,FileProtocolHandler").arg(target);
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
        return command
            .spawn()
            .map(|_| ())
            .map_err(|_| "无法使用系统默认应用打开链接".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        return Command::new("/usr/bin/open")
            .arg(target)
            .spawn()
            .map(|_| ())
            .map_err(|_| "无法使用系统默认应用打开链接".to_string());
    }

    #[cfg(target_os = "linux")]
    {
        return Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map(|_| ())
            .map_err(|_| "无法使用系统默认应用打开链接".to_string());
    }

    #[allow(unreachable_code)]
    Err("当前平台暂不支持打开外部链接".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(Children::default())
        .manage(DesktopRuntimeIdentityState::default())
        .manage(DesktopBackendStatusState::default())
        .manage(BackendLaunchState::default())
        .manage(BackendSupervisor::default())
        .manage(UiApprovalCapability(Uuid::new_v4().to_string()))
        .invoke_handler(tauri::generate_handler![
            decide_agent_action,
            launch_agent,
            get_desktop_runtime_identity,
            get_desktop_backend_status,
            restart_desktop_backend,
            open_external_url
        ])
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            let data_root = match resolve_data_root(app.handle()) {
                Ok(path) => path,
                Err(error) => {
                    eprintln!("[OfferU] backend startup failed: {error}");
                    set_desktop_backend_status(app.handle(), DesktopBackendStatus { state: "failed", reason: Some("data_root_failed"), ..Default::default() });
                    app.emit("offeru-ready", false).ok();
                    return Ok(());
                }
            };
            let runtime_instance_id = Uuid::new_v4().to_string();
            let expected_runtime_type = runtime_mode().to_string();
            let identity = DesktopRuntimeIdentity {
                runtime_instance_id: runtime_instance_id.clone(),
                version: env!("CARGO_PKG_VERSION").to_string(),
                commit: build_commit().map(str::to_string),
                build_timestamp: build_timestamp().map(str::to_string),
                dirty: build_dirty(),
                source_fingerprint: build_source_fingerprint().map(str::to_string),
                data_root: data_root.to_string_lossy().into_owned(),
                runtime_type: expected_runtime_type.clone(),
            };
            *app.state::<DesktopRuntimeIdentityState>().0.lock().unwrap() = Some(identity);

            *app.state::<BackendLaunchState>().0.lock().unwrap() = Some(BackendLaunch {
                data_root,
                expected_runtime_type,
            });
            let handle = app.handle().clone();
            launch_backend(handle, runtime_instance_id, 0);

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                // The watchdog must not bring the backend back while the app is closing.
                if let Some(supervisor) = window.app_handle().try_state::<BackendSupervisor>() {
                    supervisor.shutting_down.store(true, Ordering::SeqCst);
                }
                if let Some(state) = window.app_handle().try_state::<Children>() {
                    let child = state.0.lock().ok().and_then(|mut children| children.take());
                    drop(child);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
