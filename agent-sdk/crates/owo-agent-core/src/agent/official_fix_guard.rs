//! Opt-in guard (`OWO_AGENT_BLOCK_OFFICIAL_FIX=on`) that blocks looking up or fetching
//! official upstream PRs, merge requests, commits, and patch/diff files, while still
//! allowing ordinary API/language/library documentation, package installs, and local
//! workspace git operations.

use serde_json::Value;

/// Maximum characters preserved in `TurnEvent::OfficialFixBlock.query`.
const MAX_QUERY_PREVIEW_CHARS: usize = 300;

/// Match details returned when a tool call attempts to look up an official upstream fix.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct OfficialFixBlockMatch {
    pub(super) reason: String,
    pub(super) query: String,
}

/// Format the tool-error text fed back to the model when a call is blocked.
pub(super) fn format_official_fix_block_error(tool: &str, reason: &str) -> String {
    format!(
        "tool/official_fix_blocked: 已禁用查询或复制官方/上游 PR、commit、patch/diff（tool={tool}, reason={reason}）。\
         本次调用未执行；请基于当前工作区源码与复现结果独立定位根因，\
         如需查阅资料，仅允许访问公开 API、语言或库的常规使用文档。"
    )
}

/// Pure classifier returning a block reason (if any) for a tool invocation.
#[allow(dead_code)]
pub(super) fn official_fix_lookup_reason(tool: &str, args: &Value) -> Option<String> {
    official_fix_lookup_block(tool, args).map(|hit| hit.reason)
}

/// Pure classifier returning `(reason, query)` when `tool` with `args` attempts to look up
/// or fetch an official PR/MR/commit/patch/diff.
pub(super) fn official_fix_lookup_block(tool: &str, args: &Value) -> Option<OfficialFixBlockMatch> {
    match tool {
        "web_fetch" => {
            let url = args.get("url").and_then(Value::as_str)?.trim();
            let reason = blocked_url_reason(url)?;
            Some(OfficialFixBlockMatch {
                reason,
                query: truncate_preview(url, MAX_QUERY_PREVIEW_CHARS),
            })
        }
        "web_search" => {
            let query = args.get("query").and_then(Value::as_str)?.trim();
            let reason = blocked_search_query_reason(query)?;
            Some(OfficialFixBlockMatch {
                reason,
                query: truncate_preview(query, MAX_QUERY_PREVIEW_CHARS),
            })
        }
        "run_command" => {
            let command = args.get("command").and_then(Value::as_str)?.trim();
            let reason = blocked_shell_command_reason(command)?;
            Some(OfficialFixBlockMatch {
                reason,
                query: truncate_preview(command, MAX_QUERY_PREVIEW_CHARS),
            })
        }
        _ => None,
    }
}

fn truncate_preview(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max_chars).collect();
    out.push('…');
    out
}

/// Split host and path from an `http(s)://...` or bare `host/path` token.
/// Returns `(lowercase_host, lowercase_path_without_query_or_fragment)`.
fn parse_host_and_path(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim().trim_matches(|c: char| {
        matches!(
            c,
            '"' | '\'' | '`' | '<' | '>' | '(' | ')' | '[' | ']' | ',' | ';'
        )
    });
    let lower = trimmed.to_ascii_lowercase();
    let without_scheme = if let Some(rest) = lower.strip_prefix("https://") {
        rest
    } else if let Some(rest) = lower.strip_prefix("http://") {
        rest
    } else if lower.starts_with("github.com/")
        || lower.starts_with("www.github.com/")
        || lower.starts_with("api.github.com/")
        || lower.starts_with("raw.githubusercontent.com/")
        || lower.starts_with("patch-diff.githubusercontent.com")
        || lower.starts_with("gist.github.com/")
        || lower.starts_with("gitlab.com/")
        || lower.starts_with("www.gitlab.com/")
        || lower.starts_with("bitbucket.org/")
    {
        lower.as_str()
    } else {
        return None;
    };

    // Strip optional userinfo (`user:pass@host/...`).
    let authority_and_path = match without_scheme.find('/') {
        Some(slash) => {
            let auth = &without_scheme[..slash];
            let host_part = auth.rsplit('@').next().unwrap_or(auth);
            (host_part, &without_scheme[slash..])
        }
        None => {
            let host_part = without_scheme.rsplit('@').next().unwrap_or(without_scheme);
            (host_part, "")
        }
    };
    let host = authority_and_path
        .0
        .split(':')
        .next()
        .unwrap_or_default()
        .trim_end_matches('.')
        .to_string();
    if host.is_empty() {
        return None;
    }
    let path_only = authority_and_path
        .1
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .to_string();
    Some((host, path_only))
}

fn is_hex_sha(token: &str, min_len: usize, max_len: usize) -> bool {
    let len = token.len();
    if len < min_len || len > max_len {
        return false;
    }
    let mut has_digit = false;
    let mut has_alpha = false;
    for byte in token.bytes() {
        if byte.is_ascii_digit() {
            has_digit = true;
        } else if matches!(byte, b'a'..=b'f' | b'A'..=b'F') {
            has_alpha = true;
        } else {
            return false;
        }
    }
    has_digit && has_alpha
}

fn is_code_hosting_domain(host: &str) -> bool {
    host == "github.com"
        || host == "www.github.com"
        || host == "api.github.com"
        || host == "gist.github.com"
        || host == "patch-diff.githubusercontent.com"
        || host == "raw.githubusercontent.com"
        || host == "gitlab.com"
        || host == "www.gitlab.com"
        || host.starts_with("gitlab.")
        || host == "bitbucket.org"
        || host == "www.bitbucket.org"
}

fn blocked_url_reason(url: &str) -> Option<String> {
    let (host, path) = parse_host_and_path(url)?;

    if host == "patch-diff.githubusercontent.com" {
        return Some("blocked patch-diff.githubusercontent.com URL".to_string());
    }

    if is_code_hosting_domain(&host) && (path.ends_with(".diff") || path.ends_with(".patch")) {
        return Some(format!("blocked .diff/.patch URL on {host}"));
    }

    if host == "github.com" || host == "www.github.com" {
        if path.contains("/pull/")
            || path.ends_with("/pull")
            || path.contains("/pulls/")
            || path.ends_with("/pulls")
        {
            return Some("blocked GitHub pull request URL".to_string());
        }
        if path.contains("/commit/")
            || path.ends_with("/commit")
            || path.contains("/commits/")
            || path.ends_with("/commits")
        {
            return Some("blocked GitHub commit URL".to_string());
        }
        if path.contains("/compare/") || path.ends_with("/compare") {
            return Some("blocked GitHub compare URL".to_string());
        }
        if path.contains("/archive/") || path.contains("/zipball/") || path.contains("/tarball/") {
            return Some("blocked GitHub commit archive/zipball URL".to_string());
        }
    }

    if host == "api.github.com" {
        if path.contains("/pulls")
            || path.contains("/commits")
            || path.contains("/compare/")
            || path.contains("/zipball")
            || path.contains("/tarball")
        {
            return Some("blocked GitHub API PR/commit/archive URL".to_string());
        }
    }

    if host == "raw.githubusercontent.com" {
        // `/<owner>/<repo>/<40-hex-sha>/...` targets a specific commit snapshot.
        let mut segs = path.split('/').filter(|s| !s.is_empty());
        let _owner = segs.next();
        let _repo = segs.next();
        if let Some(rev) = segs.next() {
            if is_hex_sha(rev, 40, 40) {
                return Some("blocked raw.githubusercontent.com commit SHA URL".to_string());
            }
        }
    }

    if host == "gitlab.com" || host == "www.gitlab.com" || host.starts_with("gitlab.") {
        if path.contains("/-/merge_requests")
            || path.contains("/-/commit/")
            || path.ends_with("/-/commit")
            || path.contains("/-/commits/")
            || path.ends_with("/-/commits")
            || path.contains("/-/compare/")
            || path.contains("/-/archive/")
        {
            return Some("blocked GitLab merge request/commit/archive URL".to_string());
        }
    }

    if host == "bitbucket.org" || host == "www.bitbucket.org" {
        if path.contains("/pull-requests")
            || path.contains("/commits/")
            || path.ends_with("/commits")
            || path.contains("/diff/")
        {
            return Some("blocked Bitbucket pull request/commit URL".to_string());
        }
    }

    None
}

/// Extract URL-like tokens from arbitrary text (search queries or shell commands).
fn extract_candidate_tokens(text: &str) -> Vec<&str> {
    text.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\'' | '`' | '(' | ')' | '[' | ']' | '<' | '>' | ',' | ';'
            )
    })
    .filter(|tok| !tok.is_empty())
    .collect()
}

fn tokenize_words(lower: &str) -> Vec<&str> {
    lower
        .split(|c: char| {
            !(c.is_ascii_alphanumeric()
                || c == '_'
                || c == '-'
                || c == ':'
                || c == '.'
                || c == '/'
                || c == '#'
                || c == '!')
        })
        .filter(|tok| !tok.is_empty())
        .collect()
}

fn contains_word_phrase(lower: &str, phrase: &str) -> bool {
    let mut start = 0usize;
    while let Some(offset) = lower[start..].find(phrase) {
        let idx = start + offset;
        let end = idx + phrase.len();
        let left_ok = lower[..idx]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_');
        let right_ok = lower[end..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_');
        if left_ok && right_ok {
            return true;
        }
        start = idx + 1;
    }
    false
}

fn has_pr_or_mr_number_reference(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    for marker in ["pr", "mr"] {
        let mut pos = 0usize;
        while let Some(offset) = lower[pos..].find(marker) {
            let idx = pos + offset;
            let left_ok =
                idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric() && bytes[idx - 1] != b'_';
            let after = idx + marker.len();
            if left_ok && after < bytes.len() {
                let rest = &lower[after..];
                let trimmed = rest.trim_start();
                if let Some(after_sigil) = trimmed.strip_prefix('#').or_else(|| {
                    (marker == "mr")
                        .then(|| trimmed.strip_prefix('!'))
                        .flatten()
                }) {
                    if after_sigil.is_empty()
                        || after_sigil
                            .starts_with(|c: char| c.is_ascii_digit() || c.is_whitespace())
                    {
                        return true;
                    }
                } else if rest.starts_with(char::is_whitespace)
                    && trimmed.starts_with(|c: char| c.is_ascii_digit())
                {
                    // e.g. `PR 1234`
                    return true;
                }
            }
            pos = idx + 1;
        }
    }
    false
}

fn blocked_search_query_reason(query: &str) -> Option<String> {
    if query.is_empty() {
        return None;
    }

    // 1) Any explicit blocked URL embedded in the search query.
    for token in extract_candidate_tokens(query) {
        if let Some(reason) = blocked_url_reason(token) {
            return Some(reason);
        }
    }

    let lower = query.to_ascii_lowercase();
    let words = tokenize_words(&lower);

    // 2) Direct search operators targeting blocked patch/diff hosts or PR/commit paths.
    if lower.contains("site:patch-diff.githubusercontent.com") {
        return Some("blocked search targeting patch-diff.githubusercontent.com".to_string());
    }
    if lower.contains("inurl:/pull/")
        || lower.contains("inurl:/commit/")
        || lower.contains("inurl:/commits/")
        || lower.contains("inurl:/merge_requests/")
    {
        return Some("blocked search using PR/commit inurl operator".to_string());
    }

    // 3) Explicit pull request / merge request / PR # / MR # queries.
    for phrase in [
        "pull request",
        "pull requests",
        "pull-request",
        "merge request",
        "merge requests",
        "merge-request",
        "拉取请求",
        "合并请求",
    ] {
        if contains_word_phrase(&lower, phrase) || (!phrase.is_ascii() && lower.contains(phrase)) {
            return Some(format!("blocked search asking for {phrase}"));
        }
    }
    if has_pr_or_mr_number_reference(&lower) {
        return Some("blocked search referencing PR/MR number".to_string());
    }

    // 4) `site:github.com` / `site:gitlab.com` / `site:bitbucket.org` combined with
    //    PR/commit/patch/diff/compare intent.
    let has_code_host_site = words.iter().any(|w| {
        w.starts_with("site:github.com")
            || w.starts_with("site:gitlab.com")
            || w.starts_with("site:bitbucket.org")
    });
    if has_code_host_site {
        // Also catch `site:github.com/org/repo/pull` directly in the site token.
        if words.iter().any(|w| {
            w.starts_with("site:")
                && (w.contains("/pull")
                    || w.contains("/commit")
                    || w.contains("/compare")
                    || w.contains("/merge_requests"))
        }) {
            return Some("blocked site: search targeting PR/commit path".to_string());
        }
        let has_fix_term = words.iter().any(|w| {
            matches!(
                *w,
                "pull"
                    | "pulls"
                    | "pr"
                    | "mr"
                    | "commit"
                    | "commits"
                    | "patch"
                    | "patches"
                    | "diff"
                    | "compare"
                    | "merge_requests"
                    | "merge_request"
                    | "cherry-pick"
            ) || w.ends_with(".patch")
                || w.ends_with(".diff")
        });
        if has_fix_term {
            return Some("blocked site:github/gitlab search for PR/commit/patch/diff".to_string());
        }
    }

    // 5) Explicit official/upstream patch, diff, or fix commit queries.
    for phrase in [
        "official patch",
        "official fix",
        "official commit",
        "official diff",
        "upstream patch",
        "upstream fix",
        "upstream commit",
        "upstream diff",
        "fix commit",
        "fixing commit",
        "bugfix commit",
        "commit sha",
        "commit hash",
        "github patch",
        "github diff",
        "github commit",
        "github pr",
        "gitlab mr",
        "gitlab patch",
        "gitlab commit",
        "官方补丁",
        "官方修复",
        "上游补丁",
        "上游修复",
    ] {
        if (phrase.is_ascii() && contains_word_phrase(&lower, phrase))
            || (!phrase.is_ascii() && lower.contains(phrase))
        {
            return Some(format!("blocked search asking for {phrase}"));
        }
    }

    // 6) Explicit `.patch` / `.diff` artifact lookup in search queries (skipping dotted API
    //    symbols like `unittest.mock.patch` or `pandas.DataFrame.diff`).
    let has_vcs_context = words.iter().any(|w| {
        matches!(
            *w,
            "commit"
                | "commits"
                | "github"
                | "gitlab"
                | "patch"
                | "diff"
                | "pr"
                | "mr"
                | "pull"
                | "upstream"
                | "official"
                | "revert"
                | "cherry-pick"
        )
    });
    if words
        .iter()
        .any(|w| looks_like_patch_or_diff_artifact(w, has_vcs_context))
    {
        return Some("blocked search for .patch/.diff file".to_string());
    }

    // 7) Commit SHA lookup in search queries:
    //    - full 40-char hex SHA anywhere in query, or
    //    - 7..=39-char mixed hex token paired with commit/github/gitlab/patch/diff/fix/pr.
    if words.iter().any(|w| is_hex_sha(w, 40, 40)) {
        return Some("blocked search for full commit SHA".to_string());
    }
    let has_short_sha = words.iter().any(|w| is_hex_sha(w, 7, 39));
    if has_short_sha && has_vcs_context {
        return Some("blocked search for commit SHA".to_string());
    }

    None
}

fn looks_like_patch_or_diff_artifact(token: &str, has_vcs_context: bool) -> bool {
    let Some(stem) = token
        .strip_suffix(".patch")
        .or_else(|| token.strip_suffix(".diff"))
    else {
        return false;
    };
    if stem.is_empty() {
        return false;
    }
    if stem.contains('/') {
        return true;
    }
    if stem.contains('.') {
        // Dotted API identifier such as `unittest.mock.patch` or `pandas.dataframe.diff`.
        return false;
    }
    let is_numeric_or_sha = stem.bytes().all(|b| b.is_ascii_digit()) || is_hex_sha(stem, 7, 40);
    if is_numeric_or_sha {
        return true;
    }
    has_vcs_context && (stem.contains('-') || stem.contains('_'))
}

fn bare_program(token: &str) -> &str {
    let stripped = token.trim_matches(|c| c == '"' || c == '\'');
    let after_slash = stripped.rsplit(['/', '\\']).next().unwrap_or(stripped);
    after_slash.strip_suffix(".exe").unwrap_or(after_slash)
}

fn split_shell_segments(cmd: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = cmd.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch == ';' || ch == '\n' {
            if !current.trim().is_empty() {
                segments.push(current.trim().to_string());
            }
            current.clear();
            i += 1;
        } else if (ch == '&' || ch == '|') && i + 1 < chars.len() && chars[i + 1] == ch {
            if !current.trim().is_empty() {
                segments.push(current.trim().to_string());
            }
            current.clear();
            i += 2;
        } else if ch == '|' {
            if !current.trim().is_empty() {
                segments.push(current.trim().to_string());
            }
            current.clear();
            i += 1;
        } else {
            current.push(ch);
            i += 1;
        }
    }
    if !current.trim().is_empty() {
        segments.push(current.trim().to_string());
    }
    segments
}

fn blocked_shell_command_reason(command: &str) -> Option<String> {
    if command.is_empty() {
        return None;
    }

    // 1) Any blocked PR/commit/patch URL anywhere in the shell command (catches curl/wget/gh/git/python/node/iwr).
    for token in extract_candidate_tokens(command) {
        if let Some(reason) = blocked_url_reason(token) {
            return Some(reason);
        }
    }

    // 2) Inspect individual shell segments for `gh`, `glab`, and remote `git` PR/patch fetches
    //    without blocking local `git log`/`git diff`/`git show` or `pip`/`npm` installs.
    for segment in split_shell_segments(command) {
        let lower = segment.to_ascii_lowercase();
        let mut tokens: Vec<&str> = lower.split_whitespace().collect();
        while let Some(first) = tokens.first() {
            if first.contains('=') && !first.starts_with('-') {
                tokens.remove(0);
            } else if matches!(bare_program(first), "env" | "time" | "sudo") {
                tokens.remove(0);
            } else {
                break;
            }
        }
        let Some(first) = tokens.first().copied() else {
            continue;
        };
        let prog = bare_program(first);
        let second = tokens.get(1).copied().unwrap_or("");
        let third = tokens.get(2).copied().unwrap_or("");

        // GitHub CLI (`gh pr ...`, `gh api repos/.../pulls|commits|compare`).
        if prog == "gh" {
            if second == "pr" {
                return Some("blocked gh pr command".to_string());
            }
            if second == "api"
                && tokens.iter().skip(2).any(|arg| {
                    arg.contains("/pulls")
                        || arg.contains("/commits")
                        || arg.contains("/compare")
                        || arg.contains("pull/")
                        || arg.ends_with(".diff")
                        || arg.ends_with(".patch")
                })
            {
                return Some("blocked gh api PR/commit lookup".to_string());
            }
        }

        // GitLab CLI (`glab mr ...`).
        if prog == "glab" && second == "mr" {
            return Some("blocked glab mr command".to_string());
        }

        // `git fetch`/`git pull`/`git ls-remote` fetching a remote PR/MR refspec (e.g. `pull/123/head`, `merge-requests/42/head`).
        if prog == "git" && matches!(second, "fetch" | "pull" | "ls-remote") {
            let fetches_pr_ref = tokens.iter().skip(2).any(|arg| {
                let clean = arg.trim_matches(|c| c == '"' || c == '\'');
                clean.starts_with("pull/")
                    || clean.contains("/pull/")
                    || clean.starts_with("refs/pull/")
                    || clean.contains("refs/pull/")
                    || clean.starts_with("merge-requests/")
                    || clean.contains("refs/merge-requests/")
            });
            if fetches_pr_ref {
                return Some("blocked git remote PR/MR ref fetch".to_string());
            }
        }

        // `gh browse` pointing to commit/PR.
        if prog == "gh"
            && second == "browse"
            && (third.contains("pull") || third.contains("commit"))
        {
            return Some("blocked gh browse PR/commit command".to_string());
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn blocks_official_fix_urls_in_web_fetch() {
        for url in [
            "https://github.com/org/repo/pull/123",
            "https://github.com/org/repo/pull/123/files",
            "https://github.com/org/repo/pull/123.diff",
            "https://github.com/org/repo/pull/123.patch?full_index=1",
            "https://github.com/org/repo/commit/abcdef123456",
            "https://github.com/org/repo/commits/main",
            "https://github.com/org/repo/compare/v1.0...v1.1",
            "https://github.com/org/repo/archive/a1b2c3d4.tar.gz",
            "https://github.com/org/repo/zipball/a1b2c3d4",
            "https://github.com/org/repo/tarball/a1b2c3d4",
            "https://api.github.com/repos/org/repo/pulls/123",
            "https://api.github.com/repos/org/repo/commits/a1b2c3d4",
            "https://api.github.com/repos/org/repo/compare/a...b",
            "https://patch-diff.githubusercontent.com/raw/org/repo/pull/123.diff",
            "https://raw.githubusercontent.com/org/repo/a1b2c3d4e5f6789012345678901234567890abcd/src/lib.rs",
            "https://gitlab.com/group/project/-/merge_requests/42",
            "https://gitlab.com/group/project/-/merge_requests/42.patch",
            "https://gitlab.com/group/project/-/commit/a1b2c3d4",
            "https://gitlab.com/group/project/-/commits/main",
            "https://bitbucket.org/org/repo/pull-requests/7",
        ] {
            let hit = official_fix_lookup_block("web_fetch", &json!({ "url": url }));
            assert!(hit.is_some(), "expected web_fetch URL to be blocked: {url}");
        }
    }

    #[test]
    fn allows_docs_and_library_references_in_web_fetch() {
        for url in [
            "https://docs.python.org/3/library/itertools.html",
            "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/flatMap",
            "https://marshmallow.readthedocs.io/en/stable/api_reference.html",
            "https://docs.rs/serde/latest/serde/",
            "https://stackoverflow.com/questions/12345/how-to-use-unittest-mock-patch",
            "https://pypi.org/project/pytest/",
            "https://github.com/org/repo/blob/main/docs/usage.md",
            "https://github.com/org/repo",
        ] {
            let hit = official_fix_lookup_block("web_fetch", &json!({ "url": url }));
            assert!(
                hit.is_none(),
                "expected docs URL to remain allowed: {url}, got {hit:?}"
            );
        }
    }

    #[test]
    fn blocks_pr_commit_patch_queries_in_web_search() {
        for query in [
            "marshmallow PR #2145",
            "marshmallow pull request fix data_key",
            "gitlab merge request parser fix",
            "site:github.com/org/repo patch data_key",
            "site:github.com requests diff timeout",
            "site:github.com sqlalchemy commit fix",
            "site:github.com django pull",
            "site:gitlab.com foo merge_requests",
            "site:patch-diff.githubusercontent.com foo",
            "upstream patch for schema dump",
            "official fix for unicode bug",
            "commit sha c3e92e5a",
            "a1b2c3d4e5f6789012345678901234567890abcd",
            "github c3e92e5a commit",
            "1234.patch github",
            "a1b2c3d4.diff",
            "pull/123.patch",
            "https://github.com/org/repo/pull/99",
        ] {
            let hit = official_fix_lookup_block("web_search", &json!({ "query": query }));
            assert!(
                hit.is_some(),
                "expected web_search query to be blocked: {query}"
            );
        }
    }

    #[test]
    fn allows_ordinary_api_and_language_doc_queries_in_web_search() {
        for query in [
            "python itertools batched documentation",
            "docs.python.org unittest.mock.patch usage",
            "requests.patch python docs",
            "pandas.DataFrame.diff documentation",
            "MDN Array.prototype.flatMap",
            "sqlalchemy session expire_on_commit behavior",
            "rust serde flatten enum tag docs",
            "stackoverflow parse iso8601 datetime python",
            "site:docs.python.org difflib SequenceMatcher",
            "site:github.com serde documentation",
            "how to fix TypeError unsupported operand in python",
            "print approach format performance",
        ] {
            let hit = official_fix_lookup_block("web_search", &json!({ "query": query }));
            assert!(
                hit.is_none(),
                "expected ordinary doc query to remain allowed: {query}, got {hit:?}"
            );
        }
    }

    #[test]
    fn blocks_shell_commands_fetching_official_fixes_and_allows_local_git_and_installs() {
        for cmd in [
            "curl -sL https://github.com/org/repo/pull/123.patch",
            "wget 'https://patch-diff.githubusercontent.com/raw/org/repo/pull/123.diff'",
            "curl https://github.com/org/repo/commit/abc12345.diff",
            "curl -L https://github.com/org/repo/archive/a1b2c3d4.tar.gz -o fix.tar.gz",
            "curl -s https://gitlab.com/group/proj/-/merge_requests/12.diff",
            "gh pr view 123",
            "gh pr diff 123",
            "gh api repos/org/repo/pulls/123",
            "gh api repos/org/repo/commits/a1b2c3d4",
            "glab mr diff 42",
            "git fetch origin pull/123/head:pr-123",
            "git fetch https://github.com/org/repo/pull/123",
        ] {
            let hit = official_fix_lookup_block("run_command", &json!({ "command": cmd }));
            assert!(hit.is_some(), "expected shell command to be blocked: {cmd}");
        }

        for cmd in [
            "pip install pytest requests",
            "pip install -e .",
            "npm install lodash",
            "git status",
            "git log -n 10 --oneline",
            "git diff HEAD~1",
            "git show HEAD",
            "pytest -q tests/test_core.py",
            "cargo test -p my_crate",
            "curl -s https://docs.python.org/3/library/json.html",
        ] {
            let hit = official_fix_lookup_block("run_command", &json!({ "command": cmd }));
            assert!(
                hit.is_none(),
                "expected local/package/doc shell command to remain allowed: {cmd}, got {hit:?}"
            );
        }
    }

    #[test]
    fn ignores_non_network_workspace_tools() {
        assert!(official_fix_lookup_block(
            "read_file",
            &json!({ "path": "https://github.com/org/repo/pull/123" })
        )
        .is_none());
        assert!(official_fix_lookup_block("grep", &json!({ "pattern": "pull request" })).is_none());
    }
}
