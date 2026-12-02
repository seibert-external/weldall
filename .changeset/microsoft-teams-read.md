---
"@weldall/weldall": minor
"@weldall/cli": minor
---

Let Microsoft 365 connectors read Microsoft Teams: offer `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `Chat.Read` and `ChannelMessage.Read.All`, including in IaC. Usage hints now follow the granted permissions, with Teams hints for paging, filters, replies and search. Every Microsoft connector also rejects `softDelete`.
