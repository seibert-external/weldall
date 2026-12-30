"use client";

import { Button } from "@astryxdesign/core/Button";
import { useSyncExternalStore } from "react";
import { pendingRequest } from "@/app/delegations/pending-request";
import { isDelegationRequest } from "@/lib/login-return";

const subscribeToNothing = () => () => undefined;

/** The way back for a person who connected this account to allow an agent. */
export function ContinueWithAgent() {
  const request = useSyncExternalStore(subscribeToNothing, pendingRequest, () => null);
  if (!request || !isDelegationRequest(request)) return null;
  return (
    <Button
      href={`/delegations/start?request=${request}`}
      label="Continue with the agent"
      variant="primary"
    />
  );
}
