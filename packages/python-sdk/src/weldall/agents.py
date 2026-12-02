"""Published agent catalog contracts: validation, paging and the client-facing agent list.

A resource publishes the agents people shared through it, and Weldall reads them with a
short-lived signed assertion, as it reads the skill catalog. Unlike the skill catalog the answer
is paged (``?cursor=<nextCursor>``), because agents are made by people and have no natural upper
bound.

An agent's ``scopes`` are its audience, not a grant: holding any one of them is enough to see the
agent, and sharing gives nobody a permission. Weldall takes ``owner`` and ``scopes`` as published,
so the resource has to check, when an agent is saved, that the caller owns it and holds every
scope they share it with.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from datetime import date
from typing import Any, TypeGuard, cast

from .constants import (
    AGENT_API_METADATA_KEY,
    AGENT_ASSERTION_PURPOSE,
    AGENT_ASSERTION_TYPE,
    AGENT_CATALOG_METADATA_KEY,
    AGENT_CATALOG_PAGE_AGENT_LIMIT,
    AGENT_CATALOG_PAGE_BYTE_LIMIT,
    AGENT_CATALOG_PATH,
    AGENT_CATALOG_SCHEMA_VERSION,
)
from .types import (
    AgentApi,
    AgentAudienceScope,
    AgentCatalogPage,
    AgentList,
    AgentPage,
    AgentRegistry,
    AgentSummary,
    AgentWarning,
    ParsedAgentCatalogPage,
    PublishedAgent,
    PublishedAgentConfig,
)

_AGENT_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
_GLOBAL_SCOPE = re.compile(r"[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*")
_CONFIG_FORMAT = re.compile(r"[a-z][a-z0-9._-]{0,63}")
# An ISO 8601 date-time in UTC, seconds and fractions optional, as the TypeScript contract reads it.
_DATE_TIME = re.compile(
    r"(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?Z", re.ASCII
)
_INT4_MAX = 2_147_483_647
_PAGE_KEYS = {"schemaVersion", "resource", "agents", "nextCursor"}
_API_KEYS = {"endpoint", "scope"}


def _record(value: object) -> TypeGuard[dict[str, Any]]:
    return isinstance(value, dict)


def _js_len(value: str) -> int:
    return len(value.encode("utf-16-le")) // 2


def _text(value: object, minimum: int, maximum: int) -> TypeGuard[str]:
    return isinstance(value, str) and minimum <= _js_len(value) <= maximum


def _integer(value: object) -> TypeGuard[int]:
    if type(value) is float and value.is_integer():
        value = int(value)
    return type(value) is int and 1 <= value <= _INT4_MAX


def _date_time(value: object) -> TypeGuard[str]:
    if not isinstance(value, str):
        return False
    match = _DATE_TIME.fullmatch(value)
    if match is None:
        return False
    try:
        date(int(match[1]), int(match[2]), int(match[3]))
    except ValueError:
        return False
    return True


def _published_agent(value: object) -> PublishedAgent | None:
    """One agent of a page, with only the fields Weldall knows; ``None`` when it breaks them."""
    if not _record(value):
        return None
    scopes = value.get("scopes")
    config = value.get("config")
    if (
        not isinstance(value.get("id"), str)
        or _AGENT_ID.fullmatch(value["id"]) is None
        or not _text(value.get("name"), 1, 200)
        or not _text(value.get("description"), 0, 1_000)
        or not _text(value.get("owner"), 1, 200)
        or not isinstance(scopes, list)
        or len(scopes) > 100
        or any(
            not isinstance(scope, str)
            or _js_len(scope) > 200
            or _GLOBAL_SCOPE.fullmatch(scope) is None
            for scope in scopes
        )
        or len(set(scopes)) != len(scopes)
        or not _record(config)
        or not isinstance(config.get("format"), str)
        or _CONFIG_FORMAT.fullmatch(config["format"]) is None
        or not _integer(config.get("version"))
        or not _record(config.get("definition"))
        or not _integer(value.get("revision"))
        or not _date_time(value.get("createdAt"))
        or not _date_time(value.get("updatedAt"))
        or not _date_time(value.get("expiresAt"))
    ):
        return None
    parsed_config: PublishedAgentConfig = {
        "format": config["format"],
        "version": int(config["version"]),
        "definition": config["definition"],
    }
    return {
        "id": value["id"],
        "name": value["name"],
        "description": value["description"],
        "owner": value["owner"],
        "scopes": list(scopes),
        "config": parsed_config,
        "revision": int(value["revision"]),
        "createdAt": value["createdAt"],
        "updatedAt": value["updatedAt"],
        "expiresAt": value["expiresAt"],
    }


def _page_envelope(value: object) -> dict[str, Any]:
    if not _record(value) or any(key not in _PAGE_KEYS for key in value):
        raise TypeError("invalid agent catalog page")
    if (
        type(value.get("schemaVersion")) is not int
        or value["schemaVersion"] != AGENT_CATALOG_SCHEMA_VERSION
    ):
        raise TypeError("unsupported agent catalog schema version")
    if not isinstance(value.get("resource"), str):
        raise TypeError("agent catalog resource mismatch")
    agents = value.get("agents")
    if not isinstance(agents, list) or len(agents) > AGENT_CATALOG_PAGE_AGENT_LIMIT:
        raise TypeError("agent catalog page must contain at most 500 agents")
    if "nextCursor" in value and not _text(value["nextCursor"], 1, 200):
        raise TypeError("agent catalog cursor is invalid")
    return value


def parse_agent_catalog_page(
    value: object, expected_resource: str | None = None
) -> ParsedAgentCatalogPage:
    """Read one catalog page.

    Raises ``TypeError`` when the page as a whole is malformed or belongs to another resource. An
    agent that fails validation is left out and counted in ``skipped``, so one broken agent does
    not hold back the others.
    """
    page = _page_envelope(value)
    if expected_resource is not None and page["resource"] != expected_resource:
        raise TypeError("agent catalog resource mismatch")
    agents: list[PublishedAgent] = []
    skipped = 0
    for candidate in page["agents"]:
        agent = _published_agent(candidate)
        if agent is None:
            skipped += 1
        else:
            agents.append(agent)
    return {"agents": agents, "skipped": skipped, "next_cursor": page.get("nextCursor")}


def parse_agent_api(value: object) -> AgentApi:
    """The value of ``weldall_agents_api`` in the resource metadata."""
    if (
        not _record(value)
        or value.keys() != _API_KEYS
        or not _text(value["endpoint"], 0, 2_000)
        or not _text(value["scope"], 0, 200)
        or _GLOBAL_SCOPE.fullmatch(value["scope"]) is None
    ):
        raise TypeError("invalid agents API")
    return {"endpoint": value["endpoint"], "scope": value["scope"]}


def load_agent_catalog_page(
    provider: object, resource: str, cursor: str | None
) -> AgentCatalogPage:
    """Build the page a resource answers with.

    The envelope and its size are checked here. The agents are not: Weldall checks each one,
    leaves out those that fail and reports their number to administrators, so one broken agent
    does not take the catalog offline.
    """
    load = provider["load"] if isinstance(provider, Mapping) else cast(Any, provider).load
    loaded = cast(AgentPage, load(cursor))
    agents = loaded["agents"] if isinstance(loaded, Mapping) else cast(Any, loaded).agents
    next_cursor = (
        loaded.get("next_cursor")
        if isinstance(loaded, Mapping)
        else getattr(loaded, "next_cursor", None)
    )
    page: dict[str, Any] = {
        "schemaVersion": AGENT_CATALOG_SCHEMA_VERSION,
        "resource": resource,
        "agents": list(agents),
    }
    if next_cursor is not None:
        page["nextCursor"] = next_cursor
    encoded = json.dumps(page, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(encoded) > AGENT_CATALOG_PAGE_BYTE_LIMIT:
        raise TypeError("agent catalog page exceeds 2 MiB")
    return cast(AgentCatalogPage, _page_envelope(json.loads(encoded)))


def _strings(value: object) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _number(value: object) -> bool:
    return type(value) in (int, float)


def _agent_summary(value: object) -> bool:
    if not _record(value):
        return False
    config = value.get("config")
    source = value.get("source")
    return (
        all(
            isinstance(value.get(key), str)
            for key in (
                "id",
                "sourceId",
                "name",
                "description",
                "createdAt",
                "updatedAt",
                "expiresAt",
            )
        )
        and type(value.get("own")) is bool
        and type(value.get("expired")) is bool
        and (value.get("ownerName") is None or isinstance(value["ownerName"], str))
        and "ownerName" in value
        and _strings(value.get("scopes"))
        and _record(config)
        and isinstance(config.get("format"), str)
        and _number(config.get("version"))
        and _number(value.get("revision"))
        and _record(source)
        and all(isinstance(source.get(key), str) for key in ("type", "key", "name"))
    )


def parse_agent_list(value: object) -> AgentList:
    """Check the answer of Weldall's ``GET /api/me/agents`` and return it as it was sent.

    Fields a newer server adds are accepted and kept. A server that predates agent discovery
    answers 404 instead.
    """
    if not _record(value):
        raise TypeError("invalid agent list")
    items = value.get("items")
    warnings = value.get("warnings")
    registries = value.get("registries")
    audiences = value.get("shareableScopes")
    if (
        not isinstance(items, list)
        or not all(_agent_summary(item) for item in items)
        or not isinstance(warnings, list)
        or not all(
            _record(warning)
            and isinstance(warning.get("source"), str)
            and isinstance(warning.get("code"), str)
            and ("count" not in warning or _number(warning["count"]))
            for warning in warnings
        )
        or not isinstance(registries, list)
        or not all(
            _record(registry)
            and all(isinstance(registry.get(key), str) for key in ("key", "name", "endpoint"))
            and isinstance(registry.get("scope"), str)
            and type(registry.get("allowed")) is bool
            for registry in registries
        )
        or not isinstance(audiences, list)
        or not all(
            _record(audience)
            and isinstance(audience.get("key"), str)
            and isinstance(audience.get("description"), str)
            for audience in audiences
        )
    ):
        raise TypeError("invalid agent list")
    return cast(AgentList, value)


__all__ = [
    "AGENT_API_METADATA_KEY",
    "AGENT_ASSERTION_PURPOSE",
    "AGENT_ASSERTION_TYPE",
    "AGENT_CATALOG_METADATA_KEY",
    "AGENT_CATALOG_PAGE_AGENT_LIMIT",
    "AGENT_CATALOG_PAGE_BYTE_LIMIT",
    "AGENT_CATALOG_PATH",
    "AGENT_CATALOG_SCHEMA_VERSION",
    "AgentApi",
    "AgentAudienceScope",
    "AgentCatalogPage",
    "AgentList",
    "AgentPage",
    "AgentRegistry",
    "AgentSummary",
    "AgentWarning",
    "ParsedAgentCatalogPage",
    "PublishedAgent",
    "PublishedAgentConfig",
    "load_agent_catalog_page",
    "parse_agent_api",
    "parse_agent_catalog_page",
    "parse_agent_list",
]
