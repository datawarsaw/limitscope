// Unit tests for scripts/verify-release-integrity.mjs.
//
// All cases are offline: the pure check logic is exercised against
// fixtures/release-integrity/ (structurally valid, explicitly non-cryptographic
// minisign fixture material — no real key, no network, no git).

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditClaudeCli,
  collectCfgTestOnlyFiles,
  functionBodyRange,
  classifyVersionChannel,
  decodeConfigPubkey,
  evaluateRcInvocation,
  evaluateReleaseFlags,
  evaluateStableFeedIsolation,
  evaluateTagIdentity,
  extractProviderStatus,
  findDevUrlLeaks,
  keyIdCommentForm,  parseCargoLockVersion,
  parseCargoPackageVersion,
  parsePkgLockVersions,
  parsePubKey,
  parseSig,
  scanFeedForPrivateUrls,
  sigMatchesFeed,
  validateAssetSet,
  validateFeed,
  validateUpdaterContract,
  validateVersionSurfaces,
} from "./verify-release-integrity.mjs";

const fixtureDir = fileURLToPath(new URL("../fixtures/release-integrity/", import.meta.url));
const readFixture = (name) => readFileSync(path.join(fixtureDir, name), "utf8");
const readJsonFixture = (name) => JSON.parse(readFixture(name));

describe("minisign structure parsing", () => {
  it("parses the fixture public key and signature with matching key ids", () => {
    const pub = parsePubKey(readFixture("pubkey-fixture.pub"));
    const sig = parseSig(readFixture("sig-good.minisign"));
    expect(pub.algorithm).toBe("Ed");
    expect(sig.algorithm).toBe("ED");
    expect(sig.keyId).toBe(pub.keyId);
  });

  it("rejects a signature whose key differs from the fixture trust root", () => {
    const pub = parsePubKey(readFixture("pubkey-fixture.pub"));
    const other = parseSig(readFixture("sig-other.minisign"));
    expect(other.keyId).not.toBe(pub.keyId);
  });

  it("accepts the Tauri .sig armor form (base64 of the minisign text)", () => {
    const armored = readFixture("sig-good.armored.sig");
    expect(armored.trim()).not.toMatch(/^untrusted comment:/);
    expect(parseSig(armored)).toEqual(parseSig(readFixture("sig-good.minisign")));
  });

  it("rejects legacy or unknown signature algorithms", () => {
    const legacy = "untrusted comment: x\n" + Buffer.concat([Buffer.from("Ed"), Buffer.alloc(8), Buffer.alloc(64)]).toString("base64");
    expect(() => parseSig(legacy)).toThrow(/unexpected signature algorithm/);
  });

  it("reports key ids in the minisign comment form (little-endian)", () => {
    expect(keyIdCommentForm("0A0B0C0D0E0F0102")).toBe("02010F0E0D0C0B0A");
  });

  it("decodes the tauri.conf.json pubkey (base64 of the whole key file)", () => {
    const fileText = readFixture("pubkey-fixture.pub");
    const wrapped = Buffer.from(fileText).toString("base64");
    const pub = decodeConfigPubkey(wrapped);
    expect(pub.algorithm).toBe("Ed");
  });
});

describe("version surfaces", () => {
  const pkgLockText = JSON.stringify({
    name: "rate-limits",
    version: "9.9.9",
    lockfileVersion: 3,
    packages: { "": { name: "rate-limits", version: "9.9.9" } },
  });
  const good = {
    pkg: { version: "9.9.9" },
    pkgLock: pkgLockText,
    conf: { version: "9.9.9", productName: "LimitScope", mainBinaryName: "LimitScope" },
    cargoToml: '[package]\nname = "rate-limits"\nversion = "9.9.9"\n',
    cargoLock: '[[package]]\nname = "rate-limits"\nversion = "9.9.9"\n',
  };

  it("accepts agreeing surfaces (all five files, six version fields)", () => {
    expect(validateVersionSurfaces(good, "9.9.9")).toEqual([]);
  });

  it("fails on a single drifted surface", () => {
    const drifted = { ...good, cargoLock: '[[package]]\nname = "rate-limits"\nversion = "9.9.8"\n' };
    expect(validateVersionSurfaces(drifted, "9.9.9")).toHaveLength(1);
  });

  it("fails when the package-lock root version drifts from package.json", () => {
    const lock = JSON.parse(pkgLockText);
    lock.version = "9.9.8";
    const issues = validateVersionSurfaces({ ...good, pkgLock: JSON.stringify(lock) }, "9.9.9");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("package-lock.json root version");
  });

  it("fails when the package-lock packages[\"\"] version drifts", () => {
    const lock = JSON.parse(pkgLockText);
    lock.packages[""].version = "9.9.8";
    const issues = validateVersionSurfaces({ ...good, pkgLock: JSON.stringify(lock) }, "9.9.9");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('packages[""] version');
  });

  it("fails closed when package-lock.json is absent or unparseable", () => {
    for (const pkgLock of ["", "{not json"]) {
      const issues = validateVersionSurfaces({ ...good, pkgLock }, "9.9.9");
      expect(issues).toHaveLength(2);
      expect(issues[0]).toContain("package-lock.json root version");
      expect(issues[1]).toContain('packages[""] version');
    }
  });

  it("fails when productName/mainBinaryName leave the installer-name contract", () => {
    const renamed = { ...good, conf: { ...good.conf, productName: "SomethingElse" } };
    const issues = validateVersionSurfaces(renamed, "9.9.9");
    expect(issues.some((issue) => issue.includes("productName"))).toBe(true);
  });

  it("parses Cargo.toml, Cargo.lock and package-lock.json the way the release gate does", () => {
    expect(parseCargoPackageVersion(good.cargoToml)).toBe("9.9.9");
    expect(parseCargoLockVersion(good.cargoLock)).toBe("9.9.9");
    expect(parseCargoLockVersion("no match here")).toBeUndefined();
    expect(parsePkgLockVersions(pkgLockText)).toEqual({ root: "9.9.9", packages: "9.9.9" });
    expect(parsePkgLockVersions("nope")).toEqual({ root: undefined, packages: undefined });
  });
});

describe("updater contract and dev-URL leaks", () => {
  const base = {
    identifier: "com.ratelimits.desktop",
    build: { devUrl: "http://localhost:1420", frontendDist: "../dist" },
    app: { security: { csp: "default-src 'self'; connect-src 'self' ipc: http://ipc.localhost" } },
    plugins: {
      updater: {
        pubkey: Buffer.from(readFixture("pubkey-fixture.pub")).toString("base64"),
        endpoints: ["https://github.com/datawarsaw/limitscope-releases/releases/latest/download/latest.json"],
      },
    },
  };

  it("accepts the production contract (fixture key id pinned)", () => {
    const fixtureKeyId = keyIdCommentForm(parsePubKey(readFixture("pubkey-fixture.pub")).keyId);
    const { issues, pubkey } = validateUpdaterContract(base, { pinnedKeyId: fixtureKeyId });
    expect(issues).toEqual([]);
    expect(findDevUrlLeaks(base)).toEqual([]);
    expect(pubkey.keyId).toBe(parsePubKey(readFixture("pubkey-fixture.pub")).keyId);
  });

  it("fails closed when the trust-root key id is not the pinned one", () => {
    const { issues } = validateUpdaterContract(base, { pinnedKeyId: "0000000000000000" });
    expect(issues.some((issue) => issue.includes("key id") && issue.includes("managed key rotation"))).toBe(true);
  });

  it("pins the production trust-root key id", () => {
    const drifted = { ...base, plugins: { ...base.plugins, updater: { ...base.plugins.updater, pubkey: Buffer.from(readFixture("sig-other.minisign")).toString("base64") } } };
    const { issues } = validateUpdaterContract(drifted);
    // sig-other is a signature frame, not a pubkey — it must be rejected outright.
    expect(issues[0]).toMatch(/does not decode to a minisign public key|key id/);
  });

  it("fails when the updater endpoint is not exactly the production feed", () => {
    const local = { ...base, plugins: { ...base.plugins, updater: { ...base.plugins.updater, endpoints: ["http://127.0.0.1:3000/latest.json"] } } };
    const { issues } = validateUpdaterContract(local);
    expect(issues.some((issue) => issue.includes("updater endpoints"))).toBe(true);
  });

  it("allows devUrl only under build.devUrl", () => {
    const leaked = { ...base, app: { security: { csp: "connect-src http://localhost:1420 ipc:" } } };
    const leaks = findDevUrlLeaks(leaked);
    expect(leaks).toHaveLength(1);
    expect(leaks[0].path).toBe("app.security.csp");
  });

  it("requires the production IPC custom protocol in the CSP", () => {
    const noIpc = { ...base, app: { security: { csp: "default-src 'self'; connect-src 'self' https://api.example.com" } } };
    const leaks = findDevUrlLeaks(noIpc);
    expect(leaks.some((leak) => leak.reason.includes("IPC custom protocol"))).toBe(true);
  });
});

describe("provider registration", () => {
  const registered = ["codex", "opencode_go", "zai", "antigravity", "grok"]
    .flatMap((provider) => [`mod ${provider};`, `${provider}::get_${provider}_usage,`])
    .join("\n");

  it("accepts the five canonical providers", () => {
    const status = extractProviderStatus(registered);
    expect(status.missingMods).toEqual([]);
    expect(status.missingHandlers).toEqual([]);
    expect(status.claudeRegistered).toBe(false);
  });

  it("flags a missing provider registration", () => {
    const withoutGrok = registered.replace(/mod grok;\n/, "").replace(/grok::get_grok_usage,/, "");
    const status = extractProviderStatus(withoutGrok);
    expect(status.missingMods).toContain("grok");
    expect(status.missingHandlers).toContain("grok");
  });

  it("flags the forbidden experimental Claude registration", () => {
    const withClaude = registered + "\nmod claude;\nclaude::get_claude_usage,";
    expect(extractProviderStatus(withClaude).claudeRegistered).toBe(true);
  });
});

describe("feed contract (fixtures)", () => {
  const version = "9.9.9";
  const installerName = `LimitScope_${version}_x64-setup.exe`;

  it("accepts the correct metadata fixture", () => {
    const feed = readJsonFixture("latest-good.json");
    expect(validateFeed(feed, { version, installerName })).toEqual([]);
    expect(scanFeedForPrivateUrls(feed)).toEqual([]);
    expect(sigMatchesFeed(feed, readFixture("sig-good.minisign"))).toBe(true);
  });

  it("fails the wrong-version fixture", () => {
    const issues = validateFeed(readJsonFixture("latest-wrong-version.json"), { version, installerName });
    expect(issues.some((issue) => issue.includes("version"))).toBe(true);
  });

  it("fails the wrong-artifact-URL fixture", () => {
    const issues = validateFeed(readJsonFixture("latest-wrong-url.json"), { version, installerName });
    expect(issues.some((issue) => issue.includes("url"))).toBe(true);
  });

  it("fails the private-URL-leak fixture with a path-only finding", () => {
    const findings = scanFeedForPrivateUrls(readJsonFixture("latest-private-url.json"));
    expect(findings.length).toBeGreaterThan(0);
    for (const finding of findings) {
      expect(finding.path).toBe("platforms.windows-x86_64.url");
      expect(JSON.stringify(finding)).not.toContain("127.0.0.1");
    }
  });

  it("detects the mismatched-signature fixture", () => {
    const feed = readJsonFixture("latest-signature-mismatch.json");
    expect(sigMatchesFeed(feed, readFixture("sig-good.minisign"))).toBe(false);
    expect(sigMatchesFeed(feed, readFixture("sig-other.minisign"))).toBe(true);
  });

  it("matches the feed signature against the armored .sig fixture", () => {
    const feed = readJsonFixture("latest-good.json");
    expect(sigMatchesFeed(feed, readFixture("sig-good.armored.sig"))).toBe(true);
  });

  it("matches the feed signature even when the .sig file has CRLF endings (autocrlf checkout)", () => {
    const feed = readJsonFixture("latest-good.json");
    const crlfSig = readFixture("sig-good.minisign").replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
    expect(sigMatchesFeed(feed, crlfSig)).toBe(true);
    expect(parseSig(crlfSig)).toEqual(parseSig(readFixture("sig-good.minisign")));
  });

  it("flags plaintext and file URLs and PAT shapes anywhere in the feed", () => {
    // Assembled at runtime so no literal credential shape lands in this file
    // (src/updaterSecurity.test.ts scans scripts/ for exactly those shapes).
    const fakePat = ["ghp_", "abcdefghij", "klmnopqrst", "uvwx"].join("");
    const findings = scanFeedForPrivateUrls({ notes: `grab it from file://C:/x or ${fakePat}` });
    expect(findings.map((finding) => finding.finding)).toEqual(expect.arrayContaining(["file URL", "GitHub PAT shape"]));
  });
});

describe("release asset set (fixtures)", () => {
  it("accepts the exact three-asset set", () => {
    expect(validateAssetSet(readJsonFixture("assets-good.json").map((asset) => asset.name), "9.9.9")).toEqual([]);
  });

  it("fails the missing-signature fixture and any unexpected asset", () => {
    const missing = validateAssetSet(readJsonFixture("assets-missing-sig.json").map((asset) => asset.name), "9.9.9");
    expect(missing).toEqual([`missing release asset: LimitScope_9.9.9_x64-setup.exe.sig`]);
    expect(validateAssetSet(["latest.json", "extra.bin"], "9.9.9").some((issue) => issue.includes("unexpected"))).toBe(true);
  });
});

describe("tag identity (fixture)", () => {
  it("fails closed on the wrong-tag-target fixture", () => {
    const fixture = readJsonFixture("tag-target-wrong.json");
    const result = evaluateTagIdentity(fixture);
    expect(result.status).toBe("FAIL");
    expect(result.detail).toContain("not the expected product SHA");
  });

  it("accepts an annotated tag that dereferences to the product SHA", () => {
    const sha = "c".repeat(40);
    expect(evaluateTagIdentity({ tagExists: true, tagType: "tag", tagCommit: sha, expectedSha: sha, requireTag: true }).status).toBe("PASS");
  });

  it("fails on a lightweight tag and on a missing required tag", () => {
    expect(evaluateTagIdentity({ tagExists: true, tagType: "commit", tagCommit: "c".repeat(40), expectedSha: "c".repeat(40) }).status).toBe("FAIL");
    expect(evaluateTagIdentity({ tagExists: false, requireTag: true }).status).toBe("FAIL");
    expect(evaluateTagIdentity({ tagExists: false, requireTag: false }).status).toBe("SKIP");
  });
});

describe("RC channel derivation (version shape)", () => {
  it("derives the channel strictly from the version shape", () => {
    expect(classifyVersionChannel("0.8.7")).toBe("stable");
    expect(classifyVersionChannel("0.8.7-rc.1")).toBe("rc");
    expect(classifyVersionChannel("0.8.7-rc.12")).toBe("rc");
  });

  it("rejects malformed, non-RC prerelease and build-metadata shapes (fail closed)", () => {
    for (const malformed of ["0.8.7rc1", "0.8.7-rc", "0.8.7-rc.x", "0.8.7-beta.1", "0.8.7-rc.1+build", "v0.8.7-rc.1", "0.8", ""]) {
      expect(classifyVersionChannel(malformed)).toBeNull();
      expect(classifyVersionChannel(malformed)).not.toBe("rc");
    }
  });

  it("requires --rc for an RC version in stable mode (RC verification is opt-in)", () => {
    const issues = evaluateRcInvocation({ version: "0.8.7-rc.1", rcMode: false });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("--rc");
  });

  it("requires --stable-feed-version in RC mode and rejects non-stable feed versions", () => {
    const missing = evaluateRcInvocation({ version: "0.8.7-rc.1", rcMode: true });
    expect(missing.some((issue) => issue.includes("--stable-feed-version"))).toBe(true);
    const malformed = evaluateRcInvocation({ version: "0.8.7-rc.1", rcMode: true, stableFeedVersion: "0.8.7-rc.1" });
    expect(malformed.some((issue) => issue.includes("stable x.y.z"))).toBe(true);
  });

  it("keeps the stable path unchanged: plain versions and no stray RC options", () => {
    expect(evaluateRcInvocation({ version: "0.8.7", rcMode: false })).toEqual([]);
    const stray = evaluateRcInvocation({ version: "0.8.7", rcMode: false, stableFeedVersion: "0.8.6" });
    expect(stray).toHaveLength(1);
    expect(stray[0]).toContain("only meaningful with --rc");
  });

  it("rejects malformed versions in both modes (never reinterpreted)", () => {
    expect(evaluateRcInvocation({ version: "0.8.7rc1", rcMode: false })).toHaveLength(1);
    expect(evaluateRcInvocation({ version: "0.8.7-rc.x", rcMode: true, stableFeedVersion: "0.8.6" })).toHaveLength(1);
  });

  it("accepts the intended RC contract end-to-end", () => {
    expect(evaluateRcInvocation({ version: "0.8.7-rc.1", rcMode: true, stableFeedVersion: "0.8.6" })).toEqual([]);
  });

  it("carries the RC shape through the canonical checks (S3 surfaces, R4 feed URL)", () => {
    const pkgLockText = JSON.stringify({
      version: "0.8.7-rc.1",
      packages: { "": { version: "0.8.7-rc.1" } },
    });
    const surfaces = {
      pkg: { version: "0.8.7-rc.1" },
      pkgLock: pkgLockText,
      conf: { version: "0.8.7-rc.1", productName: "LimitScope", mainBinaryName: "LimitScope" },
      cargoToml: '[package]\nname = "rate-limits"\nversion = "0.8.7-rc.1"\n',
      cargoLock: '[[package]]\nname = "rate-limits"\nversion = "0.8.7-rc.1"\n',
    };
    expect(validateVersionSurfaces(surfaces, "0.8.7-rc.1")).toEqual([]);
    const feed = { version: "0.8.7-rc.1", platforms: { "windows-x86_64": { signature: "s", url: "https://github.com/datawarsaw/limitscope-releases/releases/download/v0.8.7-rc.1/LimitScope_0.8.7-rc.1_x64-setup.exe" } } };
    expect(validateFeed(feed, { version: "0.8.7-rc.1", installerName: "LimitScope_0.8.7-rc.1_x64-setup.exe" })).toEqual([]);
  });
});

describe("RC release flags (R1 semantics per channel)", () => {
  it("accepts a stable release in stable mode", () => {
    const result = evaluateReleaseFlags({ isDraft: false, isPrerelease: false }, { rcMode: false });
    expect(result.status).toBe("PASS");
  });

  it("rejects a prerelease in stable mode (unchanged stable contract)", () => {
    const result = evaluateReleaseFlags({ isDraft: false, isPrerelease: true }, { rcMode: false });
    expect(result.status).toBe("FAIL");
    expect(result.detail).toContain("prerelease");
  });

  it("rejects a draft in stable mode", () => {
    expect(evaluateReleaseFlags({ isDraft: true, isPrerelease: false }, { rcMode: false }).status).toBe("FAIL");
  });

  it("accepts a published prerelease in RC mode", () => {
    const result = evaluateReleaseFlags({ isDraft: false, isPrerelease: true }, { rcMode: true });
    expect(result.status).toBe("PASS");
    expect(result.detail).toContain("releases/latest");
  });

  it("rejects a full release passed off as an RC (prerelease flag absent)", () => {
    const result = evaluateReleaseFlags({ isDraft: false, isPrerelease: false }, { rcMode: true });
    expect(result.status).toBe("FAIL");
    expect(result.detail).toContain("not a prerelease");
  });

  it("rejects a draft RC", () => {
    const result = evaluateReleaseFlags({ isDraft: true, isPrerelease: true }, { rcMode: true });
    expect(result.status).toBe("FAIL");
    expect(result.detail).toContain("draft");
  });
});

describe("stable-feed isolation (RC-mode R8)", () => {
  const base = {
    rcTag: "v0.8.7-rc.1",
    stableVersion: "0.8.6",
  };
  const stableFeed = (version) => JSON.stringify({
    version,
    platforms: { "windows-x86_64": { signature: "s", url: `https://github.com/datawarsaw/limitscope-releases/releases/download/v${version}/LimitScope_${version}_x64-setup.exe` } },
  });

  it("passes when the stable feed still serves the stable release", () => {
    const issues = evaluateStableFeedIsolation({
      ...base,
      stableReleaseFeedText: stableFeed("0.8.6"),
      redirectLocation: "https://github.com/datawarsaw/limitscope-releases/releases/download/v0.8.6/latest.json",
      liveFeedText: stableFeed("0.8.6"),
    });
    expect(issues).toEqual([]);
  });

  it("rejects the RC being served by releases/latest (redirect target is the RC tag)", () => {
    const issues = evaluateStableFeedIsolation({
      ...base,
      redirectLocation: "https://github.com/datawarsaw/limitscope-releases/releases/download/v0.8.7-rc.1/latest.json",
      liveFeedText: stableFeed("0.8.7-rc.1"),
    });
    expect(issues.some((issue) => issue.includes("redirects to the RC tag"))).toBe(true);
    expect(issues.some((issue) => issue.includes("expected the stable release 0.8.6"))).toBe(true);
  });

  it("rejects an unexpected stable-feed version change (stable channel moved)", () => {
    const issues = evaluateStableFeedIsolation({
      ...base,
      redirectLocation: "https://github.com/datawarsaw/limitscope-releases/releases/download/v0.8.8/latest.json",
      liveFeedText: stableFeed("0.8.8"),
    });
    expect(issues.some((issue) => issue.includes("stable channel has moved"))).toBe(true);
  });

  it("rejects feed drift between the live endpoint and the stable release bytes", () => {
    const issues = evaluateStableFeedIsolation({
      ...base,
      stableReleaseFeedText: stableFeed("0.8.6"),
      redirectLocation: "https://github.com/datawarsaw/limitscope-releases/releases/download/v0.8.6/latest.json",
      liveFeedText: `${stableFeed("0.8.6")}\n`,
    });
    expect(issues.some((issue) => issue.includes("bytes differ"))).toBe(true);
  });

  it("rejects a missing redirect and a feed that points at RC assets", () => {
    const noRedirect = evaluateStableFeedIsolation({ ...base, redirectLocation: null, liveFeedText: stableFeed("0.8.6") });
    expect(noRedirect.some((issue) => issue.includes("did not redirect"))).toBe(true);
    const rcAsset = evaluateStableFeedIsolation({
      ...base,
      redirectLocation: "https://github.com/datawarsaw/limitscope-releases/releases/download/v0.8.6/latest.json",
      liveFeedText: JSON.stringify({ version: "0.8.6", platforms: { "windows-x86_64": { signature: "s", url: "https://github.com/datawarsaw/limitscope-releases/releases/download/v0.8.7-rc.1/LimitScope_0.8.7-rc.1_x64-setup.exe" } } }),
    });
    expect(rcAsset.some((issue) => issue.includes("RC release asset"))).toBe(true);
  });

  it("rejects a non-JSON live stable feed", () => {
    const issues = evaluateStableFeedIsolation({
      ...base,
      redirectLocation: "https://github.com/datawarsaw/limitscope-releases/releases/download/v0.8.6/latest.json",
      liveFeedText: "not json",
    });
    expect(issues.some((issue) => issue.includes("not valid JSON"))).toBe(true);
  });
});

describe("S8 Claude registration boundary", () => {
  const canonical = ["codex", "opencode_go", "zai", "antigravity", "grok"]
    .flatMap((provider) => [`mod ${provider};`, `${provider}::get_${provider}_usage,`])
    .join("\n");

  it("permits the documented passive statusLine module", () => {
    const main = canonical + "\nmod claude_statusline;\nclaude_statusline::get_claude_statusline_setup,\nclaude_statusline::run_cli_if_requested(&args)";
    expect(extractProviderStatus(main).claudeRegistered).toBe(false);
  });

  it("permits only the two reviewed manual CLI handlers and audits their sources", () => {
    const main = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
    const source = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    expect(extractProviderStatus(main).claudeRegistered).toBe(false);
    expect(auditClaudeCli(main, source)).toEqual([]);
    // 3 (claude_cli graph) + 2 (statusline graph) + 4 (live lane graph) = 9
    // fingerprinted files, all reported missing when the reader returns null.
    expect(auditClaudeCli(main, () => null)).toHaveLength(9);
  });

  it("permits the reviewed live-lane module declarations", () => {
    for (const mod of [
      "mod claude_usage_cache;",
      "mod claude_live;",
      "mod claude_live_lane;",
      "mod claude_live_runtime;",
    ]) {
      expect(extractProviderStatus(canonical + "\n" + mod).claudeRegistered, mod).toBe(false);
    }
  });

  it("rejects a native Claude call site outside the reviewed runtime entry point", () => {
    const main = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
    const source = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    // A synthetic src list where some OTHER file references the symbol.
    const listSrcFiles = () => [
      "src-tauri/src/runtime.rs",
      "src-tauri/src/evil.rs",
      "src-tauri/src/claude_cli.rs",
    ];
    const evilSource = (file) =>
      file === "src-tauri/src/evil.rs"
        ? "fn f() { let _ = crate::claude_cli::refresh_native_blocking(); }"
        : source(file);
    const issues = auditClaudeCli(main, evilSource, listSrcFiles);
    expect(issues).toContain(
      "unreviewed native Claude call site in src-tauri/src/evil.rs: only src-tauri/src/runtime.rs may reference refresh_native_blocking",
    );
    // PR18: a `use` import or alias also bypasses nothing — it is flagged too.
    const useSource = (file) =>
      file === "src-tauri/src/evil.rs"
        ? "use crate::claude_cli::{refresh_native_blocking as sneaky};\nfn f() { let _ = sneaky(); }"
        : source(file);
    const useIssues = auditClaudeCli(main, useSource, listSrcFiles);
    expect(useIssues.some((i) => i.includes("evil.rs"))).toBe(true);
    // Glob import of claude_cli is forbidden too.
    const globSource = (file) =>
      file === "src-tauri/src/evil.rs"
        ? "use crate::claude_cli::*;\nfn f() {}"
        : source(file);
    const globIssues = auditClaudeCli(main, globSource, listSrcFiles);
    expect(globIssues.some((i) => i.includes("evil.rs") && i.includes("glob"))).toBe(true);
    // A second call site inside runtime.rs itself must fail the exactly-1 count.
    const doubleRuntime = (file) =>
      file === "src-tauri/src/runtime.rs"
        ? `${source(file)}\nfn extra() { let _ = crate::claude_cli::refresh_native_blocking(); }`
        : file === "src-tauri/src/evil.rs"
          ? ""
          : source(file);
    const doubleIssues = auditClaudeCli(main, doubleRuntime, listSrcFiles);
    expect(doubleIssues.some((i) => i.includes("expected exactly 1") && i.includes("found 2"))).toBe(true);
    // The real tree: runtime.rs has exactly one call site, no other file
    // references the symbol.
    const realList = () => {
      const dir = fileURLToPath(new URL("../src-tauri/src", import.meta.url));
      const walk = (d, prefix) => readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory()) return walk(path.join(d, e.name), rel);
        return e.name.endsWith(".rs") ? [`src-tauri/src/${rel}`] : [];
      });
      return walk(dir, "");
    };
    const realIssues = auditClaudeCli(main, source, realList);
    expect(realIssues.filter((i) => i.includes("call site") || i.includes("refresh_native_blocking"))).toEqual([]);
  });

  it("rejects direct Anthropic HTTP usage calls in Claude sources", () => {
    const main = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
    const source = (file) => {
      if (file === "src-tauri/src/claude_usage_cache.rs") {
        return "fn f() { let _ = reqwest::Client::new().get(\"https://api.anthropic.com/api/oauth/usage\"); }";
      }
      return readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    };
    expect(auditClaudeCli(main, source)).toContain(
      "unreviewed Claude source src-tauri/src/claude_usage_cache.rs",
    );
  });

  it("rejects credential file reads in Claude sources", () => {
    const main = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
    const source = (file) => {
      if (file === "src-tauri/src/claude_live_runtime.rs") {
        return 'fn f() { let _ = std::fs::read(".credentials.json"); }';
      }
      return readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    };
    expect(auditClaudeCli(main, source)).toContain(
      "unreviewed Claude source src-tauri/src/claude_live_runtime.rs",
    );
  });

  it("flags a test-named file that is not proven to be included under #[cfg(test)]", () => {
    // Regression probe from the adversarial review: a production module
    // named *_tests.rs (or under tests/) used to be exempt from the
    // call-site audit by name alone. Now the exemption requires proof of
    // #[cfg(test)] inclusion, and anything else is flagged and scanned.
    const main = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
    const realSource = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    const evilBody = "fn f() { let _ = crate::claude_cli::refresh_native_blocking(); }";
    const listSrcFiles = () => [
      "src-tauri/src/main.rs",
      "src-tauri/src/runtime.rs",
      "src-tauri/src/claude_cli.rs",
      "src-tauri/src/claude_native.rs",
      "src-tauri/src/claude_native_windows.rs",
      "src-tauri/src/claude_statusline.rs",
      "src-tauri/src/durable_file.rs",
      "src-tauri/src/claude_usage_cache.rs",
      "src-tauri/src/claude_live.rs",
      "src-tauri/src/claude_live_lane.rs",
      "src-tauri/src/claude_live_runtime.rs",
      "src-tauri/src/sneaky_tests.rs",
      "src-tauri/src/tests/sneaky.rs",
    ];
    const source = (file) =>
      file === "src-tauri/src/sneaky_tests.rs" || file === "src-tauri/src/tests/sneaky.rs"
        ? evilBody
        : realSource(file);
    const issues = auditClaudeCli(main, source, listSrcFiles);
    expect(issues).toContain(
      "test-named file src-tauri/src/sneaky_tests.rs is not proven to be included under #[cfg(test)]; treating it as production source",
    );
    expect(issues).toContain(
      "test-named file src-tauri/src/tests/sneaky.rs is not proven to be included under #[cfg(test)]; treating it as production source",
    );
    expect(issues).toContain(
      "unreviewed native Claude call site in src-tauri/src/sneaky_tests.rs: only src-tauri/src/runtime.rs may reference refresh_native_blocking",
    );
    expect(issues).toContain(
      "unreviewed native Claude call site in src-tauri/src/tests/sneaky.rs: only src-tauri/src/runtime.rs may reference refresh_native_blocking",
    );
  });

  it("exempts a test-named file only when a #[cfg(test)] mod declaration proves it", () => {
    const main = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
    const realSource = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    const evilBody = "fn f() { let _ = crate::claude_cli::refresh_native_blocking(); }";
    const declaring = [
      "// module file",
      "#[cfg(test)]",
      '#[path = "sneaky_tests.rs"]',
      "mod tests;",
      "",
    ].join("\n");
    const listSrcFiles = () => [
      "src-tauri/src/main.rs",
      "src-tauri/src/runtime.rs",
      "src-tauri/src/claude_cli.rs",
      "src-tauri/src/claude_native.rs",
      "src-tauri/src/claude_native_windows.rs",
      "src-tauri/src/claude_statusline.rs",
      "src-tauri/src/durable_file.rs",
      "src-tauri/src/claude_usage_cache.rs",
      "src-tauri/src/claude_live.rs",
      "src-tauri/src/claude_live_lane.rs",
      "src-tauri/src/claude_live_runtime.rs",
      "src-tauri/src/declaring.rs",
      "src-tauri/src/sneaky_tests.rs",
    ];
    const source = (file) => {
      if (file === "src-tauri/src/declaring.rs") return declaring;
      if (file === "src-tauri/src/sneaky_tests.rs") return evilBody;
      return realSource(file);
    };
    const issues = auditClaudeCli(main, source, listSrcFiles);
    // Proven #[cfg(test)] inclusion: exempt, no issue mentions the file.
    expect(issues.filter((i) => i.includes("sneaky_tests"))).toEqual([]);
    // Without the gating declaration the same file is flagged again.
    const ungated = declaring.replace("#[cfg(test)]\n", "");
    const issues2 = auditClaudeCli(
      main,
      (file) => (file === "src-tauri/src/declaring.rs" ? ungated : source(file)),
      listSrcFiles,
    );
    expect(issues2.some((i) => i.includes("sneaky_tests.rs") && i.includes("not proven"))).toBe(true);
    expect(issues2.some((i) => i.includes("sneaky_tests.rs") && i.includes("call site"))).toBe(true);
  });

  it("requires the single runtime.rs mention to sit inside production_claude_live_engine", () => {
    const main = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
    const realSource = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    const listSrcFiles = () => [
      "src-tauri/src/main.rs",
      "src-tauri/src/runtime.rs",
      "src-tauri/src/claude_cli.rs",
      "src-tauri/src/claude_native.rs",
      "src-tauri/src/claude_native_windows.rs",
      "src-tauri/src/claude_statusline.rs",
      "src-tauri/src/durable_file.rs",
      "src-tauri/src/claude_usage_cache.rs",
      "src-tauri/src/claude_live.rs",
      "src-tauri/src/claude_live_lane.rs",
      "src-tauri/src/claude_live_runtime.rs",
    ];
    // Real tree: exactly one mention, inside the reviewed function.
    const realIssues = auditClaudeCli(main, realSource, listSrcFiles);
    expect(
      realIssues.filter(
        (i) =>
          i.includes("refresh_native_blocking") ||
          i.includes("call site") ||
          i.includes("production_claude_live_engine"),
      ),
    ).toEqual([]);
    // Mention moved outside the reviewed function: flagged even though the
    // count is still exactly one.
    const runtimeText = realSource("src-tauri/src/runtime.rs");
    const withoutOriginal = runtimeText.replace(
      "crate::claude_cli::refresh_native_blocking()",
      "crate::claude_cli::native_read_placeholder()",
    );
    const moved = `${withoutOriginal}\nfn extra() { let _ = crate::claude_cli::refresh_native_blocking(); }\n`;
    const issues = auditClaudeCli(
      main,
      (file) => (file === "src-tauri/src/runtime.rs" ? moved : realSource(file)),
      listSrcFiles,
    );
    expect(issues).toContain(
      "the refresh_native_blocking mention in src-tauri/src/runtime.rs is outside production_claude_live_engine",
    );
  });

  it("collectCfgTestOnlyFiles resolves #[path] and plain mod declarations", () => {
    const files = {
      "src-tauri/src/main.rs": "#[cfg(test)]\nmod store_safety_fixtures;\nmod last_good;\n",
      "src-tauri/src/claude_live.rs": "#[cfg(test)]\n#[path = \"claude_live_tests.rs\"]\nmod tests;\n",
      "src-tauri/src/runtime.rs": "#[cfg(test)]\nmod codex_identity_tests;\n",
      "src-tauri/src/other.rs": "mod production_mod;\n",
    };
    const readAtTree = (file) => (file in files ? files[file] : null);
    const proven = collectCfgTestOnlyFiles(() => Object.keys(files), readAtTree);
    expect(proven.has("src-tauri/src/store_safety_fixtures.rs")).toBe(true);
    expect(proven.has("src-tauri/src/claude_live_tests.rs")).toBe(true);
    expect(proven.has("src-tauri/src/runtime/codex_identity_tests.rs")).toBe(true);
    expect(proven.has("src-tauri/src/production_mod.rs")).toBe(false);
    expect(proven.has("src-tauri/src/other/production_mod.rs")).toBe(false);
  });

  it("functionBodyRange brace-matches a function body", () => {
    const src = "fn outer() {\n  let x = 1;\n}\nfn production_claude_live_engine() {\n  if true {\n    call();\n  }\n}\nfn after() {}\n";
    const range = functionBodyRange(src, "production_claude_live_engine");
    expect(range).not.toBeNull();
    const body = src.slice(range.start, range.end);
    expect(body).toContain("call();");
    expect(body).not.toContain("fn after");
    expect(functionBodyRange(src, "missing_fn")).toBeNull();
  });

  it.each([
    ["claude_native", "mod adapter;", "claude_native/adapter.rs", "use reqwest::Client;"],
    ["claude_native_windows", '#[path = "../adapter.rs"] mod alternate;', "adapter.rs", "use reqwest::Client;"],
    ["claude_native_windows", "use crate::adapter as alternate;", "adapter.rs", 'const TOKEN_FILE: &str = ".credentials";'],
    ["durable_file", "mod adapter;", "durable_file/adapter.rs", "use reqwest::Client;"],
  ])("rejects new dependencies reached from %s", (parent, edge, child, forbidden) => {
    const main = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
    const source = (file) => {
      if (file === `src-tauri/src/${child}`) return forbidden;
      const original = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      return file === `src-tauri/src/${parent}.rs` ? `${original}\n${edge}\n` : original;
    };
    expect(auditClaudeCli(main, source)).toEqual([`unreviewed Claude source src-tauri/src/${parent}.rs`]);
  });

  it("rejects conditional root path replacement and audits reachable shared source", () => {
    const main = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
    const source = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    const rebound = main.replace("mod durable_file;", '#[cfg_attr(windows, path = "other.rs")]\nmod durable_file;');
    expect(auditClaudeCli(rebound, source)).toContain("unreviewed Claude module binding in main.rs: durable_file");
    expect(auditClaudeCli(main, (file) => file.endsWith("/durable_file.rs")
      ? 'fn replace() { let _ = reqwest::Client::new(); }'
      : source(file))).toEqual(["unreviewed Claude source src-tauri/src/durable_file.rs"]);
  });

  it("still forbids the historical private OAuth adapter, however it is spelled", () => {
    for (const forbidden of [
      "mod claude;",
      "claude::get_claude_usage,",
      "mod claude_oauth;",
      "mod claude_usage;",
      "claude_usage::get_claude_usage,",
      "mod claude_statusline;\nmod claude_oauth;",
      "mod claude_cli;\nclaude_cli::get_claude_usage,",
      "mod claude_cli;\nclaude_cli::{refresh_claude_usage, get_claude_usage};",
      '#[path = "claude_oauth.rs"]\nmod claude_cli;',
    ]) {
      expect(extractProviderStatus(canonical + "\n" + forbidden).claudeRegistered, forbidden).toBe(true);
    }
  });
});

describe("claude_statusline trust boundary", () => {
  it("contains no credential, network, private endpoint or settings write in code", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../src-tauri/src/claude_statusline.rs", import.meta.url), "utf8");
    // Drop the test module and comments: only shipped code is audited.
    const shipped = source
      .split("#[cfg(test)]")[0]
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    for (const forbidden of [
      /reqwest|hyper|ureq|http:\/\/|https:\/\//i,
      /oauth|api\.anthropic|\.credentials|access_token|bearer|authorization/i,
      /\.claude|settings\.json|USERPROFILE|home_dir/i,
      /Command::new|std::process::Command/,
    ]) {
      expect(shipped, String(forbidden)).not.toMatch(forbidden);
    }
  });
});
