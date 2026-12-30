import { DelegationsTable } from "./delegations-table";
import { HaltsCard } from "./halts-card";
import { OpenForAgentsCard } from "./open-card";

export default function AgentDelegationsPage() {
  return (
    <>
      <DelegationsTable />
      <OpenForAgentsCard />
      <HaltsCard />
    </>
  );
}
