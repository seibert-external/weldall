---
"@weldall/cli": patch
---

`weldall discover --query` also finds a source by the words of a search text. A text of several words used to match only as one phrase, so "HubSpot deals read" found nothing although a skill is tagged with both words. A source that holds the phrase still ranks first; without one, the sources that hold the most of its words are found, when that is more than half of them. Words under three letters do not count.
