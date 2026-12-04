---
"@weldall/weldall": minor
---

The model app can report the model credentials it issues or refuses to Weldall's audit log through the app host API (`POST /api/app-host/v1/audit-events`). The new audit event types are `model_credential.issued` (the credential id, its expiry and the `provider/model` ids it was issued for) and `model_credential.denied`; neither names an app or repository, and both can be filtered under "Audit logs". A database migration adds the new audit event types; existing audit events are unchanged.
