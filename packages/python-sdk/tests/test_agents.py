from __future__ import annotations

import time

import pytest
from conftest import HOST, ORIGIN, RESOURCE, make_sdk

from weldall import (
    Request,
    load_agent_catalog_page,
    parse_agent_api,
    parse_agent_catalog_page,
    parse_agent_list,
    sign_es256,
)

ENDPOINT = f"{ORIGIN}/.well-known/weldall-agents"


def agent(**overrides):
    value = {
        "id": "agt_1",
        "name": "Intranet helper",
        "description": "Answers questions about the intranet",
        "owner": "user-123",
        "scopes": ["expenses:read"],
        "config": {"format": "weldall-agent", "version": 1, "definition": {"instructions": "Hi"}},
        "revision": 1,
        "createdAt": "2026-11-19T09:30:00.000Z",
        "updatedAt": "2026-11-20T10:00:00Z",
        "expiresAt": "2027-02-18T10:00Z",
    }
    value.update(overrides)
    return value


def page(agents, **extra):
    return {"schemaVersion": 1, "resource": RESOURCE, "agents": agents, **extra}


def test_agent_catalog_is_paged_protected_and_replay_safe(keys, discovery):
    cursors: list[str | None] = []

    def load(cursor):
        cursors.append(cursor)
        if cursor is None:
            return {"agents": [agent()], "next_cursor": "page-2"}
        return {"agents": [agent(id="agt_2")]}

    sdk = make_sdk(
        keys,
        discovery,
        supported_scopes=["expenses:read"],
        agents={
            "load": load,
            "api": {"endpoint": f"{ORIGIN}/api/agents", "scope": "expenses:read"},
        },
    )
    assert sdk.agents_endpoint == ENDPOINT
    metadata = sdk.handlers.protected_resource_metadata().json_body()
    assert metadata["weldall_agents_endpoint"] == ENDPOINT
    assert metadata["weldall_agents_api"] == {
        "endpoint": f"{ORIGIN}/api/agents",
        "scope": "expenses:read",
    }
    now = int(time.time())

    def assertion(jti, typ="weldall-agents+jwt", **claims):
        return sign_es256(
            {
                "iss": HOST,
                "sub": HOST,
                "aud": ENDPOINT,
                "resource": RESOURCE,
                "purpose": "agents:read",
                "iat": now,
                "exp": now + 60,
                "jti": jti,
                **claims,
            },
            kid="w1",
            private_jwk=keys.issuer["private_jwk"],
            typ=typ,
        )

    def read(token, query=""):
        return sdk.handlers.agents(
            Request("GET", f"{ENDPOINT}{query}", {"authorization": f"Bearer {token}"})
        )

    first_token = assertion("agents-1")
    first = read(first_token)
    assert first.status == 200
    parsed = parse_agent_catalog_page(first.json_body(), RESOURCE)
    assert [item["id"] for item in parsed["agents"]] == ["agt_1"]
    assert parsed["skipped"] == 0
    assert parsed["next_cursor"] == "page-2"
    # Each assertion reads one page.
    assert read(first_token, "?cursor=page-2").status == 401
    second = parse_agent_catalog_page(
        read(assertion("agents-2"), "?cursor=page-2").json_body(), RESOURCE
    )
    assert [item["id"] for item in second["agents"]] == ["agt_2"]
    assert second["next_cursor"] is None
    assert cursors == [None, "page-2"]

    # The purpose is a claim of the assertion: a skills assertion does not read agents.
    assert read(assertion("agents-3", purpose="skills:read")).status == 401
    assert read(assertion("agents-4", typ="weldall-skills+jwt")).status == 401
    assert read(assertion("agents-5"), "?cursor=").status == 400
    assert read(assertion("agents-6"), "?cursor=a&cursor=b").status == 400
    assert len(cursors) == 2
    assert sdk.handlers.agents(Request("POST", ENDPOINT)).status == 405


def test_agent_publication_configuration(keys, discovery):
    plain = make_sdk(keys, discovery)
    assert plain.agents_endpoint is None
    assert plain.handlers.agents(Request("GET", ENDPOINT)).status == 404
    assert "weldall_agents_endpoint" not in plain.handlers.protected_resource_metadata().json_body()

    def load(_cursor):
        return {"agents": []}

    with pytest.raises(TypeError, match="replay protection"):
        make_sdk(keys, discovery, replay_store="disabled", agents={"load": load})
    with pytest.raises(TypeError, match="agents must configure load"):
        make_sdk(keys, discovery, agents={"items": []})
    for api in (
        {"endpoint": "https://elsewhere.example.com/api/agents", "scope": "expenses:read"},
        {"endpoint": f"{ORIGIN}/api/agents?x=1", "scope": "expenses:read"},
        {"endpoint": f"{ORIGIN}/api/agents", "scope": "other:scope"},
    ):
        with pytest.raises(TypeError, match="must match this resource"):
            make_sdk(keys, discovery, agents={"load": load, "api": api})


def test_agent_catalog_page_leaves_out_broken_agents():
    parsed = parse_agent_catalog_page(
        page(
            [
                agent(addedLater=True),
                agent(id="agt_2", scopes=["not a scope"]),
                agent(id="agt_3", scopes=["a:b", "a:b"]),
                agent(
                    id="agt_4", config={"format": "weldall-agent", "version": 1, "definition": []}
                ),
                agent(id="agt_5", expiresAt="tomorrow"),
                agent(id="agt_6", createdAt="2026-02-30T00:00:00Z"),
                agent(id="agt_7", revision=0),
                agent(id="agt_8", revision=True),
                agent(id="agt 9"),
                agent(id="agt_10", name=""),
                "agent",
            ]
        ),
        RESOURCE,
    )
    assert parsed["skipped"] == 10
    assert parsed["agents"] == [agent()]


@pytest.mark.parametrize(
    "value",
    [
        [],
        {**page([]), "schemaVersion": 2},
        {**page([]), "extra": True},
        {**page([]), "resource": 1},
        {**page([]), "agents": {}},
        page([agent()] * 501),
        page([], nextCursor=""),
        page([], nextCursor="x" * 201),
    ],
)
def test_agent_catalog_page_strict_envelope(value):
    with pytest.raises(TypeError):
        parse_agent_catalog_page(value)


def test_agent_catalog_page_resource_and_size():
    with pytest.raises(TypeError, match="resource mismatch"):
        parse_agent_catalog_page(page([]), "https://other.example.com/api")
    assert load_agent_catalog_page({"load": lambda _cursor: {"agents": [agent()]}}, RESOURCE, None)
    with pytest.raises(TypeError, match="2 MiB"):
        load_agent_catalog_page(
            {"load": lambda _cursor: {"agents": [agent(description="x" * 2_100_000)]}},
            RESOURCE,
            None,
        )


def test_agent_api_and_list_contracts():
    api = {"endpoint": "https://registry.example.com/api/agents", "scope": "registry:agents"}
    assert parse_agent_api(api) == api
    for broken in ({**api, "extra": 1}, {"endpoint": api["endpoint"]}, {**api, "scope": "agents"}):
        with pytest.raises(TypeError):
            parse_agent_api(broken)

    summary = {
        "id": "registry.agt_1",
        "sourceId": "agt_1",
        "name": "Intranet helper",
        "description": "",
        "own": False,
        "ownerName": None,
        "scopes": ["intranet:user"],
        "config": {"format": "weldall-agent", "version": 1, "definition": {}},
        "revision": 1,
        "createdAt": "2026-11-19T09:30:00.000Z",
        "updatedAt": "2026-11-20T10:00:00.000Z",
        "expiresAt": "2027-02-18T10:00:00.000Z",
        "expired": False,
        "source": {"type": "resource", "key": "registry", "name": "Registry"},
        "addedLater": True,
    }
    value = {
        "items": [summary],
        "warnings": [{"source": "registry", "code": "agents_skipped", "count": 2}],
        "registries": [{**api, "key": "registry", "name": "Registry", "allowed": True}],
        "shareableScopes": [{"key": "intranet:user", "description": "Use the intranet"}],
    }
    assert parse_agent_list(value) is value
    for broken in (
        [],
        {**value, "shareableScopes": ["intranet:user"]},
        {**value, "registries": None},
        {**value, "warnings": ["catalog_expired"]},
        {**value, "items": [{**summary, "own": "yes"}]},
        {**value, "items": [{key: item for key, item in summary.items() if key != "ownerName"}]},
    ):
        with pytest.raises(TypeError, match="invalid agent list"):
            parse_agent_list(broken)
