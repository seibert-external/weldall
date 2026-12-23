---
"@weldall/cli": minor
---

`weldall session --scope <scope> <base-url>` keeps one sign-in open for many requests, for programs that would otherwise start `weldall request` for each one. It reads requests and writes answers as JSON lines, can keep a response open while other requests run, renews its token itself, requests only URLs below the base URL, and ends within seconds when the person signs out on this machine.
