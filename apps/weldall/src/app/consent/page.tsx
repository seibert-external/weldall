import { Heading } from "@astryxdesign/core/Heading";
import { VStack } from "@astryxdesign/core/Stack";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/server/auth/auth";
import { ConsentOptions } from "./consent-options";
import { WeldallLogo } from "../_components/weldall-logo";

export const dynamic = "force-dynamic";

export default async function Consent({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) {
    // E.g. the link was opened in a private window. The login page resumes the same OAuth request.
    const query = new URLSearchParams(
      Object.entries(await searchParams).flatMap(([name, value]) =>
        [value ?? []].flat().map((item) => [name, item]),
      ),
    );
    redirect(`/login?${query}`);
  }
  return (
    <main className="login-shell">
      <section className="login-panel consent-panel" aria-labelledby="consent-heading">
        <VStack gap={4} hAlign="stretch">
          <WeldallLogo className="login-auth-logo" />
          <Heading level={1} id="consent-heading">
            Sign in to Weldall
          </Heading>
          <p>
            Approve only if you just started this sign-in yourself on this device, in the Weldall
            app, the desktop client or the CLI.
          </p>
          <ConsentOptions />
        </VStack>
      </section>
    </main>
  );
}
