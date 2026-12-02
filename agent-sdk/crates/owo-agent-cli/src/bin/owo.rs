use std::{
    env, io,
    process::{self, Command},
};

#[cfg(windows)]
use windows_sys::Win32::System::Console::{SetConsoleCtrlHandler, CTRL_BREAK_EVENT, CTRL_C_EVENT};

const CORE_NAME: &str = if cfg!(windows) {
    "owo-agent.exe"
} else {
    "owo-agent"
};

fn main() {
    match launch() {
        Ok(code) => process::exit(code),
        Err(error) => {
            eprintln!("owo 启动失败：{error}");
            process::exit(1);
        }
    }
}

fn launch() -> io::Result<i32> {
    let launcher = env::current_exe()?;
    let directory = launcher
        .parent()
        .ok_or_else(|| io::Error::other("无法定位 owo 的安装目录"))?;
    // The installer places the launcher in resources/cli. Cargo puts both binaries side by side.
    let core_directory = directory
        .parent()
        .filter(|_| directory.ends_with("resources/cli"))
        .unwrap_or(directory);
    let core = core_directory.join(CORE_NAME);
    let mut command = Command::new(&core);
    command
        .args(env::args_os().skip(1))
        .env("OWO_CLI_LAUNCHER", "owo");

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(command.exec())
    }

    #[cfg(not(unix))]
    {
        #[cfg(windows)]
        unsafe {
            // A registered handler is not inherited. The child still receives console interrupts.
            SetConsoleCtrlHandler(Some(handle_console_interrupt), 1);
        }
        let status = command.status().map_err(|error| {
            io::Error::new(error.kind(), format!("{} ({error})", core.display()))
        })?;
        Ok(status.code().unwrap_or(1))
    }
}

#[cfg(windows)]
unsafe extern "system" fn handle_console_interrupt(event: u32) -> i32 {
    i32::from(matches!(event, CTRL_C_EVENT | CTRL_BREAK_EVENT))
}
