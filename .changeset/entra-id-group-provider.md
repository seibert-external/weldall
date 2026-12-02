---
"@weldall/weldall": minor
"@weldall/cli": minor
---

Grant scopes and the client policy to Microsoft Entra ID groups: the new group provider adapter `entra-id` reads groups and a person's transitive memberships from Microsoft Graph with an app registration's client secret (application permissions `User.Read.All` and `GroupMember.Read.All`). Only enabled member accounts that were not invited from another directory receive group scopes. Administrators choose the adapter under **Group providers**; IaC declares it with `adapterType: entra-id`, `tenantId` and `clientId`, and the secret is provisioned in the UI as for other providers.
