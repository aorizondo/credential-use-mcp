/**
 * The MCP server: instructions, tools, the `credentials.changed` event and the `credential-use`
 * skill. `createServices` holds the process-wide state (store, pages, approvals, proxies, events);
 * `createServer` builds one MCP server instance over it (stdio builds one per connection, plus a
 * short-lived one for the version probe).
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { McpServer } from "@modelcontextprotocol/server"
import { memorySkillFiles, SkillsExtension, type SkillCatalog } from "@modelcontextprotocol/server/ext/skills"
import { Approvals } from "./approvals.js"
import { loadConfig, type Config } from "./config.js"
import { EVENTS_EXTENSION, EventHub } from "./events.js"
import { Pages } from "./page.js"
import { Proxies } from "./proxy.js"
import { CredentialStore } from "./store.js"
import { createTools, type Services } from "./tools.js"

export const NAME = "credential-use"
export const VERSION = "0.2.0"

export const INSTRUCTIONS = `credential-use keeps passwords, tokens and API keys in a KeePassXC (KDBX) file. You manage them yourself, and the user approves every step in a form or page.
- A task needs a secret the user has not stored: cred_add {name, kind, url…} without "secret"; the user types it and you never see it. Never ask for a secret in the chat.
- You already have the secret (you generated it, or the user gave it to you): cred_add or cred_edit with "secret" and the other fields. The user checks or edits your values; nothing is saved until they submit.
- To call an HTTP API with a stored credential: proxy_open {credential}. The user approves it for some minutes and/or requests; then send your requests to the returned http://127.0.0.1:<port>/<prefix> URL (curl, fetch…) and append the API path after the prefix. The proxy adds the authentication, so do not add your own. Approvals are read-only (GET, HEAD, OPTIONS): pass "writes": true when you need POST, PUT, PATCH or DELETE, and the user decides. Close it with proxy_close when done. A 403 from a proxy means its approval ran out or the method is not allowed: call proxy_open again.
- The user wants to SEE a secret: cred_show {items: [{name, field?}], reason}. The values appear in a form or a local page the user opens, never to you. Use it instead of cred_reveal whenever the value is for the user's eyes.
- You need the value itself (a CLI flag, a config file) and a proxy cannot help: cred_reveal {name, reason}. The user approves each read. Never echo the value back. If it arrives as a marker like [SECRET:…], your host redacts secrets: use the marker as it is in tool arguments and the host restores the value when the tool runs.
- cred_list shows names, kinds and hosts only. cred_remove deletes one after the user confirms.
- The event "credentials.changed" fires when a credential is added, updated or removed. For worked examples read the skill credential-use.`

export interface Runtime {
  readonly services: Services
  readonly createServer: () => McpServer
  readonly close: () => Promise<void>
}

export async function createRuntime(config: Config = loadConfig()): Promise<Runtime> {
  const store = new CredentialStore(config)
  const approvals = new Approvals()
  const proxies = new Proxies(approvals)
  const pages = new Pages(config.urlAccess)
  const events = new EventHub()
  const services: Services = { config, store, pages, approvals, proxies }
  const tools = createTools(services)
  const skills = await loadSkills()

  store.onChange((changes) => {
    for (const change of changes) {
      events.publish(change)
      // A proxy keeps the secret it was opened with: a changed or removed credential closes it.
      if (change.action !== "added") proxies.close(change.name)
      if (change.action === "removed") approvals.revoke(change.name)
    }
  })
  if (!store.problem()) {
    // First snapshot, so that changes made in KeePassXC from now on are reported.
    void store.read(() => null).then(() => store.watchFile(), () => undefined)
  }

  const createServer = () => {
    const mcp = new McpServer(
      { name: NAME, version: VERSION },
      {
        capabilities: { tools: {}, extensions: { [EVENTS_EXTENSION]: {} } } as never,
        instructions: INSTRUCTIONS,
        requestState: { verify: tools.verify },
      },
    )
    tools.register(mcp)
    events.attach(mcp.server)
    skills?.attach(mcp)
    return mcp
  }

  return {
    services,
    createServer,
    close: async () => {
      proxies.closeAll()
      store.close()
      await pages.close()
    },
  }
}

/** The skills shipped in the package's `skills/` folder, served through the MCP skills extension. */
async function loadSkills(): Promise<SkillCatalog | null> {
  const root = skillsRoot()
  if (!root) return null
  const files: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else files[relative(root, path).split("\\").join("/")] = readFileSync(path, "utf8")
    }
  }
  walk(root)
  try {
    return await SkillsExtension.load(memorySkillFiles(files), { onWarning: () => undefined })
  } catch (error) {
    process.stderr.write(`credential-use: skills not served (${String((error as Error)?.message ?? error)})\n`)
    return null
  }
}

function skillsRoot(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 4; i++) {
    const candidate = join(dir, "skills")
    if (existsSync(join(candidate, NAME, "SKILL.md"))) return candidate
    dir = dirname(dir)
  }
  return null
}
