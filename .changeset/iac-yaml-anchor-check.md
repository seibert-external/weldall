---
"@weldall/cli": patch
---

`weldall validate`, `plan` and `up` no longer reject a workspace because a string contains `&`, `*` or `!` before a letter, such as a URL with `&endDateTime=` or Markdown `**bold**` in a skill. The check now looks for real YAML anchors, aliases and tags.
