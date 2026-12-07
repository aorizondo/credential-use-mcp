/**
 * The tools. Credentials: cred_list, cred_add, cred_edit, cred_remove, cred_reveal. Proxies:
 * proxy_open, proxy_list, proxy_close.
 *
 * The agent can do the whole CRUD itself, always through the user: what it proposes (even a
 * secret it already has) comes prefilled in the form, and nothing is stored, changed, deleted or
 * revealed until the user submits it.
 *
 * Every question to the user is an elicitation (protocol 2026-07-28 `input_required`; the SDK's
 * legacy shim turns it into `elicitation/create` requests for 2025-era clients):
 * - form mode: the client shows a form (a secret is visible while typed);
 * - url mode: the user opens a page served by this process (a real password field).
 * CREDUSE_SECRET_INPUT picks the preferred one; when the client or the page server cannot do it,
 * the other is used. Between rounds nothing is kept in memory but the page answers: the flow
 * travels in a signed, expiring `requestState` that never holds a secret.
 */

import { randomBytes } from "node:crypto"
import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type McpServer,
} from "@modelcontextprotocol/server"
import { z } from "zod"
import { approvalFields, describeGrant, readDecision, type Approvals } from "./approvals.js"
import type { Config } from "./config.js"
import { elicitationSchema, text, validate, type Field } from "./fields.js"
import { inferKind, publicMeta, type KdbxEntryRecord } from "./kdbx.js"
import { TUNNEL_NOTE, type Pages } from "./page.js"
import { Proxies } from "./proxy.js"
import type { CredentialStore } from "./store.js"

export interface Services {
  readonly config: Config
  readonly store: CredentialStore
  readonly pages: Pages
  readonly approvals: Approvals
  readonly proxies: Proxies
}

type ToolResult = CallToolResult | InputRequiredResult

interface FlowState {
  readonly tool: string
  readonly mode: "form" | "url"
  /** url mode: the page and the URLs shown for it. */
  readonly token?: string
  readonly urls?: readonly string[]
  /** The credential the flow is about, when fixed from the start. */
  readonly name?: string
  readonly kind?: string
  /** Multi-step tools (cred_show): where the flow is. */
  readonly phase?: string
  /** 2025-11-25 URL elicitations: the id to complete once the page is done. */
  readonly elicitationId?: string
}

export const KINDS = [
  { value: "http-bearer", label: "HTTP bearer token" },
  { value: "http-basic", label: "HTTP basic (username + password)" },
  { value: "api-key", label: "API key in a header" },
  { value: "generic", label: "Generic secret" },
  { value: "ssh", label: "SSH" },
  { value: "database", label: "Database" },
] as const
const KIND_VALUES: readonly string[] = KINDS.map((kind) => kind.value)

export function createTools(services: Services) {
  // 30 minutes: the user may take a while to answer a form (an expired flow loses the answer).
  const codec = createRequestStateCodec<FlowState>({ key: randomBytes(32), ttlSeconds: 1800 })
  return {
    verify: codec.verify,
    register: (mcp: McpServer) => registerTools(mcp, services, codec.mint),
  }
}

type Mint = (state: FlowState) => Promise<string>
type Ctx = { mcpReq: { inputResponses?: Record<string, unknown>; requestState: <T>() => T | undefined; envelope?: unknown } }

function registerTools(mcp: McpServer, services: Services, mint: Mint): void {
  const asker = (ctx: Ctx) => makeAsker(services, mcp, ctx, mint)
  const state = (ctx: Ctx, tool: string) => {
    const current = ctx.mcpReq.requestState<FlowState>()
    return current?.tool === tool ? current : undefined
  }

  mcp.registerTool(
    "cred_list",
    {
      title: "List stored credentials",
      description: "List the stored credentials: name, kind, host and username only, never a secret.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => guard(services, () => listCredentials(services)),
  )

  mcp.registerTool(
    "cred_add",
    {
      title: "Add a credential (the user confirms)",
      description:
        "Store a new password, token or API key. Everything you pass comes prefilled in a form or page the user checks, " +
        "edits and submits; nothing is stored until then. Without `secret` the user types it, so you never see it: " +
        "do that whenever a task needs a secret the user has not stored, and never ask for one in the chat. Pass " +
        "`secret` only when you already have it (you generated it, or the user gave it to you). You get public " +
        "metadata back; then use the credential through proxy_open.",
      inputSchema: z.object({
        name: z.string().optional().describe("Proposed name (e.g. github, stripe-prod). Asked if omitted."),
        kind: z.enum(KIND_VALUES as [string, ...string[]]).optional().describe("Proposed kind"),
        secret: z.string().optional().describe("Proposed secret, only if you already have it; shown to the user to check"),
        username: z.string().optional().describe("Proposed username"),
        url: z.string().optional().describe("Where it is used, e.g. https://api.github.com (needed for proxies)"),
        header: z.string().optional().describe("Header name for an API key, e.g. x-api-key"),
        notes: z.string().optional().describe("Proposed notes"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args, ctx) => guard(services, () => addCredential(services, args, state(ctx, "cred_add"), ctx, asker(ctx))),
  )

  mcp.registerTool(
    "cred_edit",
    {
      title: "Edit a credential (the user confirms)",
      description:
        "Change a stored credential. The form comes prefilled with its public fields plus the changes you propose " +
        "(rename, kind, URL, username, header, notes, and a new secret only if you already have it); the user checks, " +
        "edits and submits. Propose nothing to let the user make the changes. The stored secret is never shown to you.",
      inputSchema: z.object({
        name: z.string().describe("Credential name, as in cred_list"),
        newName: z.string().optional().describe("Proposed new name"),
        kind: z.enum(KIND_VALUES as [string, ...string[]]).optional().describe("Proposed kind"),
        secret: z.string().optional().describe("Proposed new secret, only if you already have it; shown to the user to check"),
        username: z.string().optional().describe("Proposed username"),
        url: z.string().optional().describe("Proposed URL"),
        header: z.string().optional().describe("Proposed header name (API keys)"),
        notes: z.string().optional().describe("Proposed notes"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args, ctx) => guard(services, () => editCredential(services, args, state(ctx, "cred_edit"), ctx, asker(ctx))),
  )

  mcp.registerTool(
    "cred_remove",
    {
      title: "Delete a credential (the user confirms)",
      description: "Delete a stored credential after the user confirms it.",
      inputSchema: z.object({ name: z.string().describe("Credential name, as in cred_list") }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => guard(services, () => removeCredential(services, args.name, state(ctx, "cred_remove"), ctx, asker(ctx))),
  )

  mcp.registerTool(
    "cred_reveal",
    {
      title: "Read a credential's secret (the user approves each time)",
      description:
        "Get a stored secret's value, after the user approves this one read (they see your reason). Use it only when the " +
        "secret itself is needed (a CLI flag, a config file) and proxy_open cannot do the job; for HTTP APIs use " +
        "proxy_open. Do not repeat the value in your messages or write it anywhere it is not needed.",
      inputSchema: z.object({
        name: z.string().describe("Credential name, as in cred_list"),
        reason: z.string().describe("What you need it for, shown to the user"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args, ctx) => guard(services, () => revealCredential(services, args, state(ctx, "cred_reveal"), ctx, asker(ctx))),
  )

  mcp.registerTool(
    "cred_show",
    {
      title: "Show stored secrets to the user (you never see them)",
      description:
        "Show the user one or more stored secrets on screen so they can read or copy them: the values go into a form or a " +
        "local page the user opens, and you never receive them. Use it when the user wants to SEE a secret; prefer it over " +
        "cred_reveal, which hands the value to you. Each item is a credential name plus an optional protected `field` " +
        "(otherwise its password).",
      inputSchema: z.object({
        items: z
          .array(
            z.object({
              name: z.string().describe("Credential name, as in cred_list"),
              field: z.string().optional().describe("A protected field other than the password (as in cred_list's secretFields)"),
            }),
          )
          .min(1)
          .max(10)
          .describe("What to show, 1 to 10 items"),
        reason: z.string().describe("Why the user needs to see them, shown in the form or page"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args, ctx) => guard(services, () => showSecrets(services, mcp, args, state(ctx, "cred_show"), ctx, mint)),
  )

  mcp.registerTool(
    "proxy_open",
    {
      title: "Open an authenticated proxy (asks the user)",
      description:
        "Open a local proxy to a stored HTTP credential's service: requests to the returned http://127.0.0.1 URL reach " +
        "the service with the credential's authentication added, so you never handle the secret. The URL includes a " +
        "random path prefix: append the API path to it. The user approves it for some minutes and/or requests; while " +
        "that lasts, calling it again returns the same proxy without asking. An approval is read-only (GET, HEAD, " +
        "OPTIONS) unless the user ticked the write permission: pass `writes: true` if you need POST, PUT, PATCH or DELETE.",
      inputSchema: z.object({
        credential: z.string().describe("Credential name, as in cred_list"),
        writes: z.boolean().optional().describe("Ask for write access (POST, PUT, PATCH, DELETE); the user decides"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) =>
      guard(services, () => openProxy(services, args.credential, args.writes, state(ctx, "proxy_open"), ctx, asker(ctx))),
  )

  mcp.registerTool(
    "proxy_list",
    {
      title: "List open proxies",
      description: "List the open proxies (URL, target, requests made) and the approvals still valid.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const proxies = services.proxies.list()
      const approvals = services.approvals
        .list()
        .map((grant) => ({ credential: grant.credential, remaining: describeGrant(grant), writes: grant.writes }))
      const lines = proxies.map((proxy) => `${proxy.credential}: ${proxy.url} → ${proxy.target} (${proxy.requests} requests)`)
      return ok(lines.length > 0 ? lines.join("\n") : "No open proxies.", { proxies, approvals })
    },
  )

  mcp.registerTool(
    "proxy_close",
    {
      title: "Close a proxy",
      description: "Close a proxy (by credential name or proxy id) and, unless keepApproval is true, end its approval.",
      inputSchema: z.object({
        credential: z.string().describe("Credential name or proxy id"),
        keepApproval: z.boolean().optional().describe("Keep the approval so proxy_open does not ask again"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const proxy = services.proxies.list().find((candidate) => candidate.id === args.credential || candidate.credential === args.credential)
      const closed = services.proxies.close(args.credential)
      if (!args.keepApproval) services.approvals.revoke(proxy?.credential ?? args.credential)
      return ok(closed ? `Proxy for "${proxy?.credential ?? args.credential}" closed.` : `No open proxy for "${args.credential}".`, { closed })
    },
  )
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

async function listCredentials(services: Services): Promise<CallToolResult> {
  const credentials = await services.store.read((kdbx) => kdbx.entries().map(publicMeta))
  const lines = credentials.map((meta) => `${meta.name} [${meta.kind}]${meta.host ? ` ${meta.host}` : ""}${meta.username ? ` user=${meta.username}` : ""}`)
  return ok(lines.length > 0 ? lines.join("\n") : "No credentials stored.", { credentials })
}

type EntryProposal = { name?: string; kind?: string; secret?: string; username?: string; url?: string; header?: string; notes?: string }

async function addCredential(services: Services, args: EntryProposal, state: FlowState | undefined, ctx: Ctx, ask: Asker): Promise<ToolResult> {
  const min = services.store.minSecretLength
  const proposed = text(args.secret)
  if (!state) {
    const name = text(args.name)
    if (name && (await services.store.read((kdbx) => kdbx.get(name))))
      return failure(`A credential named "${name}" already exists: use cred_edit to change it.`)
    const fields = entryFields({ min, askName: !name, secret: proposed, values: { ...args, kind: args.kind ?? "http-bearer" } })
    return ask({ tool: "cred_add", name, kind: args.kind }, newTitle(name), newMessage(name, !!proposed), fields)
  }
  // Rebuilt from the arguments (they come again with every round): a proposed secret stays prefilled.
  const fields = entryFields({ min, askName: !state.name, secret: proposed, values: {} })
  const read = readAnswer(services, state, ctx)
  if (read.kind !== "values") return read.kind === "stopped" ? read.result : askAgain(ask, state, fields, read.values, "The page was not submitted yet.")
  const values = read.values
  const name = state.name ?? text(values.name)
  const problem = validate(fields, values)
  if (problem || !name) return askAgain(ask, state, fields, values, problem ?? "The name is required.")
  const record = recordFrom(name, values, state.kind)
  const saved = await services.store.write((kdbx) => {
    if (kdbx.get(name)) return null
    kdbx.set(record)
    return true
  })
  if (!saved) return askAgain(ask, state, fields, values, `A credential named "${name}" already exists; choose another name.`)
  const stored = await services.store.read((kdbx) => kdbx.get(name))
  return ok(`Credential "${name}" stored. ${secretOutcome(proposed, record.password, "The secret was not shown to you.")}`, {
    ok: true,
    action: "added",
    credential: stored ? publicMeta(stored) : { name },
  })
}

async function editCredential(
  services: Services,
  args: EntryProposal & { name: string; newName?: string },
  state: FlowState | undefined,
  ctx: Ctx,
  ask: Asker,
): Promise<ToolResult> {
  const name = state?.name ?? text(args.name)
  if (!name) return failure("name is required.")
  const current = await services.store.read((kdbx) => kdbx.get(name))
  if (!current) return failure(`No credential named "${name}".`)
  const min = services.store.minSecretLength
  const proposed = text(args.secret)
  const proposal: Record<string, unknown> = Object.fromEntries(
    Object.entries({ name: args.newName, kind: args.kind, username: args.username, url: args.url, header: args.header, notes: args.notes }).filter(
      ([, value]) => value !== undefined,
    ),
  )
  const shown = valuesOf(current)
  const changes = Object.keys(proposal).filter((key) => (text(proposal[key]) ?? "") !== (text(shown[key]) ?? ""))
  if (proposed) changes.push("secret")
  const fields = entryFields({ min, askName: true, secretOptional: true, secret: proposed, values: { ...shown, ...proposal } })
  if (!state) {
    const message =
      changes.length > 0
        ? `The agent proposes changing: ${changes.join(", ")}. Check or edit the values, then submit to save.` +
          (proposed ? " The proposed secret is shown so you can check it." : "")
        : "Change what you need. Leave the secret empty to keep it; the agent never sees it."
    return ask({ tool: "cred_edit", name }, `Edit credential "${name}"`, message, fields)
  }
  const read = readAnswer(services, state, ctx)
  if (read.kind !== "values") return read.kind === "stopped" ? read.result : askAgain(ask, state, fields, read.values, "The page was not submitted yet.")
  const values = read.values
  const problem = validate(fields, values)
  if (problem) return askAgain(ask, state, fields, values, problem)
  const newName = text(values.name) ?? name
  const secret = text(values.secret)
  const kind = text(values.kind)
  const header = text(values.header)
  const otherFields = Object.fromEntries(Object.entries(current.fields).filter(([key]) => key !== "header"))
  const record: KdbxEntryRecord = {
    ...current,
    name: newName,
    username: text(values.username) ?? "",
    password: secret ?? current.password,
    url: text(values.url) ?? "",
    notes: text(values.notes) ?? "",
    fields: header ? { ...otherFields, header } : otherFields,
    // Unchanged proposal keeps what was stored (empty = inferred from the URL).
    kind: kind && KIND_VALUES.includes(kind) && kind !== shownKind(current) ? kind : current.kind,
  }
  const saved = await services.store.write((kdbx) => {
    if (newName !== name && kdbx.get(newName)) return false
    if (newName !== name) kdbx.remove(name)
    kdbx.set(record)
    return true
  })
  if (!saved) return askAgain(ask, state, fields, values, `A credential named "${newName}" already exists; choose another name.`)
  const stored = await services.store.read((kdbx) => kdbx.get(newName))
  const renamed = newName !== name ? ` (renamed from "${name}")` : ""
  const secretNote = secret ? ` ${secretOutcome(proposed, secret, "The new secret was not shown to you.")}` : proposed ? " The user kept the old secret instead of the one you proposed." : ""
  return ok(`Credential "${newName}" updated${renamed}.${secretNote}`, {
    ok: true,
    action: "updated",
    credential: stored ? publicMeta(stored) : { name: newName },
  })
}

/** Hosts that redact secrets (opencode-apex) show the agent a marker instead of the value. */
const MARKER_HINT =
  "If you see a marker such as [SECRET:…] instead of the value, your host redacts secrets: pass the marker as it is " +
  "in tool arguments (commands, file contents); the host puts the real value back when the tool runs."

/** What to tell the agent about the stored secret (whether its proposal was kept; never the value). */
function secretOutcome(proposed: string | undefined, stored: string, unseen: string): string {
  if (!proposed) return unseen
  return stored === proposed ? "The secret is the one you proposed." : "The user replaced the secret you proposed (the new one was not shown to you)."
}

async function removeCredential(services: Services, nameArg: string, state: FlowState | undefined, ctx: Ctx, ask: Asker): Promise<ToolResult> {
  const name = state?.name ?? text(nameArg)
  if (!name) return failure("name is required.")
  const current = await services.store.read((kdbx) => kdbx.get(name))
  if (!current) return failure(`No credential named "${name}".`)
  const meta = publicMeta(current)
  const fields: Field[] = [{ key: "confirm", label: `Delete "${name}"`, type: "boolean", required: true, default: false }]
  if (!state)
    return ask(
      { tool: "cred_remove", name },
      `Delete credential "${name}"`,
      `Delete "${name}" (${meta.kind}${meta.host ? `, ${meta.host}` : ""}) from the KDBX file?`,
      fields,
    )
  const read = readAnswer(services, state, ctx)
  if (read.kind !== "values") return read.kind === "stopped" ? read.result : askAgain(ask, state, fields, read.values, "The page was not submitted yet.")
  if (read.values.confirm !== true) return ok(`Kept "${name}": the user did not confirm.`, { ok: false, kept: name })
  const removed = await services.store.write((kdbx) => kdbx.remove(name))
  services.proxies.close(name)
  services.approvals.revoke(name)
  return removed ? ok(`Credential "${name}" deleted.`, { ok: true, action: "removed", name }) : failure(`No credential named "${name}".`)
}

async function revealCredential(
  services: Services,
  args: { name: string; reason: string },
  state: FlowState | undefined,
  ctx: Ctx,
  ask: Asker,
): Promise<ToolResult> {
  const name = state?.name ?? text(args.name)
  if (!name) return failure("name is required.")
  const reason = text(args.reason)
  if (!reason) return failure("reason is required: tell the user what you need the secret for.")
  const current = await services.store.read((kdbx) => kdbx.get(name))
  if (!current) return failure(`No credential named "${name}".`)
  const meta = publicMeta(current)
  const fields: Field[] = [{ key: "confirm", label: `Give the secret of "${name}" to the agent`, type: "boolean", required: true, default: false }]
  if (!state)
    return ask(
      { tool: "cred_reveal", name },
      `Reveal "${name}" to the agent`,
      `The agent asks for the secret of "${name}" (${meta.kind}${meta.host ? `, ${meta.host}` : ""}). Its reason: ${reason}\n` +
        "It will see the value and can use it as it likes. Approve only this once?",
      fields,
    )
  const read = readAnswer(services, state, ctx)
  if (read.kind !== "values") return read.kind === "stopped" ? read.result : askAgain(ask, state, fields, read.values, "The page was not submitted yet.")
  if (read.values.confirm !== true) return ok(`The user did not approve revealing "${name}".`, { ok: false, denied: true })
  // Read again: the entry may have changed while the user was deciding.
  const record = await services.store.read((kdbx) => kdbx.get(name))
  if (!record) return failure(`No credential named "${name}".`)
  const secretFields = Object.fromEntries(record.protectedFields.filter((key) => record.fields[key]).map((key) => [key, record.fields[key]!]))
  const extra = Object.keys(secretFields).length > 0 ? ` Protected fields: ${Object.keys(secretFields).join(", ")} (in structuredContent).` : ""
  return ok(`Secret of "${name}" (approved for this use only): ${record.password}${extra}\n${MARKER_HINT}`, {
    ok: true,
    credential: publicMeta(record),
    secret: record.password,
    ...(Object.keys(secretFields).length > 0 ? { secretFields } : {}),
  })
}

// ---------------------------------------------------------------------------
// Showing secrets to the user
// ---------------------------------------------------------------------------

interface ShowItem {
  readonly name: string
  readonly field?: string
  readonly label: string
  readonly value: string
}

/** Resolves every requested item before anything is asked: a missing one only loses itself. */
async function resolveShowItems(
  services: Services,
  requested: ReadonlyArray<{ name: string; field?: string }>,
): Promise<{ items: ShowItem[]; missing: string[] }> {
  return services.store.read((kdbx) => {
    const items: ShowItem[] = []
    const missing: string[] = []
    for (const request of requested) {
      const name = text(request.name)
      if (!name) continue
      const record = kdbx.get(name)
      const field = text(request.field)
      if (!record) {
        missing.push(name)
        continue
      }
      if (field) {
        if (!record.protectedFields.includes(field) || !record.fields[field]) missing.push(name)
        else items.push({ name, field, label: `${name} (${field})`, value: record.fields[field]! })
      } else if (!record.password) missing.push(name)
      else items.push({ name, label: `${name} (password)`, value: record.password })
    }
    return { items, missing: [...new Set(missing)] }
  })
}

async function showSecrets(
  services: Services,
  mcp: McpServer,
  args: { items: Array<{ name: string; field?: string }>; reason: string },
  state: FlowState | undefined,
  ctx: Ctx,
  mint: Mint,
): Promise<ToolResult> {
  const reason = text(args.reason)
  if (!reason) return failure("reason is required: tell the user why they need to see the secrets.")
  const resolved = await resolveShowItems(services, args.items)
  if (resolved.items.length === 0)
    return failure(`None of these credentials can be shown: ${resolved.missing.join(", ")}. Use cred_list, or cred_add to ask the user for one.`)
  const support = elicitationSupport(mcp, ctx)
  // A cred_show page is loopback only, whatever CREDUSE_URL_ACCESS says.
  const methods = { form: support.form, url: support.url && services.config.urlAccess !== "opentunnel" }
  if (!methods.form && !methods.url)
    return failure(
      "This MCP client cannot show a form and its page server is not available, so the secrets cannot be shown without " +
        "sending them to you. Nothing was shown.",
    )
  if (!state) {
    if (methods.form && methods.url) {
      const method: Field = {
        key: "method",
        label: "How to show them",
        type: "choice",
        required: true,
        default: "url",
        options: [
          { value: "url", label: "On a local page (link, one use, not stored by OpenCode)" },
          { value: "form", label: "Here, in this window" },
        ],
      }
      const listed = resolved.items.map((item) => `- ${item.label}`).join("\n")
      return inputRequired({
        inputRequests: {
          entry: inputRequired.elicit({
            message: `The agent asks to show you these secrets:\n${listed}\n\nIts reason: ${reason}\n\nIt will not see the values.`,
            requestedSchema: elicitationSchema([method]) as never,
          }),
        },
        requestState: await mint({ tool: "cred_show", mode: "form", phase: "method" }),
      })
    }
    return sendShow(services, mcp, mint, resolved, reason, methods.url ? "url" : "form")
  }
  if (state.phase === "method") {
    const view = inputResponse(ctx.mcpReq.inputResponses, "entry")
    if (view.kind === "elicit" && view.action === "decline") return ok("The user did not approve showing the secrets.", { denied: true })
    if (view.kind === "elicit" && view.action === "cancel") return ok("The user cancelled; nothing was shown.", { cancelled: true })
    const chosen = text(acceptedContent<Record<string, unknown>>(ctx.mcpReq.inputResponses, "entry")?.method)
    const method = chosen === "form" ? (methods.form ? "form" : "url") : methods.url ? "url" : "form"
    return sendShow(services, mcp, mint, resolved, reason, method)
  }
  if (state.mode === "form") {
    const view = inputResponse(ctx.mcpReq.inputResponses, "entry")
    if (view.kind === "elicit" && (view.action === "decline" || view.action === "cancel"))
      return ok("The user closed the form; nothing else was shown.", { cancelled: true })
    return shown(resolved, "form")
  }
  const view = inputResponse(ctx.mcpReq.inputResponses, "entry")
  if (view.kind === "elicit" && view.action === "decline") return ok("The user did not approve showing the secrets.", { denied: true })
  if (view.kind === "elicit" && view.action === "cancel") return ok("The user cancelled; nothing was shown.", { cancelled: true })
  const token = state.token
  if (token && services.pages.take(token)) {
    await completeElicitation(mcp, state)
    return shown(resolved, "url")
  }
  if (token && state.urls?.[0] && services.pages.pending(token))
    return inputRequired({
      inputRequests: {
        entry: inputRequired.elicitUrl({
          message: `${urlShowMessage(resolved, reason)}\nSubmit the page, then confirm here.`,
          url: state.urls[0],
        }),
      },
      requestState: await mint(state),
    })
  await completeElicitation(mcp, state)
  const wasShown = token !== undefined && services.pages.revealed(token)
  return ok(
    wasShown
      ? "The page expired after five minutes. It had already been shown, so treat those values as displayed; they were not sent to you."
      : "The page expired after five minutes and nothing was shown. Ask again if you still need it.",
    { expired: true },
  )
}

/** Sends the chosen method: a form-mode elicitation, or a loopback page. */
async function sendShow(
  services: Services,
  mcp: McpServer,
  mint: Mint,
  resolved: { items: ShowItem[]; missing: string[] },
  reason: string,
  method: "form" | "url",
): Promise<ToolResult> {
  if (method === "form") {
    const done: Field = { key: "done", label: "Done", type: "boolean", required: true, default: true }
    return inputRequired({
      inputRequests: {
        entry: inputRequired.elicit({
          message: formShowMessage(resolved.items, reason),
          requestedSchema: elicitationSchema([done]) as never,
        }),
      },
      requestState: await mint({ tool: "cred_show", mode: "form", phase: "showing" }),
    })
  }
  const page = await services.pages.createReveal({
    title: `Show ${resolved.items.length} secret(s)`,
    message: `The agent asks to show you: ${resolved.items.map((item) => item.label).join(", ")}. Its reason: ${reason}`,
    items: resolved.items.map(({ label, value }) => ({ label, value })),
  })
  // The completion notification only exists on 2025-11-25 (2026-07-28 removed it).
  const elicitationId = mcp.server.getNegotiatedProtocolVersion() === "2025-11-25" ? randomBytes(16).toString("hex") : undefined
  return inputRequired({
    inputRequests: {
      entry: inputRequired.elicitUrl({
        message: urlShowMessage(resolved, reason),
        url: page.url,
        ...(elicitationId ? { elicitationId } : {}),
      } as never),
    },
    requestState: await mint({
      tool: "cred_show",
      mode: "url",
      phase: "showing",
      token: page.token,
      urls: [page.url],
      ...(elicitationId ? { elicitationId } : {}),
    }),
  })
}

async function completeElicitation(mcp: McpServer, state: FlowState): Promise<void> {
  if (!state.elicitationId) return
  try {
    await mcp.server.createElicitationCompletionNotifier(state.elicitationId)()
  } catch {
    // No completion channel on the negotiated revision: the tool result is the completion.
  }
}

/** The form the user reads: each label, then its value alone on its own line. */
function formShowMessage(items: readonly ShowItem[], reason: string): string {
  const blocks = items.map((item) => `${item.label}\n${item.value}`)
  return `The agent asked to show you these secrets; it does not receive them.\nReason: ${reason}\n\n${blocks.join("\n\n")}\n\nThe form does not store them: copy what you need, then press Done.`
}

function urlShowMessage(resolved: { items: ShowItem[] }, reason: string): string {
  return (
    `The agent asks to show you: ${resolved.items.map((item) => item.label).join(", ")}.\n` +
    `Its reason: ${reason}\n\n` +
    "Open the link to a page served only from this computer (127.0.0.1, never a tunnel). The values appear after you " +
    "press Show; the link works once and expires in 5 minutes."
  )
}

function shown(resolved: { items: ShowItem[]; missing: string[] }, method: "form" | "url"): CallToolResult {
  const where = method === "form" ? "a form" : "a local page"
  const notFound = resolved.missing.length > 0 ? ` Not found: ${resolved.missing.join(", ")}.` : ""
  return ok(`Shown ${resolved.items.length} secret(s) through ${where}: ${resolved.items.map((item) => item.label).join(", ")}.${notFound} They were not sent to you.`, {
    shown: true,
    method,
    count: resolved.items.length,
    ...(resolved.missing.length > 0 ? { missing: resolved.missing } : {}),
  })
}

// ---------------------------------------------------------------------------
// Proxies
// ---------------------------------------------------------------------------

async function openProxy(
  services: Services,
  nameArg: string,
  writesArg: boolean | undefined,
  state: FlowState | undefined,
  ctx: Ctx,
  ask: Asker,
): Promise<ToolResult> {
  const name = state?.name ?? text(nameArg)
  if (!name) return failure("credential is required.")
  const record = await services.store.read((kdbx) => kdbx.get(name))
  if (!record) return failure(`No credential named "${name}". Use cred_list, or cred_add to ask the user for it.`)
  const unsupported = Proxies.unsupported(record)
  if (unsupported) return failure(unsupported)
  const needsWrites = writesArg === true
  // A read-only approval does not cover what the agent now asks for: ask again for writes.
  const current = services.approvals.valid(name)
  if (!current || (needsWrites && !current.writes)) {
    const fields = approvalFields(services.config.approval, needsWrites)
    const target = new URL(record.url).origin
    const methods = needsWrites
      ? "reads and writes (GET, HEAD, OPTIONS, POST, PUT, PATCH, DELETE)"
      : "reads only (GET, HEAD, OPTIONS)"
    const message =
      `The agent wants to call ${target} with the credential "${name}" through a local proxy. ` +
      `It asks for ${methods}; the write permission is off unless you tick it. It will not see the secret. ` +
      "For how long, or how many requests?"
    if (!state) return ask({ tool: "proxy_open", name }, `Allow the agent to use "${name}"`, message, fields)
    const read = readAnswer(services, state, ctx)
    if (read.kind !== "values") return read.kind === "stopped" ? read.result : askAgain(ask, state, fields, read.values, "The page was not submitted yet.")
    const grant = services.approvals.grant(name, readDecision(read.values))
    if (!grant) return ok(`The user denied using "${name}".`, { ok: false, denied: true })
  }
  const proxy = await services.proxies.open(record)
  const grant = services.approvals.valid(name)
  const writes = grant?.writes === true
  const writeNote = writes
    ? "Writes and deletes are allowed."
    : "Read-only: POST, PUT, PATCH and DELETE get 403 until you call proxy_open with writes: true."
  return ok(
    `Proxy ready: use ${proxy.url} as the base URL and append the API path to it (${proxy.auth} added for you; do not send ` +
      `your own Authorization). Approval: ${grant ? describeGrant(grant) : "none"}. ${writeNote} Close it with proxy_close when done.`,
    { ok: true, proxy, approval: grant ? describeGrant(grant) : null, writes },
  )
}

// ---------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------

type Asker = (
  state: { tool: string; name?: string; kind?: string },
  title: string,
  message: string,
  fields: readonly Field[],
  problem?: string,
  continued?: FlowState,
) => Promise<ToolResult>

/**
 * Builds the elicitation for a question: the preferred mode first, the other one if the client
 * (or, for url, the page server) cannot do it.
 */
function makeAsker(services: Services, mcp: McpServer, ctx: Ctx, mint: Mint): Asker {
  return async (state, title, message, fields, problem, continued) => {
    const fullMessage = (problem ? `${problem}\n\n` : "") + message
    // The page that was not submitted yet: show the same link again.
    if (continued?.mode === "url" && continued.token && services.pages.pending(continued.token) && continued.urls?.[0])
      return urlElicitation(fullMessage, continued.urls, await mint(continued))
    const support = elicitationSupport(mcp, ctx)
    const order: Array<"form" | "url"> = services.config.secretInput === "url" ? ["url", "form"] : ["form", "url"]
    for (const mode of order) {
      if (mode === "form" && support.form)
        return inputRequired({
          inputRequests: { entry: inputRequired.elicit({ message: fullMessage, requestedSchema: elicitationSchema(fields) as never }) },
          requestState: await mint({ ...clean(state), mode: "form" }),
        })
      if (mode === "url" && support.url) {
        const page = await services.pages.create({ title, message: fullMessage, fields })
        if (page.urls.length > 0)
          return urlElicitation(fullMessage, page.urls, await mint({ ...clean(state), mode: "url", token: page.token, urls: page.urls }))
      }
    }
    return failure(
      "This MCP client cannot show forms (it does not support elicitation), so the user cannot be asked. " +
        "Add or change credentials in the KDBX file with KeePassXC instead.",
    )
  }
}

function urlElicitation(message: string, urls: readonly string[], requestState: string): InputRequiredResult {
  const alternative = urls.length > 1 ? `\nFrom another machine: ${urls[1]}` : ""
  const tunneled = urls.some((url) => !url.startsWith("http://127.0.0.1:")) ? `\n\n${TUNNEL_NOTE}` : ""
  return inputRequired({
    inputRequests: { entry: inputRequired.elicitUrl({ message: `${message}${tunneled}\nOpen the link, fill the page, then confirm here.${alternative}`, url: urls[0]! }) },
    requestState,
  })
}

/** Asks again keeping what was typed, except secrets. */
function askAgain(ask: Asker, state: FlowState, fields: readonly Field[], values: Record<string, unknown>, problem: string): Promise<ToolResult> {
  const kept = fields.map((field) =>
    field.type === "secret" || values[field.key] === undefined ? field : { ...field, default: values[field.key] as string | number | boolean },
  )
  const title = state.name ? `Credential "${state.name}"` : "New credential"
  const message = problem === "The page was not submitted yet." ? "Submit the page, then confirm here." : "Fix the field and submit again."
  return ask(state, title, message, kept, problem, state)
}

type Read = { kind: "values"; values: Record<string, unknown> } | { kind: "stopped"; result: CallToolResult } | { kind: "pending"; values: Record<string, unknown> }

function readAnswer(services: Services, state: FlowState, ctx: Ctx): Read {
  const responses = ctx.mcpReq.inputResponses
  const view = inputResponse(responses, "entry")
  if (view.kind === "elicit" && view.action !== "accept")
    return { kind: "stopped", result: ok(`The user chose ${view.action}; nothing was changed.`, { ok: false, cancelled: true }) }
  if (state.mode === "form") return { kind: "values", values: acceptedContent(responses, "entry") ?? {} }
  const values = state.token ? services.pages.take(state.token) : undefined
  return values ? { kind: "values", values } : { kind: "pending", values: {} }
}

function elicitationSupport(mcp: McpServer, ctx: Ctx): { form: boolean; url: boolean } {
  const envelope = ctx.mcpReq.envelope as Record<string, { elicitation?: Record<string, unknown> } | undefined> | undefined
  const capabilities =
    envelope?.["io.modelcontextprotocol/clientCapabilities"] ??
    (envelope as { clientCapabilities?: { elicitation?: Record<string, unknown> } } | undefined)?.clientCapabilities ??
    mcp.server.getClientCapabilities()
  const elicitation = capabilities?.elicitation
  if (!elicitation) return { form: false, url: false }
  return { form: Object.keys(elicitation).length === 0 || "form" in elicitation, url: "url" in elicitation }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function entryFields(input: { min: number; askName: boolean; secretOptional?: boolean; secret?: string; values: Record<string, unknown> }): Field[] {
  const value = (key: string) => text(input.values[key])
  return [
    ...(input.askName ? [{ key: "name", label: "Name", type: "text", required: true, default: value("name"), help: "How you and the agent refer to it (github, prod-db…)" } as Field] : []),
    { key: "kind", label: "Kind", type: "choice", required: true, default: value("kind") ?? "http-bearer", options: KINDS },
    {
      key: "secret",
      label: input.secretOptional ? "New secret" : "Secret",
      type: "secret",
      required: !input.secretOptional,
      minLength: input.min,
      ...(input.secret ? { default: input.secret, reveal: true } : {}),
      help: input.secret
        ? `Proposed by the agent (it knows this value): check it, or replace it (at least ${input.min} characters).`
        : input.secretOptional
          ? `Leave it empty to keep the current one (at least ${input.min} characters).`
          : `Password, token or API key, at least ${input.min} characters.`,
    },
    { key: "url", label: "URL", type: "text", default: value("url"), help: "Where it is used, e.g. https://api.example.com (needed for proxies)" },
    { key: "username", label: "Username", type: "text", default: value("username"), help: "Optional" },
    { key: "header", label: "Header name", type: "text", default: value("header"), help: "Only for API keys (default x-api-key)" },
    { key: "notes", label: "Notes", type: "textarea", default: value("notes"), help: "Optional" },
  ]
}

function recordFrom(name: string, values: Record<string, unknown>, suggestedKind?: string): KdbxEntryRecord {
  const kind = text(values.kind)
  const header = text(values.header)
  return {
    name,
    username: text(values.username) ?? "",
    password: text(values.secret) ?? "",
    url: text(values.url) ?? "",
    notes: text(values.notes) ?? "",
    fields: header ? { header } : {},
    protectedFields: [],
    kind: kind && KIND_VALUES.includes(kind) ? kind : (suggestedKind ?? "generic"),
  }
}

function valuesOf(record: KdbxEntryRecord): Record<string, unknown> {
  return { name: record.name, kind: shownKind(record), url: record.url, username: record.username, header: record.fields.header, notes: record.notes }
}

/** The kind the edit form proposes: the stored one, or the inferred one when it is in the list. */
function shownKind(record: KdbxEntryRecord): string {
  const kind = record.kind || inferKind(record)
  return KIND_VALUES.includes(kind) ? kind : "generic"
}

function newTitle(name: string | undefined): string {
  return name ? `New credential "${name}"` : "New credential"
}

function newMessage(name: string | undefined, proposedSecret: boolean): string {
  const what = name ? `New credential "${name}".` : "New credential."
  return proposedSecret
    ? `${what} The agent filled in these values, secret included: check or edit them, then submit to store it.`
    : `${what} The secret goes straight to your KDBX file: the agent only gets its name, kind, host and username.`
}

function clean(state: { tool: string; name?: string; kind?: string }): Omit<FlowState, "mode"> {
  return { tool: state.tool, ...(state.name ? { name: state.name } : {}), ...(state.kind ? { kind: state.kind } : {}) }
}

async function guard(services: Services, run: () => Promise<ToolResult>): Promise<ToolResult> {
  const problem = services.store.problem()
  if (problem) return failure(problem)
  try {
    return await run()
  } catch (error) {
    return failure(`credential-use: ${String((error as Error)?.message ?? error)}`)
  }
}

function ok(message: string, structured: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: message }], structuredContent: structured }
}

function failure(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true }
}
