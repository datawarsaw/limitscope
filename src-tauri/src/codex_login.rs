//! User-initiated Codex re-login through the official Codex CLI.
//!
//! The one action here runs `codex login` (the CLI's own browser flow) for
//! one configured account. The wire contract is docs/codex-relogin-contract.md.
//!
//! * The webview supplies only an account id. The Codex home comes from the
//!   Rust-owned account configuration, the executable from a bounded list of
//!   install locations, and the single argument is a constant.
//! * The CLI's native executable is started directly: no shell, no `.cmd`
//!   shim, no Node script, no console window.
//! * `CODEX_HOME` is set on the child only, never on this process.
//! * The CLI owns the credential. Its output can contain the login URL, so it
//!   is discarded at the source and no failure message is derived from it.
//! * One login at a time, across accounts: the CLI's callback server uses a
//!   fixed local port, and a second login would cancel the first.

use std::{
    ffi::OsStr,
    future::Future,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::Duration,
};

use tokio::process::Command;

use crate::{
    codex_accounts::{self, CodexAccountConfig, SECONDARY_ACCOUNT_ID},
    provider_error::ProviderError,
    runtime::{self, RuntimeHandle},
};

const LOGIN_ARGS: [&str; 1] = ["login"];
/// Long enough for a browser sign-in with a second factor, short enough that
/// an abandoned browser tab does not block the next attempt for long.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const EXECUTABLE_NAME: &str = "codex.exe";

pub(crate) const CODEX_HOME_CHANGE_BLOCKED_MESSAGE: &str =
    "Codex home folders cannot be changed while a Codex login is in progress.";

const X64_PLATFORM: (&str, &str) = ("codex-win32-x64", "x86_64-pc-windows-msvc");
const ARM64_PLATFORM: (&str, &str) = ("codex-win32-arm64", "aarch64-pc-windows-msvc");

/// Candidate npm platform packages and target triples, most preferred first.
/// On an x64 build, fall back to arm64 when running on Windows-on-ARM with a
/// native arm64 Node/npm/pnpm install.
#[cfg(target_arch = "aarch64")]
const NPM_PLATFORMS: &[(&str, &str)] = &[ARM64_PLATFORM];
#[cfg(not(target_arch = "aarch64"))]
const NPM_PLATFORMS: &[(&str, &str)] = &[X64_PLATFORM, ARM64_PLATFORM];

/// Guards the single login slot and serializes login start against
/// `set_codex_accounts` folder changes without ever holding the lock across
/// an `.await`.
pub(crate) struct LoginGate {
    running: Mutex<bool>,
}

impl LoginGate {
    pub(crate) const fn new() -> Self {
        Self {
            running: Mutex::new(false),
        }
    }

    #[cfg(test)]
    pub(crate) fn is_running(&self) -> bool {
        *self
            .running
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn with_lock<T>(&self, f: impl FnOnce(bool) -> T) -> T {
        let running = self
            .running
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        f(*running)
    }
}

pub(crate) static LOGIN_GATE: LoginGate = LoginGate::new();

/// Holds the single login slot and frees it on every exit path (normal return,
/// error, future drop, or unwind on panic).
pub(crate) struct LoginSlot<'a>(&'a LoginGate);

impl<'a> LoginSlot<'a> {
    pub(crate) fn acquire(gate: &'a LoginGate) -> Result<Self, ProviderError> {
        let mut running = gate
            .running
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if *running {
            return Err(ProviderError::new(
                "login_in_progress",
                "A Codex login is already in progress. Finish it in the browser first.",
            ));
        }
        *running = true;
        Ok(Self(gate))
    }
}

impl Drop for LoginSlot<'_> {
    fn drop(&mut self) {
        let mut running = self
            .0
            .running
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *running = false;
    }
}

/// Whether `next` changes any known account's effective `codex_home` compared
/// to `current`. Alias and monitoring-flag edits leave this `false`.
pub(crate) fn codex_homes_changed(
    current: &[CodexAccountConfig],
    next: &[CodexAccountConfig],
) -> bool {
    let current = codex_accounts::normalize_accounts(current);
    let next = codex_accounts::normalize_accounts(next);
    current
        .iter()
        .zip(next.iter())
        .any(|(before, after)| before.codex_home != after.codex_home)
}

/// Renews one configured account's login, then requests one quota refresh.
#[tauri::command]
pub async fn relogin_codex_account(
    handle: tauri::State<'_, RuntimeHandle>,
    account_id: String,
) -> Result<(), ProviderError> {
    relogin(
        &LOGIN_GATE,
        || {
            // The same read the settings drawer uses: an unreadable account file
            // must not turn into a login against the default homes.
            let accounts = runtime::get_codex_accounts(handle.clone()).map_err(|_| {
                ProviderError::new(
                    "codex_accounts_unavailable",
                    "The Codex account settings could not be read.",
                )
            })?;
            let collides = codex_accounts::secondary_collides_with_primary(&accounts);
            Ok((accounts, collides))
        },
        &account_id,
        resolve_codex_executable,
        |executable, home| async move {
            run_login(&executable, &LOGIN_ARGS, &home, LOGIN_TIMEOUT).await
        },
        || handle.request_refresh(),
    )
    .await
}

/// The whole flow with its side effects supplied by the caller, so tests
/// never reach a real CLI, login or network.
async fn relogin<Run, RunFuture>(
    gate: &LoginGate,
    load_accounts: impl FnOnce() -> Result<(Vec<CodexAccountConfig>, bool), ProviderError>,
    account_id: &str,
    resolve_executable: impl FnOnce() -> Option<PathBuf>,
    run: Run,
    refresh: impl FnOnce(),
) -> Result<(), ProviderError>
where
    Run: FnOnce(PathBuf, PathBuf) -> RunFuture,
    RunFuture: Future<Output = Result<(), ProviderError>>,
{
    // Acquire the login slot BEFORE reading accounts so a concurrent
    // set_codex_accounts either finishes writing first or sees the slot held
    // and rejects any codex_home change.
    let _slot = LoginSlot::acquire(gate)?;
    let (accounts, secondary_collides) = load_accounts()?;
    let home = login_home(&accounts, secondary_collides, account_id)?;
    let executable = resolve_executable().ok_or_else(|| {
        ProviderError::new(
            "codex_not_installed",
            "The Codex CLI was not found. Install it, then try again.",
        )
    })?;
    run(executable, home).await?;
    refresh();
    Ok(())
}

/// The Codex home to log in to, taken only from the account configuration.
fn login_home(
    accounts: &[CodexAccountConfig],
    secondary_collides: bool,
    account_id: &str,
) -> Result<PathBuf, ProviderError> {
    let account = accounts
        .iter()
        .find(|account| account.account_id == account_id && account.is_configured())
        .ok_or_else(|| {
            ProviderError::new(
                "codex_account_unknown",
                "This Codex account is not configured.",
            )
        })?;
    if secondary_collides && account.account_id == SECONDARY_ACCOUNT_ID {
        return Err(ProviderError::new(
            "codex_home_collision",
            "This account's Codex home is the same as the primary account's. Choose a different Codex home.",
        ));
    }
    // The child runs inside its home, so a relative path would name a
    // different folder there than it does for the quota reader.
    crate::codex::resolve_codex_home(account.codex_home_option())
        .ok()
        .filter(|home| home.is_absolute() && home.is_dir())
        .ok_or_else(|| {
            ProviderError::new(
                "codex_home_missing",
                "This account's Codex home is not an existing folder. Check it in Settings.",
            )
        })
}

fn resolve_codex_executable() -> Option<PathBuf> {
    resolve_in(
        std::env::var_os("APPDATA").as_deref(),
        std::env::var_os("LOCALAPPDATA").as_deref(),
        std::env::var_os("PATH").as_deref(),
    )
}

/// Finds the CLI's native executable: absolute PATH entries first, then the
/// standalone installer folder, then the global npm fallback, then pnpm
/// global installs (highest numeric layout version first). Relative locations
/// identify no particular program and are skipped, and so are candidates that
/// are not on a local fixed drive (UNC, removable or network drives could be
/// swapped between resolution and launch). The lookup order is unchanged.
fn resolve_in(
    app_data: Option<&OsStr>,
    local_app_data: Option<&OsStr>,
    path: Option<&OsStr>,
) -> Option<PathBuf> {
    let on_path = path.into_iter().flat_map(std::env::split_paths);
    let standalone =
        local_app_data.map(|dir| Path::new(dir).join("Programs/OpenAI/Codex/bin"));
    let npm = app_data.map(|dir| Path::new(dir).join("npm"));
    on_path
        .chain(standalone)
        .chain(npm)
        .filter(|dir| dir.is_absolute())
        .find_map(|dir| {
            executable_in_dir(&dir)
                .filter(|executable| crate::child_process::is_local_fixed_drive_path(executable))
        })
        .or_else(|| {
            pnpm_executable(local_app_data)
                .filter(|executable| crate::child_process::is_local_fixed_drive_path(executable))
        })
}

/// Within one folder, prefers the npm package's native executable over a
/// `codex.exe` beside it. Never runs `.cmd`, `.ps1`, or `.js`.
fn executable_in_dir(dir: &Path) -> Option<PathBuf> {
    npm_executable(dir).or_else(|| {
        let direct = dir.join(EXECUTABLE_NAME);
        direct.is_file().then_some(direct)
    })
}

/// Searches `%LOCALAPPDATA%\pnpm\global\<n>\node_modules\@openai\codex`,
/// highest numeric `<n>` first.
fn pnpm_executable(local_app_data: Option<&OsStr>) -> Option<PathBuf> {
    let base = local_app_data
        .map(Path::new)
        .filter(|dir| dir.is_absolute())?;
    let mut versions: Vec<(u64, PathBuf)> = std::fs::read_dir(base.join("pnpm/global"))
        .ok()?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            let text = name.to_str()?;
            if !text.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            Some((text.parse::<u64>().ok()?, entry.path()))
        })
        .collect();
    versions.sort_by(|a, b| b.0.cmp(&a.0));
    versions
        .into_iter()
        .find_map(|(_, prefix)| npm_executable(&prefix))
}

/// The native executable inside an npm or pnpm prefix's `@openai/codex`
/// package. Follows the package's real path so sibling platform packages in
/// pnpm's `.pnpm` store are found, and accepts both `vendor/<triple>/bin` and
/// the older `vendor/<triple>/codex` layouts.
fn npm_executable(prefix: &Path) -> Option<PathBuf> {
    let scope = prefix.join("node_modules/@openai");
    let package = scope.join("codex");
    let real_package = std::fs::canonicalize(&package).ok();
    let real_scope = real_package.as_deref().and_then(Path::parent);
    NPM_PLATFORMS.iter().find_map(|&(platform, triple)| {
        let mut roots = vec![
            package.join("node_modules/@openai").join(platform),
            scope.join(platform),
        ];
        if let Some(real) = &real_package {
            roots.push(real.join("node_modules/@openai").join(platform));
        }
        if let Some(real_scope) = real_scope {
            roots.push(real_scope.join(platform));
        }
        roots.push(package.clone());
        roots.into_iter().find_map(|root| {
            ["bin", "codex"]
                .into_iter()
                .map(|sub| root.join("vendor").join(triple).join(sub).join(EXECUTABLE_NAME))
                .find(|candidate| candidate.is_file())
        })
    })
}

#[cfg(windows)]
struct OwnedHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl OwnedHandle {
    fn checked(raw: windows_sys::Win32::Foundation::HANDLE) -> std::io::Result<Self> {
        if raw.is_null() || raw == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        Ok(Self(raw))
    }
}

// SAFETY: Win32 kernel handles owned by this process can be transferred to and
// closed from any thread.
#[cfg(windows)]
unsafe impl Send for OwnedHandle {}

#[cfg(windows)]
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        // SAFETY: `self.0` is a valid owned Win32 handle.
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

/// Creates a non-inheritable Windows Job Object that kills its direct child
/// when the handle closes (including on app exit, update restart, or crash)
/// while letting grandchildren (such as the user's browser) break away.
#[cfg(windows)]
fn create_login_job() -> std::io::Result<OwnedHandle> {
    use std::{mem::size_of, ptr::null};
    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
    };

    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
    // SAFETY: `null()` security attributes create an unnamed, non-inheritable
    // job owned only by this process, and `limits` is properly initialized.
    unsafe {
        let job = OwnedHandle::checked(CreateJobObjectW(null(), null()))?;
        if SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(job)
    }
}

/// Assigns a suspended login child to a fresh login job, then resumes its
/// primary thread so it cannot exit or spawn descendants before assignment.
#[cfg(windows)]
fn attach_login_job(child: &tokio::process::Child) -> std::io::Result<OwnedHandle> {
    use std::mem::size_of;
    use windows_sys::Win32::System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
        },
        JobObjects::AssignProcessToJobObject,
        Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME},
    };

    let job = create_login_job()?;
    let raw_handle = child
        .raw_handle()
        .ok_or_else(|| std::io::Error::other("child process handle unavailable"))?;
    let pid = child
        .id()
        .ok_or_else(|| std::io::Error::other("child process id unavailable"))?;
    // SAFETY: `job` and `child` are live handles; the child was spawned
    // suspended so it has one primary thread and cannot exit before assignment.
    unsafe {
        if AssignProcessToJobObject(job.0, raw_handle.cast()) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let snapshot = OwnedHandle::checked(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0))?;
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        let mut found = Thread32First(snapshot.0, &mut entry);
        while found != 0 {
            if entry.th32OwnerProcessID == pid {
                let thread = OwnedHandle::checked(OpenThread(
                    THREAD_SUSPEND_RESUME,
                    0,
                    entry.th32ThreadID,
                ))?;
                if ResumeThread(thread.0) == 1 {
                    return Ok(job);
                }
                break;
            }
            entry.dwSize = size_of::<THREADENTRY32>() as u32;
            found = Thread32Next(snapshot.0, &mut entry);
        }
    }
    Err(std::io::Error::other("could not resume login child"))
}

async fn run_login(
    executable: &Path,
    args: &[&str],
    home: &Path,
    timeout: Duration,
) -> Result<(), ProviderError> {
    #[cfg(windows)]
    {
        run_login_with(executable, args, home, timeout, attach_login_job).await
    }
    #[cfg(not(windows))]
    {
        run_login_with(executable, args, home, timeout, |_| Ok(())).await
    }
}

async fn run_login_with<J>(
    executable: &Path,
    args: &[&str],
    home: &Path,
    timeout: Duration,
    attach_job: impl FnOnce(&tokio::process::Child) -> std::io::Result<J>,
) -> Result<(), ProviderError> {
    // Defense in depth on top of the resolution-time filter: the launch
    // itself refuses anything that is not an absolute path on a local fixed
    // drive (no UNC, no relative, no removable or network drive).
    if !crate::child_process::is_local_fixed_drive_path(executable) {
        return Err(ProviderError::new(
            "login_failed",
            "The Codex CLI could not be started.",
        ));
    }
    let mut command = Command::new(executable);
    command
        .args(args)
        .env("CODEX_HOME", home)
        .current_dir(home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(
        windows_sys::Win32::System::Threading::CREATE_NO_WINDOW
            | windows_sys::Win32::System::Threading::CREATE_SUSPENDED,
    );
    let mut child = command.spawn().map_err(|_| {
        ProviderError::new("login_failed", "The Codex CLI could not be started.")
    })?;
    let _job = match attach_job(&child) {
        Ok(job) => job,
        Err(_) => {
            let _ = child.kill().await;
            return Err(ProviderError::new(
                "login_failed",
                "The Codex CLI could not be started.",
            ));
        }
    };
    match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(status)) if status.success() => Ok(()),
        Ok(_) => Err(ProviderError::new(
            "login_failed",
            "The Codex login did not complete. Try again.",
        )),
        Err(_) => {
            // Reap it before the slot is freed, so the next attempt finds the
            // callback port available.
            let _ = child.kill().await;
            Err(ProviderError::new(
                "login_timeout",
                "The Codex login was not completed in time. Try again.",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codex_accounts::{default_accounts, PRIMARY_ACCOUNT_ID};
    use std::{cell::Cell, fs, sync::Arc, time::Instant};

    const CHILD_MODE: &str = "LIMITSCOPE_TEST_LOGIN_CHILD";

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "limitscope-codex-login-{tag}-{}",
                uuid::Uuid::new_v4()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn under(base: &Path, tag: &str) -> Self {
            let path = base.join(format!(
                "limitscope-codex-login-{tag}-{}",
                uuid::Uuid::new_v4()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn accounts_with_secondary_home(home: &str) -> Vec<CodexAccountConfig> {
        let mut accounts = default_accounts();
        accounts[1].codex_home = home.to_string();
        accounts
    }

    fn touch(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"").unwrap();
    }

    fn assert_display_safe(error: &ProviderError, home: &Path) {
        let wire = serde_json::to_string(error).unwrap();
        assert!(wire.contains("\"transient\":false"), "{wire}");
        assert!(!error.message.contains(home.to_str().unwrap()), "{wire}");
        assert!(!error.message.contains("http"), "{wire}");
    }

    /// Computes a relative path from the current working directory to `target`
    /// without modifying the process working directory.
    fn relative_path_to(target: &Path) -> Option<PathBuf> {
        let cwd = fs::canonicalize(std::env::current_dir().ok()?).ok()?;
        let target = fs::canonicalize(target).ok()?;
        let cwd_parts: Vec<_> = cwd.components().collect();
        let target_parts: Vec<_> = target.components().collect();
        if cwd_parts.first() != target_parts.first() {
            return None;
        }
        let common = cwd_parts
            .iter()
            .zip(target_parts.iter())
            .take_while(|(a, b)| a == b)
            .count();
        let mut rel = PathBuf::new();
        for _ in common..cwd_parts.len() {
            rel.push("..");
        }
        for part in &target_parts[common..] {
            rel.push(part.as_os_str());
        }
        Some(rel)
    }

    #[cfg(windows)]
    fn create_dir_junction(link: &Path, target: &Path) {
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        // `cmd /C mklink /J` treats `/` as an option switch, so pass backslash paths.
        let link_win = link.to_string_lossy().replace('/', "\\");
        let target_win = target.to_string_lossy().replace('/', "\\");
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J", &link_win, &target_win])
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "mklink /J failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[tokio::test]
    async fn success_logs_in_to_the_accounts_own_home_then_refreshes_once() {
        let home = TempDir::new("success");
        let gate = LoginGate::new();
        let refreshes = Cell::new(0);
        relogin(
            &gate,
            || {
                assert!(
                    gate.is_running(),
                    "login slot must be held before reading accounts"
                );
                Ok((
                    accounts_with_secondary_home(home.0.to_str().unwrap()),
                    false,
                ))
            },
            SECONDARY_ACCOUNT_ID,
            || Some(PathBuf::from("fake-codex")),
            |executable, login_home| {
                assert_eq!(executable, PathBuf::from("fake-codex"));
                assert_eq!(login_home, home.0);
                assert_eq!(refreshes.get(), 0, "refresh waits for the login");
                async { Ok(()) }
            },
            || refreshes.set(refreshes.get() + 1),
        )
        .await
        .unwrap();
        assert_eq!(refreshes.get(), 1);
        assert!(!gate.is_running());
    }

    #[tokio::test]
    async fn a_failed_login_does_not_refresh_and_frees_the_slot() {
        let home = TempDir::new("failed");
        let gate = LoginGate::new();
        let error = relogin(
            &gate,
            || {
                Ok((
                    accounts_with_secondary_home(home.0.to_str().unwrap()),
                    false,
                ))
            },
            SECONDARY_ACCOUNT_ID,
            || Some(PathBuf::from("fake-codex")),
            |_, _| async { Err(ProviderError::new("login_failed", "no")) },
            || panic!("a failed login must not refresh"),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "login_failed");
        assert!(!gate.is_running());
    }

    #[tokio::test]
    async fn a_second_login_is_refused_while_one_is_pending() {
        let home = TempDir::new("concurrent");
        // An explicit primary home keeps this test off the real ~/.codex.
        let mut accounts = accounts_with_secondary_home(home.0.to_str().unwrap());
        let primary_home = TempDir::new("concurrent-primary");
        accounts[0].codex_home = primary_home.0.to_str().unwrap().to_string();
        let gate = LoginGate::new();
        let (finish, finished) = tokio::sync::oneshot::channel::<()>();

        let first_accounts = accounts.clone();
        let first = relogin(
            &gate,
            || Ok((first_accounts, false)),
            SECONDARY_ACCOUNT_ID,
            || Some(PathBuf::from("fake-codex")),
            |_, _| async {
                finished.await.unwrap();
                Ok(())
            },
            || {},
        );
        let second = async {
            for account_id in [PRIMARY_ACCOUNT_ID, SECONDARY_ACCOUNT_ID] {
                let error = relogin(
                    &gate,
                    || panic!("a refused login must not read accounts"),
                    account_id,
                    || panic!("a refused login must not look for the CLI"),
                    |_, _| async { panic!("a refused login must not start") },
                    || panic!("a refused login must not refresh"),
                )
                .await
                .unwrap_err();
                assert_eq!(error.code, "login_in_progress");
            }
            // The refusals must not have released the first login's slot.
            assert!(gate.is_running());
            finish.send(()).unwrap();
        };
        let (first, ()) = tokio::join!(first, second);
        first.unwrap();
        assert!(!gate.is_running());
    }

    #[tokio::test]
    async fn a_missing_cli_is_reported_and_frees_the_slot() {
        let home = TempDir::new("no-cli");
        let gate = LoginGate::new();
        let error = relogin(
            &gate,
            || {
                Ok((
                    accounts_with_secondary_home(home.0.to_str().unwrap()),
                    false,
                ))
            },
            SECONDARY_ACCOUNT_ID,
            || None,
            |_, _| async { panic!("nothing to run") },
            || panic!("nothing to refresh"),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "codex_not_installed");
        assert!(!gate.is_running());
    }

    #[tokio::test]
    async fn dropping_the_login_future_releases_the_slot() {
        let home = TempDir::new("drop-slot");
        let gate = LoginGate::new();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
        let (_never_tx, never_rx) = tokio::sync::oneshot::channel::<()>();

        let mut login = Box::pin(relogin(
            &gate,
            || {
                Ok((
                    accounts_with_secondary_home(home.0.to_str().unwrap()),
                    false,
                ))
            },
            SECONDARY_ACCOUNT_ID,
            || Some(PathBuf::from("fake-codex")),
            |_, _| async move {
                let _ = started_tx.send(());
                let _ = never_rx.await;
                Ok(())
            },
            || panic!("dropped login must not refresh"),
        ));

        tokio::select! {
            _ = &mut login => panic!("login should stay pending"),
            _ = started_rx => {}
        }
        assert!(gate.is_running(), "slot must be held while future is pending");
        drop(login);
        assert!(
            !gate.is_running(),
            "dropping the login future must release the slot"
        );

        // A subsequent login must succeed after the drop.
        relogin(
            &gate,
            || {
                Ok((
                    accounts_with_secondary_home(home.0.to_str().unwrap()),
                    false,
                ))
            },
            SECONDARY_ACCOUNT_ID,
            || Some(PathBuf::from("fake-codex")),
            |_, _| async { Ok(()) },
            || {},
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn a_panic_during_login_releases_the_slot() {
        let home = TempDir::new("panic-slot");
        let gate = Arc::new(LoginGate::new());
        let gate_clone = Arc::clone(&gate);
        let home_text = home.0.to_str().unwrap().to_string();

        let join = tokio::spawn(async move {
            let _ = relogin(
                &gate_clone,
                || Ok((accounts_with_secondary_home(&home_text), false)),
                SECONDARY_ACCOUNT_ID,
                || Some(PathBuf::from("fake-codex")),
                |_, _| async {
                    panic!("simulated panic inside login");
                },
                || {},
            )
            .await;
        })
        .await;
        assert!(join.unwrap_err().is_panic());
        assert!(
            !gate.is_running(),
            "panicking during login must release the slot"
        );

        // A subsequent login must succeed after the panic.
        relogin(
            &gate,
            || {
                Ok((
                    accounts_with_secondary_home(home.0.to_str().unwrap()),
                    false,
                ))
            },
            SECONDARY_ACCOUNT_ID,
            || Some(PathBuf::from("fake-codex")),
            |_, _| async { Ok(()) },
            || {},
        )
        .await
        .unwrap();
    }

    #[test]
    fn only_a_configured_account_with_a_usable_home_is_accepted() {
        let home = TempDir::new("validation");
        let home_text = home.0.to_str().unwrap();
        let accounts = accounts_with_secondary_home(home_text);
        assert_eq!(
            login_home(&accounts, false, SECONDARY_ACCOUNT_ID).unwrap(),
            home.0
        );

        let file = home.0.join("file");
        touch(&file);
        let missing = home.0.join("missing");
        let cases = [
            (home_text, false, "openai-codex:rogue", "codex_account_unknown"),
            (home_text, false, home_text, "codex_account_unknown"),
            ("", false, SECONDARY_ACCOUNT_ID, "codex_account_unknown"),
            (home_text, true, SECONDARY_ACCOUNT_ID, "codex_home_collision"),
            (missing.to_str().unwrap(), false, SECONDARY_ACCOUNT_ID, "codex_home_missing"),
            (file.to_str().unwrap(), false, SECONDARY_ACCOUNT_ID, "codex_home_missing"),
            // Exists relative to the test's working directory.
            ("src", false, SECONDARY_ACCOUNT_ID, "codex_home_missing"),
        ];
        for (configured, collides, account_id, code) in cases {
            let accounts = accounts_with_secondary_home(configured);
            let error = login_home(&accounts, collides, account_id).unwrap_err();
            assert_eq!(error.code, code, "{configured} / {account_id}");
            assert_display_safe(&error, &home.0);
        }
    }

    #[test]
    fn resolves_path_then_standalone_then_npm_and_prefers_npm_native_over_beside_exe() {
        let root = TempDir::new("resolve-order");
        let (platform, triple) = NPM_PLATFORMS[0];
        let native = |package: PathBuf| {
            package
                .join("vendor")
                .join(triple)
                .join("bin")
                .join(EXECUTABLE_NAME)
        };

        let roaming = root.0.join("roaming");
        let npm = roaming.join("npm");
        for shim in ["codex", "codex.cmd", "codex.ps1"] {
            touch(&npm.join(shim));
        }
        touch(&npm.join("node_modules/@openai/codex/bin/codex.js"));
        assert_eq!(
            resolve_in(Some(roaming.as_os_str()), None, Some(npm.as_os_str())),
            None
        );

        // Fallback: %APPDATA%\npm\codex.exe when no npm package exists yet.
        let npm_direct = npm.join(EXECUTABLE_NAME);
        touch(&npm_direct);
        assert_eq!(
            resolve_in(Some(roaming.as_os_str()), None, None),
            Some(npm_direct)
        );

        // Within %APPDATA%\npm, the npm package's native executable beats codex.exe beside it,
        // from least to most preferred package layout.
        for package in [
            npm.join("node_modules/@openai/codex"),
            npm.join("node_modules/@openai").join(platform),
            npm.join("node_modules/@openai/codex/node_modules/@openai")
                .join(platform),
        ] {
            let executable = native(package);
            touch(&executable);
            assert_eq!(
                resolve_in(Some(roaming.as_os_str()), None, None),
                Some(executable)
            );
        }

        // %LOCALAPPDATA%\Programs\OpenAI\Codex\bin beats %APPDATA%\npm.
        let local = root.0.join("local");
        let standalone = local
            .join("Programs/OpenAI/Codex/bin")
            .join(EXECUTABLE_NAME);
        touch(&standalone);
        assert_eq!(
            resolve_in(Some(roaming.as_os_str()), Some(local.as_os_str()), None),
            Some(standalone)
        );

        // Absolute PATH entry beats both standalone and %APPDATA%\npm.
        let path_later = root.0.join("path-later");
        let path_later_direct = path_later.join(EXECUTABLE_NAME);
        touch(&path_later_direct);
        let path = std::env::join_paths([&path_later]).unwrap();
        assert_eq!(
            resolve_in(
                Some(roaming.as_os_str()),
                Some(local.as_os_str()),
                Some(&path),
            ),
            Some(path_later_direct)
        );

        // Within a PATH folder, npm package's native executable beats codex.exe beside it.
        let path_later_npm = native(path_later.join("node_modules/@openai").join(platform));
        touch(&path_later_npm);
        assert_eq!(
            resolve_in(
                Some(roaming.as_os_str()),
                Some(local.as_os_str()),
                Some(&path),
            ),
            Some(path_later_npm)
        );

        // An earlier PATH entry wins over a later one.
        let path_first = root.0.join("path-first");
        let path_first_direct = path_first.join(EXECUTABLE_NAME);
        touch(&path_first_direct);
        let path = std::env::join_paths([&path_first, &path_later]).unwrap();
        assert_eq!(
            resolve_in(
                Some(roaming.as_os_str()),
                Some(local.as_os_str()),
                Some(&path),
            ),
            Some(path_first_direct)
        );
    }

    #[test]
    fn skips_existing_relative_folders_without_changing_cwd() {
        let temp_in_tmp = TempDir::new("rel-check");
        let fallback_dir;
        let (root_path, rel_root) = match relative_path_to(&temp_in_tmp.0) {
            Some(rel) => (temp_in_tmp.0.clone(), rel),
            None => {
                // Different drive from temp_dir: place temp folder under target/.
                let target_base = std::env::current_dir().unwrap().join("target");
                fallback_dir = TempDir::under(&target_base, "rel-check");
                let rel = relative_path_to(&fallback_dir.0).unwrap();
                (fallback_dir.0.clone(), rel)
            }
        };
        assert!(!rel_root.is_absolute(), "test fixture must be relative");

        let (platform, triple) = NPM_PLATFORMS[0];
        let path_rel = rel_root.join("bin");
        touch(&root_path.join("bin").join(EXECUTABLE_NAME));
        assert!(
            path_rel.join(EXECUTABLE_NAME).is_file(),
            "relative PATH executable must actually exist so removing is_absolute fails this test"
        );
        assert_eq!(resolve_in(None, None, Some(path_rel.as_os_str())), None);

        let roaming_rel = rel_root.join("roaming");
        touch(&root_path.join("roaming/npm").join(EXECUTABLE_NAME));
        assert!(roaming_rel.join("npm").join(EXECUTABLE_NAME).is_file());
        assert_eq!(resolve_in(Some(roaming_rel.as_os_str()), None, None), None);

        let local_rel = rel_root.join("local");
        touch(
            &root_path
                .join("local/Programs/OpenAI/Codex/bin")
                .join(EXECUTABLE_NAME),
        );
        touch(
            &root_path
                .join("local/pnpm/global/5/node_modules/@openai")
                .join(platform)
                .join("vendor")
                .join(triple)
                .join("bin")
                .join(EXECUTABLE_NAME),
        );
        assert!(local_rel
            .join("Programs/OpenAI/Codex/bin")
            .join(EXECUTABLE_NAME)
            .is_file());
        assert_eq!(resolve_in(None, Some(local_rel.as_os_str()), None), None);
    }

    #[cfg(windows)]
    #[test]
    fn resolves_pnpm_global_installs_highest_numeric_first_via_real_path() {
        let root = TempDir::new("pnpm");
        let (platform, triple) = NPM_PLATFORMS[0];
        let local = root.0.join("local");
        let pnpm_bin = local.join("pnpm");
        for shim in ["codex", "codex.cmd", "codex.ps1"] {
            touch(&pnpm_bin.join(shim));
        }

        let create_pnpm_version = |version: &str| -> PathBuf {
            let global_ver = local.join("pnpm/global").join(version);
            let store_scope = global_ver
                .join("node_modules/.pnpm/@openai+codex@0.1.0/node_modules/@openai");
            let real_pkg = store_scope.join("codex");
            fs::create_dir_all(&real_pkg).unwrap();
            let exe = store_scope
                .join(platform)
                .join("vendor")
                .join(triple)
                .join("bin")
                .join(EXECUTABLE_NAME);
            touch(&exe);
            let link = global_ver.join("node_modules/@openai/codex");
            create_dir_junction(&link, &real_pkg);
            exe
        };

        let exe_v5 = create_pnpm_version("5");
        let resolved_v5 = resolve_in(None, Some(local.as_os_str()), Some(pnpm_bin.as_os_str()))
            .expect("pnpm global/5 should be found via .pnpm real path");
        assert_eq!(
            fs::canonicalize(&resolved_v5).unwrap(),
            fs::canonicalize(&exe_v5).unwrap()
        );

        // Add version 10 (numerically > 5, lexicographically < "5"), an empty version 12,
        // and a non-numeric folder 99-beta.
        let exe_v10 = create_pnpm_version("10");
        fs::create_dir_all(local.join("pnpm/global/12/node_modules")).unwrap();
        let _ignored_non_numeric = create_pnpm_version("99-beta");

        let resolved_v10 = resolve_in(None, Some(local.as_os_str()), Some(pnpm_bin.as_os_str()))
            .expect("pnpm global/10 should beat global/5 and skip empty 12 and non-numeric 99-beta");
        assert_eq!(
            fs::canonicalize(&resolved_v10).unwrap(),
            fs::canonicalize(&exe_v10).unwrap()
        );
    }

    #[test]
    fn accepts_older_vendor_codex_layout_and_x64_arm64_fallback() {
        let root = TempDir::new("older-layout");
        let (platform, triple) = NPM_PLATFORMS[0];
        let roaming = root.0.join("roaming");
        let npm = roaming.join("npm");

        // Older vendor/<triple>/codex/codex.exe layout inside @openai/codex.
        let older_monolithic = npm
            .join("node_modules/@openai/codex/vendor")
            .join(triple)
            .join("codex")
            .join(EXECUTABLE_NAME);
        touch(&older_monolithic);
        assert_eq!(
            resolve_in(Some(roaming.as_os_str()), None, None),
            Some(older_monolithic)
        );

        // Older layout inside the platform package beats monolithic codex.
        let older_platform = npm
            .join("node_modules/@openai")
            .join(platform)
            .join("vendor")
            .join(triple)
            .join("codex")
            .join(EXECUTABLE_NAME);
        touch(&older_platform);
        assert_eq!(
            resolve_in(Some(roaming.as_os_str()), None, None),
            Some(older_platform)
        );

        // Newer vendor/<triple>/bin/codex.exe beats older layout in the same package.
        let newer_platform = npm
            .join("node_modules/@openai")
            .join(platform)
            .join("vendor")
            .join(triple)
            .join("bin")
            .join(EXECUTABLE_NAME);
        touch(&newer_platform);
        assert_eq!(
            resolve_in(Some(roaming.as_os_str()), None, None),
            Some(newer_platform)
        );

        #[cfg(not(target_arch = "aarch64"))]
        {
            let arm_roaming = root.0.join("arm-only");
            let arm_npm = arm_roaming.join("npm");
            let arm_exe = arm_npm
                .join("node_modules/@openai")
                .join(ARM64_PLATFORM.0)
                .join("vendor")
                .join(ARM64_PLATFORM.1)
                .join("codex")
                .join(EXECUTABLE_NAME);
            touch(&arm_exe);
            assert_eq!(
                resolve_in(Some(arm_roaming.as_os_str()), None, None),
                Some(arm_exe),
                "x64 builds fall back to arm64 package when x64 is absent"
            );

            // Adding x64 makes x64 win over arm64.
            let x64_exe = arm_npm
                .join("node_modules/@openai")
                .join(X64_PLATFORM.0)
                .join("vendor")
                .join(X64_PLATFORM.1)
                .join("codex")
                .join(EXECUTABLE_NAME);
            touch(&x64_exe);
            assert_eq!(
                resolve_in(Some(arm_roaming.as_os_str()), None, None),
                Some(x64_exe)
            );
        }
    }

    #[test]
    fn the_login_command_is_the_plain_browser_flow() {
        assert_eq!(LOGIN_ARGS, ["login"]);
    }

    /// Stands in for the CLI when `run_login` starts this test binary. In an
    /// ordinary test run no marker file exists in the working directory, so it
    /// does nothing.
    #[test]
    fn fake_login_child() {
        let Ok(mode) = fs::read_to_string(CHILD_MODE) else {
            return;
        };
        let home = PathBuf::from(std::env::var_os("CODEX_HOME").unwrap());
        assert_eq!(
            fs::canonicalize(&home).unwrap(),
            fs::canonicalize(std::env::current_dir().unwrap()).unwrap()
        );
        fs::write(home.join("ran"), b"").unwrap();
        match mode.trim() {
            "ok" => {}
            "hang" => std::thread::sleep(Duration::from_secs(60)),
            "spawn_grandchild" => {
                let grandchild_home = home.join("grandchild");
                fs::create_dir_all(&grandchild_home).unwrap();
                fs::write(grandchild_home.join(CHILD_MODE), "grandchild").unwrap();
                let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
                cmd.args([
                    "--exact",
                    "codex_login::tests::fake_login_child",
                    "--nocapture",
                ])
                .env("CODEX_HOME", &grandchild_home)
                .current_dir(&grandchild_home)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
                }
                let _grandchild = cmd.spawn().unwrap();
                std::thread::sleep(Duration::from_secs(60));
                let _ = fs::write(home.join("finished_normally"), b"");
            }
            "grandchild" => {
                let tmp = home.join("pid.tmp");
                fs::write(&tmp, std::process::id().to_string()).unwrap();
                fs::rename(&tmp, home.join("pid")).unwrap();
                std::thread::sleep(Duration::from_secs(60));
            }
            _ => {
                eprintln!("https://auth.example.invalid/?state=secret");
                std::process::exit(1);
            }
        }
    }

    async fn run_fake_login(home: &Path, mode: &str, timeout: Duration) -> Result<(), ProviderError> {
        fs::write(home.join(CHILD_MODE), mode).unwrap();
        run_login(
            &std::env::current_exe().unwrap(),
            &["--exact", "codex_login::tests::fake_login_child", "--nocapture"],
            home,
            timeout,
        )
        .await
    }

    #[tokio::test]
    async fn the_child_gets_its_own_codex_home_and_this_process_keeps_its_own() {
        let home = TempDir::new("child-ok");
        let before = std::env::var_os("CODEX_HOME");
        run_fake_login(&home.0, "ok", Duration::from_secs(30))
            .await
            .unwrap();
        assert!(home.0.join("ran").is_file());
        assert_eq!(std::env::var_os("CODEX_HOME"), before);
    }

    #[tokio::test]
    async fn a_failing_child_yields_a_fixed_message_without_its_output() {
        let home = TempDir::new("child-fail");
        let error = run_fake_login(&home.0, "fail", Duration::from_secs(30))
            .await
            .unwrap_err();
        assert!(home.0.join("ran").is_file());
        assert_eq!(error.code, "login_failed");
        assert_display_safe(&error, &home.0);

        let missing = home.0.join("missing.exe");
        let error = run_login(&missing, &LOGIN_ARGS, &home.0, Duration::from_secs(5))
            .await
            .unwrap_err();
        assert_eq!(error.code, "login_failed");
        assert_display_safe(&error, &home.0);
    }

    #[tokio::test]
    async fn an_abandoned_login_is_stopped_at_the_timeout() {
        let home = TempDir::new("child-hang");
        let started = Instant::now();
        let error = run_fake_login(&home.0, "hang", Duration::from_secs(3))
            .await
            .unwrap_err();
        assert!(home.0.join("ran").is_file(), "the child was running");
        assert_eq!(error.code, "login_timeout");
        assert!(started.elapsed() < Duration::from_secs(30));
        assert_display_safe(&error, &home.0);
        // Windows refuses to remove a live process's working directory.
        fs::remove_dir_all(&home.0).expect("the child is gone");
    }

    #[tokio::test]
    async fn a_job_attachment_failure_kills_and_reaps_the_child() {
        let home = TempDir::new("job-fail");
        fs::write(home.0.join(CHILD_MODE), "hang").unwrap();
        let error = run_login_with::<()>(
            &std::env::current_exe().unwrap(),
            &["--exact", "codex_login::tests::fake_login_child", "--nocapture"],
            &home.0,
            Duration::from_secs(30),
            |_| Err(std::io::Error::other("simulated job failure")),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "login_failed");
        assert_display_safe(&error, &home.0);
        // Windows refuses to remove a live process's working directory.
        fs::remove_dir_all(&home.0).expect("the child is killed and reaped");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn closing_the_job_kills_the_child_while_a_grandchild_survives() {
        use windows_sys::Win32::{
            Foundation::WAIT_TIMEOUT,
            System::Threading::{
                OpenProcess, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW,
                CREATE_SUSPENDED, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
            },
        };

        struct ProcessCleanup(OwnedHandle);

        impl ProcessCleanup {
            fn open(pid: u32) -> Self {
                // SAFETY: `OpenProcess` returns a process handle we own and close on drop.
                let handle = unsafe {
                    OwnedHandle::checked(OpenProcess(
                        PROCESS_SYNCHRONIZE | PROCESS_TERMINATE,
                        0,
                        pid,
                    ))
                    .expect("open grandchild process")
                };
                Self(handle)
            }

            fn is_alive(&self) -> bool {
                // SAFETY: `self.0.0` is a valid process handle with PROCESS_SYNCHRONIZE.
                unsafe { WaitForSingleObject(self.0 .0, 0) == WAIT_TIMEOUT }
            }
        }

        impl Drop for ProcessCleanup {
            fn drop(&mut self) {
                // SAFETY: `self.0.0` is a valid process handle with PROCESS_TERMINATE | PROCESS_SYNCHRONIZE.
                unsafe {
                    TerminateProcess(self.0 .0, 1);
                    WaitForSingleObject(self.0 .0, 5_000);
                }
            }
        }

        let home = TempDir::new("job-breakaway");
        fs::write(home.0.join(CHILD_MODE), "spawn_grandchild").unwrap();

        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "codex_login::tests::fake_login_child",
                "--nocapture",
            ])
            .env("CODEX_HOME", &home.0)
            .current_dir(&home.0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);

        let mut child = command.spawn().unwrap();
        let job = attach_login_job(&child).expect("attach child to login job");

        let pid_file = home.0.join("grandchild/pid");
        let deadline = Instant::now() + Duration::from_secs(15);
        let grandchild_pid: u32 = loop {
            if let Ok(text) = fs::read_to_string(&pid_file) {
                if let Ok(pid) = text.trim().parse::<u32>() {
                    break pid;
                }
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for grandchild pid file"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        };

        let grandchild = ProcessCleanup::open(grandchild_pid);
        assert!(
            child.try_wait().unwrap().is_none(),
            "child must be alive before closing the job"
        );
        assert!(
            grandchild.is_alive(),
            "grandchild must be alive before closing the job"
        );

        // Closing the job handle must kill the child via KILL_ON_JOB_CLOSE
        // (Windows terminates processes on job close with exit code 0),
        // while the grandchild survives via SILENT_BREAKAWAY_OK.
        drop(job);

        tokio::time::timeout(Duration::from_secs(5), child.wait())
            .await
            .expect("child should die promptly when the job handle closes")
            .unwrap();
        assert!(
            !home.0.join("finished_normally").exists(),
            "child must be terminated mid-sleep by job close"
        );

        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            grandchild.is_alive(),
            "grandchild must survive when the login job closes"
        );

        // Terminate and reap the grandchild, then confirm no process holds the folder.
        drop(grandchild);
        fs::remove_dir_all(&home.0).expect("child and grandchild are both gone");
    }
}
