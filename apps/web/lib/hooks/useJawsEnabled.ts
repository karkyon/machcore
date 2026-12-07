import { useEffect, useState } from "react";

// NAMA-TUME(生爪・治具)をこのインスタンスで使うか(group では隠す)。分かるまでは null。
let cache: boolean | null = null;
let inflight: Promise<boolean> | null = null;

export function useJawsEnabled(): boolean | null {
  const [v, setV] = useState<boolean | null>(cache);
  useEffect(() => {
    if (cache != null) { setV(cache); return; }
    if (!inflight) {
      inflight = fetch("/api/jaws-config")
        .then(r => (r.ok ? r.json() : { enabled: false }))
        .then(d => (cache = !!d?.enabled))
        .catch(() => false);
    }
    inflight.then(setV);
  }, []);
  return v;
}
