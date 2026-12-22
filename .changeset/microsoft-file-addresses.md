---
"@weldall/weldall": patch
---

Microsoft 365 connectors remove the download addresses that work without a sign-in (`@microsoft.graph.downloadUrl`, `@content.downloadUrl`) from Graph's answers. Files are read through Weldall with `/contentStream`, as before.
