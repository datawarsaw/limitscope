use super::{observation, request, Failure, Observation};
use chrono::Utc;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    mem::size_of,
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle, process::CommandExt},
    path::PathBuf,
    process::{Child, Command, Stdio},
    ptr::{null, null_mut},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;
use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_BROKEN_PIPE, HANDLE, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
        },
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Pipes::PeekNamedPipe,
        Threading::{
            OpenThread, ResumeThread, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
            THREAD_SUSPEND_RESUME,
        },
    },
};

// SHA-256 of the Authenticode-valid Anthropic Windows x64 Claude Code 2.1.330
// build exercised by the control-only probes. Fail closed after CLI upgrades.
const TESTED_SHA256: &str = "fa797c1bc7d4a3511da42622bae53a2b7f1276ae328c668f2bfef44635301caa";
const TESTED_SIZE: u64 = 387_754_656;
const OUTPUT_LIMIT: usize = 64 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(15);
const ARGS: &[&str] = &[
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--strict-mcp-config",
    "--tools",
    "",
    "--disable-slash-commands",
    "--safe-mode",
    "--setting-sources",
    "",
    "--no-session-persistence",
];

struct Scratch(PathBuf);

impl Scratch {
    fn create() -> io::Result<Self> {
        let root = crate::claude_statusline::data_dir()
            .ok_or_else(|| io::Error::other("no per-user data directory"))?
            .join("claude-native");
        fs::create_dir_all(&root)?;
        let folder = root.join(Uuid::new_v4().to_string());
        fs::create_dir(&folder)?;
        Ok(Self(folder))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

struct Handle(HANDLE);

impl Handle {
    fn checked(raw: HANDLE) -> io::Result<Self> {
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(raw))
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: this value owns a live Win32 handle.
        unsafe { CloseHandle(self.0) };
    }
}

fn job() -> io::Result<Handle> {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: unnamed, non-inheritable job and a valid limits buffer.
    unsafe {
        let job = Handle::checked(CreateJobObjectW(null(), null()))?;
        if SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }
}

// std::process owns the pipes but does not expose the primary thread handle.
// The suspended process has exactly one thread and cannot create descendants
// before it is assigned to the job.
fn attach_and_resume(job: &Handle, child: &Child) -> io::Result<()> {
    // SAFETY: the child and the job are live, and the snapshot entry is initialized.
    unsafe {
        if AssignProcessToJobObject(job.0, child.as_raw_handle().cast()) == 0 {
            return Err(io::Error::last_os_error());
        }
        let snapshot = Handle::checked(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0))?;
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        let mut found = Thread32First(snapshot.0, &mut entry);
        while found != 0 {
            if entry.th32OwnerProcessID == child.id() {
                let thread =
                    Handle::checked(OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID))?;
                if ResumeThread(thread.0) == 1 {
                    return Ok(());
                }
                break;
            }
            entry.dwSize = size_of::<THREADENTRY32>() as u32;
            found = Thread32Next(snapshot.0, &mut entry);
        }
        Err(io::Error::other("could not resume confined process"))
    }
}

fn drain(
    pipe: &mut (impl Read + AsRawHandle),
    bytes: &mut Vec<u8>,
    limit: usize,
) -> io::Result<bool> {
    let mut available = 0;
    // SAFETY: the pipe is alive, and only the byte-count output is requested.
    if unsafe {
        PeekNamedPipe(
            pipe.as_raw_handle().cast(),
            null_mut(),
            0,
            null_mut(),
            &mut available,
            null_mut(),
        )
    } == 0
    {
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(ERROR_BROKEN_PIPE as i32) {
            return Ok(true);
        }
        return Err(error);
    }
    if available as usize > limit - bytes.len() {
        return Err(io::Error::other("CLI output exceeded limit"));
    }
    if available > 0 {
        let offset = bytes.len();
        bytes.resize(offset + available as usize, 0);
        pipe.read_exact(&mut bytes[offset..])?;
    }
    Ok(false)
}

fn capture(mut command: Command, input: &str, timeout: Duration) -> io::Result<Vec<u8>> {
    let deadline = Instant::now() + timeout;
    let job = job()?;
    let mut child = command
        .creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    if let Err(error) = attach_and_resume(&job, &child) {
        let _ = child.kill();
        drop(job);
        wait_for_exit(&child);
        return Err(error);
    }
    let result = (|| {
        // One fixed frame, smaller than the pipe buffer. Drop stdin for EOF.
        child.stdin.take().unwrap().write_all(input.as_bytes())?;
        let mut stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let mut output = Vec::new();
        let mut errors = Vec::new();
        while Instant::now() < deadline {
            let stdout_closed = drain(&mut stdout, &mut output, OUTPUT_LIMIT)?;
            let stderr_closed = drain(&mut stderr, &mut errors, 0)?;
            if let Some(status) = child.try_wait()? {
                if !status.success() {
                    return Err(io::Error::other("CLI did not exit successfully"));
                }
                if stdout_closed && stderr_closed {
                    return Ok(output);
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
        Err(io::Error::new(io::ErrorKind::TimedOut, "CLI deadline"))
    })();
    // Closing the job terminates any surviving process, including descendants
    // retaining either pipe. No blocking wait on untrusted pipe writers.
    drop(job);
    wait_for_exit(&child);
    result
}

fn wait_for_exit(child: &Child) {
    // SAFETY: the Child keeps the process handle live for this bounded wait.
    unsafe { WaitForSingleObject(child.as_raw_handle().cast(), 1000) };
}

fn has_route_override() -> bool {
    std::env::vars_os().any(|(key, _)| {
        let name = key.to_string_lossy().to_ascii_uppercase();
        name.starts_with("ANTHROPIC_")
            || name.starts_with("CLAUDE_CODE_USE_")
            || name.starts_with("CLAUDE_CODE_OAUTH_")
            || matches!(
                name.as_str(),
                "CLAUDE_CONFIG_DIR" | "CLAUDE_CODE_ENTRYPOINT" | "CLAUDE_CODE_CUSTOM_OAUTH_URL"
            )
    })
}

fn verified_cli() -> Result<(PathBuf, fs::File), Failure> {
    if has_route_override() {
        return Err(Failure::UnsupportedRoute);
    }
    let executable = crate::claude_cli::resolve_claude_executable()
        .and_then(|path| path.canonicalize().ok())
        .ok_or(Failure::UnsupportedCli)?;
    // Share reads only. Keep the verified binary open through the operation
    // so file replacement and modification cannot race executable validation.
    let mut verified = OpenOptions::new()
        .read(true)
        .share_mode(1) // FILE_SHARE_READ
        .open(&executable)
        .map_err(|_| Failure::UnsupportedCli)?;
    let mut digest = Sha256::new();
    if verified
        .metadata()
        .map_err(|_| Failure::UnsupportedCli)?
        .len()
        != TESTED_SIZE
        || io::copy(&mut (&mut verified).take(TESTED_SIZE + 1), &mut digest)
            .map_err(|_| Failure::UnsupportedCli)?
            != TESTED_SIZE
    {
        return Err(Failure::UnsupportedCli);
    }
    if format!("{:x}", digest.finalize()) != TESTED_SHA256 {
        return Err(Failure::UnsupportedCli);
    }

    Ok((executable, verified))
}

pub(super) fn read_once() -> Result<Observation, Failure> {
    let (executable, _verified) = verified_cli()?;
    let scratch = Scratch::create().map_err(|_| Failure::Unavailable)?;
    let id = Uuid::new_v4();
    let mut command = Command::new(executable);
    command
        .current_dir(&scratch.0)
        .args(ARGS)
        .env("ENABLE_CLAUDEAI_MCP_SERVERS", "false");
    let output = capture(command, &request(id), IO_TIMEOUT).map_err(|_| Failure::Unavailable)?;
    let received = Utc::now();
    let stdout = std::str::from_utf8(&output).map_err(|_| Failure::Unavailable)?;
    observation(stdout, id, received)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command(script: &str) -> Command {
        let system32 = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        let mut command = Command::new(system32.join("cmd.exe"));
        command.args(["/d", "/c"]).raw_arg(script);
        command
    }

    #[test]
    fn captures_output_and_requires_successful_clean_exit() {
        let output = capture(command("echo native-fixture"), "", Duration::from_secs(3)).unwrap();
        assert_eq!(String::from_utf8(output).unwrap().trim(), "native-fixture");
        assert!(capture(command("exit /b 7"), "", Duration::from_secs(3)).is_err());
        assert!(capture(command("echo private 1>&2"), "", Duration::from_secs(3)).is_err());
    }

    #[test]
    fn limits_output_and_execution_time() {
        assert!(capture(
            command("for /L %i in (1,1,100000) do @echo fixture"),
            "",
            Duration::from_secs(3),
        )
        .is_err_and(|error| error.kind() == io::ErrorKind::Other));
        assert_eq!(
            capture(
                command("for /L %i in (1,1,2147483647) do @rem hold"),
                "",
                Duration::from_millis(300)
            )
            .unwrap_err()
            .kind(),
            io::ErrorKind::TimedOut,
        );
    }
}
