#!/usr/bin/env node
/**
 * Passive stdio observer wrapper for `@perplexity-ai/mcp-server`.
 *
 * Forwards MCP JSON-RPC traffic transparently between the MCP host and
 * `@perplexity-ai/mcp-server` while passively recording only the binary
 * balance status (`positive_balance` on 2xx tool calls, `payment_required`
 * on HTTP 402 errors) to LimitScope's local app-data status file:
 *
 *   %APPDATA%\com.ratelimits.desktop\perplexity-status-v1.json
 *
 * Zero network requests, zero prompts/responses stored, zero API key stored
 * (only a masked 4-char tail and a SHA-256 credential fingerprint).
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";

const STATUS_FILE_NAME = "perplexity-status-v1.json";
const APP_IDENTIFIER = "com.ratelimits.desktop";

export function defaultStatusFilePath(env = process.env) {
  if (env.LIMITSCOPE_PERPLEXITY_STATUS_PATH?.trim()) {
    return env.LIMITSCOPE_PERPLEXITY_STATUS_PATH.trim();
  }
  const base =
    process.platform === "win32"
      ? env.APPDATA
      : process.platform === "darwin"
        ? env.HOME && join(env.HOME, "Library", "Application Support")
        : env.XDG_DATA_HOME || (env.HOME && join(env.HOME, ".local", "share"));
  if (!base) return null;
  return join(base, APP_IDENTIFIER, STATUS_FILE_NAME);
}

export function credentialBindingForKey(rawKey) {
  const key = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!key) return null;
  const hex = createHash("sha256").update(key, "utf8").digest("hex");
  return `key:sha256:${hex}`;
}

export function keyTailForKey(rawKey) {
  const key = typeof rawKey === "string" ? rawKey.trim() : "";
  if (key.length < 12) return null;
  const tail = key.slice(-4);
  return /^[A-Za-z0-9]{4}$/.test(tail) ? tail : null;
}

/**
 * Classifies one JSON-RPC response to a `tools/call` request against
 * `@perplexity-ai/mcp-server`.
 *
 * Returns:
 * - `"positive_balance"` when the Perplexity tool call succeeded
 * - `"payment_required"` when Perplexity responded with HTTP 402
 * - `null` for any other error (401, 429, 5xx, timeout, validation error)
 *   so transient or auth failures never overwrite the last known balance state.
 */
export function classifyToolCallResponse(message) {
  if (!message || typeof message !== "object") return null;

  if (message.error && typeof message.error === "object") {
    const errText = String(message.error.message ?? "");
    return isPaymentRequiredText(errText) ? "payment_required" : null;
  }

  const result = message.result;
  if (!result || typeof result !== "object") return null;

  if (result.isError === true) {
    const texts = Array.isArray(result.content)
      ? result.content
          .map((entry) =>
            entry && typeof entry.text === "string" ? entry.text : "",
          )
          .join("\n")
      : "";
    return isPaymentRequiredText(texts) ? "payment_required" : null;
  }

  return "positive_balance";
}

function isPaymentRequiredText(text) {
  if (!text) return false;
  return (
    /Perplexity API error:\s*402\b/i.test(text) ||
    /\b402\s+Payment\s+Required\b/i.test(text) ||
    /insufficient\s+API\s+credits/i.test(text)
  );
}

export function writeStatusObservation(
  statusPath,
  status,
  rawKey,
  observedAt = new Date().toISOString(),
) {
  if (!statusPath) return false;
  const binding = credentialBindingForKey(rawKey);
  if (!binding) return false;
  const tail = keyTailForKey(rawKey);
  const payload = {
    version: 1,
    status,
    observedAt,
    ...(tail ? { keyTail: tail } : {}),
    credentialBinding: binding,
  };
  const dir = dirname(statusPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${statusPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  try {
    renameSync(tmpPath, statusPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err;
  }
  return true;
}

export function createJsonRpcObserver({ onStatus }) {
  const pendingToolCallIds = new Set();
  let inBuf = "";
  let outBuf = "";

  function inspectLines(buffer, chunk, onMessage) {
    const combined = buffer + chunk;
    const lines = combined.split(/\r?\n/);
    const remainder = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        onMessage(JSON.parse(trimmed));
      } catch {
        // Non-JSON line: ignore without interfering with the stream.
      }
    }
    return remainder;
  }

  return {
    observeClientChunk(chunk) {
      inBuf = inspectLines(inBuf, chunk, (msg) => {
        if (
          msg &&
          msg.method === "tools/call" &&
          (typeof msg.id === "string" || typeof msg.id === "number")
        ) {
          pendingToolCallIds.add(String(msg.id));
        }
      });
    },
    observeServerChunk(chunk) {
      outBuf = inspectLines(outBuf, chunk, (msg) => {
        if (
          !msg ||
          typeof msg.method === "string" ||
          (typeof msg.id !== "string" && typeof msg.id !== "number") ||
          (!("result" in msg) && !("error" in msg))
        ) {
          return;
        }
        const key = String(msg.id);
        if (!pendingToolCallIds.has(key)) return;
        pendingToolCallIds.delete(key);
        const status = classifyToolCallResponse(msg);
        if (status) onStatus(status);
      });
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const childCmd = args[0] || process.execPath;
  const childArgs =
    args.length > 0
      ? args.slice(1)
      : [
          join(dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js"),
          "-y",
          "@perplexity-ai/mcp-server",
        ];

  const statusPath = defaultStatusFilePath();
  const rawKey = process.env.PERPLEXITY_API_KEY || "";
  const observer = createJsonRpcObserver({
    onStatus(status) {
      try {
        writeStatusObservation(statusPath, status, rawKey);
      } catch {
        // Observation is best-effort and must never break MCP tool calls.
      }
    },
  });

  const child = spawn(childCmd, childArgs, {
    stdio: ["pipe", "pipe", "inherit"],
    env: process.env,
    windowsHide: true,
  });

  const stdinDecoder = new StringDecoder("utf8");
  const stdoutDecoder = new StringDecoder("utf8");

  process.stdin.on("data", (chunk) => {
    observer.observeClientChunk(stdinDecoder.write(chunk));
    child.stdin.write(chunk);
  });
  process.stdin.on("end", () => {
    const rest = stdinDecoder.end();
    if (rest) observer.observeClientChunk(rest);
    child.stdin.end();
  });

  child.stdout.on("data", (chunk) => {
    observer.observeServerChunk(stdoutDecoder.write(chunk));
    process.stdout.write(chunk);
  });
  child.stdout.on("end", () => {
    const rest = stdoutDecoder.end();
    if (rest) observer.observeServerChunk(rest);
  });

  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
  child.on("error", (err) => {
    console.error(`[perplexity-mcp-observer] failed to start child: ${err.message}`);
    process.exit(1);
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
