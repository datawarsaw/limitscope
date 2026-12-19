import { describe, expect, it } from "vitest";
import type { ProviderUsage } from "../types";
import type { CodexAccountSettings } from "./codexAccounts";
import {
  codexReloginTarget,
  isCodexAuthExpired,
  normalizeCodexReloginError,
} from "./codexAccountRelogin";

const NOW = "2026-11-29T12:00:00Z";

function usage(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    id: "openai-codex",
    name: "OpenAI / Codex",
    status: "error",
    health: "error",
    checkedAt: NOW,
    limits: [],
    error: "Refresh failed: expired",
    errorCategory: "auth_expired",
    ...overrides,
  };
}

const ACCOUNTS: CodexAccountSettings[] = [
  { accountId: "openai-codex", alias: "Main", codexHome: "", monitored: true },
  {
    accountId: "openai-codex:secondary",
    alias: "CoWork",
    codexHome: "C:\\codex-home-second",
    monitored: true,
  },
];

describe("codexAccountRelogin — isolation between accounts", () => {
  it("isCodexAuthExpired matches only the account with an auth error", () => {
    const mainExpired = usage({ id: "openai-codex", errorCategory: "auth_expired" });
    const coworkLive = usage({
      id: "openai-codex:secondary",
      status: "ok",
      health: "live",
      error: undefined,
      errorCategory: undefined,
      limits: [{ label: "Weekly", usedPercent: 30, resetAt: "2026-11-30T00:00:00Z" }],
    });

    expect(isCodexAuthExpired(mainExpired)).toBe(true);
    expect(isCodexAuthExpired(coworkLive)).toBe(false);
  });

  it("isCodexAuthExpired is false for non-Codex providers", () => {
    expect(
      isCodexAuthExpired(usage({ id: "mistral", errorCategory: "auth_expired" })),
    ).toBe(false);
    expect(
      isCodexAuthExpired(usage({ id: "claude-code", errorCategory: "auth_expired" })),
    ).toBe(false);
  });

  it("isCodexAuthExpired is false for simulated entries", () => {
    expect(
      isCodexAuthExpired(usage({ simulated: true, errorCategory: "auth_expired" })),
    ).toBe(false);
  });

  it("isCodexAuthExpired is false for undefined usage", () => {
    expect(isCodexAuthExpired(undefined)).toBe(false);
  });

  it("isCodexAuthExpired accepts not_logged_in as well as auth_expired", () => {
    expect(isCodexAuthExpired(usage({ errorCategory: "not_logged_in" }))).toBe(true);
    expect(isCodexAuthExpired(usage({ errorCategory: "auth_expired" }))).toBe(true);
    expect(isCodexAuthExpired(usage({ errorCategory: "network" }))).toBe(false);
    expect(isCodexAuthExpired(usage({ errorCategory: undefined }))).toBe(false);
  });

  it("codexReloginTarget resolves each account independently", () => {
    const mainTarget = codexReloginTarget(
      usage({ id: "openai-codex", accountAlias: "Main" }),
      ACCOUNTS,
    );
    const coworkTarget = codexReloginTarget(
      usage({ id: "openai-codex:secondary", accountAlias: "CoWork" }),
      ACCOUNTS,
    );

    expect(mainTarget.accountId).toBe("openai-codex");
    expect(mainTarget.displayName).toBe("Main");
    expect(mainTarget.codexHomeLabel).toBe("Default Codex home");
    expect(mainTarget.isExplicitHome).toBe(false);

    expect(coworkTarget.accountId).toBe("openai-codex:secondary");
    expect(coworkTarget.displayName).toBe("CoWork");
    expect(coworkTarget.codexHomeLabel).toBe("C:\\codex-home-second");
    expect(coworkTarget.isExplicitHome).toBe(true);
  });

  it("codexReloginTarget marks paused state per account", () => {
    const pausedAccounts = ACCOUNTS.map((a) =>
      a.accountId === "openai-codex:secondary" ? { ...a, monitored: false } : a,
    );
    const mainTarget = codexReloginTarget(usage({ id: "openai-codex" }), pausedAccounts);
    const coworkTarget = codexReloginTarget(
      usage({ id: "openai-codex:secondary" }),
      pausedAccounts,
    );

    expect(mainTarget.paused).toBe(false);
    expect(coworkTarget.paused).toBe(true);
  });

  it("codexReloginTarget detects pause from usage.monitoringPaused too", () => {
    const target = codexReloginTarget(
      usage({ id: "openai-codex", monitoringPaused: true }),
      ACCOUNTS,
    );
    expect(target.paused).toBe(true);
  });

  it("normalizeCodexReloginError keeps errors independent per call", () => {
    const errA = normalizeCodexReloginError({ code: "login_timeout", message: "Timed out." });
    const errB = normalizeCodexReloginError({ code: "codex_not_installed" });

    expect(errA.code).toBe("login_timeout");
    expect(errA.retryable).toBe(true);
    expect(errA.needsSettings).toBe(false);

    expect(errB.code).toBe("codex_not_installed");
    expect(errB.retryable).toBe(true);
    expect(errB.needsSettings).toBe(false);

    // Mutating one result does not affect the other.
    expect(errA.message).not.toBe(errB.message);
  });
});
