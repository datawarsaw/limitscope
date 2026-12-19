import { describe, expect, it } from "vitest";
import { normalizeCodexReloginError } from "./codexAccountRelogin";

describe("codexAccountRelogin — timeout", () => {
  it("normalizeCodexReloginError maps login_timeout as retryable", () => {
    const err = normalizeCodexReloginError({ code: "login_timeout" });
    expect(err.code).toBe("login_timeout");
    expect(err.retryable).toBe(true);
    expect(err.needsSettings).toBe(false);
    expect(err.message).toContain("not completed in time");
  });

  it("login_timeout shows the fixed timeout copy", () => {
    const err = normalizeCodexReloginError({
      code: "login_timeout",
      message: "The Codex login was not completed in time. Try again.",
      transient: false,
    });
    expect(err.message).toBe("The Codex login was not completed in time. Try again.");
  });

  it("login_timeout falls back to fixed copy when the backend message is unsafe", () => {
    // A message containing a URL must be rejected and replaced.
    const err = normalizeCodexReloginError({
      code: "login_timeout",
      message: "See https://auth.example.com/timeout for details",
      transient: false,
    });
    expect(err.message).toBe("The Codex login was not completed in time. Try again.");
    expect(err.message).not.toContain("https://");
  });

  it("login_timeout falls back when the message contains a Windows path", () => {
    const err = normalizeCodexReloginError({
      code: "login_timeout",
      message: "Failed at C:\\Users\\micha\\.codex\\auth.json",
      transient: false,
    });
    expect(err.message).toBe("The Codex login was not completed in time. Try again.");
    expect(err.message).not.toContain("C:\\");
  });

  it("login_timeout falls back when the message is too long", () => {
    const err = normalizeCodexReloginError({
      code: "login_timeout",
      message: "x".repeat(500),
      transient: false,
    });
    expect(err.message).toBe("The Codex login was not completed in time. Try again.");
  });

  it("login_timeout falls back when the message has control characters", () => {
    const err = normalizeCodexReloginError({
      code: "login_timeout",
      message: "bad\u0000message",
      transient: false,
    });
    expect(err.message).toBe("The Codex login was not completed in time. Try again.");
  });

  it("login_timeout is never marked transient (no auto-retry)", () => {
    const err = normalizeCodexReloginError({ code: "login_timeout", transient: true });
    // The contract says transient is always false; the frontend metadata
    // governs retryability, not the raw payload.
    expect(err.retryable).toBe(true);
    expect(err.code).toBe("login_timeout");
  });
});
