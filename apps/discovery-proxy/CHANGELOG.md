# @weldall/discovery-proxy

## 0.1.3

### Patch Changes

- 9a89fbe: Allow IaC-managed machines to request short-lived workload identity tokens for external services. Configure `federationSubject` and use the SDK's `requestWorkloadIdentityToken` with the intended audience. The separate `/workloads` issuer reuses Weldall's signing key and JWKS; the discovery proxy can now serve its public metadata.

## 0.1.2

### Patch Changes

- 4217ee0: The Weldall server and the discovery proxy are licensed under the Business Source License 1.1 from this release on: development, testing, staging and demonstration stay free, production use needs a commercial license from Seibert Products GmbH, and each version becomes Apache-2.0 four years after its release. Both images carry the license file. Earlier releases stay under FSL-1.1-ALv2. The Goose extension, the agent plugins, the examples and the schemas stay FSL-1.1-ALv2 and now ship that license file (the Goose extension had only a placeholder).

## 0.1.1

### Patch Changes

- aa02432: Publish the discovery proxy as a Docker image. Each `@weldall/discovery-proxy` release is now built, tested against a controlled TLS upstream, and published to Docker Hub as `x.y.z`, `x.y`, `latest` and the commit SHA.

## 0.1.0

### Minor Changes

- 3d7f7b7: Version the discovery proxy as its own release unit, independent of the Weldall server. `changeset publish` creates a `@weldall/discovery-proxy@x.y.z` Git tag and GitHub release, and the Docker image release builds from that tag.
