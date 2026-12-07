---
"@weldall/sdk": minor
"@weldall/weldall": minor
"@weldall/cli": minor
---

Administrators can point the desktop client at a model app and choose per group which of its models people may use. The default client policy gets `modelApp: { url, models? }` and a group's policy gets `modelApp: { models }`, with models written as `provider/model`. A group's list adds to the default's list. Without a default list every model is allowed, and group lists have no effect. `modelApp` and `modelKey` exclude each other in the default policy. The admin UI, the IaC manifest and its JSON schema accept the new field.
