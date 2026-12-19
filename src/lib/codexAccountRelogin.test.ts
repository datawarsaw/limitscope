// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexAccountSettings } from "./codexAccounts";
import type { ProviderUsage } from "../types";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

import {
  codexReloginTarget,
  invokeCodexAccountRelogin,
  isCodexAuthExpired,
  normalizeCodexReloginError,
  RELOGIN_CODEX_ACCOUNT_COMMAND,
} from "./codexAccountRelogin";

const ACCOUNTS: CodexAccountSettings[] = [
  {
    accountId: "openai-codex",
    alias: "",
    codexHome: "",
    monitored: true,
  },
  {
    accountId: "openai-codex:secondary",
    alias: "CoWork",
    codexHome: "C:\\codex-home-second",
    monitored: true,
  },
];

function codexUsage(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    id: "openai-codex:secondary",
    name: "OpenAI / Codex",
    status: "error",
    health: "error",
    checkedAt: "2026-12-19T12:00:00.000Z",
    limits: [],
    accountAlias: "CoWork",
    error: "Codex ChatGPT session is expired or was rejected.",
    errorCategory: "auth_expired",
    ...overrides,
  };
}

describe("codexAccountRelogin domain helpers", () => {
  const originalTauri = (window as { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;

  beforeEach(() => {
    invokeMock.mockReset();
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  });

  afterEach(() => {
    if (originalTauri === undefined) {
      delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    } else {
      (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ =
        originalTauri;
    }
  });

  it("offers re-login only for real Codex accounts with auth_expired or not_logged_in", () => {
    expect(isCodexAuthExpired(codexUsage({ errorCategory: "auth_expired" }))).toBe(true);
    expect(isCodexAuthExpired(codexUsage({ errorCategory: "not_logged_in" }))).toBe(true);
    expect(
      isCodexAuthExpired(
        codexUsage({ id: "openai-codex", errorCategory: "auth_expired" }),
      ),
    ).toBe(true);

    // Non-expired or other error categories stay ineligible.
    expect(isCodexAuthExpired(codexUsage({ errorCategory: "network" }))).toBe(false);
    expect(
      isCodexAuthExpired(
        codexUsage({ health: "live", status: "ok", errorCategory: undefined }),
      ),
    ).toBe(false);
    // Simulated entries and non-Codex providers never qualify.
    expect(isCodexAuthExpired(codexUsage({ simulated: true }))).toBe(false);
    expect(
      isCodexAuthExpired(codexUsage({ id: "claude-code", errorCategory: "auth_expired" })),
    ).toBe(false);
    expect(
      isCodexAuthExpired(
        codexUsage({ id: "openai-codex:unknown", errorCategory: "auth_expired" }),
      ),
    ).toBe(false);
    expect(isCodexAuthExpired(undefined)).toBe(false);
  });

  it("resolves target display name, CODEX_HOME label, hint, and paused flag", () => {
    const secondary = codexReloginTarget(
      codexUsage({
        account: { label: "acct…4242" },
      }),
      ACCOUNTS,
    );
    expect(secondary).toEqual({
      accountId: "openai-codex:secondary",
      displayName: "CoWork",
      codexHomeLabel: "C:\\codex-home-second",
      isExplicitHome: true,
      accountHint: "acct…4242",
      paused: false,
    });

    const primary = codexReloginTarget(
      codexUsage({
        id: "openai-codex",
        accountAlias: undefined,
        monitoringPaused: true,
      }),
      ACCOUNTS,
    );
    expect(primary).toEqual({
      accountId: "openai-codex",
      displayName: "Primary account",
      codexHomeLabel: "Default Codex home",
      isExplicitHome: false,
      paused: true,
    });
  });

  it("maps all documented backend error codes to fixed copy", () => {
    const cases: Array<{
      code: string;
      retryable: boolean;
      needsSettings: boolean;
    }> = [
      { code: "login_in_progress", retryable: true, needsSettings: false },
      { code: "login_timeout", retryable: true, needsSettings: false },
      { code: "login_failed", retryable: true, needsSettings: false },
      { code: "codex_not_installed", retryable: true, needsSettings: false },
      { code: "codex_home_missing", retryable: true, needsSettings: true },
      { code: "codex_home_collision", retryable: true, needsSettings: true },
      { code: "codex_account_unknown", retryable: false, needsSettings: true },
      {
        code: "codex_accounts_unavailable",
        retryable: false,
        needsSettings: false,
      },
    ];

    for (const entry of cases) {
      const normalized = normalizeCodexReloginError({
        code: entry.code,
        message: "Arbitrary backend message.",
        transient: false,
      });
      expect(normalized.code).toBe(entry.code);
      expect(normalized.message).not.toContain("Arbitrary");
      expect(normalized.message.length).toBeGreaterThan(0);
      expect(normalized.retryable).toBe(entry.retryable);
      expect(normalized.needsSettings).toBe(entry.needsSettings);
    }

    // Never leak URLs or filesystem paths even if an unexpected payload carries them.
    const leakedUrl = normalizeCodexReloginError({
      code: "login_failed",
      message: "Open https://auth.openai.com/secret?token=abc to continue",
      transient: false,
    });
    expect(leakedUrl.message).not.toContain("https://");
    expect(leakedUrl.message).not.toContain("secret");

    const leakedPath = normalizeCodexReloginError({
      code: "codex_home_missing",
      message: "Missing C:\\Users\\alice\\.codex\\auth.json",
      transient: false,
    });
    expect(leakedPath.message).not.toContain("C:\\Users");
    expect(leakedPath.message).not.toContain("auth.json");

    // Arbitrary thrown Error objects degrade to safe copy.
    const unknown = normalizeCodexReloginError(
      new Error("Bearer sk-secret-token at C:\\private"),
    );
    expect(unknown.code).toBe("unknown");
    expect(unknown.message).not.toContain("sk-secret-token");
    expect(unknown.message).not.toContain("C:\\private");
    expect(unknown.retryable).toBe(true);
  });

  it("invokes relogin_codex_account with { accountId } only and never passes paths", async () => {
    invokeMock.mockResolvedValueOnce(undefined);
    await invokeCodexAccountRelogin("openai-codex:secondary");
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith(RELOGIN_CODEX_ACCOUNT_COMMAND, {
      accountId: "openai-codex:secondary",
    });
    expect(Object.keys(invokeMock.mock.calls[0][1])).toEqual(["accountId"]);
  });

  it("rejects unknown account ids and non-Tauri environments without invoking IPC", async () => {
    await expect(
      invokeCodexAccountRelogin("openai-codex:third"),
    ).rejects.toMatchObject({
      code: "codex_account_unknown",
      transient: false,
    });
    expect(invokeMock).not.toHaveBeenCalled();

    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    await expect(
      invokeCodexAccountRelogin("openai-codex"),
    ).rejects.toMatchObject({
      code: "tauri_unavailable",
      transient: false,
    });
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
