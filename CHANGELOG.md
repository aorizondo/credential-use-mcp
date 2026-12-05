# Changelog

All notable changes to `credential-use-mcp`. Format based on
[Keep a Changelog](https://keepachangelog.com/); versioning follows [SemVer](https://semver.org/).

## [Unreleased]

## [0.1.0] — 2026-12-05

First version.

- KeePassXC (KDBX) store, opened fresh for every operation so KeePassXC can edit the file at any time.
- `cred_list`, `cred_add`, `cred_edit`, `cred_remove`: credential CRUD over MCP elicitation. Preferred mode
  (`form` or `url`) set by `CREDUSE_SECRET_INPUT`; the other one is used when the client cannot show it. URL
  pages are served on loopback and, with `CREDUSE_URL_ACCESS`, on an OpenTunnel route.
- `proxy_open`, `proxy_list`, `proxy_close`: local HTTP proxies that add a credential's authentication (bearer,
  basic, API-key header), approved by the user for some minutes and/or a number of requests.
- `credentials.changed` event (MCP Events extension) on additions, updates and removals, also from file edits.
- Server instructions and the `credential-use` skill (MCP skills extension).
- Both protocol eras over stdio: 2026-07-28 and 2025 (`initialize`, questions sent as `elicitation/create`).
