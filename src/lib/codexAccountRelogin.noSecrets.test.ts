// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));

import {
  codexReloginTarget,
  invokeCodexAccountRelogin,
  normalizeCodexReloginError,
  RELOGIN_CODEX_ACCOUNT_COMMAND,
} from "./codexAccountRelogin";
import type { CodexAccountSettings } from "./codexAccounts";
import type { ProviderUsage } from "../types";

// Patterns that must never appear in any display-safe string.
const FORBIDDEN = [
  /sk-[a-zA-Z0-9]/,
  /bearer/i,
  /password/i,
  /secret/i,
  /token/i,
  /api[_-]?key/i,
  /https?:\/\//,
  /[a-zA-Z]:\\/,
  /auth\.json/,
  /credential/i,
  /[\u0000-\u001f\u007f]/,
];

function assertDisplaySafe(label: string, text: string): void {
  for (const pattern of FORBIDDEN) {
    expect(text, `${label} must not match ${pattern}`).not.toMatch(pattern);
  }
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

function usage(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    id: "openai-codex:secondary",
    name: "OpenAI / Codex",
    status: "error",
    health: "error",
    checkedAt: "2026-11-29T12:00:00Z",
    limits: [],
    errorCategory: "auth_expired",
    ...overrides,
  };
}

describe("codexAccountRelogin — no secrets", () => {
  it("every normalized error message is display-safe", () => {
    const codes = [
      "login_in_progress",
      "login_timeout",
      "login_failed",
      "codex_not_installed",
      "codex_home_missing",
      "codex_home_collision",
      "codex_account_unknown",
      "codex_accounts_unavailable",
      "tauri_unavailable",
      "unknown",
      "totally_new_code",
    ];
    for (const code of codes) {
      const err = normalizeCodexReloginError({ code });
      assertDisplaySafe(`error ${code}`, err.message);
    }
  });

  it("never displays the rejection's own message, whatever it contains", () => {
    const fixed = normalizeCodexReloginError({ code: "login_failed" }).message;
    const hostile: unknown[] = [
      "Visit https://evil.example.com/phish",
      "See C:\\Users\\someone\\.codex\\auth.json",
      "sk-secret123 failed",
      "Bearer eyJhbGciOi...",
      "token=abc&password=hunter2",
      "0f8fad5b-d9cb-469f-a165-70867728950e",
      "an unremarkable sentence",
      "bad\u0000null",
      "x".repeat(1000),
      "",
      12345,
      null,
      { nested: "object" },
    ];
    for (const message of hostile) {
      const err = normalizeCodexReloginError({ code: "login_failed", message });
      expect(err.message).toBe(fixed);
    }
    assertDisplaySafe("login_failed", fixed);
  });

  it("does not treat inherited property names as known error codes", () => {
    for (const code of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const err = normalizeCodexReloginError({ code, message: "sk-secret123" });
      expect(err.code).toBe("unknown");
      assertDisplaySafe(code, err.message);
    }
  });

  it("the IPC invoke passes only the accountId — no paths, no arguments", async () => {
    // Simulate a Tauri environment.
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    tauri.invoke.mockResolvedValue(undefined);

    await invokeCodexAccountRelogin("openai-codex:secondary");

    expect(tauri.invoke).toHaveBeenCalledTimes(1);
    const [command, args] = tauri.invoke.mock.calls[0];
    expect(command).toBe(RELOGIN_CODEX_ACCOUNT_COMMAND);
    // The only argument is the account id. No codexHome, no path, no CLI args.
    expect(args).toEqual({ accountId: "openai-codex:secondary" });
    expect(Object.keys(args as object)).toEqual(["accountId"]);

    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it("codexReloginTarget never exposes credential material in display fields", () => {
    const target = codexReloginTarget(
      usage({
        account: { label: "account ••7d10b6e8", identity: "chatgpt-v2:secret-binding" },
      }),
      ACCOUNTS,
    );
    // The account hint is a masked label, never an identity or token.
    if (target.accountHint) {
      expect(target.accountHint).not.toContain("secret");
      expect(target.accountHint).not.toContain("chatgpt-v2:");
    }
    // displayName and codexHomeLabel are user-configured display values.
    assertDisplaySafe("displayName", target.displayName);
  });

  it("the module source never imports a credential store or shell", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const raw = fs.readFileSync(
      path.resolve(__dirname, "codexAccountRelogin.ts"),
      "utf-8",
    );
    const code = raw
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*/g, "");
    expect(code).not.toMatch(/keytar|keyring|credman/i);
    expect(code).not.toMatch(/child_process|exec\(|spawn\(/);
    expect(code).not.toMatch(/fetch\(/);
    expect(code).not.toMatch(/auth\.json/);
    // The only IPC call is the contracted relogin command.
    const invokeCalls = code.match(/invoke[<(]/g) ?? [];
    expect(invokeCalls.length).toBeLessThanOrEqual(1);
  });

  it("unknown account ids are rejected before any IPC call", async () => {
    tauri.invoke.mockClear();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    await expect(invokeCodexAccountRelogin("../../etc/passwd")).rejects.toMatchObject({
      code: "codex_account_unknown",
    });
    await expect(invokeCodexAccountRelogin("openai-codex; rm -rf /")).rejects.toMatchObject({
      code: "codex_account_unknown",
    });
    await expect(invokeCodexAccountRelogin("")).rejects.toMatchObject({
      code: "codex_account_unknown",
    });
    expect(tauri.invoke).not.toHaveBeenCalled();

    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });
});
