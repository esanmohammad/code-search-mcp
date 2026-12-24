# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 3.x | Yes |
| below 3.0 | No |

Security fixes are released as a new 3.x version of
`@esankhan3/code-search-mcp` (and of `@esankhan3/anvil-knowledge-core` when the
fix is in the engine).

## Reporting a vulnerability

Please report vulnerabilities **privately**, through GitHub's security
advisories:

1. Open <https://github.com/esanmohammad/code-search-mcp/security/advisories/new>
   (or the repository's **Security** tab, then **Report a vulnerability**).
2. Describe the issue, the version, your configuration (mode, auth, which
   `CODE_SEARCH_*` features are on) and steps to reproduce.
3. Do not include real secrets or private code. Use an invented repository to
   reproduce if you can.

Please do not open a public issue, pull request or discussion about an
unfixed vulnerability. The conversation, the fix and the credit are handled in
the advisory.

## What counts

Reports are especially welcome for:

- reading files outside an indexed repository (path traversal, symlinks), or
  serving `.git` content;
- bypassing API-key or JWT authentication, project scopes or rate limits;
- secrets leaking into answers, logs or traces despite redaction;
- text from GitHub or repository content escaping its `<untrusted …>` marking,
  or outside contributors' text shown despite `CODE_SEARCH_LOCKDOWN=public`;
- code execution through indexed content, bundler or `tsconfig` files, Zoekt
  or ast-grep input;
- a hidden or disabled tool that can still be called.

The security model is described in the
[README](README.md#security-and-privacy) and in
[docs/architecture.md § Trust boundaries](docs/architecture.md#trust-boundaries).

## Out of scope

- Findings that need an attacker who already controls the server's host,
  configuration or environment variables.
- A server you exposed without authentication. `CODE_SEARCH_AUTH_MODE=none`
  binds to `127.0.0.1` for this reason.
- Data you chose to send to a third-party embedder, reranker or LLM.
