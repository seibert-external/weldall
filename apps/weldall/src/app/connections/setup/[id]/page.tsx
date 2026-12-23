import { VStack } from "@astryxdesign/core/Stack";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/server/auth/auth";
import { SetupForm } from "./setup-form";
export const metadata = {
  title: "Connect an account",
  referrer: "no-referrer" as const,
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await auth.api.getSession({ headers: await headers() });
  // Only without a session: one that may not log in would come straight back here.
  if (!session) redirect(`/login?setup=${encodeURIComponent(id)}`);
  return (
    <div className="login-shell">
      <main className="login-panel setup-panel">
        <VStack gap={5} hAlign="stretch">
          <SetupForm id={id} />
        </VStack>
      </main>
    </div>
  );
}
