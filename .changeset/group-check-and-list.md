---
"@weldall/weldall": minor
---

Trusted backends can work with directory groups and identify people by email.

- New `GET /api/directory/v1/list-groups` (machine-only scope `weldall:groups-list`) lists, searches or resolves groups of the enabled group providers by `providerKey` and `groupId`. A failing provider is reported in `unavailableProviders`; when every queried provider fails, the answer is `503`.
- New `POST /api/authorization/v1/check-groups` (machine-only scope `weldall:groups-check`) answers whether a person is a member of up to 100 groups, from the same cached directory lookup as scope evaluation. An account the provider reports as inactive (disabled, or an Entra ID guest) counts as a member of no group; Entra ID group IDs are compared and returned in lowercase. It fails closed with `503` when a requested provider cannot be evaluated or the account is ambiguous.
- `POST /api/authorization/v1/check-scopes` now also accepts `email` instead of `subject`. It answers which of the requested scopes Weldall would currently grant the person with that address in a token; no Weldall user is required. Existing `subject` requests behave as before, except that the `error_description` of `400 invalid_request` for an invalid body now reads "exactly one of subject or email and unique valid scopes are required".
- Both new scopes are system scopes that only machine clients can receive, and the authorization server metadata advertises the endpoints as `weldall_group_list` and `weldall_group_check`. A machine client with these scopes or `weldall:subject-scopes-check` can learn group names and the memberships or scope entitlements of any email, so grant them only to trusted backends. A resource that has a verified access token should rely on the scopes in that token instead.
