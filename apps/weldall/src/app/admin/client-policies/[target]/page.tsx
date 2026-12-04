import { ClientPolicyDetail } from "../client-policy-detail";

/** `target` is `default` for the organization's default policy, else a group assignment ID. */
export default async function ClientPolicyPage({
  params,
}: {
  params: Promise<{ target: string }>;
}) {
  const { target } = await params;
  return <ClientPolicyDetail target={target} />;
}
