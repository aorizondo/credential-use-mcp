/**
 * Local authenticated HTTP proxies: http://127.0.0.1:<port> forwards to the credential's origin
 * and adds its authentication (bearer, basic or API-key header). The agent calls the proxy with
 * curl/fetch and never sees the secret.
 *
 * - One proxy per credential; it only reaches that credential's origin (scheme + host + port).
 * - Every request needs a valid approval (Approvals) and uses one; without it the proxy answers
 *   403 and the agent must call proxy_open again, which asks the user.
 * - Incoming Authorization / Proxy-Authorization / Cookie headers are dropped; text responses
 *   that echo the secret get it replaced by [REDACTED].
 * - Proxies close when this process ends, or when their credential changes or is removed.
 */

import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { Approvals } from "./approvals.js"
import { inferKind, type KdbxEntryRecord } from "./kdbx.js"

const MAX_BODY = 20 * 1024 * 1024
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "authorization",
  "cookie",
  "content-length",
])
const PROXIED_KINDS = new Set(["http-bearer", "http-basic", "api-key", "http", "generic"])

export interface ProxyInfo {
  readonly id: string
  readonly credential: string
  /** Base URL for the agent: the proxy plus the credential URL's path. */
  readonly url: string
  readonly target: string
  readonly auth: string
  readonly openedAt: number
  readonly requests: number
}

interface Proxy {
  readonly id: string
  readonly server: Server
  readonly port: number
  readonly record: KdbxEntryRecord
  readonly target: URL
  readonly auth: { headers: Record<string, string>; secrets: string[]; label: string }
  readonly openedAt: number
  requests: number
}

export class Proxies {
  readonly #approvals: Approvals
  readonly #proxies = new Map<string, Proxy>()

  constructor(approvals: Approvals) {
    this.#approvals = approvals
  }

  /** Why this credential cannot be proxied, or null. */
  static unsupported(record: KdbxEntryRecord): string | null {
    const kind = record.kind || inferKind(record)
    if (!PROXIED_KINDS.has(kind)) return `Credential "${record.name}" is of kind ${kind}: only HTTP credentials can be proxied for now.`
    if (!/^https?:\/\//i.test(record.url)) return `Credential "${record.name}" has no http(s) URL: set one with cred_edit.`
    if (!record.password) return `Credential "${record.name}" has no secret.`
    return null
  }

  /** Opens (or returns the open) proxy for this credential. */
  async open(record: KdbxEntryRecord): Promise<ProxyInfo> {
    const existing = this.#proxies.get(record.name)
    if (existing) return info(existing)
    const target = new URL(record.url)
    const auth = authFor(record)
    let proxy: Proxy | undefined
    const server = createServer((request, response) => {
      if (proxy) void this.#forward(proxy, request, response)
    })
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port))
    })
    server.unref()
    proxy = { id: `px_${randomBytes(4).toString("hex")}`, server, port, record, target, auth, openedAt: Date.now(), requests: 0 }
    this.#proxies.set(record.name, proxy)
    return info(proxy)
  }

  list(): ProxyInfo[] {
    return [...this.#proxies.values()].map(info)
  }

  /** Closes by proxy id or credential name. */
  close(idOrName: string): boolean {
    const proxy = this.#proxies.get(idOrName) ?? [...this.#proxies.values()].find((candidate) => candidate.id === idOrName)
    if (!proxy) return false
    proxy.server.close()
    this.#proxies.delete(proxy.record.name)
    return true
  }

  closeAll(): void {
    for (const name of [...this.#proxies.keys()]) this.close(name)
  }

  async #forward(proxy: Proxy, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const name = proxy.record.name
    if (!this.#approvals.consume(name)) {
      return json(response, 403, {
        error: `No valid approval to use "${name}": call proxy_open again so the user can approve it.`,
      })
    }
    proxy.requests++
    try {
      const path = new URL(request.url ?? "/", "http://proxy")
      const url = new URL(path.pathname + path.search, proxy.target.origin)
      const headers = new Headers()
      for (const [key, value] of Object.entries(request.headers)) {
        if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) continue
        headers.set(key, Array.isArray(value) ? value.join(", ") : value)
      }
      for (const [key, value] of Object.entries(proxy.auth.headers)) headers.set(key, value)
      const method = request.method ?? "GET"
      const body = method === "GET" || method === "HEAD" ? undefined : await readBody(request)
      const upstream = await fetch(url, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(120_000) })
      const out: Record<string, string> = { "x-credential-use": name }
      upstream.headers.forEach((value, key) => {
        if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(key)) out[key] = value
      })
      const bytes = Buffer.from(await upstream.arrayBuffer())
      const textual = /json|text|xml|html|javascript|x-www-form-urlencoded/i.test(upstream.headers.get("content-type") ?? "")
      const payload = textual ? Buffer.from(scrub(bytes.toString("utf8"), proxy.auth.secrets)) : bytes
      response.writeHead(upstream.status, out)
      response.end(method === "HEAD" ? undefined : payload)
    } catch (error) {
      json(response, 502, { error: `Request to ${proxy.target.origin} failed: ${scrub(String((error as Error)?.message ?? error), proxy.auth.secrets)}` })
    }
  }
}

/** The headers that authenticate a request with this credential. */
export function authFor(record: KdbxEntryRecord): { headers: Record<string, string>; secrets: string[]; label: string } {
  const kind = record.kind || inferKind(record)
  const secret = record.password
  if (kind === "api-key") {
    const header = record.fields.header || "x-api-key"
    return { headers: { [header]: secret }, secrets: [secret], label: `${header} header` }
  }
  if (kind === "http-basic" || (record.username && kind !== "http-bearer")) {
    const basic = Buffer.from(`${record.username}:${secret}`).toString("base64")
    return { headers: { authorization: `Basic ${basic}` }, secrets: [secret, basic], label: "HTTP basic" }
  }
  return { headers: { authorization: `Bearer ${secret}` }, secrets: [secret], label: "bearer token" }
}

export function scrub(text: string, secrets: readonly string[]): string {
  return secrets.filter((secret) => secret.length > 0).reduce((out, secret) => out.split(secret).join("[REDACTED]"), text)
}

function info(proxy: Proxy): ProxyInfo {
  const path = proxy.target.pathname === "/" ? "" : proxy.target.pathname.replace(/\/$/, "")
  return {
    id: proxy.id,
    credential: proxy.record.name,
    url: `http://127.0.0.1:${proxy.port}${path}`,
    target: proxy.target.origin,
    auth: proxy.auth.label,
    openedAt: proxy.openedAt,
    requests: proxy.requests,
  }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(body))
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) request.destroy(new Error("request body too large"))
      else chunks.push(chunk)
    })
    request.on("end", () => resolve(Buffer.concat(chunks)))
    request.on("error", reject)
  })
}
