"use client";

/**
 * One chain read as screen state: idle until it can run, loading, ready, or
 * an error with its reason. `reload` runs it again.
 */

import { useCallback, useEffect, useState } from "react";
import type { Result } from "@tabai/shared";

import type { Loadable } from "./app-state";

export function useRead<T>(enabled: boolean, read: () => Promise<Result<T>>, deps: readonly unknown[]): readonly [Loadable<T>, () => void] {
  const [state, setState] = useState<Loadable<T>>({ state: "idle" });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!enabled) {
      setState({ state: "idle" });
      return;
    }
    let stopped = false;
    setState((previous) => (previous.state === "ready" ? previous : { state: "loading" }));
    read().then(
      (result) => {
        if (!stopped) setState(result.ok ? { state: "ready", value: result.value } : { state: "error", message: result.error.message });
      },
      (error: unknown) => {
        if (!stopped) setState({ state: "error", message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => {
      stopped = true;
    };
    // `read` is rebuilt every render; `deps` says when it means something new.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, nonce, ...deps]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return [state, reload] as const;
}
