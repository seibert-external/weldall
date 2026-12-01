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
            Login to Weldall CLI
          </Heading>
          <p>Only approve if you started this login from the Weldall CLI on this device.</p>
          <ConsentOptions />
        </VStack>
      </section>
    </main>
  );
}
