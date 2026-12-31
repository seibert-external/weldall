import { useSyncExternalStore } from "react";
import type { DelegationView } from "@/server/delegations/lifecycle";

type FormatDate = (value: string) => string;
const renderedDate = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
const localDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const subscribeToNothing = () => () => undefined;

/**
 * Dates in the language and time zone of the reader. The server knows neither, so the browser
 * replaces its dates right after it took over the page.
 */
export function useFormatDate(): FormatDate {
  const isInBrowser = useSyncExternalStore(
    subscribeToNothing,
    () => true,
    () => false,
  );
  return (value) => (isInBrowser ? localDate : renderedDate).format(new Date(value));
}

/** Whether the agent can also change, send and delete somewhere. */
export const isFullAccess = ({ connectors, rights }: DelegationView): boolean =>
  connectors.length > 0 || rights.some(({ scopes }) => scopes.some(({ mode }) => mode === "FULL"));

/** A sentence, such as the description of a scope, as part of another one. */
export const asPart = (sentence: string): string => sentence.replace(/\.$/, "");

/** What a halt means for a permission that is active otherwise. */
export const haltWords = {
  all: "An administrator has stopped this for now.",
  part: "An administrator has stopped some of this for now.",
} satisfies Record<NonNullable<DelegationView["halted"]>, string>;

/** How a request or a permission ended, told to the person who gave it. */
export function endingOf(view: DelegationView, formatDate: FormatDate): string {
  const { endedBy, confirmedAt, service } = view;
  const what = confirmedAt ? "permission" : "request";
  const on = `on ${formatDate(view.endedAt ?? view.expiresAt)}`;
  switch (endedBy) {
    case "DECLINED":
      return "You declined this request.";
    case "OWNER":
      return `You ended this ${what} ${on}.`;
    case "ADMIN":
      return `An administrator ended this ${what} ${on}.`;
    case "SERVICE":
      return `${service.name} gave this ${what} back ${on}.`;
    case "REPLACED":
      return `A newer permission for this agent replaced this one ${on}.`;
    case "ACCOUNT_DISABLED":
      return `This ${what} ended ${on}, because your account in a directory was disabled or removed.`;
    case "IDENTITY_CHANGED":
      return `This ${what} ended ${on}, because another account signed in with your address.`;
    default:
      if (!confirmedAt) return "This request was not answered in time.";
      return view.canReturn
        ? `An administrator shortened this permission, so it expired ${on}. It works again if they allow more days, unless you end it.`
        : `This permission expired ${on}.`;
  }
}
