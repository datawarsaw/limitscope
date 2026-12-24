import type { ProviderUsage } from "../types";
import { isCodexProviderId } from "./providerIds";

// Settings events can arrive before the next snapshot. An explicit switch
// takes precedence, including when a previously disabled tool comes back.
export function monitoredTools(
  usages: ProviderUsage[],
  monitored?: Record<string, boolean>,
  disabled?: readonly string[],
) {
  if (!monitored && !disabled?.length) return usages;
  return usages.filter(({ id }) =>
    isCodexProviderId(id) || (monitored?.[id] ?? !disabled?.includes(id)),
  );
}
