---
"@weldall/weldall": minor
"@weldall/sdk": minor
"@weldall/cli": minor
"@weldall/discovery-proxy": patch
---

Allow IaC-managed machines to request short-lived workload identity tokens for external services. Configure `federationSubject` and use the SDK's `requestWorkloadIdentityToken` with the intended audience. The separate `/workloads` issuer reuses Weldall's signing key and JWKS; the discovery proxy can now serve its public metadata.
