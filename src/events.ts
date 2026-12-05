/**
 * MCP Events extension (io.modelcontextprotocol/events, protocol 2026-07-28): one event type,
 * `credentials.changed`, pushed when a credential is added, updated or removed, through this
 * server or in the file itself (KeePassXC). A client can subscribe (`events/stream`) or use it as
 * an automation trigger, e.g. in OpenCode:
 *
 *   { type: "event", server: "credential-use", event: "credentials.changed", args: { action: "added" } }
 *
 * The payload carries public metadata only (name, kind, host, username), never a secret.
 * Recent events stay in a small in-memory buffer so a stream can resume from its cursor.
 */

import { randomBytes } from "node:crypto"
import { ProtocolError, type Server } from "@modelcontextprotocol/server"
import { z } from "zod"
import type { CredentialChange } from "./store.js"

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events"
export const EVENT_NAME = "credentials.changed"
const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId"
const BUFFER_SIZE = 200
const NOT_FOUND = -32023
const INVALID_PARAMS = -32602

export const EVENT_TYPE = {
  name: EVENT_NAME,
  description:
    "A credential was added, updated or removed (through this server or by editing the KDBX file). " +
    "Filter with arguments { action?: added|updated|removed, name? }.",
  delivery: ["push"],
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["added", "updated", "removed"] },
      name: { type: "string", description: "Only this credential" },
    },
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: {
      id: { type: "string" },
      action: { type: "string", enum: ["added", "updated", "removed"] },
      name: { type: "string" },
      credential: { type: "object", additionalProperties: true, description: "Public metadata (absent when removed)" },
      source: { type: "string", enum: ["tool", "file"] },
      at: { type: "string", description: "ISO-8601" },
    },
    required: ["id", "action", "name", "source", "at"],
  },
}

interface Buffered {
  readonly seq: number
  readonly at: number
  readonly data: CredentialChange & { id: string; at: string }
}

interface Filter {
  readonly action?: string
  readonly name?: string
}

/** Process-wide: every server instance (one per connection) streams from the same hub. */
export class EventHub {
  readonly #epoch = String(Date.now())
  readonly #buffer: Buffered[] = []
  readonly #listeners = new Set<(event: Buffered) => void>()
  #seq = 0

  publish(change: CredentialChange): void {
    const now = Date.now()
    const event: Buffered = {
      seq: ++this.#seq,
      at: now,
      data: { ...change, id: `ev_${randomBytes(6).toString("hex")}`, at: new Date(now).toISOString() },
    }
    this.#buffer.push(event)
    if (this.#buffer.length > BUFFER_SIZE) this.#buffer.shift()
    for (const listener of this.#listeners) listener(event)
  }

  /** Registers events/list and events/stream on a server. */
  attach(server: Server): void {
    server.setRequestHandler("events/list", { params: z.looseObject({ cursor: z.string().optional() }) }, async () => ({
      events: [EVENT_TYPE],
    }))
    server.setRequestHandler(
      "events/stream",
      {
        params: z.looseObject({
          name: z.string(),
          arguments: z.record(z.string(), z.unknown()).optional(),
          cursor: z.string().nullish(),
          maxAgeMs: z.number().optional(),
        }),
      },
      async (params, ctx) => {
        if (params.name !== EVENT_NAME) throw new ProtocolError(NOT_FOUND, `Unknown event type ${params.name}`)
        const filter = parseFilter(params.arguments ?? {})
        const meta = { [SUBSCRIPTION_ID]: ctx.mcpReq.id }
        let chain = Promise.resolve()
        const notify = (method: string, body: Record<string, unknown>) => {
          chain = chain.then(() => ctx.mcpReq.notify({ method, params: { ...body, _meta: meta } } as never)).catch(() => undefined)
        }
        const push = (event: Buffered) => {
          if (!matches(filter, event)) return
          notify("notifications/events/event", {
            eventId: event.data.id,
            name: EVENT_NAME,
            timestamp: event.data.at,
            data: event.data,
            cursor: `${this.#epoch}.${event.seq}`,
          })
        }
        const backlog = this.#replay(params.cursor, params.maxAgeMs)
        this.#listeners.add(push)
        notify("notifications/events/active", {
          heartbeatMs: 15_000,
          cursor: params.cursor ?? `${this.#epoch}.${this.#seq}`,
          ...(backlog.truncated ? { truncated: true } : {}),
        })
        for (const event of backlog.events) push(event)
        const heartbeat = setInterval(() => notify("notifications/events/heartbeat", { cursor: `${this.#epoch}.${this.#seq}` }), 15_000)
        heartbeat.unref()
        try {
          await new Promise<void>((resolve) => {
            if (ctx.mcpReq.signal.aborted) return resolve()
            ctx.mcpReq.signal.addEventListener("abort", () => resolve(), { once: true })
          })
        } finally {
          clearInterval(heartbeat)
          this.#listeners.delete(push)
        }
        return {}
      },
    )
  }

  #replay(cursor: string | null | undefined, maxAgeMs: number | undefined) {
    if (cursor === null || cursor === undefined) return { events: [] as Buffered[], truncated: false }
    const [from, at] = cursor.split(".")
    const after = Number(at)
    const fresh = (event: Buffered) => maxAgeMs === undefined || event.at >= Date.now() - maxAgeMs
    if (from !== this.#epoch || !Number.isInteger(after)) return { events: this.#buffer.filter(fresh), truncated: true }
    const oldest = this.#buffer[0]?.seq ?? this.#seq + 1
    return { events: this.#buffer.filter((event) => event.seq > after && fresh(event)), truncated: after < oldest - 1 }
  }
}

function parseFilter(args: Record<string, unknown>): Filter {
  const unknown = Object.keys(args).filter((key) => key !== "action" && key !== "name")
  if (unknown.length > 0) throw new ProtocolError(INVALID_PARAMS, `Unknown arguments: ${unknown.join(", ")} (use action, name)`)
  for (const key of ["action", "name"] as const)
    if (args[key] !== undefined && typeof args[key] !== "string") throw new ProtocolError(INVALID_PARAMS, `${key} must be a string`)
  return {
    ...(typeof args.action === "string" ? { action: args.action } : {}),
    ...(typeof args.name === "string" ? { name: args.name } : {}),
  }
}

function matches(filter: Filter, event: Buffered): boolean {
  return (filter.action === undefined || filter.action === event.data.action) && (filter.name === undefined || filter.name === event.data.name)
}
