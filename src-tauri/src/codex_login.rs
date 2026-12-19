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
    sync::atomic::{AtomicBool, Ordering},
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

/// The npm platform package and target triple of this build's architecture.
#[cfg(target_arch = "aarch64")]
const NPM_PLATFORM: (&str, &str) = ("codex-win32-arm64", "aarch64-pc-windows-msvc");
#[cfg(not(target_arch = "aarch64"))]
const NPM_PLATFORM: (&str, &str) = ("codex-win32-x64", "x86_64-pc-windows-msvc");

static LOGIN_RUNNING: AtomicBool = AtomicBool::new(false);

/// Holds the single login slot and frees it on every exit path.
struct LoginSlot<'a>(&'a AtomicBool);

impl<'a> LoginSlot<'a> {
    fn acquire(running: &'a AtomicBool) -> Result<Self, ProviderError> {
        if running.swap(true, Ordering::AcqRel) {
            return Err(ProviderError::new(
                "login_in_progress",
                "A Codex login is already in progress. Finish it in the browser first.",
            ));
        }
        Ok(Self(running))
    }
}

impl Drop for LoginSlot<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Renews one configured account's login, then requests one quota refresh.
#[tauri::command]
pub async fn relogin_codex_account(
    handle: tauri::State<'_, RuntimeHandle>,
    account_id: String,
) -> Result<(), ProviderError> {
    // The same read the settings drawer uses: an unreadable account file must
    // not turn into a login against the default homes.
    let accounts = runtime::get_codex_accounts(handle.clone()).map_err(|_| {
        ProviderError::new(
            "codex_accounts_unavailable",
            "The Codex account settings could not be read.",
        )
    })?;
    let collides = codex_accounts::secondary_collides_with_primary(&accounts);
    relogin(
        &LOGIN_RUNNING,
        &accounts,
        collides,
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
    running: &AtomicBool,
    accounts: &[CodexAccountConfig],
    secondary_collides: bool,
    account_id: &str,
    resolve_executable: impl FnOnce() -> Option<PathBuf>,
    run: Run,
    refresh: impl FnOnce(),
) -> Result<(), ProviderError>
where
    Run: FnOnce(PathBuf, PathBuf) -> RunFuture,
    RunFuture: Future<Output = Result<(), ProviderError>>,
{
    let home = login_home(accounts, secondary_collides, account_id)?;
    let _slot = LoginSlot::acquire(running)?;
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

/// Finds the CLI's native executable: the global npm install, the standalone
/// installer's folder, then each PATH entry. Relative locations identify no
/// particular program and are skipped.
fn resolve_in(
    app_data: Option<&OsStr>,
    local_app_data: Option<&OsStr>,
    path: Option<&OsStr>,
) -> Option<PathBuf> {
    let npm = app_data.map(|dir| Path::new(dir).join("npm"));
    let standalone =
        local_app_data.map(|dir| Path::new(dir).join("Programs/OpenAI/Codex/bin"));
    let on_path = path.into_iter().flat_map(std::env::split_paths);
    npm.into_iter()
        .chain(standalone)
        .chain(on_path)
        .filter(|dir| dir.is_absolute())
        .find_map(|dir| {
            let direct = dir.join(EXECUTABLE_NAME);
            if direct.is_file() {
                return Some(direct);
            }
            npm_executable(&dir)
        })
}

/// The native executable inside an npm prefix's `@openai/codex` package. The
/// shims beside it are never used: they need a shell, and other tools replace
/// them with wrappers.
fn npm_executable(prefix: &Path) -> Option<PathBuf> {
    let (platform, triple) = NPM_PLATFORM;
    let scope = prefix.join("node_modules/@openai");
    let package = scope.join("codex");
    [
        package.join("node_modules/@openai").join(platform),
        scope.join(platform),
        package,
    ]
    .into_iter()
    .map(|root| root.join("vendor").join(triple).join("bin").join(EXECUTABLE_NAME))
    .find(|candidate| candidate.is_file())
}

async fn run_login(
    executable: &Path,
    args: &[&str],
    home: &Path,
    timeout: Duration,
) -> Result<(), ProviderError> {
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
    command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    let mut child = command.spawn().map_err(|_| {
        ProviderError::new("login_failed", "The Codex CLI could not be started.")
    })?;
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
    use std::{cell::Cell, fs, time::Instant};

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

    #[tokio::test]
    async fn success_logs_in_to_the_accounts_own_home_then_refreshes_once() {
        let home = TempDir::new("success");
        let running = AtomicBool::new(false);
        let refreshes = Cell::new(0);
        relogin(
            &running,
            &accounts_with_secondary_home(home.0.to_str().unwrap()),
            false,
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
        assert!(!running.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn a_failed_login_does_not_refresh_and_frees_the_slot() {
        let home = TempDir::new("failed");
        let running = AtomicBool::new(false);
        let error = relogin(
            &running,
            &accounts_with_secondary_home(home.0.to_str().unwrap()),
            false,
            SECONDARY_ACCOUNT_ID,
            || Some(PathBuf::from("fake-codex")),
            |_, _| async { Err(ProviderError::new("login_failed", "no")) },
            || panic!("a failed login must not refresh"),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "login_failed");
        assert!(!running.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn a_second_login_is_refused_while_one_is_pending() {
        let home = TempDir::new("concurrent");
        // An explicit primary home keeps this test off the real ~/.codex.
        let mut accounts = accounts_with_secondary_home(home.0.to_str().unwrap());
        let primary_home = TempDir::new("concurrent-primary");
        accounts[0].codex_home = primary_home.0.to_str().unwrap().to_string();
        let running = AtomicBool::new(false);
        let (finish, finished) = tokio::sync::oneshot::channel::<()>();

        let first = relogin(
            &running,
            &accounts,
            false,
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
                    &running,
                    &accounts,
                    false,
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
            assert!(running.load(Ordering::Acquire));
            finish.send(()).unwrap();
        };
        let (first, ()) = tokio::join!(first, second);
        first.unwrap();
        assert!(!running.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn a_missing_cli_is_reported_and_frees_the_slot() {
        let home = TempDir::new("no-cli");
        let running = AtomicBool::new(false);
        let error = relogin(
            &running,
            &accounts_with_secondary_home(home.0.to_str().unwrap()),
            false,
            SECONDARY_ACCOUNT_ID,
            || None,
            |_, _| async { panic!("nothing to run") },
            || panic!("nothing to refresh"),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "codex_not_installed");
        assert!(!running.load(Ordering::Acquire));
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
    fn resolves_the_native_executable_and_never_a_shim_or_relative_path() {
        let root = TempDir::new("resolve");
        let (platform, triple) = NPM_PLATFORM;
        let native = |package: PathBuf| {
            package.join("vendor").join(triple).join("bin").join(EXECUTABLE_NAME)
        };
        let roaming = root.0.join("roaming");
        let npm = roaming.join("npm");
        for shim in ["codex", "codex.cmd", "codex.ps1"] {
            touch(&npm.join(shim));
        }
        touch(&npm.join("node_modules/@openai/codex/bin/codex.js"));
        assert_eq!(resolve_in(Some(roaming.as_os_str()), None, Some(npm.as_os_str())), None);

        let path_dir = root.0.join("path");
        let on_path = path_dir.join(EXECUTABLE_NAME);
        touch(&on_path);
        let path = std::env::join_paths([Path::new("relative"), &npm, &path_dir]).unwrap();
        assert_eq!(resolve_in(None, None, Some(&path)), Some(on_path));

        let local = root.0.join("local");
        let standalone = local.join("Programs/OpenAI/Codex/bin").join(EXECUTABLE_NAME);
        touch(&standalone);
        assert_eq!(
            resolve_in(Some(roaming.as_os_str()), Some(local.as_os_str()), Some(&path)),
            Some(standalone)
        );

        // Least to most preferred package layout.
        for package in [
            npm.join("node_modules/@openai/codex"),
            npm.join("node_modules/@openai").join(platform),
            npm.join("node_modules/@openai/codex/node_modules/@openai").join(platform),
        ] {
            let executable = native(package);
            touch(&executable);
            assert_eq!(
                resolve_in(Some(roaming.as_os_str()), Some(local.as_os_str()), Some(&path)),
                Some(executable)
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
        match mode.as_str() {
            "ok" => {}
            "hang" => std::thread::sleep(Duration::from_secs(60)),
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
        run_fake_login(&home.0, "ok", Duration::from_secs(30)).await.unwrap();
        assert!(home.0.join("ran").is_file());
        assert_eq!(std::env::var_os("CODEX_HOME"), before);
    }

    #[tokio::test]
    async fn a_failing_child_yields_a_fixed_message_without_its_output() {
        let home = TempDir::new("child-fail");
        let error = run_fake_login(&home.0, "fail", Duration::from_secs(30)).await.unwrap_err();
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
        let error = run_fake_login(&home.0, "hang", Duration::from_secs(3)).await.unwrap_err();
        assert!(home.0.join("ran").is_file(), "the child was running");
        assert_eq!(error.code, "login_timeout");
        assert!(started.elapsed() < Duration::from_secs(30));
        assert_display_safe(&error, &home.0);
        // Windows refuses to remove a live process's working directory.
        fs::remove_dir_all(&home.0).expect("the child is gone");
    }
}
