---
"@weldall/weldall": minor
"@weldall/cli": minor
---

Error answers of the connector routes carry their code in `x-weldall-error`, `429` `rate_limit` carries `Retry-After`, and a call that another call's token refresh overtakes after the credentials were read answers `409` `connection_unavailable` where it answered `403` `connection_denied`. A failed CLI request names the error code of the answer, `<label> failed with HTTP <status> (<code>): <description>`, and prefers `x-weldall-error` over the code in the body.
