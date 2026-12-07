/**
 * Local authenticated HTTP proxies: http://127.0.0.1:<port> forwards to the credential's origin
 * and adds its authentication (bearer, basic or API-key header). The agent calls the proxy with
 * curl/fetch and never sees the secret.
 *
 * - One proxy per credential; it only reaches that credential's origin (scheme + host + port).
 *   The upstream URL is built from the target origin (the request never picks the host), and
 *   request targets that are absolute-form or start with `//` are refused.
 * - Every proxy has a random path prefix (`http://127.0.0.1:<port>/<prefix>`): a request without
 *   it gets 404. Requests must come from the loopback host, and a browser (Origin header or a
 *   cross-site Sec-Fetch-Site) is refused.
 * - Every request needs a valid approval (Approvals) and uses one; without it the proxy answers
 *   403 and the agent must call proxy_open again, which asks the user. A grant without `writes`
 *   only allows GET, HEAD and OPTIONS; one with `writes` allows those plus POST, PUT, PATCH and
 *   DELETE. Any other method is refused.
 * - Incoming Authorization / Proxy-Authorization / Cookie and method-override headers are
 *   dropped; response headers and text bodies that echo the secret (or an encoded form of it)
 *   get it replaced by [REDACTED]. Bodies are left alone only when the content type is clearly
 *   binary, and responses are capped at 50 MB (no streaming).
 * - Proxies close when this process ends, or when their credential changes or is removed.
 */

import { randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { Approvals } from "./approvals.js"
import { inferKind, type KdbxEntryRecord } from "./kdbx.js"

const MAX_BODY = 20 * 1024 * 1024
const MAX_RESPONSE = 50 * 1024 * 1024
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
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
])
const PROXIED_KINDS = new Set(["http-bearer", "http-basic", "api-key", "http", "generic"])
/** A grant without `writes` may only use these. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"])
/** A grant with `writes` may use these and nothing else. */
const WRITE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"])
const ABSOLUTE_FORM = /^[a-z][a-z0-9+.-]*:\/\//i

export interface ProxyInfo {
  readonly id: string
  readonly credential: string
  /** Base URL for the agent: the proxy's random prefix, plus the credential URL's path. */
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
  readonly prefix: string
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
    const prefix = randomBytes(24).toString("base64url")
    proxy = { id: `px_${randomBytes(4).toString("hex")}`, server, port, prefix, record, target, auth, openedAt: Date.now(), requests: 0 }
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
    const raw = request.url ?? "/"
    // An absolute-form target (`http://…`) or `//host` would let the request text pick a host.
    if (ABSOLUTE_FORM.test(raw) || raw.startsWith("//"))
      return json(response, 400, { error: "Invalid request target: use a path on this proxy's base URL." })
    let path: URL
    try {
      path = new URL(raw, "http://proxy")
    } catch {
      return json(response, 400, { error: "Invalid request target." })
    }
    const base = `/${proxy.prefix}`
    if (!hasPrefix(path.pathname, base)) return json(response, 404, { error: "Not found." })
    const host = request.headers.host ?? ""
    if (host !== `127.0.0.1:${proxy.port}` && host !== `localhost:${proxy.port}`)
      return json(response, 403, { error: "This proxy only answers requests to 127.0.0.1." })
    if (request.headers.origin !== undefined || request.headers["sec-fetch-site"] === "cross-site")
      return json(response, 403, { error: "Browsers cannot use this proxy; call it from a command or script." })
    const grant = this.#approvals.valid(name)
    if (!grant)
      return json(response, 403, {
        error: `No valid approval to use "${name}": call proxy_open again so the user can approve it.`,
      })
    const method = (request.method ?? "GET").toUpperCase()
    const allowed = grant.writes ? WRITE_METHODS : READ_METHODS
    if (!allowed.has(method))
      return json(response, 403, {
        error: grant.writes
          ? `The approval for "${name}" covers GET, HEAD, OPTIONS, POST, PUT, PATCH and DELETE: ${method} was not sent.`
          : `The approval for "${name}" is read-only (GET, HEAD, OPTIONS): ${method} was not sent. ` +
            `Call proxy_open again with writes: true so the user can allow writes and deletes.`,
      })
    // Build the upstream request before spending the approval: a bad one costs nothing.
    const url = new URL(proxy.target.origin)
    url.pathname = path.pathname.slice(base.length) || "/"
    url.search = path.search
    if (url.origin !== proxy.target.origin) return json(response, 400, { error: "Invalid request target." })
    const headers = new Headers()
    for (const [key, value] of Object.entries(request.headers)) {
      if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) continue
      headers.set(key, Array.isArray(value) ? value.join(", ") : value)
    }
    for (const [key, value] of Object.entries(proxy.auth.headers)) headers.set(key, value)
    let body: Buffer | undefined
    try {
      body = method === "GET" || method === "HEAD" ? undefined : await readBody(request)
    } catch (error) {
      return json(response, 502, { error: `Reading the request failed: ${scrub(String((error as Error)?.message ?? error), proxy.auth.secrets)}` })
    }
    if (!this.#approvals.consume(name))
      return json(response, 403, {
        error: `No valid approval to use "${name}": call proxy_open again so the user can approve it.`,
      })
    proxy.requests++
    let upstream: Response
    try {
      upstream = await fetch(url, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(120_000) })
    } catch (error) {
      // The target was unreachable: give the approval its request back.
      this.#approvals.refund(name)
      proxy.requests--
      return json(response, 502, { error: `Request to ${proxy.target.origin} failed: ${scrub(String((error as Error)?.message ?? error), proxy.auth.secrets)}` })
    }
    try {
      const out: Record<string, string> = { "x-credential-use": name }
      upstream.headers.forEach((value, key) => {
        if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(key)) out[key] = scrub(value, proxy.auth.secrets)
      })
      const declared = Number(upstream.headers.get("content-length") ?? "")
      if (Number.isFinite(declared) && declared > MAX_RESPONSE) {
        await upstream.body?.cancel().catch(() => undefined)
        return tooLarge(response, proxy.target.origin)
      }
      const bytes = await readResponse(upstream, MAX_RESPONSE)
      if (!bytes) return tooLarge(response, proxy.target.origin)
      const payload = shouldScrub(upstream.headers.get("content-type"), bytes) ? Buffer.from(scrub(bytes.toString("utf8"), proxy.auth.secrets)) : bytes
      response.writeHead(upstream.status, out)
      response.end(method === "HEAD" ? undefined : payload)
    } catch (error) {
      json(response, 502, { error: `Reading the response from ${proxy.target.origin} failed: ${scrub(String((error as Error)?.message ?? error), proxy.auth.secrets)}` })
    }
  }
}

function tooLarge(response: ServerResponse, origin: string): void {
  json(response, 502, {
    error: `The response from ${origin} is larger than 50 MB. This proxy buffers whole responses and does not support streaming or server-sent events.`,
  })
}

/** Whether a response body may contain the secret: everything but clearly binary content. */
function shouldScrub(contentType: string | null, bytes: Buffer): boolean {
  const type = (contentType ?? "").split(";")[0]!.trim().toLowerCase()
  if (/^(image|audio|video|font)\//.test(type)) return false
  if (["application/pdf", "application/zip", "application/gzip"].includes(type)) return false
  // Someone chose octet-stream: scrub it only when the bytes are really text.
  if (type === "application/octet-stream") return validUtf8(bytes)
  return true
}

function validUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    return true
  } catch {
    return false
  }
}

async function readResponse(upstream: Response, limit: number): Promise<Buffer | null> {
  if (!upstream.body) return Buffer.alloc(0)
  const reader = upstream.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/** Whether the path is the proxy base path or starts with it (constant-time compare). */
function hasPrefix(pathname: string, base: string): boolean {
  const given = Buffer.from(pathname.slice(0, base.length), "utf8")
  const wanted = Buffer.from(base, "utf8")
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return false
  return pathname.length === base.length || pathname[base.length] === "/"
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
  const variants = new Set<string>()
  for (const secret of secrets) {
    if (secret.length === 0) continue
    // The literal is always scrubbed, whatever its length; the 4-char floor is for encodings.
    variants.add(secret)
    for (const variant of formsOf(secret)) if (variant.length >= 4) variants.add(variant)
  }
  // Longest first: a longer variant must not be partly replaced by a shorter one.
  const ordered = [...variants].sort((a, b) => b.length - a.length)
  return ordered.reduce((out, variant) => out.split(variant).join("[REDACTED]"), text)
}

/**
 * The forms a secret can take in a response: the literal, standard base64, base64url with and
 * without padding, percent-encoding, the JSON-escaped form and hex in both cases.
 * Limitation: a secret embedded at an arbitrary offset inside a larger base64 blob is not caught.
 */
function formsOf(secret: string): string[] {
  const bytes = Buffer.from(secret, "utf8")
  const forms = new Set<string>([secret, bytes.toString("base64")])
  const url = bytes.toString("base64url")
  forms.add(url)
  if (url.length % 4 !== 0) forms.add(url + "=".repeat(4 - (url.length % 4)))
  try {
    forms.add(encodeURIComponent(secret))
  } catch {
    // A lone surrogate cannot be percent-encoded; the other forms still apply.
  }
  const json = JSON.stringify(secret).slice(1, -1)
  if (json !== secret) forms.add(json)
  forms.add(bytes.toString("hex"))
  forms.add(bytes.toString("hex").toUpperCase())
  return [...forms]
}

function info(proxy: Proxy): ProxyInfo {
  const path = proxy.target.pathname === "/" ? "" : proxy.target.pathname.replace(/\/$/, "")
  return {
    id: proxy.id,
    credential: proxy.record.name,
    url: `http://127.0.0.1:${proxy.port}/${proxy.prefix}${path}`,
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
