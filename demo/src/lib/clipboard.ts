import { useEffect, useRef, useState } from "react";
import { clearTimer } from "./timers";
/** Write text to the clipboard. Resolves false when the browser refuses. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
/**
 * "Copied" flag that clears itself. The timer is cleared on unmount and on
 * every new flash, so a rapid second copy never leaves a stale flag behind.
 */
export function useCopiedFlag(resetMs = 1800) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => clearTimer(timerRef), []);
  const flash = () => {
    setCopied(true);
    clearTimer(timerRef);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, resetMs);
  };
  return [copied, flash] as const;
}
