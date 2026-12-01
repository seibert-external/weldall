"""Public typing contracts."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal, NotRequired, Protocol, TypedDict

from .errors import WeldallAuthError
from .http import Request, Response

JWK = dict[str, Any]
JWTPayload = dict[str, Any]


class ReplayStore(Protocol):
    def consume(self, key: str, expires_at: datetime) -> bool:
        """Atomically consume a key; return true only for its first use."""


class DpopKeyPair(TypedDict):
    private_jwk: JWK
    public_jwk: JWK
    jkt: str


class DirectSigningKey(TypedDict):
    kid: str
    private_jwk: JWK
    public_jwk: JWK


class ProviderSigningKey(TypedDict):
    kid: str
    public_jwk: JWK
    sign: Callable[[JWTPayload, dict[str, str]], str]


class SigningKeyProvider(Protocol):
    def current(self) -> ProviderSigningKey: ...

    def jwks(self) -> Sequence[JWK]: ...


Signing = DirectSigningKey | SigningKeyProvider
Replay = ReplayStore | Literal["disabled"]

SkillVisibility = Literal["DEFAULT", "HIDDEN_IF_UNALLOWED"]


class SkillMeta(TypedDict, total=False):
    tags: list[str]
    owner: str
    appearance: dict[str, str]


class ExactMcpDependency(TypedDict):
    connectorKey: str
    tools: list[str]
    includeResources: bool


class ResourceMcpDependency(TypedDict):
    kind: Literal["resource"]
    resourceKey: str


class ConnectorTypeMcpDependency(TypedDict):
    kind: Literal["connector"]
    connectorType: str


SkillMcpDependency = ExactMcpDependency | ResourceMcpDependency | ConnectorTypeMcpDependency


class PublishedSkill(TypedDict):
    id: str
    title: str
    requiredScopes: list[str]
    visibility: SkillVisibility
    content: str
    meta: NotRequired[SkillMeta]
    lastUpdatedAt: NotRequired[str]
    mcpDependencies: NotRequired[list[SkillMcpDependency]]


class SkillCatalog(TypedDict):
    schemaVersion: int
    resource: str
    skills: list[PublishedSkill]


class StaticSkillProvider(TypedDict):
    items: Sequence[PublishedSkill]


class DynamicSkillProvider(TypedDict):
    load: Callable[[], Sequence[PublishedSkill]]


class StaticSkillProviderObject(Protocol):
    items: Sequence[PublishedSkill]


class DynamicSkillProviderObject(Protocol):
    def load(self) -> Sequence[PublishedSkill]: ...


SkillProvider = (
    StaticSkillProvider
    | DynamicSkillProvider
    | StaticSkillProviderObject
    | DynamicSkillProviderObject
)


class PublishedAgentConfig(TypedDict):
    format: str
    version: int
    # Weldall passes the definition on without reading it; a client checks it before use.
    definition: dict[str, Any]


class PublishedAgent(TypedDict):
    id: str
    name: str
    description: str
    # Weldall user ID of the person who shared the agent.
    owner: str
    # The audience: holding any one of these scopes is enough to use the agent.
    scopes: list[str]
    config: PublishedAgentConfig
    revision: int
    createdAt: str
    updatedAt: str
    expiresAt: str


class AgentCatalogPage(TypedDict):
    schemaVersion: int
    resource: str
    agents: list[PublishedAgent]
    nextCursor: NotRequired[str]


class ParsedAgentCatalogPage(TypedDict):
    agents: list[PublishedAgent]
    skipped: int
    next_cursor: str | None


class AgentPage(TypedDict):
    agents: Sequence[PublishedAgent]
    # Present while more agents follow; Weldall sends it back as ``?cursor=``.
    next_cursor: NotRequired[str | None]


class AgentApi(TypedDict):
    endpoint: str
    scope: str


class AgentProviderMapping(TypedDict):
    # Answers one page; the argument is None for the first page.
    load: Callable[[str | None], AgentPage]
    # Announced as ``weldall_agents_api``: where clients keep and share agents at this resource.
    api: NotRequired[AgentApi]


class AgentProviderObject(Protocol):
    def load(self, cursor: str | None) -> AgentPage: ...


AgentProvider = AgentProviderMapping | AgentProviderObject


class AgentSummaryConfig(TypedDict):
    format: str
    version: int
    definition: Any


class AgentSource(TypedDict):
    type: str
    key: str
    name: str


class AgentSummary(TypedDict):
    id: str
    sourceId: str
    name: str
    description: str
    own: bool
    ownerName: str | None
    scopes: list[str]
    config: AgentSummaryConfig
    revision: int
    createdAt: str
    updatedAt: str
    expiresAt: str
    expired: bool
    source: AgentSource


class AgentWarning(TypedDict):
    source: str
    code: str
    count: NotRequired[int]


class AgentRegistry(TypedDict):
    key: str
    name: str
    endpoint: str
    scope: str
    allowed: bool


class AgentAudienceScope(TypedDict):
    """An audience the person can pick when sharing an agent. Nothing is delegated by it."""

    key: str
    description: str


class AgentList(TypedDict):
    items: list[AgentSummary]
    warnings: list[AgentWarning]
    registries: list[AgentRegistry]
    shareableScopes: list[AgentAudienceScope]


class ConfirmationClaim(TypedDict):
    jkt: str


IdJagClaims = TypedDict(
    "IdJagClaims",
    {
        "iss": str,
        "sub": str,
        "email": str,
        "email_verified": Literal[True],
        "aud": str,
        "client_id": str,
        "resource": str,
        "scope": str,
        "cnf": ConfirmationClaim,
        "jti": str,
        "iat": int,
        "exp": int,
        "urn:weldall:id-jag-draft": str,
    },
)


class ScopePolicy(TypedDict, total=False):
    scopes: Sequence[str]
    any_scopes: Sequence[str]


@dataclass(frozen=True, slots=True)
class UserPrincipal:
    type: Literal["user"]
    subject: str
    email: str
    email_verified: Literal[True]


@dataclass(frozen=True, slots=True)
class MachinePrincipal:
    type: Literal["machine"]
    subject: str
    client_id: str


@dataclass(frozen=True, slots=True)
class UserAuthContext:
    identity_type: Literal["user"]
    identity: UserPrincipal
    subject: str
    email: str
    email_verified: Literal[True]
    client_id: str
    scopes: tuple[str, ...]
    token_id: str


@dataclass(frozen=True, slots=True)
class MachineAuthContext:
    identity_type: Literal["machine"]
    identity: MachinePrincipal
    subject: str
    client_id: str
    scopes: tuple[str, ...]
    token_id: str


AuthContext = UserAuthContext | MachineAuthContext


@dataclass(frozen=True, slots=True)
class VerifySuccess:
    ok: Literal[True]
    auth: AuthContext


@dataclass(frozen=True, slots=True)
class VerifyFailure:
    ok: Literal[False]
    error: WeldallAuthError
    response: Response


VerifyResult = VerifySuccess | VerifyFailure


class NativeMcpProvider(Protocol):
    @property
    def path(self) -> str: ...

    @property
    def discovery_scopes(self) -> Sequence[str]: ...

    @property
    def operation_scopes(self) -> Sequence[str]: ...

    def metadata(self, public_origin: str) -> dict[str, Any]: ...

    async def handle(self, request: Request, auth: AuthContext) -> Response: ...


class WeldallOptions(TypedDict):
    resource: str
    public_origin: str
    client_id: str
    supported_scopes: Sequence[str]
    signing_key: Signing
    replay_store: Replay
    discovery_timeout_ms: NotRequired[int]
    discovery_proxy_origin: NotRequired[str]
    allow_insecure_loopback: NotRequired[bool]
    skills: NotRequired[SkillProvider]
    agents: NotRequired[AgentProvider]
    mcp: NotRequired[NativeMcpProvider]


@dataclass(frozen=True, slots=True)
class VerifiedDpop:
    payload: JWTPayload
    public_jwk: JWK
    jkt: str
