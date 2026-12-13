---
"@weldall/weldall": minor
---

The connector proxy accepts calls from the automations machine on a confirmed connection lease: it forwards only calls on the lease's list, within their daily limit, with the token of the person who granted the lease. `GET /api/machine/v1/connection-leases` answers the machine its confirmed leases for one automation. Each leased call writes a `connector.request` audit event that names owner, lease, automation and run.
