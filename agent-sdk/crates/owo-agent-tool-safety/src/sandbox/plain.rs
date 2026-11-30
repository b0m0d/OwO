//! Non-Windows plain-process executor for explicit `OWO_SANDBOX=off` opt-in.
//!
//! Never compiled or used on Windows, and never selected by default on
//! non-Windows platforms. Policy validation (`SandboxCommand::validate`,
//! workspace cwd checks, deny rules, network policy rejections) and explicit
//! `DegradedIsolation` audit logging still run in `SandboxManager::guard`.

use super::*;
use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

const MAX_CAPTURE_BYTES: usize = 8 * 1024 * 1024;
const CAPTURE_TRUNCATED: &[u8] = b"\n[output truncated: capture limit reached]\n";

#[cfg(unix)]
const SIGKILL: i32 = 9;

#[cfg(unix)]
extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}

fn append_captured_output(out: &mut Vec<u8>, bytes: &[u8]) {
    let remaining = MAX_CAPTURE_BYTES.saturating_sub(out.len());
    out.extend_from_slice(&bytes[..bytes.len().min(remaining)]);
    if bytes.len() > remaining && !out.ends_with(CAPTURE_TRUNCATED) {
        out.extend_from_slice(CAPTURE_TRUNCATED);
    }
}

fn capture_reader<R: Read>(reader: Option<R>) -> Result<Vec<u8>, SandboxError> {
    let mut out = Vec::new();
    if let Some(mut reader) = reader {
        let mut buffer = [0u8; 8192];
        loop {
            let count = reader.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            append_captured_output(&mut out, &buffer[..count]);
        }
    }
    Ok(out)
}

struct PlainProcessControl {
    pid: u32,
    exited: AtomicBool,
    kill_lock: Mutex<()>,
}

impl PlainProcessControl {
    fn new(pid: u32) -> Self {
        Self {
            pid,
            exited: AtomicBool::new(false),
            kill_lock: Mutex::new(()),
        }
    }

    fn is_exited(&self) -> bool {
        self.exited.load(Ordering::Acquire)
    }

    fn mark_exited(&self) {
        let _guard = self.kill_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.exited.store(true, Ordering::Release);
    }

    fn terminate(&self) -> Result<(), SandboxError> {
        let _guard = self.kill_lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.exited.load(Ordering::Acquire) {
            return Err(SandboxError::Kill(format!(
                "process {} has already exited",
                self.pid
            )));
        }
        #[cfg(unix)]
        {
            let pgid = i32::try_from(self.pid).map_err(|_| {
                SandboxError::Kill(format!("invalid process id for kill: {}", self.pid))
            })?;
            // Kill the entire process group created via `process_group(0)` first so
            // child pipelines (e.g. `sh -c "sleep 60"`) release stdout/stderr pipes too.
            let pg_res = unsafe { kill(-pgid, SIGKILL) };
            if pg_res == 0 {
                return Ok(());
            }
            let pg_err = std::io::Error::last_os_error();
            let pid_res = unsafe { kill(pgid, SIGKILL) };
            if pid_res == 0 {
                return Ok(());
            }
            let pid_err = std::io::Error::last_os_error();
            // ESRCH (3) on both means the child already died before wait() reaped it.
            if pg_err.raw_os_error() == Some(3) && pid_err.raw_os_error() == Some(3) {
                return Ok(());
            }
            Err(SandboxError::Kill(format!(
                "kill process group -{} failed ({pg_err}); kill pid {} failed ({pid_err})",
                self.pid, self.pid
            )))
        }
        #[cfg(not(unix))]
        {
            Err(SandboxError::Unsupported(
                "PlainProcessExecutor kill is only supported on Unix targets".to_string(),
            ))
        }
    }
}

struct PlainProcess {
    child: Child,
    control: Arc<PlainProcessControl>,
}

impl SandboxProcessInner for PlainProcess {
    fn wait(&mut self) -> Result<SandboxWaitInfo, SandboxError> {
        let stdout_pipe = self.child.stdout.take();
        let stderr_pipe = self.child.stderr.take();
        let (stdout, stderr) = std::thread::scope(|scope| {
            let out = scope.spawn(move || capture_reader(stdout_pipe));
            let err = scope.spawn(move || capture_reader(stderr_pipe));
            (out.join(), err.join())
        });
        let stdout =
            stdout.map_err(|_| SandboxError::Unhealthy("stdout reader panicked".into()))??;
        let stderr =
            stderr.map_err(|_| SandboxError::Unhealthy("stderr reader panicked".into()))??;
        let status = self.child.wait().map_err(SandboxError::Io)?;
        self.control.mark_exited();
        Ok(SandboxWaitInfo {
            exit_code: status.code().unwrap_or(-1),
            stdout,
            stderr,
        })
    }

    fn kill(&mut self) -> Result<(), SandboxError> {
        self.control.terminate()
    }
}

impl Drop for PlainProcess {
    fn drop(&mut self) {
        if !self.control.is_exited() {
            let _ = self.control.terminate();
            let _ = self.child.wait();
            self.control.mark_exited();
        }
    }
}

/// Plain non-Windows process executor enabled ONLY via explicit `OWO_SANDBOX=off`.
pub struct PlainProcessExecutor {
    processes: Mutex<HashMap<String, Weak<PlainProcessControl>>>,
}

impl Default for PlainProcessExecutor {
    fn default() -> Self {
        Self::new()
    }
}

impl PlainProcessExecutor {
    pub fn new() -> Self {
        Self {
            processes: Mutex::new(HashMap::new()),
        }
    }
}

impl SandboxExecutor for PlainProcessExecutor {
    fn name(&self) -> &'static str {
        "plain-unsandboxed"
    }

    fn capability(&self) -> IsolationLevel {
        IsolationLevel::None
    }

    fn spawn(&self, command: &SandboxCommand) -> Result<SandboxProcess, SandboxError> {
        let mut cmd = Command::new(&command.program);
        cmd.args(&command.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(cwd) = &command.cwd {
            cmd.current_dir(cwd);
        }
        for (key, value) in &command.env {
            cmd.env(key, value);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt as _;
            cmd.process_group(0);
        }
        let mut child = cmd.spawn().map_err(|error| {
            SandboxError::Spawn(format!("spawn `{}` failed: {error}", command.program))
        })?;
        // Close parent write-end of piped stdin immediately so children never inherit
        // the caller's stdin or block indefinitely waiting for interactive input.
        drop(child.stdin.take());

        let pid = child.id();
        let control = Arc::new(PlainProcessControl::new(pid));
        let id = format!("plain-{pid}-{}", uuid::Uuid::new_v4());
        {
            let mut processes = self
                .processes
                .lock()
                .map_err(|_| SandboxError::Unhealthy("plain process registry poisoned".into()))?;
            processes.retain(|_, weak| weak.strong_count() > 0);
            processes.insert(id.clone(), Arc::downgrade(&control));
        }

        Ok(SandboxProcess {
            handle: SandboxHandle {
                id,
                spawned_at: Utc::now().to_rfc3339(),
            },
            status: SandboxProcessStatus::Running,
            stdout: Vec::new(),
            stderr: Vec::new(),
            inner: Some(Box::new(PlainProcess { child, control })),
        })
    }

    fn kill(&self, handle: &SandboxHandle) -> Result<(), SandboxError> {
        let control = self
            .processes
            .lock()
            .map_err(|_| SandboxError::Kill("plain process registry poisoned".into()))?
            .get(&handle.id)
            .and_then(Weak::upgrade)
            .ok_or_else(|| {
                SandboxError::Kill(format!(
                    "unknown or completed sandbox handle: {}",
                    handle.id
                ))
            })?;
        control.terminate()
    }

    fn check_healthy(&self) -> SandboxHealth {
        SandboxHealth {
            healthy: true,
            detail: UNSANDBOXED_OPT_IN_REASON.to_string(),
        }
    }
}
