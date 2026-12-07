// Consumer check: the packed tarball installed in a clean directory, the way `npx -y credential-use-mcp@0`
// gets it (no `overrides` there). kdbxweb must still parse and serialize with the patched xmldom 0.8:
// the nested 0.7.x stays where npm puts it, the injected parser is the 0.8 one, and a value containing
// `]]>` and `<!--` survives a save and a reopen through the stdio server.
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"

const root = new URL("..", import.meta.url).pathname
const base = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir()
mkdirSync(base, { recursive: true })
const work = mkdtempSync(join(base, "creduse-consumer-"))
const packDir = join(work, "pack")
const consumer = join(work, "consumer")
const kdbxPath = join(work, "store.kdbx")
const PASSWORD = "consumer-pass"
const NAME = "xml-probe"
const VALUE = `a]]>b <!-- c --> <x>&amp;</x> "q" 'a' ñ 🔐`
let failed = 0
const check = (name, ok, detail) => {
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 600)}`}`)
  if (!ok) failed++
}

/** Starts the installed server with a fresh client; the client answers each form from `answer`. */
async function session(serverPath, answer) {
  const client = new Client(
    { name: "consumer-check", version: "1" },
    { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: "legacy" } },
  )
  client.setRequestHandler("elicitation/create", async (request) => answer(request.params))
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      env: { ...process.env, CREDUSE_KDBX_PATH: kdbxPath, CREDUSE_KDBX_PASSWORD: PASSWORD },
      stderr: "ignore",
    }),
  )
  return client
}

try {
  console.log("pack")
  mkdirSync(packDir, { recursive: true })
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", packDir], { cwd: root, encoding: "utf8" }))
  const tarball = join(packDir, packed[0].filename)
  check(`packed ${packed[0].filename}`, existsSync(tarball))

  console.log("install in a clean directory (no overrides)")
  mkdirSync(consumer, { recursive: true })
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer-check", version: "1.0.0", private: true }, null, 2))
  execFileSync("npm", ["install", "--no-audit", "--no-fund", tarball], { cwd: consumer, stdio: "pipe" })
  const ls = spawnSync("npm", ["ls", "@xmldom/xmldom"], { cwd: consumer, encoding: "utf8" })
  console.log(ls.stdout.trimEnd())
  check("npm ls: the direct 0.8.x at the top level", /@xmldom\/xmldom@0\.8\.\d+/.test(ls.stdout), ls.stdout)
  check("npm ls: kdbxweb keeps its nested 0.7.x (expected: overrides do not reach consumers)", /kdbxweb@2\.1\.1[\s\S]*@xmldom\/xmldom@0\.7\.\d+/.test(ls.stdout), ls.stdout)

  const nestedVersion = createRequire(join(consumer, "node_modules/kdbxweb/dist/kdbxweb.js"))("@xmldom/xmldom/package.json").version
  const directVersion = createRequire(join(consumer, "node_modules/credential-use-mcp/dist/src/xml.js"))("@xmldom/xmldom/package.json").version
  console.log(`  nested kdbxweb uses @xmldom/xmldom ${nestedVersion}; the module loads ${directVersion}`)
  check("the nested copy is 0.7.x", /^0\.7\.\d+$/.test(nestedVersion), nestedVersion)

  console.log("injected parser")
  const probe = `
    const { createRequire } = await import("node:module")
    const xml = await import(process.env.XML_URL)
    const direct = createRequire(process.env.XML_URL)("@xmldom/xmldom")
    console.log(JSON.stringify({
      installed: xml.installed,
      moduleVersion: xml.xmldomVersion,
      globalIsThrowing08: globalThis.DOMParser === xml.ThrowingDOMParser && new globalThis.DOMParser() instanceof direct.DOMParser,
      globalSerializer08: globalThis.XMLSerializer === direct.XMLSerializer,
    }))
  `
  const injected = JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
      cwd: consumer,
      env: { ...process.env, XML_URL: pathToFileURL(join(consumer, "node_modules/credential-use-mcp/dist/src/xml.js")).href },
      encoding: "utf8",
    }),
  )
  console.log(`  ${JSON.stringify(injected)}`)
  check(`the injected parser is the 0.8 one (module loads ${injected.moduleVersion})`, injected.installed.DOMParser === true && injected.globalIsThrowing08 && injected.globalSerializer08 && /^0\.8\.\d+$/.test(injected.moduleVersion) && injected.moduleVersion === directVersion, injected)

  const serverPath = join(consumer, "node_modules/credential-use-mcp/dist/src/index.js")
  console.log("stdio: save, then reopen in a new server process")
  const first = await session(serverPath, (params) => (params.requestedSchema?.properties?.confirm ? { action: "cancel" } : { action: "accept", content: { kind: "generic", secret: VALUE } }))
  try {
    const added = await first.callTool({ name: "cred_add", arguments: { name: NAME } })
    check("cred_add stores the value", !added.isError, added)
  } finally {
    await first.close()
  }
  const second = await session(serverPath, (params) => (params.requestedSchema?.properties?.confirm ? { action: "accept", content: { confirm: true } } : { action: "cancel" }))
  try {
    const listed = await second.callTool({ name: "cred_list", arguments: {} })
    check("reopened: the credential is listed", JSON.stringify(listed).includes(NAME), listed)
    const revealed = await second.callTool({ name: "cred_reveal", arguments: { name: NAME, reason: "consumer check" } })
    check("reopened: the value reads back byte-identical", revealed.structuredContent?.secret === VALUE, revealed.structuredContent)
  } finally {
    await second.close()
  }
} catch (error) {
  check(`no exceptions: ${error?.stack ?? error}`, false)
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(failed ? `${failed} failed` : "all ok")
process.exit(failed ? 1 : 0)
