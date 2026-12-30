"use client";

import { useState } from "react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Heading } from "@astryxdesign/core/Heading";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { Selector } from "@astryxdesign/core/Selector";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { HaltTarget, HaltView } from "@/server/delegations/halts";
import { useTRPC } from "@/trpc/react";
import { HerocrumbsActions } from "../../_components/herocrumbs";
import { useOperationToast } from "../../_components/use-operation-toast";

const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const kinds: { value: HaltTarget["target"]; label: string }[] = [
  { value: "service", label: "All agents of one agent service" },
  { value: "connector", label: "One connector" },
  { value: "resource", label: "All rights at one service" },
  { value: "right", label: "One right at one service" },
];

/** What a halt stops, as a part of a sentence. */
const nameOf = ({ service, connector, resource, scope }: HaltView) =>
  service
    ? `all agents at ${service.name}`
    : connector
      ? `the connector ${connector.name}`
      : scope
        ? `${scope} at ${resource?.name}`
        : `all rights at ${resource?.name}`;
const capitalized = (halt: HaltView) =>
  halt.scope ? nameOf(halt) : nameOf(halt).replace(/^[a-z]/, (letter) => letter.toUpperCase());

/** What administrators stopped, with the dialog that stops more. */
export function HaltsCard() {
  const trpc = useTRPC();
  const halts = useQuery(trpc.admin.delegations.halts.queryOptions());
  const [isHalting, setIsHalting] = useState(false);
  const [chosen, setChosen] = useState<HaltView | null>(null);
  const [isLifting, setIsLifting] = useState(false);
  return (
    <>
      <HerocrumbsActions>
        <Button label="Halt…" onClick={() => setIsHalting(true)} variant="destructive" />
      </HerocrumbsActions>
      {halts.error ? (
        <Banner
          container="card"
          status="error"
          title="Could not load halts"
          description={halts.error.message}
        />
      ) : (
        <Card>
          <VStack gap={3} hAlign="stretch">
            <Heading level={2}>Halts</Heading>
            <Text as="p" color="secondary">
              A halt stops new access for agents at once and until you lift it, also when the
              manifest is applied again. Delegations stay as they are. Only deleting what is halted
              lifts a halt too.
            </Text>
            {halts.data?.length ? (
              <ul className="m-0 list-none divide-y divide-[var(--color-border)] p-0">
                {halts.data.map((halt) => (
                  <li
                    key={halt.id}
                    className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-3"
                  >
                    <Text className="min-w-0 flex-1 basis-64 wrap-anywhere" weight="semibold">
                      {capitalized(halt)}
                    </Text>
                    <Text className="whitespace-nowrap">
                      {dateFormatter.format(new Date(halt.createdAt))}
                    </Text>
                    <Text className="wrap-anywhere" color="secondary">
                      {halt.createdBy}
                    </Text>
                    <Button
                      label="Lift"
                      onClick={() => {
                        setChosen(halt);
                        setIsLifting(true);
                      }}
                      size="sm"
                      variant="secondary"
                    />
                  </li>
                ))}
              </ul>
            ) : (
              <Text as="p">{halts.isPending ? "Loading halts…" : "Nothing is halted."}</Text>
            )}
          </VStack>
        </Card>
      )}
      {/* Closed but not removed: the dialogs themselves give the focus back to the button. */}
      <HaltDialog isOpen={isHalting} onClose={() => setIsHalting(false)} />
      {chosen && (
        <LiftHaltDialog halt={chosen} isOpen={isLifting} onClose={() => setIsLifting(false)} />
      )}
    </>
  );
}

interface Choice {
  service: string | null;
  connector: string | null;
  resource: string | null;
  scope: string | null;
}

/** The target once everything that names it is chosen. */
export function haltTargetOf(
  target: HaltTarget["target"],
  { service, connector, resource, scope }: Choice,
): HaltTarget | null {
  if (target === "service") return service ? { target, service } : null;
  if (target === "connector") return connector ? { target, connector } : null;
  if (!resource) return null;
  if (target === "resource") return { target, resource };
  return scope ? { target, resource, scope } : null;
}

const noChoice: Choice = { service: null, connector: null, resource: null, scope: null };

export function HaltDialog({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const operationToast = useOperationToast();
  const options = useQuery(trpc.admin.delegations.filterOptions.queryOptions());
  const [kind, setKind] = useState<HaltTarget["target"]>("service");
  const [choice, setChoice] = useState(noChoice);
  const target = haltTargetOf(kind, choice);
  const reset = () => {
    setKind("service");
    setChoice(noChoice);
    onClose();
  };
  const halt = useMutation(
    trpc.admin.delegations.halt.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: trpc.admin.delegations.halts.queryKey() }),
          queryClient.invalidateQueries({
            queryKey: trpc.admin.delegations.openForAgents.queryKey(),
          }),
          queryClient.invalidateQueries({ queryKey: trpc.admin.delegations.list.queryKey() }),
        ]);
        reset();
        operationToast.success("Halted", "agent-halt");
      },
      onError: (error) => operationToast.error("Could not halt", error, "agent-halt"),
    }),
  );
  const close = (open: boolean) => {
    if (!open && !halt.isPending) reset();
  };
  const resources = options.data?.resources ?? [];
  const scopes = resources.find(({ key }) => key === choice.resource)?.scopes ?? [];
  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={close}
      purpose="form"
      width="min(480px, calc(100vw - 32px))"
    >
      <Layout
        header={<DialogHeader hasDivider onOpenChange={close} title="Halt agents" />}
        content={
          <LayoutContent>
            <VStack gap={4} hAlign="stretch">
              <Text as="p">
                Agents get no new access here until you lift the halt. Calls through connectors stop
                at once. Access they already have at connected services stops within about 11
                minutes. Nobody can allow a new agent here meanwhile.
              </Text>
              {options.error && (
                <Banner
                  status="error"
                  title="Could not load the choices"
                  description={options.error.message}
                />
              )}
              <Selector
                label="What to halt"
                onChange={(value) => setKind(value as HaltTarget["target"])}
                options={kinds}
                value={kind}
              />
              {kind === "connector" ? (
                <Selector
                  hasClear
                  label="Connector"
                  isLoading={options.isPending}
                  onChange={(connector) => setChoice({ ...choice, connector })}
                  options={(options.data?.connectors ?? []).map(({ key, name }) => ({
                    value: key,
                    label: name,
                  }))}
                  placeholder="Choose a connector"
                  value={choice.connector}
                />
              ) : kind === "service" ? (
                <Selector
                  hasClear
                  label="Agent service"
                  isLoading={options.isPending}
                  onChange={(service) => setChoice({ ...choice, service })}
                  options={(options.data?.services ?? []).map(({ clientId, name }) => ({
                    value: clientId,
                    label: name,
                  }))}
                  placeholder="Choose an agent service"
                  value={choice.service}
                />
              ) : (
                <Selector
                  hasClear
                  label="Service"
                  isLoading={options.isPending}
                  onChange={(resource) => setChoice({ ...choice, resource, scope: null })}
                  options={resources.map(({ key, name }) => ({ value: key, label: name }))}
                  placeholder="Choose a service"
                  value={choice.resource}
                />
              )}
              {kind === "right" && (
                <Selector
                  hasClear
                  label="Right"
                  isDisabled={!choice.resource}
                  onChange={(scope) => setChoice({ ...choice, scope })}
                  options={scopes.map((key) => ({ value: key, label: key }))}
                  placeholder="Choose a right"
                  value={choice.scope}
                />
              )}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider>
            <div className="flex justify-end gap-2">
              <Button label="Cancel" onClick={() => close(false)} variant="secondary" />
              <Button
                isDisabled={!target}
                isLoading={halt.isPending}
                label="Halt"
                onClick={() => {
                  if (target) halt.mutate(target);
                }}
                variant="destructive"
              />
            </div>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}

export function LiftHaltDialog({
  halt,
  isOpen,
  onClose,
}: {
  halt: HaltView;
  isOpen: boolean;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const operationToast = useOperationToast();
  const lift = useMutation(
    trpc.admin.delegations.lift.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: trpc.admin.delegations.halts.queryKey() }),
          queryClient.invalidateQueries({
            queryKey: trpc.admin.delegations.openForAgents.queryKey(),
          }),
          queryClient.invalidateQueries({ queryKey: trpc.admin.delegations.list.queryKey() }),
        ]);
        onClose();
        operationToast.success("Halt lifted", "agent-halt");
      },
      onError: (error) => operationToast.error("Could not lift the halt", error, "agent-halt"),
    }),
  );
  return (
    <AlertDialog
      actionLabel="Lift halt"
      actionVariant="primary"
      description={
        halt.service
          ? `Agents at ${halt.service.name} can work again at once, as far as their delegations are still active.`
          : `Agents can use ${nameOf(halt)} again at once, as far as their delegations are still active.`
      }
      isActionLoading={lift.isPending}
      isOpen={isOpen}
      onAction={() => lift.mutate({ id: halt.id })}
      onOpenChange={(open) => {
        if (!open && !lift.isPending) onClose();
      }}
      title="Lift this halt?"
    />
  );
}
