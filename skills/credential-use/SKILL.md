---
name: credential-use
description: Use passwords, tokens and API keys without seeing them. Store a secret the user gives through a form (cred_add), then call the service through an approved local proxy (proxy_open). Use whenever a task needs authentication to an HTTP API.
---

# Using credentials without seeing them

The secret never enters the conversation: the user types it in a form or a page that goes
straight to a KeePassXC (KDBX) file, and requests carry it through a local proxy.

## The user must give you a secret

1. `cred_list` — maybe it is already stored.
2. If not, `cred_add` with what you know: `{ "name": "github", "kind": "http-bearer", "url": "https://api.github.com" }`.
   The user sees a form (or a link to a page), fills the secret and confirms.
3. You get `{ name, kind, host, username }`. Never ask for the secret in the chat, and never
   echo, log or write a secret you come across.

Pick the kind:

| Kind          | The proxy sends                                 |
| ------------- | ----------------------------------------------- |
| `http-bearer` | `Authorization: Bearer <secret>`                |
| `http-basic`  | `Authorization: Basic <username:secret>`        |
| `api-key`     | `<header>: <secret>` (header defaults to `x-api-key`) |
| `generic`     | bearer, or basic when it has a username         |

The credential needs an `http(s)` URL for a proxy: its origin is the only place the proxy goes.

## Call the API

1. `proxy_open { "credential": "github" }`. The first time, the user approves it for some
   minutes and/or a number of requests.
2. Use the returned `url` as the base URL:

   ```sh
   curl -s http://127.0.0.1:43123/user/repos
   ```

   Do not add an `Authorization` header: the proxy adds the right one and drops yours.
3. While the approval lasts, `proxy_open` returns the same proxy without asking. A `403` from
   the proxy means it ran out: call `proxy_open` again.
4. `proxy_close { "credential": "github" }` when done (it also ends the approval).

## Change or delete

- `cred_edit { "name": "github" }`: the user changes fields in a prefilled form; an empty secret
  keeps the current one. Proxies of that credential close and must be reopened.
- `cred_remove { "name": "github" }`: the user confirms first.

## Events

`credentials.changed` fires when a credential is added, updated or removed, here or in
KeePassXC. Its data: `{ action, name, credential?, source }` (public metadata only).

## When it fails

- "No KDBX key": the server was started without `CREDUSE_KDBX_PASSWORD` (or a key file). Tell
  the user; you cannot fix it.
- "cannot show forms": the client has no elicitation. The user must add the entry with KeePassXC.
- "only HTTP credentials can be proxied": SSH and database credentials have no proxy yet.
