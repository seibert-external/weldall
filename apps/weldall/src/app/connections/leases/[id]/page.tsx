import { VStack } from "@astryxdesign/core/Stack";
import { LeaseForm } from "./lease-form";
export const metadata = {
  title: "Confirm a connection lease",
  referrer: "no-referrer" as const,
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return (
    <div className="login-shell">
      <main className="login-panel setup-panel">
        <VStack gap={5} hAlign="stretch">
          <LeaseForm id={(await params).id} />
        </VStack>
      </main>
    </div>
  );
}
