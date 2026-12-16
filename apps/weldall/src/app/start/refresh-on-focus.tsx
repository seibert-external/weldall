"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** Progress happens in the desktop app; coming back to this tab shows the new state. */
export function RefreshOnFocus() {
  const router = useRouter();
  useEffect(() => {
    const refresh = () => router.refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [router]);
  return null;
}
