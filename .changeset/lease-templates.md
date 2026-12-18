---
"@weldall/weldall": minor
---

Connection leases for Google connectors: reads as for Microsoft 365, and writes from a fixed list with the body held to the confirmed template. Two changes reach Microsoft 365 leases: a leased call forwards only `accept` and `content-type` besides the provider's authorization, so `ConsistencyLevel` and `Prefer` no longer reach Graph; and a call the provider's own address rules refuse is now refused when the lease is requested, with the provider's code (`invalid_method`, `invalid_target`) instead of `lease_call_denied`.
