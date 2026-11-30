import { lucideIconTags } from "@/server/skills/appearance-icons";
import { lucideIconAliases } from "@/server/skills/lucide-aliases";
import { brandIconOptions } from "@/server/skills/brand-icons";
import { SkillDetail } from "../skill-detail";

export default function NewSkillPage() {
  return (
    <SkillDetail
      brandOptions={brandIconOptions}
      iconAliases={lucideIconAliases}
      iconTags={lucideIconTags}
      skillId={null}
    />
  );
}
