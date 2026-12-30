import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { ConnectionChoice, OpenedDelegation } from "@/server/delegations/lifecycle";
import { ConnectAccount } from "../connect-account";

type Connector = OpenedDelegation["connectors"][number]["connector"];

/** More of what a connection covers is for the technical details. */
export const COVERS_SHOWN = 8;

/**
 * The connections that are chosen at one connector: the only one there is, what the person ticked,
 * or, before they ticked any, what the agent may use already.
 */
export const chosenConnections = (
  choices: ConnectionChoice[],
  ticked: ReadonlySet<string> | null,
): ConnectionChoice[] =>
  choices.length === 1
    ? choices
    : choices.filter(({ id, chosenBefore }) => (ticked ? ticked.has(id) : chosenBefore));

const labelOf = ({ name, accountName }: ConnectionChoice) => `${name} (${accountName})`;

/** What the person should know about a connection before the agent gets it. */
function notesOf({ accountName, shared, needsReconnect, covers }: ConnectionChoice): string[] {
  const notes = [];
  if (covers.length > COVERS_SHOWN)
    notes.push("What this connection covers is listed under Technical details.");
  else if (covers.length) notes.push(`This connection covers: ${covers.join(", ")}.`);
  if (shared)
    notes.push(
      `Others use this connection too. What the agent does there appears under ${accountName}, not under your name.`,
    );
  if (needsReconnect)
    notes.push(
      `This connection must be reconnected${shared ? " by an administrator" : ""}. Until then the agent cannot use it.`,
    );
  return notes;
}

const Shared = () => <Badge label="Shared" variant="info" />;

/** Which connections of the person the agent gets at one connector. A single one needs no choice. */
export function ConnectionChoices({
  connector,
  choices,
  chosen,
  onChange,
  request,
}: {
  connector: Connector;
  choices: ConnectionChoice[];
  chosen: ReadonlySet<string>;
  onChange: (id: string, isChosen: boolean) => void;
  request: string;
}) {
  const [only] = choices;
  if (!only)
    return (
      <>
        <Banner
          status="info"
          title={`You have no connection to ${connector.name} yet`}
          description="Connect your account first. Then come back to this request to allow the agent."
        />
        <ConnectAccount connector={connector} request={request} />
      </>
    );
  // Nobody but the owner can renew a connection.
  const expired = choices.filter(({ needsReconnect, shared }) => needsReconnect && !shared);
  const renewals = expired.map(({ id, name }) => (
    <ConnectAccount key={id} connector={connector} reconnect={{ id, name }} request={request} />
  ));
  if (choices.length === 1)
    return (
      <>
        <div className="flex flex-wrap items-center gap-2">
          <Text className="wrap-anywhere">
            It uses {only.shared ? "the" : "your"} connection “{only.name}” ({only.accountName}).
          </Text>
          {only.shared && <Shared />}
        </div>
        {notesOf(only).map((note) => (
          <Text key={note} as="p" color="secondary" className="wrap-anywhere">
            {note}
          </Text>
        ))}
        {renewals}
      </>
    );
  return (
    <>
      <fieldset>
        <legend className="mb-3">
          <Text type="label">Which of your connections may it use?</Text>
        </legend>
        <VStack gap={3} hAlign="stretch">
          {choices.map((choice) => (
            <div key={choice.id} className="flex items-start justify-between gap-2">
              <CheckboxInput
                label={labelOf(choice)}
                description={notesOf(choice).join(" ")}
                value={chosen.has(choice.id)}
                width="100%"
                onChange={(isChosen) => onChange(choice.id, isChosen)}
              />
              {choice.shared && <Shared />}
            </div>
          ))}
        </VStack>
      </fieldset>
      {renewals}
    </>
  );
}
