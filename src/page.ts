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
 * - `createReveal` serves `cred_show` pages: loopback only, never published through a tunnel,
 *   five minutes, and the values only appear after a same-page POST (a link previewer's GET
 *   neither reveals nor consumes anything). Those pages also check the Host header.
 */

import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { UrlAccess } from "./config.js"
import { donePage, pageValues, renderPage, validate, type Field } from "./fields.js"

const TTL_MS = 30 * 60_000
const REVEAL_TTL_MS = 5 * 60_000
const MAX_BODY = 64 * 1024
export const TUNNEL_NOTE =
  "This page is published through OpenTunnel, a third-party tunnel service: what you type crosses it, encrypted by TLS."

export interface RevealItem {
  /** What the item is, e.g. `github (password)`. */
  readonly label: string
  readonly value: string
}

interface FormPage {
  readonly kind: "form"
  readonly title: string
  readonly message: string
  readonly fields: readonly Field[]
  readonly expiresAt: number
  answer?: Record<string, unknown>
}

interface RevealPage {
  readonly kind: "reveal"
  readonly title: string
  readonly message: string
  readonly items: readonly RevealItem[]
  readonly expiresAt: number
  status: "pending" | "revealed" | "done"
  answer?: Record<string, unknown>
}

type Page = FormPage | RevealPage

export class Pages {
  readonly #access: UrlAccess
  readonly #pages = new Map<string, Page>()
  /** Reveal pages the user showed but never settled, kept after they are swept (see #sweep). */
  readonly #shown = new Set<string>()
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
    const urls: string[] = []
    if (this.#access !== "opentunnel") urls.push(`http://127.0.0.1:${this.#port}/p/${token}`)
    let tunneled = false
    if (this.#access !== "loopback") {
      await this.#openTunnel()
      if (this.#tunnel) {
        urls.push(`${this.#tunnel.url}/p/${token}`)
        tunneled = true
      }
    }
    const message = tunneled ? `${input.message}\n\n${TUNNEL_NOTE}` : input.message
    this.#pages.set(token, { kind: "form", title: input.title, message, fields: input.fields, expiresAt: Date.now() + TTL_MS })
    return { token, urls }
  }

  /**
   * A page that reveals items after a "Show" button: loopback only (never through the tunnel),
   * five minutes, one use. The values are not in the first response.
   */
  async createReveal(input: { title: string; message: string; items: readonly RevealItem[] }): Promise<{ token: string; url: string; expiresAt: number }> {
    await this.#listen()
    this.#sweep()
    const token = randomBytes(24).toString("base64url")
    const expiresAt = Date.now() + REVEAL_TTL_MS
    this.#pages.set(token, { kind: "reveal", title: input.title, message: input.message, items: input.items, expiresAt, status: "pending" })
    return { token, url: `http://127.0.0.1:${this.#port}/p/${token}`, expiresAt }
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

  /** Whether a reveal page already showed its values (the user pressed Show) but was not settled. */
  revealed(token: string): boolean {
    if (this.#shown.has(token)) return true
    const page = this.#pages.get(token)
    return page?.kind === "reveal" && page.status === "revealed"
  }

  async close(): Promise<void> {
    this.#pages.clear()
    this.#shown.clear()
    await this.#tunnel?.close().catch(() => undefined)
    this.#tunnel = null
    this.#server?.close()
    this.#server = null
  }

  #listen(): Promise<void> {
    if (this.#server) return Promise.resolve()
    const server = createServer((request, response) => {
      void this.#handle(request).then(({ status, html, nonce }) => {
        response.writeHead(status, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-frame-options": "DENY",
          "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; ${nonce ? `script-src 'nonce-${nonce}'; ` : ""}form-action 'self'; frame-ancestors 'none'`,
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

  async #handle(request: IncomingMessage): Promise<{ status: number; html: string; nonce?: string }> {
    const match = /^\/p\/([A-Za-z0-9_-]{20,})$/.exec(new URL(request.url ?? "/", "http://x").pathname)
    const token = match?.[1]
    const page = token ? this.#pages.get(token) : undefined
    if (!token || !page || page.expiresAt < Date.now()) return { status: 404, html: donePage("This link is no longer valid. Ask the agent again.") }
    if (page.kind === "reveal") return this.#handleReveal(request, page, token)
    if (page.answer) return { status: 410, html: donePage("Already submitted. You can close this page.") }
    const action = `/p/${token}`
    if (request.method !== "POST") return { status: 200, html: renderPage({ ...page, action }) }
    const values = pageValues(page.fields, await readBody(request))
    const problem = validate(page.fields, values)
    if (problem) return { status: 400, html: renderPage({ ...page, action, values, problem }) }
    page.answer = values
    return { status: 200, html: donePage("Saved. Go back to your agent and confirm there.") }
  }

  /** `cred_show` pages: link previewers only ever reach the inert GET. */
  async #handleReveal(request: IncomingMessage, page: RevealPage, token: string): Promise<{ status: number; html: string; nonce?: string }> {
    const forwarded = request.headers.forwarded !== undefined || request.headers["x-forwarded-host"] !== undefined || request.headers["x-forwarded-for"] !== undefined
    if (forwarded) return { status: 403, html: donePage("This page is only served on this computer.") }
    const host = request.headers.host ?? ""
    if (host !== `127.0.0.1:${this.#port}` && host !== `localhost:${this.#port}`)
      return { status: 403, html: donePage("This page is only served on this computer.") }
    if (page.status === "done") return { status: 410, html: donePage("This link was already used. Ask the agent again.") }
    const action = `/p/${token}`
    if (request.method !== "POST") {
      if (page.status !== "pending") return { status: 410, html: donePage("This link was already used. Ask the agent again.") }
      return { status: 200, html: revealPendingPage(page, action) }
    }
    const form = new URLSearchParams(await readBody(request))
    if (form.get("action") === "done") {
      if (page.status !== "revealed") return { status: 410, html: donePage("This link was already used. Ask the agent again.") }
      page.status = "done"
      page.answer = { done: true }
      return { status: 200, html: donePage("Done. Go back to your agent and confirm there.") }
    }
    if (page.status !== "pending") return { status: 410, html: donePage("This link was already used. Ask the agent again.") }
    page.status = "revealed"
    const nonce = randomBytes(16).toString("base64url")
    return { status: 200, html: revealValuesPage(page, action, nonce), nonce }
  }

  #sweep(): void {
    const now = Date.now()
    for (const [token, page] of this.#pages) {
      if (page.expiresAt >= now) continue
      // A reveal the user already showed must still read as shown after its page is swept.
      if (page.kind === "reveal" && page.status === "revealed") this.#shown.add(token)
      this.#pages.delete(token)
    }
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

const PAGE_STYLE = `body{font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem;color:#1d1d1f;background:#fafafa}
h1{font-size:1.25rem}h2{font-size:1rem;margin:1.4rem 0 .3rem}small{display:block;color:#666}
ul{padding-left:1.2rem}input{width:100%;box-sizing:border-box;padding:.5rem;font:inherit;border:1px solid #bbb;border-radius:6px;background:#fff}
button{margin-top:.5rem;padding:.45rem .9rem;font:inherit;border:0;border-radius:6px;background:#1f6feb;color:#fff;cursor:pointer}
button.secondary{background:#555}.row{margin:1rem 0}`

/** The GET of a `cred_show` page: what will be shown, no values. */
function revealPendingPage(page: RevealPage, action: string): string {
  const items = page.items.map((item) => `<li>${escape(item.label)}</li>`).join("")
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escape(page.title)}</title>
<style>${PAGE_STYLE}</style></head><body>
<h1>${escape(page.title)}</h1><p>${escape(page.message)}</p>
<p>This page is served only from this computer (127.0.0.1); it is not published through any tunnel.</p>
<ul>${items}</ul>
<form method="post" action="${escape(action)}" autocomplete="off">
<input type="hidden" name="action" value="show">
<button type="submit">Show</button>
</form></body></html>`
}

/** After the "Show" POST: the values, each in a readonly input with a Copy button. */
function revealValuesPage(page: RevealPage, action: string, nonce: string): string {
  const rows = page.items
    .map(
      (item, index) => `<div class="row"><h2>${escape(item.label)}</h2>
<input id="v${index}" type="text" readonly value="${escape(item.value)}">
<button type="button" class="copy" data-for="v${index}">Copy</button></div>`,
    )
    .join("\n")
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escape(page.title)}</title>
<style>${PAGE_STYLE}</style></head><body>
<h1>${escape(page.title)}</h1><p>Copy what you need; the agent does not receive these values.</p>
${rows}
<form method="post" action="${escape(action)}" autocomplete="off">
<input type="hidden" name="action" value="done">
<button type="submit" class="secondary">Done</button>
</form>
<script nonce="${escape(nonce)}">
for (const button of document.querySelectorAll("button.copy")) {
  button.addEventListener("click", async () => {
    const input = document.getElementById(button.dataset.for);
    try { await navigator.clipboard.writeText(input.value); button.textContent = "Copied"; }
    catch { input.select(); }
  });
}
</script></body></html>`
}

function escape(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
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
