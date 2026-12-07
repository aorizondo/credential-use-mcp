// Smoke test of the published build under Node (what `npx credential-use-mcp` runs): both
// protocol eras, a form answered by the client, the KDBX written.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"

const root = new URL("..", import.meta.url).pathname
const work = mkdtempSync(join(tmpdir(), "creduse-node-"))
let failed = 0
const check = (name, ok, detail) => {
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 400)}`}`)
  if (!ok) failed++
}

async function session(era) {
  const client = new Client(
    { name: "smoke", version: "1" },
    { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" } },
  )
  client.setRequestHandler("elicitation/create", async () => ({ action: "accept", content: { kind: "generic", secret: `node-secret-${era}` } }))
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(root, "dist/src/index.js")],
      env: { ...process.env, CREDUSE_KDBX_PATH: join(work, "c.kdbx"), CREDUSE_KDBX_PASSWORD: "pw" },
      stderr: "ignore",
    }),
  )
  return client
}

try {
  console.log("node build")
  for (const era of ["modern", "legacy"]) {
    const client = await session(era)
    const tools = (await client.listTools()).tools.length
    const added = await client.callTool({ name: "cred_add", arguments: { name: `n-${era}` } })
    const listed = await client.callTool({ name: "cred_list", arguments: {} })
    check(`${era}: 9 tools, cred_add, cred_list`, tools === 9 && !added.isError && JSON.stringify(listed).includes(`n-${era}`), { tools, added })
    await client.close()
  }
} catch (error) {
  check(`no exceptions: ${error?.stack ?? error}`, false)
} finally {
  rmSync(work, { recursive: true, force: true })
}
console.log(failed ? `${failed} failed` : "all ok")
process.exit(failed ? 1 : 0)
