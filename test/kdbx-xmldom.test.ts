/**
 * The KDBX store on top of @xmldom/xmldom (kdbxweb serializes its inner XML with it): values with
 * XML-significant text must come back byte-identical after a save and a reopen, a file written by
 * 0.2.0 (test/fixtures/v0.2.0.kdbx, see make-v0.2.0-fixture.ts) must still open, and a file saved
 * by the current code must open again.
 */

import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { openKdbxStore, type KdbxEntryRecord } from "../src/kdbx.js"
import { installed } from "../src/xml.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 600)}`}`)
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(here, "fixtures", "v0.2.0.kdbx")
const FIXTURE_PASSWORD = "fixture-password"

/** Values that XML and its serializer treat specially, plus unicode, emoji and a newline. */
const PAYLOADS = [
  "a]]>b",
  "<![CDATA[x]]>",
  "<",
  ">",
  "&",
  "&amp; &lt; &#60;",
  '"',
  "'",
  "<!--",
  "-->",
  "<?xml version='1.0'?>",
  "<?pi target?>",
  "</Entry><Entry>",
  "ñ é 漢字 Ω",
  "emoji 🔐🚀",
  "line one\nline two",
]

const work = mkdtempSync(join(tmpdir(), "creduse-xmldom-"))
const PASSWORD = "xmldom-test-pass"

try {
  console.log("XML globals under Bun (Bun has no DOMParser of its own)")
  check("the injected 0.8 DOMParser and XMLSerializer are installed", installed.DOMParser && installed.XMLSerializer, installed)

  console.log("round trip (special characters)")
  const path = join(work, "roundtrip.kdbx")
  const first = await openKdbxStore({ path, password: PASSWORD, createIfMissing: true, dbName: "credentials", group: "credential-use" })
  const expected: KdbxEntryRecord[] = PAYLOADS.map((p, i) => ({
    name: `entry ${i}: ${p}`,
    username: p,
    password: p,
    url: `https://h.example.test/${i}?q=${p}`,
    notes: p,
    fields: { plain: p, secret: p },
    protectedFields: ["secret"],
    kind: "generic",
  }))
  for (const record of expected) first.set(record)
  await first.save()

  const reopened = await openKdbxStore({ path, password: PASSWORD })
  const actual = reopened.entries()
  check("same number of entries after reopening", actual.length === expected.length, { actual: actual.length, expected: expected.length })
  let identical = true
  for (const want of expected) {
    const got = actual.find((e) => e.name === want.name)
    const same =
      !!got &&
      got.username === want.username &&
      got.password === want.password &&
      got.url === want.url &&
      got.notes === want.notes &&
      got.kind === want.kind &&
      JSON.stringify(got.fields) === JSON.stringify(want.fields) &&
      JSON.stringify(got.protectedFields) === JSON.stringify(want.protectedFields)
    if (!same) {
      identical = false
      check(`round trip of "${want.name}"`, false, { got, want })
    }
  }
  check(`every value of ${expected.length} entries comes back byte-identical, no extra fields`, identical)
  check("protected field stays protected on reopen", actual.every((e) => e.protectedFields.join() === "secret"))

  console.log("file written by 0.2.0 (dependencies of 0.2.0)")
  const fixtureCopy = join(work, "v0.2.0.kdbx")
  copyFileSync(FIXTURE, fixtureCopy)
  const old = await openKdbxStore({ path: fixtureCopy, password: FIXTURE_PASSWORD })
  const github = old.get("github")
  check("fixture opens; three entries", old.entries().length === 3, old.entries().map((e) => e.name))
  check(
    "github: username, password, url, notes, kind",
    github?.username === "octocat" && github?.password === "gh-password-1" && github?.url === "https://api.github.com" && github?.notes === "personal token" && github?.kind === "http-bearer",
    github,
  )
  check(
    "github: protected extra field reads correctly and stays protected",
    github?.fields.token === "ghp_fixtureToken0123456789" && github?.protectedFields.join() === "token" && github?.fields.scope === "repo",
    github,
  )
  const ssh = old.get("ssh-box")
  check("ssh-box: password, url, kind", ssh?.password === "ssh-password-2" && ssh?.url === "ssh://box.example.test:22" && ssh?.kind === "ssh", ssh)
  const plain = old.get("plain")
  check(
    "plain: public field and protected field",
    plain?.fields.region === "eu-west-1" && plain?.fields.apiKey === "key-fixture-4" && plain?.protectedFields.join() === "apiKey" && plain?.password === "plain-password-3",
    plain,
  )

  console.log("file saved by the current code")
  old.set({ ...(github as KdbxEntryRecord), notes: "saved again <&>]]>", fields: { ...github?.fields, token: "ghp_rotated<&>" } })
  await old.save()
  const again = await openKdbxStore({ path: fixtureCopy, password: FIXTURE_PASSWORD })
  check("saved file opens again with the same entries", again.entries().map((e) => e.name).sort().join() === "github,plain,ssh-box", again.entries().map((e) => e.name))
  check(
    "edited entry keeps its values and protected field",
    again.get("github")?.notes === "saved again <&>]]>" && again.get("github")?.fields.token === "ghp_rotated<&>" && again.get("github")?.protectedFields.join() === "token",
    again.get("github"),
  )
  check("untouched entry is unchanged after a save", again.get("ssh-box")?.password === "ssh-password-2" && again.get("plain")?.fields.apiKey === "key-fixture-4")
  again.close()
  old.close()
  reopened.close()
  first.close()
} catch (error) {
  check(`no exceptions: ${String((error as Error)?.stack ?? error)}`, false)
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`\n${passed} ok, ${failed} failed`)
process.exit(failed ? 1 : 0)
