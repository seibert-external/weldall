import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { ReactNode } from "react";
import { WeldallLogo } from "./weldall-logo";

export function CompletionPanel({
  title,
  message,
  icon,
  color,
  children,
}: {
  title: string;
  message: string;
  icon: "success" | "warning" | "error";
  color: "success" | "warning" | "error";
  /** What the person can do next. */
  children?: ReactNode;
}) {
  return (
    <div className="login-shell">
      <main className="login-panel setup-panel login-auth-panel">
        <VStack gap={5} hAlign="stretch">
          <WeldallLogo className="login-auth-logo" />
          <VStack gap={3} hAlign="stretch">
            <div className="flex items-center justify-center gap-2">
              <Heading level={1}>{title}</Heading>
              <Icon aria-hidden="true" color={color} icon={icon} size="lg" />
            </div>
            <Text as="p" color="secondary">
              {message}
            </Text>
          </VStack>
          {children}
        </VStack>
      </main>
    </div>
  );
}
