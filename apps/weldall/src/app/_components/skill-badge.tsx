import type { ReactNode } from "react";

type SkillBadgeTone = "tag" | "resource" | "granted" | "missing";

/** A pill on the skill page; each tone's colours live in styles.css. */
export function SkillBadge({
  children,
  tone = "tag",
}: {
  children: ReactNode;
  tone?: SkillBadgeTone;
}) {
  return (
    <span className="skill-badge" data-tone={tone}>
      {children}
    </span>
  );
}
