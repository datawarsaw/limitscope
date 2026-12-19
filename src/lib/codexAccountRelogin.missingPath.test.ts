import { describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));

import {
  invokeCodexAccountRelogin,
  normalizeCodexReloginError,
  RELOGIN_CODEX_ACCOUNT_COMMAND,
} from "./codexAccountRelogin";

describe("codexAccountRelogin — missing path / CLI", () => {
  it("normalizeCodexReloginError maps codex_not_installed with install guidance", () => {
    const err = normalizeCodexReloginError({ code: "codex_not_installed" });
    expect(err.code).toBe("codex_not_installed");
    expect(err.message).toContain("Codex CLI");
    expect(err.message).toContain("Install");
    expect(err.retryable).toBe(true);
    expect(err.needsSettings).toBe(false);
  });

  it("normalizeCodexReloginError maps codex_home_missing with settings guidance", () => {
    const err = normalizeCodexReloginError({ code: "codex_home_missing" });
    expect(err.code).toBe("codex_home_missing");
    expect(err.message).toContain("Codex home");
    expect(err.message).toContain("Settings");
    expect(err.retryable).toBe(true);
    expect(err.needsSettings).toBe(true);
  });

  it("normalizeCodexReloginError maps codex_home_collision with settings guidance", () => {
    const err = normalizeCodexReloginError({ code: "codex_home_collision" });
    expect(err.code).toBe("codex_home_collision");
    expect(err.message).toContain("same as the primary");
    expect(err.retryable).toBe(true);
    expect(err.needsSettings).toBe(true);
  });

  it("normalizeCodexReloginError maps codex_account_unknown as non-retryable", () => {
    const err = normalizeCodexReloginError({ code: "codex_account_unknown" });
    expect(err.code).toBe("codex_account_unknown");
    expect(err.retryable).toBe(false);
    expect(err.needsSettings).toBe(true);
  });

  it("normalizeCodexReloginError maps codex_accounts_unavailable as non-retryable", () => {
    const err = normalizeCodexReloginError({ code: "codex_accounts_unavailable" });
    expect(err.code).toBe("codex_accounts_unavailable");
    expect(err.retryable).toBe(false);
    expect(err.needsSettings).toBe(false);
  });

  it("invokeCodexAccountRelogin rejects unknown account ids without calling IPC", async () => {
    tauri.invoke.mockClear();
    await expect(invokeCodexAccountRelogin("openai-codex:rogue")).rejects.toMatchObject(
      { code: "codex_account_unknown" },
    );
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("invokeCodexAccountRelogin rejects non-Tauri environments without calling IPC", async () => {
    tauri.invoke.mockClear();
    // jsdom does not define __TAURI_INTERNALS__.
    await expect(invokeCodexAccountRelogin("openai-codex")).rejects.toMatchObject({
      code: "tauri_unavailable",
    });
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("the IPC command name is the contracted one", () => {
    expect(RELOGIN_CODEX_ACCOUNT_COMMAND).toBe("relogin_codex_account");
  });

  it("a backend codex_not_installed rejection surfaces display-safe copy", () => {
    const err = normalizeCodexReloginError({
      code: "codex_not_installed",
      message: "The Codex CLI was not found. Install it, then try again.",
      transient: false,
    });
    expect(err.message).toBe("The Codex CLI was not found. Install it, then try again.");
    // No paths, no URLs, no raw CLI output.
    expect(err.message).not.toMatch(/[a-zA-Z]:\\/);
    expect(err.message).not.toMatch(/https?:\/\//);
  });
});
