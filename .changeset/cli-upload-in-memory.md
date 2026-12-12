---
"@weldall/cli": patch
---

`weldall request --upload-file` and file parts of `--form` no longer crash the Windows binary after the request was sent. The CLI now reads the file into memory before sending it.
