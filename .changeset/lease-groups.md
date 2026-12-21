---
"@weldall/weldall": minor
---

A connection lease can cover several connections: one request, one confirmation, revoked together. Roll this release out to every instance before leases over several connections are requested: an instance of the previous release shows and decides only the first connection of such a lease.
