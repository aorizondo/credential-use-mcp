---
name: credential-use
description: Manage and use passwords, tokens and API keys with the user's approval. Store a secret the user types in a form (cred_add) or one you propose for them to check, call services through an approved local proxy (proxy_open), and read a value only when approved (cred_reveal). Use whenever a task needs authentication or a stored secret.
---

# Managing and using credentials

You run the whole CRUD yourself; the user approves each step in a form or a page, prefilled
with what you propose, and can edit it before submitting. Secrets live in a KeePassXC (KDBX)
file. Prefer the ways that keep a secret out of the conversation: the user types it, and
requests carry it through a local proxy.

## The user must give you a secret

1. `cred_list` — maybe it is already stored.
2. If not, `cred_add` with what you know: `{ "name": "github", "kind": "http-bearer", "url": "https://api.github.com" }`.
   The user sees a form (or a link to a page), fills the secret and confirms.
3. You get `{ name, kind, host, username }`. Never ask for the secret in the chat, and never
   echo, log or write a secret you come across.

## You already have the secret

You generated a password, or the user handed you a token: propose everything, secret included.

```json
{ "name": "staging-db", "kind": "database", "url": "postgres://db.internal:5432", "username": "app", "secret": "<the value>" }
```

The user sees your values (the secret too, so they can check it), edits what they want and
submits. The answer says whether the stored secret is the one you proposed. The same goes for
`cred_edit` with `newName`, `kind`, `url`, `username`, `header`, `notes` or `secret`.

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

## Change, read or delete

- `cred_edit { "name": "github", "url": "https://api.github.com/v4" }`: the form shows the stored
  public fields with your proposed changes; an empty secret keeps the current one. Proxies of
  that credential close and must be reopened.
- `cred_reveal { "name": "github", "reason": "the gh CLI needs GH_TOKEN" }`: the user approves
  this one read and you get the value. Use it only when a proxy cannot do the job, pass it
  straight to where it is needed, and never repeat it in a message. If it arrives as a marker
  such as `[SECRET:cred-github:…]`, your host redacts secrets: write the marker as it is in the
  command or file content, and the host puts the real value back when the tool runs.
- `cred_remove { "name": "github" }`: the user confirms first.

## Events

`credentials.changed` fires when a credential is added, updated or removed, here or in
KeePassXC. Its data: `{ action, name, credential?, source }` (public metadata only).

## When it fails

- "No KDBX key": the server was started without `CREDUSE_KDBX_PASSWORD` (or a key file). Tell
  the user; you cannot fix it.
- "cannot show forms": the client has no elicitation. The user must add the entry with KeePassXC.
- "only HTTP credentials can be proxied": SSH and database credentials have no proxy yet.
