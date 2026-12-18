---
"@weldall/weldall": minor
"@weldall/cli": patch
---

Offer the Google Drive per-file permission (`drive.file`) on Google connectors, so a connection can create files and, together with `drive.readonly`, copy existing templates into a chosen folder. Full Drive access stays unavailable. Accept the scope in connector IaC configuration and the manifest JSON schema.
