# Changelog

## Unreleased

- An MCP server may offer up to 200 tools instead of 100, matching the TypeScript contracts.
- Add shared agent publication, matching the TypeScript contracts: the `agents` option (a paged `load` callable and an optional `api`), the `handlers.agents` endpoint at `/.well-known/weldall-agents` with FastAPI/Django routing, the `weldall_agents_endpoint` and `weldall_agents_api` resource metadata, and `parse_agent_catalog_page`, `parse_agent_api`, `load_agent_catalog_page` and `parse_agent_list` with their types. The catalog is read with a one-use assertion of type `weldall-agents+jwt` whose `purpose` claim is `agents:read` (a JWT claim, not an OAuth scope).
- Add native stateless MCP serving with scoped user/machine authentication, immutable catalogs, async handlers and FastAPI/Django routing. Add whole-resource and connector-type skill dependencies. Full Task 1 parity and host acceptance remain pending; this is not a release announcement.
- Add async `create_weldall_mcp_client` for shared connections and `SkillMcpDependency` for skill catalogs, matching TypeScript contracts. Calls use DPoP, bounded deadlines and sanitized errors, with no automatic retries.

## 0.1.0

- Initial Python SDK with framework-neutral, FastAPI, and Django integrations.
