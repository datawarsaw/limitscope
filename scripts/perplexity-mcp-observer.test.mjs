import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyToolCallResponse,
  createJsonRpcObserver,
  credentialBindingForKey,
  writeStatusObservation,
} from "./perplexity-mcp-observer.mjs";

describe("perplexity MCP passive observer", () => {
  it("classifies 2xx tool calls as positive_balance and 402 errors as payment_required", () => {
    expect(
      classifyToolCallResponse({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "Answer" }] },
      }),
    ).toBe("positive_balance");

    expect(
      classifyToolCallResponse({
        jsonrpc: "2.0",
        id: 2,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "Perplexity API error: 402 Payment Required\nInsufficient API credits",
            },
          ],
        },
      }),
    ).toBe("payment_required");

    // Transient or auth errors must not overwrite the last known balance state.
    expect(
      classifyToolCallResponse({
        jsonrpc: "2.0",
        id: 3,
        result: {
          isError: true,
          content: [{ type: "text", text: "Perplexity API error: 429 Too Many Requests" }],
        },
      }),
    ).toBeNull();
  });

  it("tracks only tools/call requests across chunk boundaries", () => {
    const seen = [];
    const obs = createJsonRpcObserver({ onStatus: (s) => seen.push(s) });

    obs.observeClientChunk(
      JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }) + "\n",
    );
    obs.observeServerChunk(
      JSON.stringify({ jsonrpc: "2.0", id: 10, result: { tools: [] } }) + "\n",
    );
    expect(seen).toEqual([]);

    obs.observeClientChunk(
      JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "perplexity_ask" } }) + "\n",
    );
    const resp = JSON.stringify({
      jsonrpc: "2.0",
      id: 11,
      result: { content: [{ type: "text", text: "ok" }] },
    }) + "\n";
    obs.observeServerChunk(resp.slice(0, 20));
    obs.observeServerChunk(resp.slice(20));
    expect(seen).toEqual(["positive_balance"]);
  });

  it("writes a secret-free status file with sha256 credential binding", () => {
    const dir = mkdtempSync(join(tmpdir(), "limitscope-pplx-obs-"));
    try {
      const path = join(dir, "perplexity-status-v1.json");
      const rawKey = "pplx-super-secret-value-a94c";
      const ok = writeStatusObservation(
        path,
        "positive_balance",
        rawKey,
        "2026-12-22T14:55:00.000Z",
      );
      expect(ok).toBe(true);
      const raw = readFileSync(path, "utf8");
      expect(raw).not.toContain(rawKey);
      const parsed = JSON.parse(raw);
      expect(parsed).toEqual({
        version: 1,
        status: "positive_balance",
        observedAt: "2026-12-22T14:55:00.000Z",
        keyTail: "a94c",
        credentialBinding: credentialBindingForKey(rawKey),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
