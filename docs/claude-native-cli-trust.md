# Claude native quota: executable trust contract

The manual native quota read starts the installed Claude Code executable. This
page defines which executable LimitScope accepts and how that decision is tied
to the process it starts. The code is in
`src-tauri/src/claude_native_windows.rs`.

Earlier candidates accepted one exact build (2.1.330, by size and SHA-256), so
each Claude Code upgrade disabled the feature. The rules below do not change
when Claude Code is upgraded.

## Acceptance rules

All rules must hold. Any failure or unreadable value returns `unsupportedCli`,
and nothing is started.

1. **Local file.** The open file must be on a fixed local volume with its
   content present. UNC paths, mapped network drives, links to either,
   removable drives and cloud files that are not downloaded are rejected. The
   volume must report a stable file ID; placeholder IDs are rejected.
2. **Trusted signature.** `WinVerifyTrust` validates the embedded Authenticode
   signature of the open file, including its full content hash and certificate
   chain. MD2 and MD4 are disabled and the Windows strong-signature policy
   applies. Catalog signatures are not accepted.
3. **Anthropic as publisher.** The leaf certificate of that same signature must
   name common name and organization `Anthropic, PBC`, company registration
   `4860621`, and jurisdiction Delaware, US. Certificate thumbprint, serial
   number, validity dates and issuing CA are not fixed, so renewal is safe.
4. **Claude Code as product.** The version resource, which the signature
   covers, must have product name and description `Claude Code` and company
   `Anthropic PBC`. It must contain exactly one version resource and
   one language table. Separate `.mui` language files are never read. Other software signed by
   Anthropic, such as Claude Desktop, is rejected.
5. **Version floor.** The file version must be at least 2.1.330, the oldest
   build whose control-only behavior was observed. There is no upper limit.

Publisher and product are both necessary. Claude Code copies signed again by
another company keep Anthropic's version resource, and Anthropic signs other
products with the same certificate.

## Binding to the started process

- The file is opened once, sharing reads only. Location, file ID, signature and
  version resource are all read through that handle, never by looking the path
  up again. It stays open until the read finishes, which blocks writing,
  renaming and deleting the file.
- The launch path comes from the open handle, so links are already resolved.
- The child is created suspended. Before it joins the job and resumes, the
  volume and file ID of its actual image must equal those of the verified
  handle. A mismatch terminates it before it runs any code and returns
  `unavailable`.

## Protocol validation

A trusted newer build can still change its protocol. The existing checks decide
whether a response is usable, and they are unchanged: one UUID-matched control
request, exactly two expected frames, empty stderr, successful exit, bounded
output, a subscription plan, available limits, empty model usage and plausible
reset times. A build that answers differently produces `unavailable`, not a
quota value.

Arguments, the job object, the 15-second process deadline, cooldowns, route
override rejection and the IPC result and error names are also unchanged.

## Network and revocation

Trust validation uses local certificate stores and caches only. It makes no
network request, so it discloses nothing and cannot stall on a remote server. A
certificate that Windows already knows to be revoked is rejected. When
revocation data is not cached, Windows policy decides, and the default policy
accepts the signature.

## Limitations

- Windows certificate stores are the trust anchor. A root certificate added by
  the user or an administrator is trusted here as well.
- A revocation that Windows has not cached yet is not detected.
- If the needed root certificate is not in the local store, the executable is
  rejected until Windows has obtained it.
- Windows does not check padding inside the signature block unless the system
  enables strict padding checks (CVE-2013-3900).
- A change to Anthropic's legal identity, its certificate type or the version
  resource is rejected and needs a reviewed update.
- Other processes of the same Windows user are outside this boundary.

## Verification

Offline unit tests cover the identity rules, unsigned and malformed files, and
a child running a different image. They also cover placeholder file IDs, remote
path forms, a replaced path and damaged version resources:

```powershell
Set-Location src-tauri
cargo test --locked claude_cli::native
```

The opt-in check reads the installed executable and never starts it. It also
confirms that a copy with one changed bit is rejected and that a held file
cannot be replaced:

```powershell
cargo test --locked installed_claude_code -- --ignored --nocapture
```

To confirm that other local files are rejected, list them in
`LIMITSCOPE_TRUST_REJECT`, separated by `;`, and run the ignored test
`supplied_local_files_are_rejected`.

`a_network_path_to_the_installed_cli_is_rejected` is also ignored by default. It
opens the installed file through the administrative share of the same PC and
confirms that only its location causes the rejection.

The S8 release check fingerprints these Rust sources. Every change to them
needs a reviewed fingerprint update in `scripts/verify-release-integrity.mjs`.

## Observed control-only reads

The version floor above comes from real control-only observations against the
installed signed executable (native first-party Claude Pro auth, fresh scratch
working directory, one UUID-matched `get_usage` control request, no user input;
each exited 0 with empty stderr):

- Claude Code 2.1.330, 2026-11-30 01:59:51 UTC, 5.45 s: five-hour 19% (reset
  05:40 UTC), weekly 28% (reset December 1 18:00 UTC).
- Claude Code 2.1.330, 2026-11-30 06:58:41 UTC, 3.19 s: five-hour utilization 0
  with no reset value, weekly 29% (reset December 1 18:00 UTC).
- Claude Code 2.1.351, 2026-12-20 (v0.8.47 trust change): one live control-only
  read passed, which is what replaced the exact-build pin with the verification
  rules above.

These observations are evidence for the version floor only; the raw native
responses are not retained by the app.
