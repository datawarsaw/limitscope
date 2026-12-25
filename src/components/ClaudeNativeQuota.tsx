import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { formatResetLine } from "../lib/format";

export interface NativeWindow {
  usedPercent: number;
  resetsAt: number;
}

export interface Observation {
  receivedAt: number;
  fiveHour: NativeWindow | null;
  sevenDay: NativeWindow | null;
}

export type ClaudeNativeQuotaFailure =
  | "busy"
  | "cooldown"
  | "unsupportedCli"
  | "unsupportedRoute"
  | "unavailable";

const FALLBACK_MESSAGE =
  "Claude Code native quota is unavailable. Wait a minute before retrying; passive statusLine monitoring remains usable.";

const messages: Record<ClaudeNativeQuotaFailure, string> = {
  busy: "A native quota read is already running.",
  "cooldown": "Wait briefly before trying another native quota read.",
  unsupportedCli:
    "This read requires a verified Windows Claude Code executable (trusted Anthropic publisher and Claude Code product). Passive statusLine monitoring remains usable.",
  unsupportedRoute:
    "Native quota is unavailable with this Claude Code routing configuration. Passive statusLine monitoring remains usable.",
  unavailable:
    "Claude Code did not return a compatible native quota response (protocol or read error). Wait a minute before retrying; passive statusLine monitoring remains usable.",
};

export function claudeNativeQuotaErrorMessage(error: unknown): string {
  if (typeof error === "string" && Object.prototype.hasOwnProperty.call(messages, error)) {
    return messages[error as ClaudeNativeQuotaFailure];
  }
  return FALLBACK_MESSAGE;
}

function describeWindow(sample: NativeWindow | null, now: Date): string {
  if (sample === null || sample.resetsAt * 1000 <= now.getTime()) return "Unavailable";
  const reset = formatResetLine(new Date(sample.resetsAt * 1000).toISOString(), now);
  return reset ? `${sample.usedPercent}% used · ${reset}` : `${sample.usedPercent}% used`;
}

/**
 * What the manual read is, in one sentence. Without a live block the bar
 * shows statusLine values the read cannot be matched to (neither the server
 * measurement time nor the account is known to agree), so the copy says so.
 * While the runtime reports live checks, the read and the bar measure the
 * same subscription windows, and the copy says that instead: the read is a
 * snapshot of the windows the bar shows, taken at the moment of the click.
 */
export function claudeNativeReadNote(live: boolean): string {
  return live
    ? "Uses the installed Claude Code session for one quota read of the 5-hour and 7-day windows, like the floating bar shows. Values are from the moment you click."
    : "Uses the installed Claude Code session for one subscription quota read. Results apply to that read only. Server measurement time and account match with statusLine are unknown.";
}

function NativeQuotaRead({ now, live }: { now: Date; live: boolean }) {
  const pending = useRef(false);
  const mounted = useRef(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [sample, setSample] = useState<Observation | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function read() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setSample(null);
    setMessage("");
    try {
      const result = await invoke<Observation>("refresh_claude_native_quota");
      if (!mounted.current) return;
      setSample(result);
      setMessage("Claude Code response received.");
    } catch (error) {
      if (!mounted.current) return;
      setMessage(claudeNativeQuotaErrorMessage(error));
    } finally {
      pending.current = false;
      if (mounted.current) {
        setBusy(false);
      }
    }
  }

  return (
    <>
      <p>{claudeNativeReadNote(live)}</p>
      <button
        type="button"
        className="claude-refresh-button"
        aria-disabled={busy || undefined}
        aria-busy={busy || undefined}
        onClick={() => void read()}
      >
        {busy ? "Reading Claude quota…" : "Read native quota"}
      </button>
      <p role="status" className="claude-refresh-result">{message}</p>
      {sample && (
        <>
          <p>Response received at {new Date(sample.receivedAt * 1000).toLocaleTimeString()}.</p>
          <dl>
            <dt>5-hour quota</dt>
            <dd>{describeWindow(sample.fiveHour, now)}</dd>
            <dt>7-day quota</dt>
            <dd>{describeWindow(sample.sevenDay, now)}</dd>
          </dl>
        </>
      )}
    </>
  );
}

/**
 * The manual native read. `live` says whether the runtime reports live
 * checks for Claude Code, which decides how the read describes itself (see
 * claudeNativeReadNote). The read itself never changes: it runs only when
 * the user asks for it and never feeds the bar.
 */
export function ClaudeNativeQuota({
  now,
  live = false,
}: {
  now: Date;
  live?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="claude-setup claude-refresh"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Native Claude quota (manual)</summary>
      {open && <NativeQuotaRead now={now} live={live} />}
    </details>
  );
}
