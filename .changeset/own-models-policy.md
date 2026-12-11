---
"@weldall/sdk": minor
"@weldall/weldall": minor
"@weldall/cli": minor
---

Administrators can decide per group whether people may use models and providers they set up themselves in the desktop client. Default and group client policies accept the optional boolean `ownModels`. Absent means allowed, and only `false` restricts. A person may use own models if any of their groups that sets the field allows it; when none of their groups sets it, the default's value applies. The admin UI, the IaC manifest and its JSON schema accept the field.
