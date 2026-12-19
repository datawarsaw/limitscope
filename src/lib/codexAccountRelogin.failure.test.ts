import { describe, expect, it } from "vitest";
import { normalizeCodexReloginError } from "./codexAccountRelogin";

describe("codexAccountRelogin — failure", () => {
  it("normalizeCodexReloginError maps login_failed as retryable", () => {
    const err = normalizeCodexReloginError({ code: "login_failed" });
    expect(err.code).toBe("login_failed");
    expect(err.retryable).toBe(true);
    expect(err.needsSettings).toBe(false);
    expect(err.message).toContain("did not complete");
  });

  it("normalizeCodexReloginError maps login_in_progress as retryable", () => {
    const err = normalizeCodexReloginError({ code: "login_in_progress" });
    expect(err.code).toBe("login_in_progress");
    expect(err.retryable).toBe(true);
    expect(err.message).toContain("already in progress");
  });

  it("unknown error codes degrade to a generic retryable message", () => {
    const err = normalizeCodexReloginError({ code: "some_new_backend_code" });
    expect(err.code).toBe("unknown");
    expect(err.retryable).toBe(true);
    expect(err.needsSettings).toBe(false);
    expect(err.message).toBe("The Codex login did not complete. Try again.");
  });

  it("non-object errors degrade to a generic retryable message", () => {
    for (const raw of [null, undefined, "string error", 42, true, []]) {
      const err = normalizeCodexReloginError(raw);
      expect(err.code).toBe("unknown");
      expect(err.message).toBe("The Codex login did not complete. Try again.");
    }
  });

  it("an object without a code degrades to unknown", () => {
    const err = normalizeCodexReloginError({ message: "something failed" });
    expect(err.code).toBe("unknown");
    expect(err.message).toBe("The Codex login did not complete. Try again.");
  });

  it("a known code with an unsafe message uses the fixed fallback", () => {
    const err = normalizeCodexReloginError({
      code: "login_failed",
      message: "Error: token sk-abc123 rejected at https://api.openai.com",
      transient: false,
    });
    expect(err.code).toBe("login_failed");
    expect(err.message).toBe("The Codex login did not complete. Try again.");
    expect(err.message).not.toContain("sk-");
    expect(err.message).not.toContain("https://");
  });

  it("a known code shows the UI's own copy, not the backend's", () => {
    const err = normalizeCodexReloginError({
      code: "login_failed",
      message: "The Codex CLI could not be started.",
      transient: false,
    });
    expect(err.message).toBe("The Codex login did not complete. Try again.");
  });

  it("an empty message falls back to the fixed copy", () => {
    const err = normalizeCodexReloginError({ code: "login_failed", message: "   " });
    expect(err.message).toBe("The Codex login did not complete. Try again.");
  });

  it("every known error code produces a non-empty display-safe message", () => {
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
    ] as const;
    for (const code of codes) {
      const err = normalizeCodexReloginError({ code });
      expect(err.message.length).toBeGreaterThan(0);
      expect(err.message).not.toMatch(/https?:\/\//);
      expect(err.message).not.toMatch(/[a-zA-Z]:\\/);
      expect(err.message).not.toMatch(/[\u0000-\u001f\u007f]/);
    }
  });
});
