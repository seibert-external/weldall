---
"@weldall/weldall": minor
"@weldall/cli": minor
---

Let Microsoft 365 connectors write: offer `Files.ReadWrite`, `Files.ReadWrite.All`, `Sites.Selected` and `Mail.ReadWrite`, including in IaC. Read-only Microsoft connectors pass only `GET`, `HEAD` and search, and every Microsoft connector rejects `DELETE`, `permanentDelete` and mail moves.
