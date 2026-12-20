use super::{observation, request, Failure, Observation};
use chrono::Utc;
use std::{
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    mem::size_of,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::{FileExt, MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    ptr::{null, null_mut},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;
use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_BROKEN_PIPE, HANDLE, INVALID_HANDLE_VALUE},
    Security::{
        Cryptography::{
            szOID_CERT_STRONG_SIGN_OS_1, szOID_COMMON_NAME, szOID_DEVICE_SERIAL_NUMBER,
            szOID_EV_RDN_COUNTRY, szOID_EV_RDN_STATE_OR_PROVINCE, szOID_ORGANIZATION_NAME,
            CertGetNameStringW, CERT_CONTEXT, CERT_NAME_ATTR_TYPE,
            CERT_STRONG_SIGN_OID_INFO_CHOICE, CERT_STRONG_SIGN_PARA, CERT_STRONG_SIGN_PARA_0,
        },
        WinTrust::{
            WTHelperGetProvCertFromChain, WTHelperGetProvSignerFromChain,
            WTHelperProvDataFromStateData, WinVerifyTrust, WINTRUST_ACTION_GENERIC_VERIFY_V2,
            WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO, WINTRUST_SIGNATURE_SETTINGS,
            WSS_VERIFY_SPECIFIC, WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE,
            WTD_DISABLE_MD2_MD4, WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT, WTD_REVOKE_WHOLECHAIN,
            WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE,
        },
    },
    Storage::FileSystem::{
        FileIdInfo, GetDriveTypeW, GetFileInformationByHandleEx, GetFinalPathNameByHandleW,
        FILE_ATTRIBUTE_OFFLINE, FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,
        FILE_ATTRIBUTE_RECALL_ON_OPEN, FILE_ID_INFO, FILE_SHARE_READ, VOLUME_NAME_DOS,
        VOLUME_NAME_GUID,
    },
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
            OpenThread, QueryFullProcessImageNameW, ResumeThread, WaitForSingleObject,
            CREATE_NO_WINDOW, CREATE_SUSPENDED, PROCESS_NAME_NATIVE, THREAD_SUSPEND_RESUME,
        },
    },
};

// Oldest build whose control-only behavior was observed. This is a floor, not
// a pin: later builds pass on signature and identity, then face the strict
// response checks in `observation`.
const OLDEST_VERSION: [u16; 4] = [2, 1, 330, 0];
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

// `image` is the open, verified file this process must be running.
fn capture(
    mut command: Command,
    image: &File,
    input: &str,
    timeout: Duration,
) -> io::Result<Vec<u8>> {
    let deadline = Instant::now() + timeout;
    let job = job()?;
    let mut child = command
        .creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let started = require_image(&child, image).and_then(|()| attach_and_resume(&job, &child));
    if let Err(error) = started {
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

fn wide(text: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain([0]).collect()
}

/// Drops the placeholder values of filesystems without stable ids: two
/// different files would share them. Same rule as the Codex home identity.
fn stable_id(serial: u64, id: u128) -> Option<(u64, u128)> {
    (serial != 0 && id != 0 && id != u128::from(u64::MAX) && id != u128::MAX)
        .then_some((serial, id))
}

fn file_id(file: &File) -> io::Result<(u64, u128)> {
    let mut info = FILE_ID_INFO::default();
    // SAFETY: the file is open and the buffer matches the requested class.
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle().cast(),
            FileIdInfo,
            (&mut info as *mut FILE_ID_INFO).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    stable_id(
        info.VolumeSerialNumber,
        u128::from_le_bytes(info.FileId.Identifier),
    )
    .ok_or_else(|| io::Error::other("volume reports no stable file id"))
}

/// Requires the still suspended child to run the verified file. This closes
/// the gap between verifying a handle and launching by path: redirected paths
/// and debugger substitutions end here, before any child code runs.
fn require_image(child: &Child, image: &File) -> io::Result<()> {
    let mut name = vec![0u16; 32_768];
    let mut length = name.len() as u32;
    // SAFETY: the child handle is live and `length` is the buffer capacity.
    if unsafe {
        QueryFullProcessImageNameW(
            child.as_raw_handle().cast(),
            PROCESS_NAME_NATIVE,
            name.as_mut_ptr(),
            &mut length,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // The native device path does not depend on drive letter mappings.
    let mut path = OsString::from(r"\\?\GLOBALROOT");
    path.push(OsString::from_wide(&name[..length as usize]));
    if file_id(&File::open(path)?)? != file_id(image)? {
        return Err(io::Error::other("started image is not the verified file"));
    }
    Ok(())
}

/// Legal identity in the subject of the signing certificate.
#[derive(Debug, Clone, PartialEq)]
struct Publisher {
    common_name: String,
    organization: String,
    registration: String,
    jurisdiction_state: String,
    jurisdiction_country: String,
}

impl Publisher {
    /// Anthropic's extended-validation identity. The company registration
    /// survives certificate renewal and CA changes, and distinguishes a
    /// same-named company registered elsewhere.
    fn is_anthropic(&self) -> bool {
        self.common_name == "Anthropic, PBC"
            && self.organization == "Anthropic, PBC"
            && self.registration == "4860621"
            && self.jurisdiction_state == "Delaware"
            && self.jurisdiction_country == "US"
    }
}

/// Product identity from the version resource, which the signature covers.
#[derive(Debug, Clone, PartialEq)]
struct Product {
    name: String,
    description: String,
    company: String,
    version: [u16; 4],
}

impl Product {
    fn is_supported_claude_code(&self) -> bool {
        self.name == "Claude Code"
            && self.description == "Claude Code"
            && self.company == "Anthropic PBC"
            && self.version >= OLDEST_VERSION
    }
}

/// Reads the certificate subject. The caller keeps `certificate` alive.
unsafe fn publisher(certificate: *const CERT_CONTEXT) -> Publisher {
    let attribute = |oid: *const u8| {
        let mut text = [0u16; 256];
        // SAFETY: live certificate, static OID string and a sized buffer. The
        // returned length includes the terminator; overlong names truncate
        // and then fail the exact comparison.
        let length = unsafe {
            CertGetNameStringW(
                certificate,
                CERT_NAME_ATTR_TYPE,
                0,
                oid.cast(),
                text.as_mut_ptr(),
                text.len() as u32,
            )
        } as usize;
        String::from_utf16_lossy(&text[..length.saturating_sub(1).min(text.len())])
    };
    Publisher {
        common_name: attribute(szOID_COMMON_NAME),
        organization: attribute(szOID_ORGANIZATION_NAME),
        registration: attribute(szOID_DEVICE_SERIAL_NUMBER),
        jurisdiction_state: attribute(szOID_EV_RDN_STATE_OR_PROVINCE),
        jurisdiction_country: attribute(szOID_EV_RDN_COUNTRY),
    }
}

/// Validates the embedded Authenticode signature of the open file against the
/// Windows trust policy and returns the publisher of that same signature.
///
/// Trust data comes from local stores and caches only, so a click sends no
/// extra network request and cannot stall on one. A certificate known to be
/// revoked is rejected; unavailable revocation data follows Windows policy.
fn trusted_publisher(path: &Path, file: &File) -> Option<Publisher> {
    let path = wide(path);
    let mut subject = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: path.as_ptr(),
        hFile: file.as_raw_handle().cast(),
        ..Default::default()
    };
    let mut strong = CERT_STRONG_SIGN_PARA {
        cbSize: size_of::<CERT_STRONG_SIGN_PARA>() as u32,
        dwInfoChoice: CERT_STRONG_SIGN_OID_INFO_CHOICE,
        Anonymous: CERT_STRONG_SIGN_PARA_0 {
            pszOID: szOID_CERT_STRONG_SIGN_OS_1.cast_mut(),
        },
    };
    let mut settings = WINTRUST_SIGNATURE_SETTINGS {
        cbStruct: size_of::<WINTRUST_SIGNATURE_SETTINGS>() as u32,
        dwIndex: 0,
        dwFlags: WSS_VERIFY_SPECIFIC,
        pCryptoPolicy: &mut strong,
        ..Default::default()
    };
    let mut data = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_WHOLECHAIN,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 {
            pFile: &mut subject,
        },
        dwStateAction: WTD_STATEACTION_VERIFY,
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL
            | WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT
            | WTD_DISABLE_MD2_MD4,
        pSignatureSettings: &mut settings,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: every structure outlives both calls. The signer pointers belong
    // to the provider state, are null-checked, and are read before it closes.
    unsafe {
        let window = INVALID_HANDLE_VALUE; // No interactive user.
        let status = WinVerifyTrust(
            window,
            &mut action,
            (&mut data as *mut WINTRUST_DATA).cast(),
        );
        let signer = (status == 0)
            .then(|| WTHelperProvDataFromStateData(data.hWVTStateData))
            .filter(|state| !state.is_null())
            .map(|state| WTHelperGetProvSignerFromChain(state, 0, 0, 0))
            .filter(|signer| !signer.is_null())
            .map(|signer| WTHelperGetProvCertFromChain(signer, 0))
            .filter(|leaf| !leaf.is_null() && !(**leaf).pCert.is_null())
            .map(|leaf| publisher((*leaf).pCert));
        data.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrust(
            window,
            &mut action,
            (&mut data as *mut WINTRUST_DATA).cast(),
        );
        signer
    }
}

fn u16_at(bytes: &[u8], offset: usize) -> Option<u16> {
    let bytes = bytes.get(offset..offset.checked_add(2)?)?;
    Some(u16::from_le_bytes(bytes.try_into().ok()?))
}

fn u32_at(bytes: &[u8], offset: usize) -> Option<u32> {
    let bytes = bytes.get(offset..offset.checked_add(4)?)?;
    Some(u32::from_le_bytes(bytes.try_into().ok()?))
}

/// Positioned read from the open handle. `None` when the range is not there.
fn read_at(file: &File, offset: u64, length: usize) -> Option<Vec<u8>> {
    let mut bytes = vec![0; length];
    let mut filled = 0;
    while filled < length {
        match file.seek_read(&mut bytes[filled..], offset.checked_add(filled as u64)?) {
            Ok(count) if count > 0 => filled += count,
            _ => return None,
        }
    }
    Some(bytes)
}

/// The mapped sections of a 64-bit PE file, read from its open handle.
struct Sections<'a> {
    file: &'a File,
    /// Virtual address, file offset and file size.
    ranges: Vec<(u32, u32, u32)>,
}

impl Sections<'_> {
    fn read(&self, address: u32, length: usize) -> Option<Vec<u8>> {
        let (start, offset, _) = self.ranges.iter().find(|(start, _, size)| {
            address
                .checked_sub(*start)
                .is_some_and(|inside| u64::from(inside) + length as u64 <= u64::from(*size))
        })?;
        read_at(
            self.file,
            u64::from(*offset) + u64::from(address - start),
            length,
        )
    }

    /// Identifiers and targets of one resource directory.
    fn entries(&self, directory: u32) -> Option<Vec<(u32, u32)>> {
        let header = self.read(directory, 16)?;
        let count = usize::from(u16_at(&header, 12)?) + usize::from(u16_at(&header, 14)?);
        let table = self.read(directory.checked_add(16)?, count * 8)?;
        (0..count)
            .map(|index| Some((u32_at(&table, index * 8)?, u32_at(&table, index * 8 + 4)?)))
            .collect()
    }
}

/// Reads the only version resource of a PE file. It uses the open handle and
/// nothing else: no path is looked up, no `.mui` satellite file is consulted
/// and the file is not mapped as code.
fn version_resource(file: &File) -> Option<Vec<u8>> {
    const RT_VERSION: u32 = 16;
    const SUBDIRECTORY: u32 = 1 << 31;
    const SIZE_LIMIT: usize = 64 * 1024;

    let dos = read_at(file, 0, 64)?;
    if !dos.starts_with(b"MZ") {
        return None;
    }
    let pe = u64::from(u32_at(&dos, 60)?);
    let header = read_at(file, pe, 24)?;
    if !header.starts_with(b"PE\0\0") {
        return None;
    }
    let section_count = usize::from(u16_at(&header, 6)?);
    let optional_size = usize::from(u16_at(&header, 20)?);
    let optional = read_at(file, pe + 24, optional_size)?;
    // PE32+ with a resource data directory.
    if u16_at(&optional, 0)? != 0x20b || u32_at(&optional, 108)? < 3 {
        return None;
    }
    let root = u32_at(&optional, 128)?;
    let table = read_at(file, pe + 24 + optional_size as u64, section_count * 40)?;
    let sections = Sections {
        file,
        ranges: table
            .chunks_exact(40)
            .map(|row| Some((u32_at(row, 12)?, u32_at(row, 20)?, u32_at(row, 16)?)))
            .collect::<Option<_>>()?,
    };

    let only = |entries: Vec<(u32, u32)>| match entries[..] {
        [(_, target)] => Some(target),
        _ => None,
    };
    let below = |target: u32| {
        (target & SUBDIRECTORY != 0)
            .then(|| root.checked_add(target & !SUBDIRECTORY))
            .flatten()
    };
    let mut types = sections.entries(root)?;
    types.retain(|(id, _)| *id == RT_VERSION);
    // One version type, one name and one language.
    let name = only(sections.entries(below(only(types)?)?)?)?;
    let data = only(sections.entries(below(name)?)?)?;
    if data & SUBDIRECTORY != 0 {
        return None;
    }
    let data = sections.read(root.checked_add(data)?, 16)?;
    let size = u32_at(&data, 4)? as usize;
    (size <= SIZE_LIMIT).then(|| sections.read(u32_at(&data, 0)?, size))?
}

/// One node of the nested version-resource format.
struct VersionNode<'a> {
    key: String,
    value: &'a [u8],
    children: &'a [u8],
}

/// Splits sibling nodes. Every node starts at a multiple of four bytes.
fn version_nodes(mut bytes: &[u8]) -> Option<Vec<VersionNode<'_>>> {
    let mut nodes = Vec::new();
    while bytes.iter().any(|byte| *byte != 0) {
        let length = usize::from(u16_at(bytes, 0)?);
        let node = bytes.get(..length)?;
        let units = usize::from(u16_at(node, 2)?);
        let value_size = if u16_at(node, 4)? == 1 {
            units * 2
        } else {
            units
        };
        let mut key = Vec::new();
        let mut end = 6;
        loop {
            let unit = u16_at(node, end)?;
            end += 2;
            if unit == 0 {
                break;
            }
            key.push(unit);
        }
        let start = end.next_multiple_of(4);
        let value = if value_size == 0 {
            &[]
        } else {
            node.get(start..start + value_size)?
        };
        nodes.push(VersionNode {
            key: String::from_utf16(&key).ok()?,
            value,
            children: node
                .get((start + value_size).next_multiple_of(4)..)
                .unwrap_or(&[]),
        });
        bytes = bytes.get(length.next_multiple_of(4)..).unwrap_or(&[]);
    }
    Some(nodes)
}

/// Parses a version resource. Exactly one string table and one value per name
/// are accepted, so no second value can disagree with the checked one.
fn parse_product(resource: &[u8]) -> Option<Product> {
    fn one<'a, 'b>(nodes: &'b [VersionNode<'a>], key: &str) -> Option<&'b VersionNode<'a>> {
        let mut matches = nodes.iter().filter(|node| node.key == key);
        matches.next().filter(|_| matches.next().is_none())
    }
    let root = version_nodes(resource)?;
    let root = one(&root, "VS_VERSION_INFO")?;
    // VS_FIXEDFILEINFO: signature, structure version, file version.
    if root.value.len() != 52 || u32_at(root.value, 0)? != 0xFEEF_04BD {
        return None;
    }
    let (high, low) = (u32_at(root.value, 8)?, u32_at(root.value, 12)?);
    let sections = version_nodes(root.children)?;
    let tables = version_nodes(one(&sections, "StringFileInfo")?.children)?;
    let [table] = &tables[..] else {
        return None;
    };
    let strings = version_nodes(table.children)?;
    let text = |name: &str| {
        let units: Vec<u16> = one(&strings, name)?
            .value
            .chunks_exact(2)
            .map(|unit| u16::from_le_bytes([unit[0], unit[1]]))
            .collect();
        String::from_utf16(units.strip_suffix(&[0]).unwrap_or(&units)).ok()
    };
    Some(Product {
        name: text("ProductName")?,
        description: text("FileDescription")?,
        company: text("CompanyName")?,
        version: [
            (high >> 16) as u16,
            high as u16,
            (low >> 16) as u16,
            low as u16,
        ],
    })
}

/// Product identity of exactly the open file.
fn product(file: &File) -> Option<Product> {
    parse_product(&version_resource(file)?)
}

fn final_path(file: &File, volume_name: u32) -> io::Result<PathBuf> {
    let mut name = vec![0u16; 32_768];
    // SAFETY: the file is open and the buffer length is exact.
    let length = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle().cast(),
            name.as_mut_ptr(),
            name.len() as u32,
            volume_name,
        )
    } as usize;
    if length == 0 || length >= name.len() {
        return Err(io::Error::last_os_error());
    }
    Ok(OsString::from_wide(&name[..length]).into())
}

/// The `\\?\Volume{...}\` root of a volume path.
fn volume_root(path: &Path) -> Option<String> {
    let path = path.to_str()?;
    let end = path.strip_prefix(r"\\?\Volume{")?.find(r"}\")?;
    Some(path[..r"\\?\Volume{".len() + end + 2].to_owned())
}

/// Accepts only files on a fixed local volume whose content is present. The
/// open handle decides, so UNC paths, mapped drives and links to either are
/// excluded alike: remote filesystems have no local volume name.
fn is_local(file: &File) -> bool {
    const DRIVE_FIXED: u32 = 3;
    const NOT_PRESENT: u32 = FILE_ATTRIBUTE_OFFLINE
        | FILE_ATTRIBUTE_RECALL_ON_OPEN
        | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;
    let present = file
        .metadata()
        .is_ok_and(|data| data.is_file() && data.file_attributes() & NOT_PRESENT == 0);
    let root = final_path(file, VOLUME_NAME_GUID)
        .ok()
        .and_then(|path| volume_root(&path));
    // SAFETY: the root is a terminated volume name.
    present && root.is_some_and(|root| unsafe { GetDriveTypeW(wide(root).as_ptr()) } == DRIVE_FIXED)
}

/// A verified executable. The open handle shares reads only, so the file
/// cannot be written, replaced or renamed until this value is dropped.
#[derive(Debug)]
struct VerifiedCli {
    path: PathBuf,
    file: File,
}

/// Verifies one file without running it. Every uncertainty is a rejection.
fn verify_executable(candidate: &Path) -> Result<VerifiedCli, Failure> {
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(candidate)
        .map_err(|_| Failure::UnsupportedCli)?;
    // Links are resolved from the held handle, not looked up again.
    let path = final_path(&file, VOLUME_NAME_DOS).map_err(|_| Failure::UnsupportedCli)?;
    // Location and identity come first: nothing is read from a remote file,
    // and a file that could not be matched to its process is never started.
    let trusted = is_local(&file)
        && file_id(&file).is_ok()
        && trusted_publisher(&path, &file).is_some_and(|signer| signer.is_anthropic())
        && product(&file).is_some_and(|product| product.is_supported_claude_code());
    if !trusted {
        return Err(Failure::UnsupportedCli);
    }
    Ok(VerifiedCli { path, file })
}

fn verified_cli() -> Result<VerifiedCli, Failure> {
    if has_route_override() {
        return Err(Failure::UnsupportedRoute);
    }
    let executable =
        crate::claude_cli::resolve_claude_executable().ok_or(Failure::UnsupportedCli)?;
    verify_executable(&executable)
}

pub(super) fn read_once() -> Result<Observation, Failure> {
    let cli = verified_cli()?;
    let scratch = Scratch::create().map_err(|_| Failure::Unavailable)?;
    let id = Uuid::new_v4();
    let mut command = Command::new(&cli.path);
    command
        .current_dir(&scratch.0)
        .args(ARGS)
        .env("ENABLE_CLAUDEAI_MCP_SERVERS", "false");
    let output =
        capture(command, &cli.file, &request(id), IO_TIMEOUT).map_err(|_| Failure::Unavailable)?;
    let received = Utc::now();
    let stdout = std::str::from_utf8(&output).map_err(|_| Failure::Unavailable)?;
    observation(stdout, id, received)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cmd_exe() -> PathBuf {
        PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join(r"System32\cmd.exe")
    }

    fn run(script: &str, timeout: Duration) -> io::Result<Vec<u8>> {
        let mut command = Command::new(cmd_exe());
        command.args(["/d", "/c"]).raw_arg(script);
        capture(command, &File::open(cmd_exe()).unwrap(), "", timeout)
    }

    #[test]
    fn captures_output_and_requires_successful_clean_exit() {
        let limit = Duration::from_secs(3);
        let output = run("echo native-fixture", limit).unwrap();
        assert_eq!(String::from_utf8(output).unwrap().trim(), "native-fixture");
        assert!(run("exit /b 7", limit).is_err());
        assert!(run("echo private 1>&2", limit).is_err());
    }

    #[test]
    fn limits_output_and_execution_time() {
        assert!(run(
            "for /L %i in (1,1,100000) do @echo fixture",
            Duration::from_secs(3),
        )
        .is_err_and(|error| error.kind() == io::ErrorKind::Other));
        assert_eq!(
            run(
                "for /L %i in (1,1,2147483647) do @rem hold",
                Duration::from_millis(300)
            )
            .unwrap_err()
            .kind(),
            io::ErrorKind::TimedOut,
        );
    }

    #[test]
    fn a_process_running_another_image_is_never_resumed() {
        let folder = Scratch::create().unwrap();
        let marker = folder.0.join("ran");
        let mut command = Command::new(cmd_exe());
        command
            .current_dir(&folder.0)
            .args(["/d", "/c"])
            .raw_arg("echo ran>ran");
        let other = File::open(std::env::current_exe().unwrap()).unwrap();
        let error = capture(command, &other, "", Duration::from_secs(3)).unwrap_err();
        assert_eq!(error.to_string(), "started image is not the verified file");
        assert!(!marker.exists());
    }

    fn anthropic() -> Publisher {
        Publisher {
            common_name: "Anthropic, PBC".into(),
            organization: "Anthropic, PBC".into(),
            registration: "4860621".into(),
            jurisdiction_state: "Delaware".into(),
            jurisdiction_country: "US".into(),
        }
    }

    fn claude_code(version: [u16; 4]) -> Product {
        Product {
            name: "Claude Code".into(),
            description: "Claude Code".into(),
            company: "Anthropic PBC".into(),
            version,
        }
    }

    #[test]
    fn publisher_requires_every_part_of_the_legal_identity() {
        assert!(anthropic().is_anthropic());
        let changes: [fn(&mut Publisher); 8] = [
            |p| p.common_name = "Anthropic".into(),
            |p| p.organization = "anthropic, pbc".into(),
            |p| p.organization = "Anthropic, PBC Ltd".into(),
            |p| p.organization = "Anthropic, PBC\0".into(),
            |p| p.registration = "10243537".into(),
            |p| p.registration.clear(),
            |p| p.jurisdiction_state = "Nevada".into(),
            |p| p.jurisdiction_country = "GB".into(),
        ];
        for change in changes {
            let mut publisher = anthropic();
            change(&mut publisher);
            assert!(!publisher.is_anthropic(), "{publisher:?}");
        }
    }

    #[test]
    fn product_accepts_upgrades_but_not_other_products_or_older_builds() {
        for version in [[2, 1, 330, 0], [2, 1, 351, 0], [2, 2, 0, 0], [3, 0, 0, 0]] {
            assert!(claude_code(version).is_supported_claude_code());
        }
        for version in [[0; 4], [2, 1, 329, 9], [2, 0, 999, 0], [1, 9, 999, 0]] {
            assert!(!claude_code(version).is_supported_claude_code());
        }
        let changes: [fn(&mut Product); 4] = [
            |p| p.name = "Claude".into(),
            |p| p.name = "Claude Code Helper".into(),
            |p| p.description = "Claude".into(),
            |p| p.company = "Microsoft Corporation".into(),
        ];
        for change in changes {
            let mut product = claude_code([2, 1, 351, 0]);
            change(&mut product);
            assert!(!product.is_supported_claude_code(), "{product:?}");
        }
    }

    #[test]
    fn placeholder_file_ids_identify_nothing() {
        assert_eq!(stable_id(7, 9), Some((7, 9)));
        for (serial, id) in [
            (0, 9),
            (7, 0),
            (7, u128::from(u64::MAX)),
            (7, u128::MAX),
            (0, 0),
        ] {
            assert_eq!(stable_id(serial, id), None, "{serial} {id}");
        }
        let cmd = file_id(&File::open(cmd_exe()).unwrap()).unwrap();
        let other = file_id(&File::open(std::env::current_exe().unwrap()).unwrap()).unwrap();
        assert_ne!(cmd, other);
    }

    #[test]
    fn only_local_volume_names_have_a_root() {
        let guid = r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\";
        assert_eq!(
            volume_root(Path::new(&format!(r"{guid}a}}\claude.exe"))).as_deref(),
            Some(guid)
        );
        for path in [
            r"\\?\UNC\server\share\claude.exe",
            r"\\server\share\claude.exe",
            r"\\?\Z:\claude.exe",
            r"Z:\claude.exe",
            r"\\?\Volume{unterminated",
        ] {
            assert_eq!(volume_root(Path::new(path)), None, "{path}");
        }
        assert!(is_local(&File::open(cmd_exe()).unwrap()));
    }

    #[test]
    fn product_follows_the_open_file_when_its_path_is_replaced() {
        let folder = std::env::temp_dir().join(format!("limitscope-trust-{}", Uuid::new_v4()));
        fs::create_dir(&folder).unwrap();
        let path = folder.join("claude.exe");
        fs::copy(cmd_exe(), &path).unwrap();
        // This handle allows renames, unlike the one used for verification.
        let file = File::open(&path).unwrap();
        fs::rename(&path, folder.join("moved.exe")).unwrap();
        fs::write(&path, b"substitute").unwrap();
        let original = product(&file);
        let substitute = product(&File::open(&path).unwrap());
        drop(file);
        fs::remove_dir_all(&folder).unwrap();
        assert_eq!(original.unwrap().company, "Microsoft Corporation");
        assert!(substitute.is_none());
    }

    fn version_node(key: &str, text: bool, value: &[u8], children: &[Vec<u8>]) -> Vec<u8> {
        let pad = |bytes: &mut Vec<u8>| bytes.resize(bytes.len().next_multiple_of(4), 0);
        let units = if text { value.len() / 2 } else { value.len() } as u16;
        let mut node = vec![0, 0];
        node.extend(units.to_le_bytes());
        node.extend(u16::from(text).to_le_bytes());
        node.extend(wide(key).iter().flat_map(|unit| unit.to_le_bytes()));
        pad(&mut node);
        node.extend(value);
        for child in children {
            pad(&mut node);
            node.extend(child);
        }
        let length = (node.len() as u16).to_le_bytes();
        node[..2].copy_from_slice(&length);
        node
    }

    fn string(key: &str, value: &str) -> Vec<u8> {
        let value: Vec<u8> = wide(value).iter().flat_map(|u| u.to_le_bytes()).collect();
        version_node(key, true, &value, &[])
    }

    fn version_info(tables: &[Vec<u8>]) -> Vec<u8> {
        let mut fixed = [0u8; 52];
        fixed[..4].copy_from_slice(&0xFEEF_04BDu32.to_le_bytes());
        fixed[8..12].copy_from_slice(&0x0002_0001u32.to_le_bytes());
        fixed[12..16].copy_from_slice(&(351u32 << 16).to_le_bytes());
        let strings = version_node("StringFileInfo", true, &[], tables);
        version_node("VS_VERSION_INFO", false, &fixed, &[strings])
    }

    #[test]
    fn version_resource_parsing_rejects_ambiguous_and_damaged_data() {
        let strings = || {
            vec![
                string("CompanyName", "Anthropic PBC"),
                string("FileDescription", "Claude Code"),
                string("ProductName", "Claude Code"),
            ]
        };
        let table = |strings: &[Vec<u8>]| version_node("040904b0", true, &[], strings);
        let valid = version_info(&[table(&strings())]);
        assert_eq!(parse_product(&valid), Some(claude_code([2, 1, 351, 0])));

        let mut duplicate = strings();
        duplicate.push(string("ProductName", "Claude"));
        assert!(parse_product(&version_info(&[table(&duplicate)])).is_none());
        assert!(parse_product(&version_info(&[table(&strings()), table(&strings())])).is_none());
        assert!(parse_product(&version_info(&[table(&strings()[..2])])).is_none());
        assert!(parse_product(&version_info(&[])).is_none());
        // Every truncation fails without a panic or an out-of-bounds read.
        for length in 0..valid.len() {
            assert!(parse_product(&valid[..length]).is_none(), "{length}");
        }
        // Any damaged byte parses or fails, but never panics.
        for index in 0..valid.len() {
            let mut damaged = valid.clone();
            damaged[index] ^= 0xff;
            let _ = parse_product(&damaged);
        }
    }

    /// Loopback only. Needs access to the administrative share of this PC.
    #[test]
    #[ignore = "needs the local administrative share; reads without running"]
    fn a_network_path_to_the_installed_cli_is_rejected() {
        let installed = crate::claude_cli::resolve_claude_executable().unwrap();
        let local = verify_executable(&installed).unwrap().path;
        let local = local
            .to_str()
            .unwrap()
            .strip_prefix(r"\\?\")
            .unwrap()
            .to_owned();
        let remote = PathBuf::from(format!(r"\\localhost\{}", local.replacen(':', "$", 1)));
        let file = File::open(&remote).unwrap();
        // The content is genuine: only the location is refused.
        assert!(product(&file).unwrap().is_supported_claude_code());
        assert!(!is_local(&file));
        assert_eq!(
            verify_executable(&remote).unwrap_err(),
            Failure::UnsupportedCli
        );
    }

    #[test]
    fn files_without_a_trusted_embedded_signature_are_rejected() {
        let folder = std::env::temp_dir().join(format!("limitscope-trust-{}", Uuid::new_v4()));
        fs::create_dir(&folder).unwrap();
        let text = folder.join("claude.exe");
        fs::write(&text, b"not an executable").unwrap();
        // Unsigned test binary, non-PE file, missing file and directory.
        for path in [
            std::env::current_exe().unwrap(),
            text,
            folder.join("missing.exe"),
            folder.clone(),
        ] {
            assert_eq!(
                verify_executable(&path).unwrap_err(),
                Failure::UnsupportedCli,
                "{path:?}"
            );
        }
        fs::remove_dir_all(&folder).unwrap();
    }

    /// Offline check of the real installed CLI. It reads the file and never
    /// starts it: `cargo test --locked installed_claude -- --ignored --nocapture`.
    #[test]
    #[ignore = "needs an installed Claude Code; reads it without running it"]
    fn installed_claude_code_is_verified_and_its_tampered_copy_is_not() {
        let installed = crate::claude_cli::resolve_claude_executable().unwrap();
        let started = Instant::now();
        let cli = verify_executable(&installed).unwrap();
        let elapsed = started.elapsed();
        let version = product(&cli.file).unwrap().version;
        // The signature is read from the handle, not from the path.
        let elsewhere = Path::new(r"C:\limitscope-missing\claude.exe");
        assert!(trusted_publisher(elsewhere, &cli.file)
            .unwrap()
            .is_anthropic());
        println!("verified {version:?} in {elapsed:?}");
        // The held handle blocks writers.
        assert!(OpenOptions::new().write(true).open(&cli.path).is_err());

        let folder = std::env::temp_dir().join(format!("limitscope-trust-{}", Uuid::new_v4()));
        fs::create_dir(&folder).unwrap();
        let copy = folder.join("claude.exe");
        fs::copy(&cli.path, &copy).unwrap();
        let held = verify_executable(&copy).unwrap();
        let replace = fs::rename(&copy, folder.join("moved.exe"));
        let replace_folder = fs::rename(&folder, folder.with_extension("moved"));
        let remove = fs::remove_file(&copy);
        drop(held);

        use std::io::{Seek, SeekFrom};
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&copy)
            .unwrap();
        let middle = file.metadata().unwrap().len() / 2;
        let mut byte = [0];
        file.seek(SeekFrom::Start(middle)).unwrap();
        file.read_exact(&mut byte).unwrap();
        file.seek(SeekFrom::Start(middle)).unwrap();
        file.write_all(&[byte[0] ^ 1]).unwrap();
        drop(file);
        let identity = product(&File::open(&copy).unwrap());
        let tampered = verify_executable(&copy);
        fs::remove_dir_all(&folder).unwrap();

        assert!(replace.is_err() && replace_folder.is_err() && remove.is_err());
        assert!(identity.unwrap().is_supported_claude_code());
        assert_eq!(tampered.unwrap_err(), Failure::UnsupportedCli);
    }

    /// Reports the verdict for extra local files, without running them. Set
    /// LIMITSCOPE_TRUST_REJECT to a `;`-separated list that must be rejected.
    #[test]
    #[ignore = "needs operator-supplied local files; reads them without running them"]
    fn supplied_local_files_are_rejected() {
        let paths = std::env::var_os("LIMITSCOPE_TRUST_REJECT").expect("set the file list");
        for path in std::env::split_paths(&paths) {
            let file = File::open(&path).unwrap();
            println!(
                "{:?}\n{:?}",
                trusted_publisher(&path, &file),
                product(&file)
            );
            assert_eq!(
                verify_executable(&path).unwrap_err(),
                Failure::UnsupportedCli
            );
        }
    }
}
