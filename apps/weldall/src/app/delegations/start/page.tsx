import { Banner } from "@astryxdesign/core/Banner";
import { VStack } from "@astryxdesign/core/Stack";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { isDelegationRequest } from "@/lib/login-return";
import { auth } from "@/server/auth/auth";
import { Refusal } from "../browser-api";
import { StartForm } from "./start-form";

export const metadata = {
  title: "Allow an agent",
  referrer: "no-referrer" as const,
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";

/** Shows a person what an agent service asks for. Opening this address changes nothing. */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { request } = await searchParams;
  const isRequest = typeof request === "string" && isDelegationRequest(request);
  const session = isRequest ? await auth.api.getSession({ headers: await headers() }) : null;
  // Only without a session: one that may not log in would come straight back here.
  if (isRequest && !session) redirect(`/login?delegation=${request}`);
  return (
    <div className="login-shell">
      <main className="login-panel setup-panel">
        <VStack gap={5} hAlign="stretch">
          {isRequest && session ? (
            <StartForm request={request} email={session.user.email} />
          ) : (
            <Banner
              status="error"
              title="Request unavailable"
              description={new Refusal("invalid_request").message}
            />
          )}
        </VStack>
      </main>
    </div>
  );
}
