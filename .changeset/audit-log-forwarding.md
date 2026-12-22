---
"@weldall/weldall": minor
---

The audit log can go to your log collector and to auditors. `WELDALL_AUDIT_STDOUT=true` also writes every audit record to standard output as one JSON line. The new scope `weldall:audit` opens the log at `/audit` without administrator access. The log now records sign-ins, sign-ins that Weldall refuses after the login provider identified the person, and openings of the log itself. Refused connector requests name their cause in `errorCode`, and MCP records carry the email address and correlation ID.
