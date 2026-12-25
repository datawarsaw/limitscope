import { useEffect, useRef, useState } from "react";
import type { ProviderUsage } from "../types";
import {
  computeUseFirst,
  useFirstEqual,
  type UseFirstResult,
} from "../lib/useFirst";

/**
 * The "use first" winner for the floating bar.
 *
 * Recomputes when the snapshot changes and at most once a minute for time
 * passing (weekly resets approaching, 5-hour windows exhausting). The
 * returned value only changes when the winner actually changes, so the hook
 * adds no idle re-renders — the 0.8.50 rule.
 */
export function useUseFirst(
  usages: readonly ProviderUsage[],
): UseFirstResult | null {
  const [result, setResult] = useState<UseFirstResult | null>(null);
  const resultRef = useRef<UseFirstResult | null>(null);

  useEffect(() => {
    const compute = () => {
      const next = computeUseFirst(usages, new Date());
      if (!useFirstEqual(resultRef.current, next)) {
        resultRef.current = next;
        setResult(next);
      }
    };

    compute();

    // At most once a minute for time passing. The snapshot-change path is
    // the effect re-running on a new `usages` array.
    const timer = window.setInterval(compute, 60_000);
    return () => window.clearInterval(timer);
  }, [usages]);

  return result;
}
