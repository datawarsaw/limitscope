import { useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { formatResetLine } from "../lib/format";

interface NativeWindow {
  usedPercent: number;
  resetsAt: number;
}

interface Observation {
  receivedAt: number;
  fiveHour: NativeWindow | null;
  sevenDay: NativeWindow | null;
}

const messages: Record<string, string> = {
  busy: "A native quota read is already running.",
  "cooldown": "Wait briefly before trying another native quota read.",
  unsupportedCli: "This read requires the verified Windows Claude Code 2.1.330 build.",
  unsupportedRoute: "Native quota is unavailable with this Claude Code routing configuration.",
};

function describeWindow(sample: NativeWindow | null, now: Date): string {
  if (sample === null || sample.resetsAt * 1000 <= now.getTime()) return "Unavailable";
  const reset = formatResetLine(new Date(sample.resetsAt * 1000).toISOString(), now);
  return reset ? `${sample.usedPercent}% used · ${reset}` : `${sample.usedPercent}% used`;
}

function NativeQuotaRead({ now }: { now: Date }) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [sample, setSample] = useState<Observation | null>(null);

  async function read() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setSample(null);
    setMessage("");
    try {
      const result = await invoke<Observation>("refresh_claude_native_quota");
      setSample(result);
      setMessage("Claude Code response received.");
    } catch (error) {
      setMessage(
        typeof error === "string" && Object.prototype.hasOwnProperty.call(messages, error)
          ? messages[error]
          : "Claude Code quota is unavailable. Wait a minute before retrying.",
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <p>
        Uses the installed Claude Code session for one subscription quota read.
        Results apply to that read only. Server measurement time and account
        match with statusLine are unknown.
      </p>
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

export function ClaudeNativeQuota({ now }: { now: Date }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="claude-setup claude-refresh"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Native Claude quota (manual)</summary>
      {open && <NativeQuotaRead now={now} />}
    </details>
  );
}
