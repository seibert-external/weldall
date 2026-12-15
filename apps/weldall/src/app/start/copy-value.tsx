"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckIcon, ClipboardCopyIcon, copyToClipboard } from "../_components/copy-skill-prompt";

type CopyState = "idle" | "copied" | "failed";
const labels: Record<Exclude<CopyState, "idle">, string> = {
  copied: "Copied",
  failed: "Copy failed",
};

/** Copies one value, such as a question or an address, and says so for three seconds. */
export function CopyValue({
  value,
  label,
  text = "Copy",
  variant = "secondary",
  size = "sm",
}: {
  value: string;
  label: string;
  /** The visible label before copying. */
  text?: string;
  variant?: "primary" | "secondary";
  size?: "sm" | "md";
}) {
  const [state, setState] = useState<CopyState>("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = async () => {
    setState((await copyToClipboard(value)) ? "copied" : "failed");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), 3000);
  };
  const Icon = state === "copied" ? CheckIcon : ClipboardCopyIcon;

  return (
    <span className="start-copy" data-state={state} aria-live="polite">
      <Button
        icon={<Icon aria-hidden="true" width={14} height={14} />}
        label={state === "idle" ? `Copy ${label}` : labels[state]}
        onClick={() => void copy()}
        size={size}
        variant={variant}
      >
        {state === "idle" ? text : labels[state]}
      </Button>
    </span>
  );
}
