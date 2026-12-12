---
"@weldall/cli": patch
---

The standalone CLI no longer cuts output short when stdout is a pipe. A reader slower than the CLI, such as `weldall request … | jq` or `| tee`, used to receive only the first 64 KiB of a larger response, without an error. Output now goes through the stream, which waits for the reader.

`weldall request` now prints the complete body of a failed response to stdout, as it prints a successful one, and still exits with status 1. Agents see the whole error document, for example the current state a `409 Conflict` returns, instead of a stderr line cut at 400 characters. With `--output <path>` the file is left untouched and the body goes to stdout.
