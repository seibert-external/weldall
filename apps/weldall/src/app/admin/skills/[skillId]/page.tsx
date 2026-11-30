import { lucideIconTags } from "@/server/skills/appearance-icons";
import { brandIconOptions } from "@/server/skills/brand-icons";
import { SkillDetail } from "../skill-detail";

export default async function SkillPage({ params }: { params: Promise<{ skillId: string }> }) {
  const { skillId } = await params;
  return (
    <SkillDetail brandOptions={brandIconOptions} iconTags={lucideIconTags} skillId={skillId} />
  );
}
