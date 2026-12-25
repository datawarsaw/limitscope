import { describe, expect, it } from "vitest";
import type { ProviderUsage } from "../types";
import {
  connectionGuidance,
  connectionNeedsAction,
  connectionPresentation,
  connectionSourceLine,
  connectionState,
} from "./providerConnections";

const NOW = new Date("2026-11-29T12:00:00Z");
const minutesAgo = (minutes: number) =>
  new Date(NOW.getTime() - minutes * 60_000).toISOString();
const hoursAhead = (hours: number) =>
  new Date(NOW.getTime() + hours * 3_600_000).toISOString();

function usage(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    id: "zai",
    name: "Z.ai",
    status: "ok",
    health: "live",
    checkedAt: minutesAgo(2),
    limits: [{ label: "Weekly", usedPercent: 40, resetAt: hoursAhead(30) }],
    ...overrides,
  };
}

describe("connectionState — connected only on a verified current observation", () => {
  it("a live fetch is connected", () => {
    expect(connectionState(usage(), NOW)).toBe("connected");
  });

  it("a live fresh cache snapshot is connected, a stale one is not", () => {
    const cached = usage({
      id: "antigravity",
      dataFreshness: "fresh",
      sourceUpdatedAt: minutesAgo(3),
    });
    expect(connectionState(cached, NOW)).toBe("connected");
    expect(connectionState({ ...cached, dataFreshness: "stale" }, NOW)).toBe("stale");
    // A freshness verdict without a datable snapshot is never connected.
    expect(
      connectionState({ ...cached, sourceUpdatedAt: undefined }, NOW),
    ).toBe("stale");
  });

  it("retained, empty, paused and sample entries are never connected", () => {
    expect(connectionState(usage({ health: "stale", status: "stale", dataFreshness: "fresh", sourceUpdatedAt: minutesAgo(2) }), NOW)).toBe("stale");
    expect(connectionState(usage({ limits: [] }), NOW)).toBe("awaiting");
    expect(connectionState(usage({ health: "unknown", status: "unknown", limits: [] }), NOW)).toBe("awaiting");
    expect(connectionState(usage({ monitoringPaused: true }), NOW)).toBe("paused");
    expect(connectionState(usage({ simulated: true }), NOW)).toBe("sample");
    expect(connectionState(usage({ health: "cooldown", status: "error" }), NOW)).toBe("cooldown");
  });

  it("a passive Claude reading follows the Status view's recency verdict", () => {
    const claude = usage({
      id: "claude-code",
      name: "Claude Code",
      limits: [{ label: "5-hour", usedPercent: 20, resetAt: hoursAhead(3) }],
      claudeStatuslineTimes: { fiveHourConfirmedAt: minutesAgo(5) },
    });
    expect(connectionState(claude, NOW)).toBe("connected");
    expect(
      connectionState(
        { ...claude, claudeStatuslineTimes: { fiveHourConfirmedAt: minutesAgo(90) } },
        NOW,
      ),
    ).toBe("stale");
  });
});

describe("connectionState — failure classification from the runtime's category", () => {
  const failed = (errorCategory: string | undefined, extra: Partial<ProviderUsage> = {}) =>
    usage({
      health: "unavailable",
      status: "error",
      limits: [],
      error: "x",
      ...(errorCategory ? { errorCategory } : {}),
      ...extra,
    });

  it.each([
    ["credential_missing", "setup"],
    ["auth_file_missing", "setup"],
    ["not_logged_in", "setup"],
    ["cache_missing", "setup"],
    ["no_account", "setup"],
    ["quota_missing", "awaiting"],
    ["manual_refresh_required", "awaiting"],
    ["statusline_windows_expired", "awaiting"],
    ["codex_home_collision", "collision"],
    ["codex_home_missing", "setup"],
    ["codex_not_installed", "setup"],
    ["bailian_not_installed", "setup"],
    ["auth_expired", "auth"],
    ["credential_expired", "auth"],
    ["auth_invalid", "auth"],
    ["auth_failed", "auth"],
    ["credential_ambiguous", "ambiguous"],
    ["auth_unreadable", "unreadable"],
    ["credential_unreadable", "unreadable"],
    ["opencodex_config_unreadable", "unreadable"],
  ])("%s → %s", (code, expected) => {
    expect(connectionState(failed(code), NOW)).toBe(expected);
  });

  it("transport failures are a connection problem, not a setup problem", () => {
    for (const code of ["network", "network_error", "offline"]) {
      expect(connectionState(failed(code, { health: "error" }), NOW)).toBe("transport");
    }
  });

  it("an HTTP 401 without a finer code reads as rejected auth; other statuses stay errors", () => {
    expect(
      connectionState(
        failed("unexpected_response", { health: "error", errorHttpStatus: 401 }),
        NOW,
      ),
    ).toBe("auth");
    const http503 = failed("unexpected_response", { health: "error", errorHttpStatus: 503 });
    expect(connectionState(http503, NOW)).toBe("error");
    expect(connectionPresentation(http503, NOW).summary).toContain("HTTP 503");
  });

  it("unavailable without a code is setup; error without a code is a plain failure", () => {
    expect(connectionState(failed(undefined), NOW)).toBe("setup");
    expect(connectionState(failed(undefined, { health: "error" }), NOW)).toBe("error");
  });

  it("an expired sign-in with retained last-good data is never connected and names the data age", () => {
    const retained = usage({
      health: "error",
      status: "error",
      errorCategory: "auth_expired",
      error: "Refresh failed: expired",
      checkedAt: minutesAgo(180),
    });
    const presentation = connectionPresentation(retained, NOW);
    expect(presentation.state).toBe("auth");
    expect(presentation.label).toBe("Sign-in expired");
    expect(presentation.tone).toBe("error");
    expect(connectionSourceLine(retained, presentation, NOW)).toMatch(
      /^Showing last good data from .+ \(3h ago\)$/,
    );
  });

  it("source lines: connected names its verification time, paused names the frozen reading", () => {
    const live = usage();
    expect(connectionSourceLine(live, connectionPresentation(live, NOW), NOW)).toMatch(
      /^Verified .+ \(2m ago\)$/,
    );
    const paused = usage({ monitoringPaused: true, checkedAt: minutesAgo(60) });
    expect(connectionSourceLine(paused, connectionPresentation(paused, NOW), NOW)).toMatch(
      /^Collection stopped · last reading from .+ \(1h ago\)$/,
    );
  });

  it("only actionable credential states open guidance by default", () => {
    expect(connectionNeedsAction("setup")).toBe(true);
    expect(connectionNeedsAction("auth")).toBe(true);
    expect(connectionNeedsAction("ambiguous")).toBe(true);
    expect(connectionNeedsAction("unreadable")).toBe(true);
    for (const state of ["connected", "stale", "awaiting", "paused", "transport", "error"] as const) {
      expect(connectionNeedsAction(state)).toBe(false);
    }
  });
});

describe("Codex recovery guidance", () => {
  const cowork = {
    accountId: "openai-codex:secondary",
    name: "CoWork",
    codexHome: "C:\\codex-cowork",
    otherName: "Main",
  };

  it("asks the user to confirm the account folder before signing in", () => {
    const guidance = connectionGuidance(cowork.accountId, "auth", cowork)!;
    expect(guidance[0]).toContain(cowork.codexHome);
    expect(guidance[1]).toContain("different from Main");
  });

  it("stops at folder setup when the runtime detects a collision", () => {
    const guidance = connectionGuidance(cowork.accountId, "collision", cowork)!;
    expect(guidance).toHaveLength(1);
    expect(guidance[0]).toContain("Choose a different folder");
  });
});

describe("provider-specific guidance", () => {
  it("Mistral names the exact Credential Manager targets and never writes them", () => {
    const missing = connectionGuidance("mistral", "setup")!;
    expect(missing.join(" ")).toContain("ai.mistral.vibe");
    expect(missing.join(" ")).toContain("MISTRAL_API_KEY");
    expect(missing.join(" ")).toContain("never writes");
    const ambiguous = connectionGuidance("mistral", "ambiguous")!;
    expect(ambiguous[0]).toContain("MISTRAL_API_KEY@ai.mistral.vibe");
    expect(connectionGuidance("mistral", "auth")![0]).toContain("rejected");
  });

  it("explains Claude's local snapshot and OpenDesign's manual refresh", () => {
    expect(connectionGuidance("claude-code", "awaiting")?.join(" ")).toContain("local status-line snapshot");
    expect(connectionGuidance("opendesign", "awaiting")?.join(" ")).toContain("toolbar refresh skips OpenDesign");
  });

  it("sample data and unknown providers get no guidance", () => {
    expect(connectionGuidance("zai", "sample")).toBeNull();
    expect(connectionGuidance("unregistered", "setup")).toBeNull();
    expect(connectionGuidance("constructor", "setup")).toBeNull();
  });
});

describe("connectionState — Claude live freshness rule", () => {
  const MIN = 60_000;
  const iso = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

  const claudeLiveEntry = (
    ageMinutes: number,
    live: Partial<NonNullable<ProviderUsage["claudeLive"]>> = {},
  ): ProviderUsage =>
    usage({
      id: "claude-code",
      name: "Claude Code",
      status: "stale",
      health: "stale",
      dataFreshness: "stale",
      limits: [
        {
          label: "5-hour",
          usedPercent: 20,
          resetAt: hoursAhead(3),
          observedAt: iso(-ageMinutes * MIN),
        },
      ],
      claudeLive: {
        state: "ok",
        source: "server",
        observedAt: iso(-ageMinutes * MIN),
        ...live,
      },
    });

  it("connects a healthy idle lane with a live block instead of calling it stale", () => {
    expect(
      connectionState(claudeLiveEntry(20, { nextCheckAt: iso(10 * MIN) }), NOW),
    ).toBe("connected");
  });

  it("keeps a degraded or overdue live-block lane stale", () => {
    expect(
      connectionState(
        claudeLiveEntry(22, { state: "backoff", nextCheckAt: iso(12 * MIN) }),
        NOW,
      ),
    ).toBe("stale");
    expect(
      connectionState(claudeLiveEntry(20, { nextCheckAt: iso(-5 * MIN) }), NOW),
    ).toBe("stale");
  });

  it("keeps the runtime verdict for a Claude entry without a live block", () => {
    const { claudeLive: _omit, ...noLive } = claudeLiveEntry(20, {
      nextCheckAt: iso(10 * MIN),
    });
    expect(connectionState(noLive, NOW)).toBe("stale");
  });
});
