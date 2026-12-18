---
"@weldall/weldall": minor
---

Connection leases for Google connectors: reads as for Microsoft 365, and writes from a fixed list with the body held to the confirmed template. For Microsoft 365 leases: a leased call forwards only `accept` and `content-type` besides the provider's authorization, so `ConsistencyLevel` and `Prefer` no longer reach Graph; a call the provider's own address rules refuse is now refused when the lease is requested, with the provider's code (`invalid_method`, `invalid_target`) instead of `lease_call_denied`; a stale or mismatched connection is reported then too (`invalid_scopes`, `grant_mismatch`); and a refusal from the per-call checks carries the prefix `Call <n> (...)`.
