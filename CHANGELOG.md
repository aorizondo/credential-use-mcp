# Changelog

All notable changes to `credential-use-mcp`. Format based on
[Keep a Changelog](https://keepachangelog.com/); versioning follows [SemVer](https://semver.org/).

## [Unreleased]

## [0.2.2] — 2026-12-07

Dependency security fix for installs from npm.

### Security

- 0.2.1's override did not reach installs from npm; the patched xmldom is now a direct dependency and is injected for kdbxweb.
  kdbxweb 2.1.1 pins `@xmldom/xmldom` `^0.7.4`, so a consumer's `npx credential-use-mcp` kept the vulnerable 0.7.x. `src/xml.ts` now
  installs the direct 0.8 parser as `globalThis.DOMParser` and `globalThis.XMLSerializer` when the runtime has none, which is the
  path kdbxweb reads first. Node and Bun define neither, so both use it; a native parser is never replaced.

## [0.2.1] — 2026-12-07

Dependency security fix.

### Security

- `@xmldom/xmldom` is overridden to `^0.8.15`. kdbxweb 2.1.1 pulled in 0.7.13, which is affected by
  XML injection through unsafe CDATA, comment, processing-instruction, doctype, element and
  attribute serialization, plus parser DoS and quadratic-time issues. Entry names, URLs, usernames
  and notes can come from the agent, and they are serialized into the KDBX on save. `npm audit
  --omit=dev` no longer reports `@xmldom/xmldom`. A `.kdbx` written by 0.2.0 still opens
  (`test/fixtures/v0.2.0.kdbx`), and values with `<`, `&`, `]]>`, comment and PI markers round-trip
  unchanged.

### Changed

- Line breaks in plain (unprotected) fields such as notes or URLs are read back as LF: `\r\n` and
  `\r` become `\n`, as XML 1.0 requires of every parser (0.7.13 kept them). Passwords and protected
  fields are not affected.

## [0.2.0] — 2026-12-07

`cred_show` and proxy hardening.

### Added

- `cred_show`: shows 1–10 stored secrets to the user, never to the agent. With both methods
  available it first asks how to show them (a one-use local page, listed first, or a form);
  with only one it goes straight there. The result is `{ shown, method, count, missing? }`,
  `{ denied }`, `{ cancelled }` or `{ expired }`, and never contains a value, a length or a
  fragment. `field` picks a protected field other than the password; items that cannot be
  shown are listed by name and the rest are still shown.

### Security

- The proxy builds the upstream URL from the credential's target origin and sets pathname and
  search on it, then requires the origin to be unchanged. Absolute-form request targets and
  ones starting with `//` are refused, so a traversal path (`/x/..//evil.com/robar`) can no
  longer redirect an authenticated request to another host.
- Each proxy gets a random path prefix (`randomBytes(24)`, base64url) and its URL is
  `http://127.0.0.1:<port>/<prefix>`; a request without it gets 404 (constant-time compare)
  and does not consume an approval. `Host` must be `127.0.0.1:<port>` or `localhost:<port>`,
  and requests with an `Origin` header or `Sec-Fetch-Site: cross-site` get 403.
- Approvals cover methods: the form has a `writes` checkbox (off by default) and a grant
  without it only allows GET, HEAD and OPTIONS; other methods get 403 without spending a use.
  `proxy_open` accepts `writes: true` to pre-tick the box (the user decides). The method is
  compared case-insensitively and a grant with writes allows only GET, HEAD, OPTIONS, POST,
  PUT, PATCH and DELETE: anything else (TRACE, CONNECT…) gets 403.
- `X-HTTP-Method-Override`, `X-HTTP-Method` and `X-Method-Override` are dropped from requests,
  so a read-only grant cannot become a write through an upstream that honours them.
- Every forwarded response header value (`Location`, `Set-Cookie`, `WWW-Authenticate`,
  `Refresh`, …) is scrubbed for the secret, not only the body.
- Text responses are scrubbed for the literal secret, standard base64, base64url with and
  without padding, percent-encoding, the JSON-escaped form and hex in both cases, longest
  first. Limit: a secret at an arbitrary offset inside a larger base64 blob is not caught.
- `cred_show` pages are loopback-only (never published through OpenTunnel), live five
  minutes, reveal nothing on GET (link previewers and prefetchers consume nothing), accept a
  single POST to reveal values in readonly fields with Copy buttons, check the Host header
  and refuse `Forwarded` / `X-Forwarded-*`. Pages served through the OpenTunnel route now say
  that the typed secret crosses that third-party service (encrypted by TLS).

### Fixed

- A secret shorter than four characters is scrubbed too: the four-character floor now applies
  only to its encoded forms.
- Every response body is scrubbed unless the content type is clearly binary (`image/`,
  `audio/`, `video/`, `font/`, PDF, zip, gzip; `application/octet-stream` only when its bytes
  are not valid UTF-8). A missing content type and `application/jwt` are scrubbed.
- The approval is spent right before the upstream request, and a target that cannot be
  reached gives the request back instead of consuming the grant.
- Responses over 50 MB get a 502; the proxy buffers whole responses, so streaming and
  server-sent events are not supported.
- When a `cred_show` page expires after the user pressed Show, the result no longer says
  nothing was shown.

### Changed

- README: with the form method the values travel in the MCP client's form (OpenCode 2.4.5
  keeps them in memory only, but another client could log them), so the local page is
  preferable when that matters.

## [0.1.0] — 2026-12-05

First version.

- KeePassXC (KDBX) store, opened fresh for every operation so KeePassXC can edit the file at any time. The
  master password comes from `CREDUSE_KDBX_PASSWORD`, `CREDUSE_KDBX_PASSWORD_ENV` (the name of another
  variable), `CREDUSE_KDBX_PASSWORD_FILE` or a key file.
- `cred_list`, `cred_add`, `cred_edit`, `cred_remove`, `cred_reveal`: credential CRUD over MCP elicitation,
  run by the agent and approved by the user. What the agent proposes (name, kind, URL, username, header, notes,
  and a secret it already has) comes prefilled for the user to check or edit before submitting; without a
  proposed secret the user types it and the agent never sees it. `cred_reveal` gives the agent a value after
  the user approves that one read. Preferred mode (`form` or `url`) set by `CREDUSE_SECRET_INPUT`; the other
  one is used when the client cannot show it. URL pages are served on loopback and, with `CREDUSE_URL_ACCESS`,
  on an OpenTunnel route; a proposed secret is shown in clear there, a typed one in a password field.
- `proxy_open`, `proxy_list`, `proxy_close`: local HTTP proxies that add a credential's authentication (bearer,
  basic, API-key header), approved by the user for some minutes and/or a number of requests.
- `credentials.changed` event (MCP Events extension) on additions, updates and removals, also from file edits.
- Server instructions and the `credential-use` skill (MCP skills extension).
- Both protocol eras over stdio: 2026-07-28 and 2025 (`initialize`, questions sent as `elicitation/create`).
