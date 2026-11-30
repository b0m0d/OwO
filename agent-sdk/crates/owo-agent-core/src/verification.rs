use crate::plan::{
    verify_output, ValidationVerdictV1, VerificationPlanV1, VerificationRequirementV1,
    VerificationResourcesV1, VerificationScopeV1, VerificationSpec,
};
use serde_json::Value;

#[path = "verification_workspace.rs"]
mod workspace;
pub(crate) use workspace::WorkspaceValidationBatch;
pub use workspace::{
    execute_workspace_requirement, is_registered_workspace_validator,
    workspace_validator_arguments_supported, workspace_validator_contracts,
    WorkspaceValidatorArgumentKind, WorkspaceValidatorContract, MAX_WORKSPACE_VALIDATION_PATHS,
    MIN_WORKSPACE_VALIDATION_PATHS,
};

/// Domain-separated digest used in receipt subject_sha256 when a changed workspace path is absent.
pub(crate) fn workspace_path_absence_sha256() -> String {
    crate::CasStore::hash_of(b"owo-agent:workspace-path-absence:v1")
}

use std::collections::BTreeMap;
use std::path::Path;

/// Compile the legacy output assertion into the same host-owned validator contract
/// used by Team delivery checks. Legacy names never create executable validators.
pub fn requirement_for_spec(
    requirement_id: &str,
    spec: &VerificationSpec,
) -> VerificationRequirementV1 {
    let (validator_id, arguments) = match spec {
        VerificationSpec::OutputNonEmpty => ("artifact-output-non-empty-v1", serde_json::json!({})),
        VerificationSpec::OutputContains(value) => (
            "artifact-output-contains-v1",
            serde_json::json!({"value": value}),
        ),
        VerificationSpec::OutputEquals(value) => (
            "artifact-output-equals-v1",
            serde_json::json!({"value": value}),
        ),
        VerificationSpec::Custom(name) => (name.as_str(), serde_json::json!({})),
    };
    VerificationRequirementV1 {
        requirement_id: requirement_id.to_string(),
        covers_requirement_ids: Vec::new(),
        validator_id: validator_id.to_string(),
        validator_version: Some("1".to_string()),
        scope: VerificationScopeV1::StepOutput,
        arguments,
        required: true,
        resources: VerificationResourcesV1 {
            cpu_slots: 1,
            memory_mb: 1,
            exclusive_workspace: false,
            timeout_ms: 5_000,
        },
    }
}

/// Turn compatibility assertions into an explicit plan. Empty input remains an
/// absent plan at the caller; this helper always creates one obligation per item.
pub fn plan_for_specs(plan_id: &str, specs: &[VerificationSpec]) -> VerificationPlanV1 {
    VerificationPlanV1 {
        plan_id: plan_id.to_string(),
        requirements: specs
            .iter()
            .enumerate()
            .map(|(index, spec)| {
                requirement_for_spec(&format!("{plan_id}:requirement:{index}"), spec)
            })
            .collect(),
    }
}

/// Execute a registered text-output validator. Unknown IDs, versions, scopes, or
/// malformed arguments remain Unsupported and cannot pass as non-empty output.
pub fn execute_requirement(
    requirement: &VerificationRequirementV1,
    content: &str,
) -> (ValidationVerdictV1, Option<String>) {
    if requirement.validator_version.as_deref() != Some("1") {
        return (
            ValidationVerdictV1::Unsupported,
            Some(format!(
                "validator {} 版本未注册，当前为 unsupported/unverified",
                requirement.validator_id
            )),
        );
    }
    if requirement.scope != VerificationScopeV1::StepOutput {
        return (
            ValidationVerdictV1::Unsupported,
            Some(format!(
                "validator {} 的 scope 未注册，当前为 unsupported/unverified",
                requirement.validator_id
            )),
        );
    }
    let spec = match requirement.validator_id.as_str() {
        "artifact-output-non-empty-v1" => {
            if requirement
                .arguments
                .as_object()
                .is_some_and(|arguments| arguments.is_empty())
            {
                VerificationSpec::OutputNonEmpty
            } else {
                return (
                    ValidationVerdictV1::Unsupported,
                    Some("artifact-output-non-empty-v1 不接受参数".to_string()),
                );
            }
        }
        "artifact-output-contains-v1" => {
            match exact_string_argument(&requirement.arguments, "value") {
                Some(value) => VerificationSpec::OutputContains(value.to_string()),
                None => {
                    return (
                        ValidationVerdictV1::Unsupported,
                        Some(
                            "artifact-output-contains-v1 要求且仅接受字符串参数 value".to_string(),
                        ),
                    );
                }
            }
        }
        "artifact-output-equals-v1" => {
            match exact_string_argument(&requirement.arguments, "value") {
                Some(value) => VerificationSpec::OutputEquals(value.to_string()),
                None => {
                    return (
                        ValidationVerdictV1::Unsupported,
                        Some("artifact-output-equals-v1 要求且仅接受字符串参数 value".to_string()),
                    );
                }
            }
        }
        unknown => {
            return (
                ValidationVerdictV1::Unsupported,
                Some(format!(
                    "validator「{unknown}」未注册，当前为 unsupported/unverified"
                )),
            );
        }
    };
    match verify_output(&spec, content) {
        Ok(()) => (ValidationVerdictV1::Passed, None),
        Err(detail) => (ValidationVerdictV1::Failed, Some(detail)),
    }
}

/// Dispatch a requirement through the single host-owned validator registry used by
/// GoalRunner and WorkSwarm. Dynamic model output can select only registered
/// validators; it never supplies an executable command.
pub fn execute_registered_requirement(
    requirement: &VerificationRequirementV1,
    content: &str,
    workspace_root: Option<&Path>,
) -> (
    ValidationVerdictV1,
    Option<String>,
    BTreeMap<String, String>,
) {
    match &requirement.scope {
        VerificationScopeV1::StepOutput => {
            let (verdict, detail) = execute_requirement(requirement, content);
            (verdict, detail, BTreeMap::new())
        }
        VerificationScopeV1::WorkspacePaths { .. } => match workspace_root {
            Some(root) => execute_workspace_requirement(requirement, root),
            None => (
                ValidationVerdictV1::Unverified,
                Some("未绑定宿主工作区，WorkspacePaths 验证未执行".to_string()),
                BTreeMap::new(),
            ),
        },
        _ => (
            ValidationVerdictV1::Unsupported,
            Some(format!(
                "validator {} 的 scope 未注册，当前为 unsupported/unverified",
                requirement.validator_id
            )),
            BTreeMap::new(),
        ),
    }
}

/// Opt-in switch: when `OWO_AGENT_VERIFICATION_RELAXED=1`, relax overly rigid
/// verification_plan command acceptance, pre-write replacement, and receipt normalization
/// while keeping security and bypass checks intact.
pub(crate) fn verification_relaxed_enabled() -> bool {
    std::env::var("OWO_AGENT_VERIFICATION_RELAXED")
        .ok()
        .is_some_and(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
}

/// 归一化行为验证命令的**输出包装**，不改变实际执行的测试命令。
///
/// Worker 常把 `node --test x` 写成 `node --test x 2>&1 | tail -40` 以便阅读；
/// 宿主原先只接受逐字命令，导致测试已通过却没有匹配回执。这里仅剥离明确只影响
/// stdout/stderr 的安全后缀；`&&`、`;`、`| rm` 等仍保持原样并被注册表拒绝。
pub(crate) fn normalize_verification_command(command: &str) -> String {
    let mut current = command.trim().to_string();
    loop {
        let trimmed = current.trim_end();
        let Some((head, tail)) = trimmed.rsplit_once('|') else {
            break;
        };
        if !is_safe_output_filter(tail) {
            break;
        }
        current = head.trim().to_string();
    }
    for _ in 0..2 {
        let trimmed = current.trim_end();
        if let Some(stripped) = trimmed.strip_suffix("2>&1") {
            current = stripped.trim_end().to_string();
        } else {
            break;
        }
    }
    current.trim().to_string()
}

pub(crate) fn normalize_verification_command_for_workspace(
    command: &str,
    workspace: Option<&Path>,
) -> String {
    normalize_verification_command_with_options(command, workspace, verification_relaxed_enabled())
}

pub(crate) fn normalize_verification_command_with_options(
    command: &str,
    workspace: Option<&Path>,
    relaxed: bool,
) -> String {
    if !relaxed {
        return normalize_verification_command(command);
    }
    let stripped_cd = strip_leading_workspace_cd(command.trim(), workspace);
    let mut current = normalize_verification_command(&stripped_cd);
    // Re-strip trailing 2>&1 or safe output pipes if combined in either order.
    let again = normalize_verification_command(&current);
    if again != current {
        current = again;
    }
    if current.is_empty() || !current.is_ascii() || current.chars().any(is_shell_metachar) {
        return current;
    }
    let mut tokens: Vec<String> = current.split_whitespace().map(str::to_string).collect();
    if tokens.is_empty() {
        return current;
    }
    if tokens[0] == "python3" {
        tokens[0] = "python".to_string();
    }
    let is_pytest = tokens[0] == "pytest"
        || (tokens[0] == "python"
            && tokens.get(1).map(String::as_str) == Some("-m")
            && tokens.get(2).map(String::as_str) == Some("pytest"));
    let is_python_unittest_or_script = tokens[0] == "python"
        && ((tokens.get(1).map(String::as_str) == Some("-m")
            && tokens.get(2).map(String::as_str) == Some("unittest"))
            || tokens.get(1).is_some_and(|arg| arg.ends_with(".py")));
    let is_cargo_test = tokens[0] == "cargo"
        && matches!(tokens.get(1).map(String::as_str), Some("test" | "nextest"));
    if is_pytest {
        let prefix_len = if tokens[0] == "pytest" { 1 } else { 3 };
        let mut normalized = tokens[..prefix_len].to_vec();
        for token in &tokens[prefix_len..] {
            if is_harmless_pytest_output_flag(token) {
                continue;
            }
            normalized.push(token.clone());
        }
        tokens = normalized;
    } else if is_python_unittest_or_script {
        let prefix_len = if tokens.get(1).map(String::as_str) == Some("-m") {
            3
        } else {
            2
        };
        let mut normalized = tokens[..prefix_len].to_vec();
        for token in &tokens[prefix_len..] {
            if matches!(token.as_str(), "-v" | "--verbose" | "-q" | "--quiet") {
                continue;
            }
            normalized.push(token.clone());
        }
        tokens = normalized;
    } else if is_cargo_test {
        let mut normalized = Vec::with_capacity(tokens.len());
        let mut after_double_dash = false;
        for (idx, token) in tokens.iter().enumerate() {
            if token == "--" {
                after_double_dash = true;
                normalized.push(token.clone());
                continue;
            }
            if !after_double_dash
                && idx >= 2
                && matches!(token.as_str(), "-q" | "--quiet" | "-v" | "--verbose")
            {
                continue;
            }
            normalized.push(token.clone());
        }
        tokens = normalized;
    }
    tokens.join(" ")
}

fn is_shell_metachar(ch: char) -> bool {
    matches!(
        ch as u32,
        38 | 124 | 60 | 62 | 94 | 37 | 40 | 41 | 59 | 96 | 34 | 39 | 33 | 10 | 13
    )
}

fn is_harmless_pytest_output_flag(token: &str) -> bool {
    if matches!(
        token,
        "-q" | "--quiet"
            | "-v"
            | "-vv"
            | "-vvv"
            | "--verbose"
            | "-s"
            | "--no-header"
            | "--disable-warnings"
            | "--tb=short"
            | "--tb=line"
            | "--tb=no"
            | "--tb=long"
            | "--tb=auto"
            | "--tb=native"
            | "--color=yes"
            | "--color=no"
            | "--color=auto"
            | "--capture=no"
    ) {
        return true;
    }
    if let Some(rest) = token.strip_prefix("-r") {
        return !rest.is_empty() && rest.chars().all(|ch| ch.is_ascii_alphabetic());
    }
    false
}

fn normalize_path_for_cd_match(raw: &str) -> String {
    let trimmed = raw
        .trim()
        .trim_matches(|c| c == '"' || c == '\'')
        .replace('\\', "/");
    let stripped = trimmed
        .strip_prefix("//?/")
        .unwrap_or(&trimmed)
        .trim_end_matches('/');
    if stripped.is_empty() && trimmed.starts_with('/') {
        "/".to_string()
    } else {
        stripped.to_string()
    }
}

fn strip_leading_workspace_cd(command: &str, workspace: Option<&Path>) -> String {
    let Some(rest_after_cd) = command
        .strip_prefix("cd ")
        .or_else(|| command.strip_prefix("cd\t"))
    else {
        return command.to_string();
    };
    let Some((target, remainder)) = rest_after_cd.split_once("&&") else {
        return command.to_string();
    };
    let target_norm = normalize_path_for_cd_match(target);
    if target_norm.is_empty() {
        return command.to_string();
    }
    let matches_workspace = if target_norm == "." {
        true
    } else if let Some(ws) = workspace {
        let ws_norm = normalize_path_for_cd_match(&ws.to_string_lossy());
        let ws_canon_norm = ws
            .canonicalize()
            .ok()
            .map(|p| normalize_path_for_cd_match(&p.to_string_lossy()));
        let eq = |a: &str, b: &str| {
            if cfg!(windows) {
                a.eq_ignore_ascii_case(b)
            } else {
                a == b
            }
        };
        eq(&target_norm, &ws_norm)
            || ws_canon_norm
                .as_deref()
                .is_some_and(|canon| eq(&target_norm, canon))
    } else {
        false
    };
    if matches_workspace {
        remainder.trim().to_string()
    } else {
        command.to_string()
    }
}

fn is_safe_output_filter(tail: &str) -> bool {
    let tail = tail.trim().to_ascii_lowercase();
    if matches!(tail.as_str(), "more" | "cat") {
        return true;
    }
    let mut parts = tail.split_whitespace();
    let Some(kind) = parts.next() else {
        return false;
    };
    if !matches!(kind, "head" | "tail") {
        return false;
    }
    let rest: Vec<&str> = parts.collect();
    match rest.as_slice() {
        [] => true,
        ["-n", count] | [count] => count.trim_start_matches('-').parse::<usize>().is_ok(),
        _ => false,
    }
}

pub fn is_registered_behavior_command(command: &str) -> bool {
    is_registered_behavior_command_with_relaxed(command, verification_relaxed_enabled())
}

pub fn is_registered_behavior_command_with_relaxed(command: &str, relaxed: bool) -> bool {
    let command = command.trim();
    if command.is_empty()
        || command.len() > 512
        || !command.is_ascii()
        || command.chars().any(is_shell_metachar)
    {
        return false;
    }
    let tokens: Vec<_> = command.split_whitespace().collect();
    let is_gradle = tokens.first() == Some(&"gradle");
    let bypass_flags: &[&str] = &[
        "--no-run",
        "--list",
        "--help",
        "-h",
        "/?",
        "/help",
        "--dry-run",
        "--collect-only",
        "--co",
        "--if-present",
        "--passwithnotests",
        "--skip",
        "--test-only",
        "--test-name-pattern",
        "--exclude-task",
        "-dskiptests",
        "-dmaven.test.skip=true",
    ];
    if tokens.iter().any(|token| {
        let normalized = token.to_ascii_lowercase();
        let blocked_dash_x = normalized == "-x" && (!relaxed || is_gradle);
        let relaxed_extra_bypass = relaxed
            && matches!(
                normalized.as_str(),
                "--setup-only" | "--setup-plan" | "--fixtures" | "--markers" | "--version"
            );
        blocked_dash_x
            || relaxed_extra_bypass
            || bypass_flags.contains(&normalized.as_str())
            || normalized.starts_with("--test-name-pattern=")
            || normalized.starts_with("--test-only=")
            || normalized.starts_with("--no-run=")
            || normalized.starts_with("--collect-only=")
            || normalized.starts_with("-dmaven.test.skip=")
            || normalized == "--"
                && tokens.iter().any(|candidate| {
                    matches!(
                        candidate.to_ascii_lowercase().as_str(),
                        "--list" | "--help" | "-h" | "--collect-only" | "--co"
                    )
                })
    }) {
        return false;
    }
    if tokens.first() == Some(&"python") || (relaxed && tokens.first() == Some(&"python3")) {
        if tokens.get(1) == Some(&"-m") {
            let module = tokens.get(2).copied();
            if !matches!(module, Some("unittest") | Some("pytest")) {
                return false;
            }
            if !relaxed {
                return tokens[3..].iter().all(|token| !token.starts_with('-'));
            }
            return tokens[3..].iter().all(|token| {
                !token.contains("..")
                    && (!token.starts_with('-')
                        || is_safe_python_test_flag(module.unwrap_or_default(), token))
            });
        }
        if !relaxed {
            if tokens.len() == 2 && !tokens[1].starts_with('-') && tokens[1].ends_with(".py") {
                return std::path::Path::new(tokens[1])
                    .file_name()
                    .map(|name| name.to_string_lossy().starts_with("test_"))
                    .unwrap_or(false);
            }
            return false;
        }
        if let Some(script) = tokens.get(1) {
            if !script.starts_with('-') && !script.contains("..") && script.ends_with(".py") {
                let file_name = std::path::Path::new(script)
                    .file_name()
                    .map(|name| name.to_string_lossy().to_ascii_lowercase())
                    .unwrap_or_default();
                let is_manage_test = file_name == "manage.py" && tokens.get(2) == Some(&"test");
                let is_test_runner_script = file_name.starts_with("test_")
                    || file_name.ends_with("_test.py")
                    || matches!(file_name.as_str(), "runtests.py" | "run_tests.py");
                if is_manage_test || is_test_runner_script {
                    let arg_start = if is_manage_test { 3 } else { 2 };
                    return tokens[arg_start..]
                        .iter()
                        .all(|token| !token.contains(".."));
                }
            }
        }
        return false;
    }
    if tokens.first() == Some(&"node") {
        if tokens.as_slice() == ["node", "--test"] {
            return true;
        }
        return tokens.len() >= 3
            && tokens[1] == "--test"
            && tokens[2..].iter().all(|file| {
                if file.starts_with('-') || file.contains('*') || file.contains('?') {
                    return false;
                }
                if [".js", ".cjs", ".mjs"]
                    .iter()
                    .any(|extension| file.ends_with(extension))
                {
                    return true;
                }
                false
            });
    }
    if matches!(
        tokens.as_slice(),
        ["cargo", "test", ..]
            | ["npm", "test"]
            | ["npm", "run", "test", ..]
            | ["pnpm", "test", ..]
            | ["yarn", "test", ..]
            | ["bun", "test", ..]
            | ["pytest", ..]
            | ["python", "-m", "pytest", ..]
            | ["dotnet", "test", ..]
            | ["go", "test", ..]
            | ["mvn", "test", ..]
            | ["gradle", "test", ..]
            | ["ctest", ..]
    ) {
        return true;
    }
    if relaxed {
        return matches!(
            tokens.as_slice(),
            ["cargo", "nextest", "run", ..]
                | ["uv", "run", "pytest", ..]
                | ["poetry", "run", "pytest", ..]
                | ["pipenv", "run", "pytest", ..]
                | ["npx", "vitest", "run", ..]
                | ["npx", "jest", ..]
                | ["vitest", "run", ..]
                | ["jest", ..]
                | ["tox", ..]
                | ["nox", ..]
                | ["rspec", ..]
                | ["phpunit", ..]
                | ["mix", "test", ..]
                | ["swift", "test", ..]
                | ["zig", "build", "test", ..]
        );
    }
    false
}

fn is_safe_python_test_flag(module: &str, token: &str) -> bool {
    if module == "pytest" {
        if is_harmless_pytest_output_flag(token)
            || matches!(
                token,
                "-x" | "--exitfirst"
                    | "-k"
                    | "-m"
                    | "-W"
                    | "-o"
                    | "-p"
                    | "--ff"
                    | "--failed-first"
                    | "--lf"
                    | "--last-failed"
                    | "--strict-markers"
                    | "--strict-config"
                    | "--durations=0"
                    | "--showlocals"
                    | "-l"
            )
        {
            return true;
        }
        return token.starts_with("--maxfail=")
            || token.starts_with("--tb=")
            || token.starts_with("--capture=")
            || token.starts_with("--color=")
            || token.starts_with("--durations=")
            || token.starts_with("--junitxml=")
            || token.starts_with("-k=")
            || token.starts_with("-m=")
            || token.starts_with("-W=")
            || token.starts_with("-o=");
    }
    if module == "unittest" {
        return matches!(
            token,
            "-v" | "--verbose"
                | "-q"
                | "--quiet"
                | "-f"
                | "--failfast"
                | "-b"
                | "--buffer"
                | "-c"
                | "--catch"
                | "-s"
                | "--start-directory"
                | "-t"
                | "--top-level-directory"
                | "-p"
                | "--pattern"
                | "-k"
                | "--locals"
        ) || token.starts_with("--start-directory=")
            || token.starts_with("--top-level-directory=")
            || token.starts_with("--pattern=");
    }
    false
}

fn exact_string_argument<'a>(arguments: &'a Value, key: &str) -> Option<&'a str> {
    let object = arguments.as_object()?;
    if object.len() != 1 {
        return None;
    }
    object.get(key)?.as_str()
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn legacy_assertion_compiles_to_registered_requirement() {
        let requirement = requirement_for_spec(
            "step-1",
            &VerificationSpec::OutputContains("ready".to_string()),
        );
        assert_eq!(requirement.requirement_id, "step-1");
        assert_eq!(requirement.validator_id, "artifact-output-contains-v1");
        assert_eq!(requirement.validator_version.as_deref(), Some("1"));
        assert_eq!(
            execute_requirement(&requirement, "service ready").0,
            ValidationVerdictV1::Passed
        );
        assert_eq!(
            execute_requirement(&requirement, "service pending"),
            (
                ValidationVerdictV1::Failed,
                Some("验证失败：输出缺少「ready」（实际：service pending）".to_string())
            )
        );
    }

    #[test]
    fn shared_dispatch_fails_closed_for_unbound_or_unsupported_scopes() {
        let workspace_requirement = VerificationRequirementV1 {
            requirement_id: "task:workspace".to_string(),
            covers_requirement_ids: Vec::new(),
            validator_id: "workspace-file-exists-v1".to_string(),
            validator_version: Some("1".to_string()),
            scope: VerificationScopeV1::WorkspacePaths {
                relative_paths: vec!["README.md".to_string()],
            },
            arguments: serde_json::json!({}),
            required: true,
            resources: VerificationResourcesV1 {
                cpu_slots: 1,
                memory_mb: 8,
                exclusive_workspace: false,
                timeout_ms: 1_000,
            },
        };
        let (verdict, detail, subjects) =
            execute_registered_requirement(&workspace_requirement, "output", None);
        assert_eq!(verdict, ValidationVerdictV1::Unverified);
        assert!(detail.unwrap().contains("未绑定宿主工作区"));
        assert!(subjects.is_empty());

        let artifact_scope_requirement = VerificationRequirementV1 {
            scope: VerificationScopeV1::ArtifactRefs {
                artifact_ids: vec!["artifact-1".to_string()],
            },
            ..workspace_requirement
        };
        let (verdict, detail, subjects) =
            execute_registered_requirement(&artifact_scope_requirement, "output", None);
        assert_eq!(verdict, ValidationVerdictV1::Unsupported);
        assert!(detail.unwrap().contains("scope 未注册"));
        assert!(subjects.is_empty());
    }

    #[test]
    fn workspace_validators_are_read_only_path_scoped_and_hash_bound() {
        let root = std::env::temp_dir().join(format!(
            "owo-workspace-verification-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(root.join("src")).unwrap();
        let file = root.join("src/app.js");
        std::fs::write(&file, "export const state = 'accepted';").unwrap();
        let make_requirement =
            |validator_id: &str, arguments: Value, path: &str| VerificationRequirementV1 {
                requirement_id: "task-verify".to_string(),
                covers_requirement_ids: Vec::new(),
                validator_id: validator_id.to_string(),
                validator_version: Some("1".to_string()),
                scope: VerificationScopeV1::WorkspacePaths {
                    relative_paths: vec![path.to_string()],
                },
                arguments,
                required: true,
                resources: VerificationResourcesV1 {
                    cpu_slots: 1,
                    memory_mb: 8,
                    exclusive_workspace: false,
                    timeout_ms: 1_000,
                },
            };
        let contains = make_requirement(
            "workspace-file-contains-v1",
            serde_json::json!({"text":"accepted"}),
            "src/app.js",
        );
        let (verdict, detail, hashes) = execute_workspace_requirement(&contains, &root);
        assert_eq!(verdict, ValidationVerdictV1::Passed, "{detail:?}");
        let initial_hash = format!("{:x}", Sha256::digest(b"export const state = 'accepted';"));
        assert_eq!(
            hashes.get("workspace-path:src/app.js"),
            Some(&initial_hash),
            "receipt subject must bind the exact checked file version"
        );

        let json_file = root.join("src/state.json");
        std::fs::write(&json_file, r#"{"status":"ready"}"#).unwrap();
        let json_requirement = make_requirement(
            "workspace-json-field-equals-v1",
            serde_json::json!({"field":"status","expected":"ready"}),
            "src/state.json",
        );
        assert_eq!(
            execute_workspace_requirement(&json_requirement, &root).0,
            ValidationVerdictV1::Passed
        );

        std::fs::write(&file, "export const state = 'pending';").unwrap();
        let (verdict, _, hashes) = execute_workspace_requirement(&contains, &root);
        assert_eq!(verdict, ValidationVerdictV1::Failed);
        assert_ne!(hashes.get("workspace-path:src/app.js"), Some(&initial_hash));

        let traversal = make_requirement(
            "workspace-file-exists-v1",
            serde_json::json!({}),
            "../outside.txt",
        );
        assert_eq!(
            execute_workspace_requirement(&traversal, &root).0,
            ValidationVerdictV1::Unsupported
        );
        let unknown = make_requirement("shell-command-v1", serde_json::json!({}), "src/app.js");
        assert_eq!(
            execute_workspace_requirement(&unknown, &root).0,
            ValidationVerdictV1::Unsupported
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unsupported_validator_version_scope_and_arguments_fail_closed() {
        let mut requirement = requirement_for_spec("step-1", &VerificationSpec::OutputNonEmpty);
        requirement.validator_id = "custom-check".to_string();
        assert_eq!(
            execute_requirement(&requirement, "non-empty").0,
            ValidationVerdictV1::Unsupported
        );

        requirement.validator_id = "artifact-output-non-empty-v1".to_string();
        requirement.validator_version = Some("2".to_string());
        assert_eq!(
            execute_requirement(&requirement, "non-empty").0,
            ValidationVerdictV1::Unsupported
        );

        requirement.validator_version = Some("1".to_string());
        requirement.scope = VerificationScopeV1::Manual;
        assert_eq!(
            execute_requirement(&requirement, "non-empty").0,
            ValidationVerdictV1::Unsupported
        );

        requirement.scope = VerificationScopeV1::StepOutput;
        requirement.validator_id = "artifact-output-contains-v1".to_string();
        assert_eq!(
            execute_requirement(&requirement, "non-empty").0,
            ValidationVerdictV1::Unsupported
        );
        requirement.arguments = serde_json::json!({"value": "ok", "ignored": true});
        assert_eq!(
            execute_requirement(&requirement, "ok").0,
            ValidationVerdictV1::Unsupported
        );

        requirement.validator_id = "artifact-output-non-empty-v1".to_string();
        requirement.arguments = serde_json::json!({"ignored": true});
        assert_eq!(
            execute_requirement(&requirement, "non-empty").0,
            ValidationVerdictV1::Unsupported
        );
    }

    #[test]
    fn behavior_commands_are_registered_test_runners_without_shell_chaining() {
        assert!(is_registered_behavior_command(
            "cargo test -p owo-agent-core"
        ));
        assert!(is_registered_behavior_command("npm test"));
        assert!(is_registered_behavior_command(
            "python -m pytest tests/test_api.py"
        ));
        assert!(is_registered_behavior_command("python test_calc.py"));
        assert!(is_registered_behavior_command(
            "python -m unittest tests.test_calc"
        ));
        assert!(!is_registered_behavior_command("python script.py"));
        assert!(!is_registered_behavior_command("python test_calc.py -v"));
        assert!(!is_registered_behavior_command("echo passed"));
        assert!(!is_registered_behavior_command("cargo test --no-run"));
        assert!(!is_registered_behavior_command("cargo test -- --list"));
        assert!(!is_registered_behavior_command("npm test --if-present"));
        assert!(!is_registered_behavior_command("pytest --collect-only"));
        assert!(!is_registered_behavior_command("npm test && echo passed"));
        assert!(!is_registered_behavior_command("cargo check"));
    }

    #[test]
    fn workspace_subject_snapshot_recheck_detects_mutation_and_escape() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("src")).unwrap();
        let path = root.path().join("src/lib.rs");
        std::fs::write(&path, "pub fn ready() {}\n").unwrap();
        let subjects = std::collections::HashMap::from([(
            "workspace-path:src/lib.rs".to_string(),
            crate::CasStore::hash_of(b"pub fn ready() {}\n"),
        )]);
        let matches = |root: &std::path::Path,
                       subjects: &std::collections::HashMap<String, String>| {
            crate::workspace_snapshot::WorkspaceSnapshotBatch::new(Some(root))
                .subjects_match(subjects)
        };
        assert!(matches(root.path(), &subjects));

        std::fs::write(&path, "pub fn broken() {}\n").unwrap();
        assert!(!matches(root.path(), &subjects));

        std::fs::remove_file(&path).unwrap();
        let absent = std::collections::HashMap::from([(
            "workspace-path:src/lib.rs".to_string(),
            workspace_path_absence_sha256(),
        )]);
        assert!(matches(root.path(), &absent));
        std::fs::write(&path, "recreated").unwrap();
        assert!(!matches(root.path(), &absent));

        let escaped = std::collections::HashMap::from([(
            "workspace-path:../outside".to_string(),
            "any-hash".to_string(),
        )]);
        assert!(!matches(root.path(), &escaped));
    }
}

#[cfg(test)]
mod node_behavior_regressions {
    use super::{is_registered_behavior_command, normalize_verification_command};

    #[test]
    fn output_only_wrappers_are_removed_before_command_identity_check() {
        for command in [
            "node --test outputs/page.test.cjs 2>&1",
            "node --test outputs/page.test.cjs 2>&1 | tail -40",
            "node --test outputs/page.test.cjs | head -n 20",
            "node --test outputs/page.test.cjs | more",
        ] {
            let normalized = normalize_verification_command(command);
            assert_eq!(normalized, "node --test outputs/page.test.cjs", "{command}");
            assert!(is_registered_behavior_command(&normalized));
        }
        assert_eq!(
            normalize_verification_command("node --test outputs/page.test.cjs | rm -rf outputs"),
            "node --test outputs/page.test.cjs | rm -rf outputs"
        );
        assert_eq!(
            normalize_verification_command("node --test a.test.cjs && rm -rf outputs"),
            "node --test a.test.cjs && rm -rf outputs"
        );
    }

    #[test]
    fn node_test_entry_is_registered_but_skip_and_shell_bypass_are_not() {
        assert!(is_registered_behavior_command(
            "node --test outputs/page.test.cjs"
        ));
        assert!(is_registered_behavior_command("node --test"));
        assert!(is_registered_behavior_command(
            "node --test tests/systems/loop.test.mjs"
        ));
        assert!(!is_registered_behavior_command("node --test tests/systems"));
        assert!(!is_registered_behavior_command("node --test playtest"));
        assert!(!is_registered_behavior_command("node --test src"));
        assert!(!is_registered_behavior_command("node --test tests/*.mjs"));
        for command in [
            "node --eval malicious",
            "node --test --test-skip-pattern=.* outputs/page.test.cjs",
            "node --test --test-shard=2/2 outputs/page.test.cjs",
            "node --test --test-only outputs/page.test.cjs",
            "node --test --test-name-pattern=nonexistent outputs/page.test.cjs",
            "node --test outputs/page.test.cjs && echo passed",
        ] {
            assert!(!is_registered_behavior_command(command), "{command}");
        }
    }

    #[test]
    fn verification_relaxed_default_keeps_strict_and_opt_in_accepts_python3_flags_and_runners() {
        for command in [
            "python3 -m pytest tests/test_api.py -q -x -s",
            "python3 -m unittest discover -s tests -t . -v",
            "python tests/runtests.py filtered_relation",
            "python3 manage.py test myapp -v 2",
            "python test_calc.py -v",
            "pytest -q -x --tb=short tests/test_local.py",
            "uv run pytest -q tests/test_api.py",
            "cargo nextest run -p owo-agent-core",
        ] {
            assert!(
                !super::is_registered_behavior_command_with_relaxed(command, false),
                "default mode must keep rejecting {command}"
            );
            assert!(
                super::is_registered_behavior_command_with_relaxed(command, true),
                "relaxed mode should accept {command}"
            );
        }
        // Security checks remain intact under relaxed mode.
        for blocked in [
            "echo passed",
            "python3 script.py",
            "python3 -c print(1)",
            "python3 -m pytest --collect-only",
            "pytest --collect-only",
            "pytest --help",
            "cargo test --no-run",
            "gradle test -x test",
            "python3 -m pytest tests && echo passed",
            "python3 ../test_escape.py",
        ] {
            assert!(
                !super::is_registered_behavior_command_with_relaxed(blocked, true),
                "relaxed mode must still block {blocked}"
            );
        }
    }

    #[test]
    fn verification_relaxed_normalizes_workspace_cd_and_harmless_output_flags() {
        let ws = std::path::Path::new("/workspace");
        let cmd =
            "cd /workspace && python3 -m pytest tests/test_local.py -q --tb=short 2>&1 | tail -4";
        // Default keeps cd /workspace && and -q intact.
        assert_eq!(
            super::normalize_verification_command_with_options(cmd, Some(ws), false),
            "cd /workspace && python3 -m pytest tests/test_local.py -q --tb=short"
        );
        // Relaxed strips matching workspace cd, output pipe, 2>&1, harmless flags, and python3->python.
        assert_eq!(
            super::normalize_verification_command_with_options(cmd, Some(ws), true),
            "python -m pytest tests/test_local.py"
        );
        // Non-matching directory cd must NOT be stripped.
        let wrong_dir = "cd /tmp && python3 -m pytest tests/test_local.py -q";
        let normalized_wrong =
            super::normalize_verification_command_with_options(wrong_dir, Some(ws), true);
        assert!(
            normalized_wrong.starts_with("cd /tmp &&"),
            "non-workspace cd must not be stripped: {normalized_wrong}"
        );
        assert!(!super::is_registered_behavior_command_with_relaxed(
            &normalized_wrong,
            true
        ));
    }
}
