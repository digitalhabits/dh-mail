import * as React from "react";

/**
 * The time now, in milliseconds, for a component that shows something that
 * depends on it ("missed", "in the past", "since 3 pm").
 *
 * Read once when the component mounts and again every `everyMs`, so the
 * words change as time passes, and not only when something else makes the
 * component draw again. Reading `Date.now()` while drawing gives a different
 * answer each time React draws, which React's rules do not allow.
 */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(id);
  }, [everyMs]);
  return now;
}
