/**
 * Writes `test/fixtures/v0.2.0.kdbx`, a KDBX made with the 0.2.0 dependencies (kdbxweb 2.1.1 on
 * @xmldom/xmldom 0.7.13) through the project's own store code. The test in `test/kdbx-xmldom.test.ts`
 * opens it with the current dependencies, so that a dependency change cannot silently stop reading
 * files written by earlier releases.
 *
 * Run once with `bun test/fixtures/make-v0.2.0-fixture.ts`. It refuses to overwrite an existing file.
 */

import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { openKdbxStore } from "../../src/kdbx.js"

const here = dirname(fileURLToPath(import.meta.url))
const path = join(here, "v0.2.0.kdbx")
if (existsSync(path)) throw new Error(`${path} already exists; delete it first to regenerate`)

const store = await openKdbxStore({
  path,
  password: "fixture-password",
  createIfMissing: true,
  dbName: "credentials",
  group: "credential-use",
})

store.set({
  name: "github",
  username: "octocat",
  password: "gh-password-1",
  url: "https://api.github.com",
  notes: "personal token",
  fields: { token: "ghp_fixtureToken0123456789", scope: "repo" },
  protectedFields: ["token"],
  kind: "http-bearer",
})
store.set({
  name: "ssh-box",
  username: "root",
  password: "ssh-password-2",
  url: "ssh://box.example.test:22",
  notes: "",
  fields: {},
  protectedFields: [],
  kind: "ssh",
})
store.set({
  name: "plain",
  username: "",
  password: "plain-password-3",
  url: "",
  notes: "",
  fields: { region: "eu-west-1", apiKey: "key-fixture-4" },
  protectedFields: ["apiKey"],
  kind: "api-key",
})

await store.save()
console.log(`wrote ${path}: ${store.entries().map((e) => e.name).join(", ")}`)
