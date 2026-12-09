---
"@weldall/cli": patch
---

`weldall discover --query` now matches a task description by its individual terms, ranked by how distinctive each term is, instead of requiring the whole query as one exact phrase. "show my last Gmail mails" finds the skill that documents Gmail; items that share only filler words with the query are dropped. `weldall skills find` uses the same ranking.
