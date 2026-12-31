"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import type { DelegationView } from "@/server/delegations/lifecycle";
import { send, type Refusal } from "./browser-api";
import { forgetRequest, rememberRequest } from "./pending-request";

const refusals: Record<string, string> = {
  ...Object.fromEntries(
    ["connection_denied", "disabled", "not_found"].map((code) => [
      code,
      "You cannot connect an account there at the moment. Ask your administrator.",
    ]),
  ),
  conflict: "Your connections have changed. Reload this page and try again.",
  invalid_site: "Name the site as company.atlassian.net.",
};

/**
 * Starts the setup of a new connection, or of one that must be renewed, in this tab. After it, the
 * last page of the setup leads back to the request of the agent, if there is one.
 */
export function ConnectAccount({
  connector,
  reconnect,
  request,
}: {
  connector: DelegationView["connectors"][number]["connector"];
  /** The person's own connection that must be renewed. */
  reconnect?: { id: string; name: string };
  request?: string;
}) {
  const [site, setSite] = useState("");
  const what = reconnect ? `“${reconnect.name}”` : connector.name;
  const connect = useMutation<void, Refusal>({
    mutationFn: async () => {
      const { setupUrl } = await send<{ setupUrl: string }>("/api/connectors/setup", {
        connector: connector.key,
        ...(reconnect ? { reconnect: reconnect.id } : {}),
        ...(site.trim() ? { site: site.trim() } : {}),
      });
      if (request) rememberRequest(request);
      else forgetRequest();
      window.location.assign(setupUrl);
    },
  });
  return (
    <>
      {connector.sites && !reconnect && (
        <TextInput
          label="Site"
          isOptional
          description="Needed only if your account can use several sites, for example company.atlassian.net."
          value={site}
          onChange={setSite}
          width="100%"
        />
      )}
      {/* In a row of its own: next to text, a long name leaves no room on a phone. */}
      <div>
        <Button
          type="button"
          label={reconnect ? `Reconnect ${what}` : `Connect ${what}`}
          variant="secondary"
          isLoading={connect.isPending}
          onClick={() => connect.mutate()}
        />
      </div>
      {connect.error && (
        <Banner
          status="error"
          title={`Could not ${reconnect ? "reconnect" : "connect"} ${what}`}
          description={refusals[connect.error.code] ?? connect.error.message}
        />
      )}
    </>
  );
}
