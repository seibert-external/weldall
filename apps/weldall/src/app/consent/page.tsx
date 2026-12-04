import { Heading } from "@astryxdesign/core/Heading";
import { VStack } from "@astryxdesign/core/Stack";
import { ConsentOptions } from "./consent-options";
import { WeldallLogo } from "../_components/weldall-logo";

export default function Consent() {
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
