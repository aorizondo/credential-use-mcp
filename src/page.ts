/**
 * Pages for URL-mode elicitation: the user fills a form in a browser (secrets in a real password
 * field) and the answer goes straight to this process, never through the MCP client or the model.
 *
 * - A loopback HTTP listener (127.0.0.1, random port) serves `/p/<token>`; a token is random,
 *   single use and expires after thirty minutes.
 * - With CREDUSE_URL_ACCESS=opentunnel|both the same listener is also published on an
 *   OpenTunnel route (https://<route>.<device hostname>), for a session on another machine.
 *   The tunnel is opened on first use; if it is not available, only loopback is offered (or
 *   nothing, with `opentunnel` alone, and the caller falls back to a form).
 */

import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { UrlAccess } from "./config.js"
import { donePage, pageValues, renderPage, validate, type Field } from "./fields.js"

const TTL_MS = 30 * 60_000
const MAX_BODY = 64 * 1024

interface Page {
  readonly title: string
  readonly message: string
  readonly fields: readonly Field[]
  readonly expiresAt: number
  answer?: Record<string, unknown>
}

export class Pages {
  readonly #access: UrlAccess
  readonly #pages = new Map<string, Page>()
  #server: Server | null = null
  #port = 0
  #tunnel: { url: string; close: () => Promise<void> } | null = null
  #tunnelOpening: Promise<void> | null = null

  constructor(access: UrlAccess) {
    this.#access = access
  }

  /**
   * A page for these fields. Returns its URLs in order of preference (empty when none can be
   * offered, e.g. `opentunnel` alone and no tunnel).
   */
  async create(input: { title: string; message: string; fields: readonly Field[] }): Promise<{ token: string; urls: string[] }> {
    await this.#listen()
    this.#sweep()
    const token = randomBytes(24).toString("base64url")
    this.#pages.set(token, { ...input, expiresAt: Date.now() + TTL_MS })
    const urls: string[] = []
    if (this.#access !== "opentunnel") urls.push(`http://127.0.0.1:${this.#port}/p/${token}`)
    if (this.#access !== "loopback") {
      await this.#openTunnel()
      if (this.#tunnel) urls.push(`${this.#tunnel.url}/p/${token}`)
    }
    return { token, urls }
  }

  /** The answer of a page once submitted (removing the page), or undefined while it is not. */
  take(token: string): Record<string, unknown> | undefined {
    const page = this.#pages.get(token)
    if (!page?.answer) return undefined
    this.#pages.delete(token)
    return page.answer
  }

  /** Whether the page still exists and waits for its answer. */
  pending(token: string): boolean {
    const page = this.#pages.get(token)
    return page !== undefined && page.answer === undefined && page.expiresAt > Date.now()
  }

  async close(): Promise<void> {
    this.#pages.clear()
    await this.#tunnel?.close().catch(() => undefined)
    this.#tunnel = null
    this.#server?.close()
    this.#server = null
  }

  #listen(): Promise<void> {
    if (this.#server) return Promise.resolve()
    const server = createServer((request, response) => {
      void this.#handle(request).then(({ status, html }) => {
        response.writeHead(status, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-frame-options": "DENY",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
        })
        response.end(html)
      })
    })
    this.#server = server
    return new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        this.#port = (server.address() as { port: number }).port
        server.unref()
        resolve()
      })
    })
  }

  async #handle(request: IncomingMessage): Promise<{ status: number; html: string }> {
    const match = /^\/p\/([A-Za-z0-9_-]{20,})$/.exec(new URL(request.url ?? "/", "http://x").pathname)
    const token = match?.[1]
    const page = token ? this.#pages.get(token) : undefined
    if (!token || !page || page.expiresAt < Date.now()) return { status: 404, html: donePage("This link is no longer valid. Ask the agent again.") }
    if (page.answer) return { status: 410, html: donePage("Already submitted. You can close this page.") }
    const action = `/p/${token}`
    if (request.method !== "POST") return { status: 200, html: renderPage({ ...page, action }) }
    const values = pageValues(page.fields, await readBody(request))
    const problem = validate(page.fields, values)
    if (problem) return { status: 400, html: renderPage({ ...page, action, values, problem }) }
    page.answer = values
    return { status: 200, html: donePage("Saved. Go back to your agent and confirm there.") }
  }

  #sweep(): void {
    const now = Date.now()
    for (const [token, page] of this.#pages) if (page.expiresAt < now) this.#pages.delete(token)
  }

  /** Publishes the listener on an OpenTunnel route; leaves #tunnel null if that is not possible. */
  #openTunnel(): Promise<void> {
    if (this.#tunnel) return Promise.resolve()
    this.#tunnelOpening ??= (async () => {
      try {
        const { create } = await import("@opentunnel/client")
        const client = create()
        const route = `cu-${randomBytes(6).toString("hex")}`
        const connection = await withTimeout(client.tunnel.connect({ routes: { [route]: `127.0.0.1:${this.#port}` } }), 60_000)
        this.#tunnel = {
          url: `https://${route}.${connection.tunnel.hostname}`,
          close: async () => {
            await connection.close()
            await client.dispose?.()
          },
        }
      } catch (error) {
        process.stderr.write(`credential-use: OpenTunnel unavailable (${String((error as Error)?.message ?? error)})\n`)
      } finally {
        this.#tunnelOpening = null
      }
    })()
    return this.#tunnelOpening
  }
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) request.destroy(new Error("body too large"))
      else chunks.push(chunk)
    })
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    request.on("error", reject)
  })
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms)
    timer.unref()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
