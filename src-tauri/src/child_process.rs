//! Shared launch guard for the child processes this app starts (the Qwen
//! Bailian CLI's Node launch, the Claude CLI ping, the Codex CLI login).
//!
//! Every executable and script these launchers run must live at an absolute
//! path on a LOCAL FIXED drive: no UNC paths (\\server\share — a network
//! share the machine does not control), no device paths (\\.\), no
//! drive-relative paths (C:foo — resolves against the drive's current
//! directory, not a fixed location), and no relative paths. A program on a
//! removable or network drive could be swapped between resolution and
//! launch; a fixed local drive is the boundary this app can reason about.
//!
//! Existing valid installs keep working: the npm, pnpm, standalone and PATH
//! locations all resolve to drive-letter paths on the system drive, and the
//! lookup order is unchanged — this guard only filters candidates. Verbatim
//! "\\?\"-prefixed drive paths are accepted because Rust's fs::canonicalize
//! produces them and pnpm's store resolution relies on them; a verbatim UNC
//! path (\\?\UNC\server\share) is still refused.

use std::path::Path;

/// GetDriveTypeW result for a local fixed disk. The value is frozen by the
/// Windows SDK (DRIVE_FIXED = 3); windows-sys 0.61 gates the named constant
/// behind a feature this crate does not otherwise need, so it is defined
/// here instead of widening the feature set for one constant.
#[cfg(windows)]
const DRIVE_FIXED: u32 = 3;

/// Whether `path` is an absolute drive-letter path on a local fixed drive.
#[cfg(windows)]
pub(crate) fn is_local_fixed_drive_path(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    let backslash = u16::from(b'\\');
    // Strip an optional verbatim "\\?\" prefix (fs::canonicalize produces
    // these; pnpm resolution relies on them), but refuse a verbatim UNC path
    // ("\\?\UNC\server\share") — it is a network path like plain UNC.
    let mut start = 0usize;
    if wide.len() >= 4
        && wide[0] == backslash
        && wide[1] == backslash
        && wide[2] == u16::from(b'?')
        && wide[3] == backslash
    {
        let rest = &wide[4..];
        let is_unc = rest.len() >= 4
            && rest[0..4]
                .iter()
                .map(|unit| u8::try_from(*unit).unwrap_or(0).to_ascii_uppercase())
                .eq(b"UNC\\".iter().copied());
        if is_unc {
            return false;
        }
        start = 4;
    }
    let wide = &wide[start..];
    // Drive-letter absolute paths start with X:\ or X:/ — exactly three
    // characters before the rest. Anything else (plain UNC, device namespace,
    // drive-relative C:foo, relative) is refused here without consulting the
    // drive type.
    if wide.len() < 3 {
        return false;
    }
    let letter = wide[0];
    let is_letter = (letter >= u16::from(b'A') && letter <= u16::from(b'Z'))
        || (letter >= u16::from(b'a') && letter <= u16::from(b'z'));
    if !is_letter || wide[1] != u16::from(b':') {
        return false;
    }
    if wide[2] != backslash && wide[2] != u16::from(b'/') {
        return false;
    }
    if !path.is_absolute() {
        return false;
    }
    // The drive's type must be a local fixed disk. GetDriveTypeW wants a
    // null-terminated root path ("C:\").
    let mut root: Vec<u16> = wide[..3].to_vec();
    root.push(0);
    let drive_type =
        unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(root.as_ptr()) };
    drive_type == DRIVE_FIXED
}

/// Whether `path` is an absolute drive-letter path on a local fixed drive.
///
/// The app ships for Windows; on other platforms only the absolute-path half
/// of the contract can be checked (there is no drive-type query), so the
/// guard degrades to `is_absolute` there.
#[cfg(not(windows))]
pub(crate) fn is_local_fixed_drive_path(path: &Path) -> bool {
    path.is_absolute()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn relative_and_drive_relative_paths_are_refused() {
        assert!(!is_local_fixed_drive_path(Path::new("node.exe")));
        assert!(!is_local_fixed_drive_path(Path::new("bin/node.exe")));
        assert!(!is_local_fixed_drive_path(Path::new("C:node.exe")));
        assert!(!is_local_fixed_drive_path(Path::new("")));
    }

    #[cfg(windows)]
    #[test]
    fn unc_and_device_paths_are_refused() {
        assert!(!is_local_fixed_drive_path(Path::new("\\\\server\\share\\node.exe")));
        assert!(!is_local_fixed_drive_path(Path::new("\\\\?\\UNC\\server\\share\\node.exe")));
        assert!(!is_local_fixed_drive_path(Path::new("\\\\?\\unc\\server\\share\\node.exe")));
        assert!(!is_local_fixed_drive_path(Path::new("\\\\.\\pipe\\node")));
    }

    #[cfg(windows)]
    #[test]
    fn the_verdict_matches_the_drive_type_query() {
        // Wiring check that does not assume this machine's drive layout: the
        // guard's verdict for a real path equals a direct GetDriveTypeW call
        // on the same drive.
        use std::os::windows::ffi::OsStrExt;
        let exe = std::env::current_exe().expect("current exe");
        let wide: Vec<u16> = exe.as_os_str().encode_wide().collect();
        let mut root: Vec<u16> = wide[..3].to_vec();
        root.push(0);
        let drive_type =
            unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(root.as_ptr()) };
        assert_eq!(
            is_local_fixed_drive_path(&exe),
            drive_type == DRIVE_FIXED,
            "the guard must agree with GetDriveTypeW for {exe:?}"
        );
        // A syntactically valid drive-letter path on a nonexistent drive is
        // not fixed (GetDriveTypeW returns DRIVE_NO_ROOT_DIR / DRIVE_UNKNOWN).
        assert!(!is_local_fixed_drive_path(Path::new("Q:\\nonexistent\\node.exe")));
    }

    #[cfg(windows)]
    #[test]
    fn verbatim_drive_paths_are_accepted_like_plain_ones() {
        // fs::canonicalize returns "\\?\"-prefixed paths; pnpm's store
        // resolution depends on accepting them. The verdict must match the
        // plain form of the same path.
        let exe = std::env::current_exe().expect("current exe");
        let plain = exe.to_string_lossy().to_string();
        let verbatim = format!("\\\\?\\{plain}");
        assert_eq!(
            is_local_fixed_drive_path(Path::new(&verbatim)),
            is_local_fixed_drive_path(&exe),
            "verbatim and plain forms of {plain} must agree"
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn absolute_paths_are_accepted_off_windows() {
        assert!(is_local_fixed_drive_path(Path::new("/usr/bin/node")));
    }
}
