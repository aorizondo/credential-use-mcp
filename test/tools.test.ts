/**
 * End to end over stdio: the built server (`node dist/src/index.js`, run `npm run build` first) and the official MCP client, in
 * both protocol eras. Forms are answered by the client's elicitation handler; pages by fetching
 * them like a browser would. The proxy talks to a local fake API that echoes what it received.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { connect as netConnect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { z } from "zod"
import { openKdbxStore } from "../src/kdbx.js"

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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (ok: () => boolean, ms = 5000) => {
  for (let waited = 0; waited < ms && !ok(); waited += 50) await sleep(50)
  return ok()
}

const ROOT = new URL("..", import.meta.url).pathname
const work = mkdtempSync(join(tmpdir(), "creduse-test-"))
const KDBX = join(work, "creds.kdbx")
const PASSWORD = "test-master-pass"
const SECRET = "tok-very-secret-123456"

type Answer = { action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean | string[]> } | "page" | "reveal"
type Asked = { mode?: string; message: string; url?: string; requestedSchema?: { properties: Record<string, any>; required?: string[] } }

/** A client that answers forms from `answers`; "page" fills the URL form, "reveal" walks a cred_show page. */
async function connect(options: { era: "modern" | "legacy"; elicitation?: Record<string, object>; env?: Record<string, string> }) {
  const answers: Answer[] = []
  const pageValues: Array<Record<string, string>> = []
  const pagesSeen: string[] = []
  const pageGets: string[] = []
  const pageShows: Array<{ status: number; html: string }> = []
  const pageSecondStatus: number[] = []
  const forwardedStatus: number[] = []
  const asked: Asked[] = []
  const notes: Array<{ method: string; params: any }> = []
  const client = new Client(
    { name: "test", version: "1" },
    {
      capabilities: { ...(options.elicitation ? { elicitation: options.elicitation } : {}), extensions: { "io.modelcontextprotocol/events": {} } },
      ...(options.era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : { versionNegotiation: { mode: "legacy" } }),
    } as never,
  )
  client.fallbackNotificationHandler = async (note) => void notes.push(note as never)
  if (options.elicitation) client.setRequestHandler("elicitation/create", async (request: any) => {
    const params = request.params as Asked
    asked.push(params)
    const answer = answers.shift() ?? { action: "cancel" }
    if (answer === "reveal") {
      const url = params.url!
      // Forwarded headers are refused on GET and POST alike, and refusing them spends nothing.
      const forwardedHeaders: Array<Record<string, string>> = [{ Forwarded: "for=10.0.0.1" }, { "X-Forwarded-Host": "evil.example" }, { "X-Forwarded-For": "10.0.0.1" }]
      for (const headers of forwardedHeaders) {
        forwardedStatus.push((await fetch(url, { headers })).status)
        forwardedStatus.push((await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: "action=show" })).status)
      }
      pageGets.push(await (await fetch(url)).text())
      const post = (body: Record<string, string>) =>
        fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() })
      const show = await post({ action: "show" })
      pageShows.push({ status: show.status, html: await show.text() })
      pageSecondStatus.push((await post({ action: "show" })).status)
      await post({ action: "done" })
      return { action: "accept" } as never
    }
    if (answer !== "page") return answer as never
    pagesSeen.push(await (await fetch(params.url!)).text())
    const body = new URLSearchParams(pageValues.shift() ?? {}).toString()
    await fetch(params.url!, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body })
    return { action: "accept" } as never
  })
  const transport = new StdioClientTransport({
    // The built server under Node, as npx runs it (and Bun 1.3 sometimes hangs loading zod at startup).
    command: "node",
    args: [join(ROOT, "dist/src/index.js")],
    env: { ...(process.env as Record<string, string>), CREDUSE_KDBX_PATH: KDBX, CREDUSE_KDBX_PASSWORD: PASSWORD, ...options.env },
    stderr: process.env.CU_DEBUG ? "inherit" : "ignore",
  })
  await client.connect(transport)
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: any }
  return { client, answers, pageValues, pagesSeen, pageGets, pageShows, pageSecondStatus, forwardedStatus, asked, notes, call }
}

const read = () => openKdbxStore({ path: KDBX, password: PASSWORD })

/** The forms a secret can take in an API response (what the proxy must scrub). */
const formsOf = (secret: string): string[] => {
  const bytes = Buffer.from(secret, "utf8")
  const url = bytes.toString("base64url")
  const forms = [
    secret,
    bytes.toString("base64"),
    url,
    url.length % 4 === 0 ? url : url + "=".repeat(4 - (url.length % 4)),
    encodeURIComponent(secret),
    JSON.stringify(secret).slice(1, -1),
    bytes.toString("hex"),
    bytes.toString("hex").toUpperCase(),
  ]
  return [...new Set(forms)].filter((form) => form.length >= 4)
}

/** A raw HTTP/1.1 request: full control over the target line and the Host header. */
function rawRequest(port: number, target: string, options: { method?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port }, () => {
      const headers: Record<string, string> = { Host: `127.0.0.1:${port}`, Connection: "close", ...options.headers }
      const lines = [`${options.method ?? "GET"} ${target} HTTP/1.1`, ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`)]
      socket.write(lines.join("\r\n") + "\r\n\r\n")
    })
    const chunks: Buffer[] = []
    socket.on("data", (chunk: Buffer) => chunks.push(chunk))
    socket.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8")
      const status = Number(/^HTTP\/1\.\d (\d{3})/.exec(text)?.[1] ?? 0)
      const at = text.indexOf("\r\n\r\n")
      resolve({ status, body: at >= 0 ? text.slice(at + 4) : "" })
    })
    socket.on("error", reject)
    socket.setTimeout(5000, () => socket.destroy(new Error("raw request timed out")))
  })
}

// Fake API: echoes method, path and the auth headers it got, and leaks the token in the body and headers.
const apiSeen: Array<{ method: string; path: string }> = []
const api = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) => {
    const path = new URL(request.url).pathname
    apiSeen.push({ method: request.method, path })
    if (path === "/no-type") {
      // No content type at all (a stream body gets none).
      const bytes = new TextEncoder().encode(`token was ${SECRET}`)
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close() } }))
    }
    if (path === "/jwt") return new Response(`jwt has ${SECRET}`, { headers: { "content-type": "application/jwt" } })
    if (path === "/octet-bin")
      return new Response(new Uint8Array([0xff, 0x00, 0xfe, 0x01]), { headers: { "content-type": "application/octet-stream" } })
    if (path === "/octet-text") return new Response(`token was ${SECRET}`, { headers: { "content-type": "application/octet-stream" } })
    if (path === "/huge-declared") return new Response("a".repeat(51 * 1024 * 1024), { headers: { "content-type": "text/plain" } })
    if (path === "/huge-stream") {
      // 52 MB with no Content-Length: the proxy must stop reading past 50 MB.
      const chunk = new Uint8Array(1024 * 1024).fill(0x61)
      let sent = 0
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (sent < 52) controller.enqueue(chunk)
            else controller.close()
            sent++
          },
        }),
      )
    }
    return Response.json(
      {
        method: request.method,
        path,
        bearerOk: request.headers.get("authorization") === `Bearer ${SECRET}`,
        authorization: request.headers.get("authorization") === null ? null : "set",
        apiKeyOk: request.headers.get("x-api-key") === SECRET,
        cookie: request.headers.get("cookie"),
        override: request.headers.get("x-http-method-override"),
        leak: `token was ${SECRET}`,
        tiny: "abc between",
        forms: formsOf(SECRET),
      },
      {
        headers: {
          location: `${API}/next?token=${SECRET}`,
          "set-cookie": `session=${SECRET}; Path=/`,
        },
      },
    )
  },
})
const API: string = `http://127.0.0.1:${api.port}`

// A second server the traversal payloads must never reach.
let evilHits = 0
const evil = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => {
    evilHits++
    return new Response("should not be here")
  },
})

try {
  console.log("modern era (2026-07-28), form mode")
  const modern = await connect({ era: "modern", elicitation: { form: {}, url: {} } })
  const info = modern.client.getServerVersion()
  check("server name and instructions", info?.name === "credential-use" && /proxy_open/.test(modern.client.getInstructions() ?? ""), info)
  const tools = (await modern.client.listTools()).tools.map((tool) => tool.name).sort()
  check("nine tools", tools.join() === "cred_add,cred_edit,cred_list,cred_remove,cred_reveal,cred_show,proxy_close,proxy_list,proxy_open", tools)
  const skills = await new SkillsClient(modern.client).list()
  check("serves the credential-use skill", JSON.stringify(skills).includes("credential-use"), skills)
  check("cred_list on a new file", (await modern.call("cred_list")).content[0]?.text === "No credentials stored.")

  // Events: subscribe before changing anything.
  const controller = new AbortController()
  void modern.client
    .request({ method: "events/stream", params: { name: "credentials.changed", arguments: {} } } as never, z.any() as never, { signal: controller.signal, timeout: 1e9 } as never)
    .catch(() => undefined)
  check("events/stream active", await until(() => modern.notes.some((n) => n.method === "notifications/events/active")))

  modern.answers.push(
    { action: "accept", content: { name: "github", kind: "http-bearer", secret: "short", url: API } },
    { action: "accept", content: { name: "github", kind: "http-bearer", secret: SECRET, url: API, username: "" } },
  )
  const added = await modern.call("cred_add")
  check("cred_add stores after asking again", !added.isError && added.structuredContent?.action === "added", added)
  check("…second form says why and keeps the URL", /at least 6/.test(modern.asked[1]?.message ?? "") && modern.asked[1]?.requestedSchema?.properties.url?.default === API, modern.asked[1])
  check("…and never returns the secret", !JSON.stringify(added).includes(SECRET))
  check("the KDBX has it", (await read()).get("github")?.password === SECRET)
  check(
    "event credentials.changed (added, tool)",
    await until(() => modern.notes.some((n) => n.method === "notifications/events/event" && n.params.data.action === "added" && n.params.data.name === "github")),
  )

  // Proxy: approval, auth injected, own auth dropped, secret scrubbed, uses counted.
  modern.answers.push({ action: "accept", content: { decision: "uses", uses: 2, minutes: 5 } })
  const opened = await modern.call("proxy_open", { credential: "github" })
  const proxyUrl = opened.structuredContent?.proxy?.url as string
  check("proxy_open asks for approval and opens", !opened.isError && /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{30,}$/.test(proxyUrl), opened)
  const echo = (await (await fetch(`${proxyUrl}/repos?x=1`, { headers: { authorization: "Bearer mine", cookie: "a=b" } })).json()) as any
  check("the API gets the credential's bearer, not the agent's", echo.bearerOk === true && echo.path === "/repos", echo)
  check("…cookie dropped, secret scrubbed from the response", echo.cookie === null && echo.leak === "token was [REDACTED]", echo)
  const again = await modern.call("proxy_open", { credential: "github" })
  check("while approved, proxy_open does not ask again", modern.asked.length === 3 && again.structuredContent?.proxy?.url === proxyUrl, modern.asked.length)
  await fetch(`${proxyUrl}/second`)
  const third = await fetch(`${proxyUrl}/third`)
  check("after the approved requests, 403", third.status === 403, third.status)
  const listed = await modern.call("proxy_list")
  check("proxy_list shows it", listed.structuredContent?.proxies?.[0]?.credential === "github", listed)
  modern.answers.push({ action: "accept", content: { decision: "deny" } })
  const denied = await modern.call("proxy_open", { credential: "github" })
  check("denied approval", denied.structuredContent?.denied === true, denied)
  check("proxy_close", (await modern.call("proxy_close", { credential: "github" })).structuredContent?.closed === true)

  // Proxy hardening: path prefix, Host, browser headers, traversal, methods, encoded masking.
  modern.answers.push({ action: "accept", content: { decision: "uses", uses: 3, writes: false } })
  const secured = await modern.call("proxy_open", { credential: "github" })
  const plainForm = modern.asked.at(-1)
  const securedUrl = secured.structuredContent?.proxy?.url as string
  const securedBase = new URL(securedUrl)
  const securedPort = Number(securedBase.port)
  const securedPrefix = securedBase.pathname
  check("proxy base URL carries a random path prefix", /^\/[A-Za-z0-9_-]{30,}$/.test(securedPrefix), securedUrl)
  check("the write checkbox is off unless the agent asks", plainForm?.requestedSchema?.properties.writes?.default === false, plainForm?.requestedSchema?.properties)
  const wrongPrefix = await rawRequest(securedPort, `${securedPrefix}-x/x`)
  check("wrong prefix → 404", wrongPrefix.status === 404, wrongPrefix)
  const badHost = await rawRequest(securedPort, `${securedPrefix}/h`, { headers: { Host: `evil.com:${securedPort}` } })
  check("bad Host → 403", badHost.status === 403, badHost)
  const withOrigin = await rawRequest(securedPort, `${securedPrefix}/o`, { headers: { Origin: "https://evil.example" } })
  check("an Origin header → 403", withOrigin.status === 403, withOrigin)
  const crossSite = await rawRequest(securedPort, `${securedPrefix}/s`, { headers: { "Sec-Fetch-Site": "cross-site" } })
  check("a cross-site fetch → 403", crossSite.status === 403, crossSite)
  const approved = []
  for (const path of ["/one", "/two", "/three", "/four"]) approved.push((await rawRequest(securedPort, `${securedPrefix}${path}`)).status)
  check("a refused request does not spend the approval", approved.join() === "200,200,200,403", approved)
  await modern.call("proxy_close", { credential: "github" })

  // Request targets can never pick the upstream host.
  modern.answers.push({ action: "accept", content: { decision: "time", minutes: 5, writes: false } })
  const targetUrl = (await modern.call("proxy_open", { credential: "github" })).structuredContent?.proxy?.url as string
  const targetBase = new URL(targetUrl)
  const targetPort = Number(targetBase.port)
  const targetPrefix = targetBase.pathname
  const payloads = ["/x/..//evil.com/robar", "/a/..\\evil.com/b", "//evil.com/x", "/%2F%2Fevil.com", "/..%2F..%2Fevil.com"]
  const noPrefix: boolean[] = []
  for (const payload of payloads)
    noPrefix.push((await rawRequest(targetPort, payload)).status === (payload.startsWith("//") ? 400 : 404))
  check("targets without the prefix are refused", noPrefix.every(Boolean), payloads.map((payload, index) => `${payload}: ${noPrefix[index]}`))
  const withPrefix = []
  for (const payload of payloads) withPrefix.push((await rawRequest(targetPort, `${targetPrefix}${payload}`)).status)
  check("traversal targets stay on the credential's origin", withPrefix.every((status) => status === 200), withPrefix)
  const absolute = await rawRequest(targetPort, "http://evil.example/steal")
  check("an absolute-form request line → 400", absolute.status === 400, absolute)
  const localEvil: Array<[string, number]> = [
    [`${targetPrefix}/a/..\\127.0.0.1:${evil.port}/b`, 200],
    [`${targetPrefix}//127.0.0.1:${evil.port}/c`, 200],
    [`${targetPrefix}/%2F%2F127.0.0.1:${evil.port}/d`, 200],
    [`${targetPrefix}/..//127.0.0.1:${evil.port}/e`, 404],
  ]
  const localEvilStatuses = []
  for (const [payload] of localEvil) localEvilStatuses.push((await rawRequest(targetPort, payload)).status)
  check(
    "targets aimed at another local server never reach it",
    localEvilStatuses.every((status, index) => status === localEvil[index]![1]) && evilHits === 0,
    { localEvilStatuses, evilHits },
  )
  check("nothing reached the other server", evilHits === 0 && apiSeen.length > 0, { evilHits, apiSeen })
  const leakText = await (await fetch(`${targetUrl}/leak`)).text()
  const leakedForms = formsOf(SECRET).filter((form) => leakText.includes(form))
  check("every encoded form of the secret is scrubbed", leakedForms.length === 0 && /\[REDACTED\]/.test(leakText), leakedForms)
  const headerRes = await fetch(`${targetUrl}/headers`)
  const locationHeader = headerRes.headers.get("location") ?? ""
  const cookieHeader = headerRes.headers.get("set-cookie") ?? ""
  check(
    "response headers are scrubbed",
    locationHeader.includes("[REDACTED]") && cookieHeader.includes("[REDACTED]") && !locationHeader.includes(SECRET) && !cookieHeader.includes(SECRET),
    { locationHeader, cookieHeader },
  )
  const noTypeText = await (await fetch(`${targetUrl}/no-type`)).text()
  check("a response without content type is scrubbed", noTypeText.includes("[REDACTED]") && !noTypeText.includes(SECRET), noTypeText)
  const jwtText = await (await fetch(`${targetUrl}/jwt`)).text()
  check("application/jwt is scrubbed", jwtText.includes("[REDACTED]") && !jwtText.includes(SECRET), jwtText)
  const binaryBody = Buffer.from(await (await fetch(`${targetUrl}/octet-bin`)).arrayBuffer())
  check("an invalid UTF-8 octet-stream is left alone", binaryBody.equals(Buffer.from([0xff, 0x00, 0xfe, 0x01])), [...binaryBody])
  const octetText = await (await fetch(`${targetUrl}/octet-text`)).text()
  check("a valid UTF-8 octet-stream is scrubbed", octetText.includes("[REDACTED]") && !octetText.includes(SECRET), octetText)
  const huge = await fetch(`${targetUrl}/huge-declared`)
  const hugeStream = await fetch(`${targetUrl}/huge-stream`)
  const hugeMessages = [(await huge.json()) as { error?: string }, (await hugeStream.json()) as { error?: string }]
  check(
    "a response over 50 MB gets a 502 with a clear message (declared and streamed)",
    huge.status === 502 && hugeStream.status === 502 && hugeMessages.every((body) => /larger than 50 MB/.test(body.error ?? "")),
    [huge.status, hugeStream.status, hugeMessages],
  )
  await modern.call("proxy_close", { credential: "github" })

  // A short literal secret is scrubbed too (the 4-char floor is only for encoded forms).
  const tinyFile = await read()
  tinyFile.set({ name: "tiny", username: "", password: "abc", url: API, notes: "", fields: {}, protectedFields: [], kind: "http-bearer" })
  await tinyFile.save()
  modern.answers.push({ action: "accept", content: { decision: "once" } })
  const tinyUrl = (await modern.call("proxy_open", { credential: "tiny" })).structuredContent?.proxy?.url as string
  const tinyText = await (await fetch(`${tinyUrl}/tiny`)).text()
  check("a 3-character secret is scrubbed literally", tinyText.includes('"tiny":"[REDACTED] between"'), tinyText)
  await modern.call("proxy_close", { credential: "tiny" })

  // An unreachable target gives the approval its request back.
  const deadFile = await read()
  deadFile.set({ name: "dead", username: "", password: "dead-secret-1", url: "http://127.0.0.1:1", notes: "", fields: {}, protectedFields: [], kind: "http-bearer" })
  await deadFile.save()
  modern.answers.push({ action: "accept", content: { decision: "uses", uses: 1, writes: false } })
  const deadUrl = (await modern.call("proxy_open", { credential: "dead" })).structuredContent?.proxy?.url as string
  const deadFirst = await fetch(`${deadUrl}/x`)
  const deadSecond = await fetch(`${deadUrl}/y`)
  check("a network error does not spend a use", deadFirst.status === 502 && deadSecond.status === 502, [deadFirst.status, deadSecond.status])
  await modern.call("proxy_close", { credential: "dead" })

  // Approval by method: read-only unless the user ticks writes.
  modern.answers.push({ action: "accept", content: { decision: "uses", uses: 3, writes: false } })
  const readOnlyUrl = (await modern.call("proxy_open", { credential: "github" })).structuredContent?.proxy?.url as string
  const readOnlyBase = new URL(readOnlyUrl)
  const readOnlyPort = Number(readOnlyBase.port)
  const readOnlyPrefix = readOnlyBase.pathname
  const readGet = await rawRequest(readOnlyPort, `${readOnlyPrefix}/r1`)
  const override = await fetch(`${readOnlyUrl}/override`, { headers: { "X-HTTP-Method-Override": "DELETE", "X-HTTP-Method": "DELETE", "X-Method-Override": "DELETE" } })
  const overrideBody = (await override.json()) as any
  const lowerGet = await rawRequest(readOnlyPort, `${readOnlyPrefix}/lower`, { method: "get" })
  const readDelete = await fetch(`${readOnlyUrl}/del`, { method: "DELETE" })
  const readDeleteError = ((await readDelete.json()) as { error?: string }).error ?? ""
  const readGet2 = await rawRequest(readOnlyPort, `${readOnlyPrefix}/r2`)
  const readGet3 = await rawRequest(readOnlyPort, `${readOnlyPrefix}/r3`)
  check("read-only grant: GET ok, DELETE 403", readGet.status === 200 && readDelete.status === 403 && /writes: true/.test(readDeleteError), [readGet.status, readDelete.status, readDeleteError])
  check("…and the refused DELETE did not spend a use", readGet2.status === 200 && readGet3.status === 403, [readGet2.status, readGet3.status])
  check("a method-override header never reaches the API", override.status === 200 && overrideBody.method === "GET" && overrideBody.override === null, overrideBody)
  // Node's HTTP parser rejects a lower-case method line (400) before the proxy sees it: never forwarded, no use spent.
  check("a lower-case method is refused by the parser and never forwarded", lowerGet.status === 400 && !apiSeen.some((seen) => seen.path === "/lower"), lowerGet)
  await modern.call("proxy_close", { credential: "github" })

  modern.answers.push({ action: "accept", content: { decision: "uses", uses: 2, writes: true } })
  const writableUrl = (await modern.call("proxy_open", { credential: "github" })).structuredContent?.proxy?.url as string
  const writableBase = new URL(writableUrl)
  const trace = await rawRequest(Number(writableBase.port), `${writableBase.pathname}/trace`, { method: "TRACE" })
  check("TRACE is refused even with writes", trace.status === 403 && /TRACE was not sent/.test(trace.body), trace)
  const writableDelete = await fetch(`${writableUrl}/gone`, { method: "DELETE" })
  const writableBody = (await writableDelete.json()) as any
  check("grant with writes: DELETE is forwarded", writableDelete.status === 200 && writableBody.method === "DELETE", writableBody)
  await modern.call("proxy_close", { credential: "github" })

  modern.answers.push({ action: "accept", content: { decision: "uses", uses: 1, writes: false } })
  await modern.call("proxy_open", { credential: "github", writes: true })
  check("proxy_open writes:true prefills the write checkbox", modern.asked.at(-1)?.requestedSchema?.properties.writes?.default === true, modern.asked.at(-1)?.requestedSchema?.properties)
  await modern.call("proxy_close", { credential: "github" })

  // Edit: empty secret keeps it; the change is an event.
  modern.answers.push({ action: "accept", content: { name: "github", kind: "api-key", secret: "", url: API, header: "x-api-key" } })
  const edited = await modern.call("cred_edit", { name: "github" })
  check("cred_edit keeps the secret, changes the kind", !edited.isError && (await read()).get("github")?.password === SECRET && (await read()).get("github")?.kind === "api-key", edited)
  check("…edit form prefilled, without the secret", modern.asked.at(-1)?.requestedSchema?.properties.url?.default === API && !JSON.stringify(modern.asked.at(-1)).includes(SECRET))
  modern.answers.push({ action: "accept", content: { decision: "once" } })
  const apiKeyProxy = (await modern.call("proxy_open", { credential: "github" })).structuredContent?.proxy?.url
  const keyEcho = (await (await fetch(`${apiKeyProxy}/k`)).json()) as any
  check("api-key kind sends the header", keyEcho.apiKeyOk === true && keyEcho.authorization === null, keyEcho)

  // A change made in the file (KeePassXC) is an event too.
  const file = await read()
  file.set({ name: "external", username: "", password: "external-secret-1", url: "", notes: "", fields: {}, protectedFields: [], kind: "generic" })
  await file.save()
  check(
    "editing the file emits credentials.changed (source file)",
    await until(() => modern.notes.some((n) => n.method === "notifications/events/event" && n.params.data.name === "external" && n.params.data.source === "file"), 8000),
  )

  // Remove: needs confirmation.
  modern.answers.push({ action: "accept", content: { confirm: false } })
  check("cred_remove without confirming keeps it", (await modern.call("cred_remove", { name: "external" })).structuredContent?.kept === "external")
  modern.answers.push({ action: "accept", content: { confirm: true } })
  await modern.call("cred_remove", { name: "external" })
  check("cred_remove confirmed deletes it", (await read()).get("external") === undefined)
  modern.answers.push({ action: "cancel" })
  check("cancelling is not an error", (await modern.call("cred_add", { name: "x" })).structuredContent?.cancelled === true)

  // The agent proposes everything, secret included; the user checks and submits.
  const PROPOSED = "agent-made-pass-42"
  modern.answers.push({ action: "accept", content: { name: "gen", kind: "generic", secret: PROPOSED, url: API, notes: "made by the agent" } })
  const proposedAdd = await modern.call("cred_add", { name: "gen", kind: "generic", secret: PROPOSED, url: API, notes: "made by the agent" })
  const proposedForm = modern.asked.at(-1)
  check("proposed secret comes prefilled in the form", proposedForm?.requestedSchema?.properties.secret?.default === PROPOSED, proposedForm)
  check("…with the other proposals and a message saying so", proposedForm?.requestedSchema?.properties.notes?.default === "made by the agent" && /agent filled in/.test(proposedForm?.message ?? ""), proposedForm?.message)
  check("…stored, and the answer says it is the proposed one", (await read()).get("gen")?.password === PROPOSED && /the one you proposed/.test(proposedAdd.content[0]?.text ?? ""), proposedAdd)
  const TYPED = "user-typed-pass-99"
  modern.answers.push({ action: "accept", content: { name: "gen2", kind: "generic", secret: TYPED } })
  const replaced = await modern.call("cred_add", { name: "gen2", secret: "agent-made-pass-43" })
  check("the user can replace the proposed secret", (await read()).get("gen2")?.password === TYPED && /replaced the secret you proposed/.test(replaced.content[0]?.text ?? ""), replaced)
  check("…and the agent does not get the typed one", !JSON.stringify(replaced).includes(TYPED))
  modern.answers.push({ action: "accept", content: { name: "gen", kind: "generic", secret: "agent-new-pass-77", url: `${API}/v2`, notes: "made by the agent" } })
  const proposedEdit = await modern.call("cred_edit", { name: "gen", url: `${API}/v2`, secret: "agent-new-pass-77" })
  const editForm = modern.asked.at(-1)
  check("cred_edit: the form lists the proposed changes", /proposes changing: url, secret/.test(editForm?.message ?? ""), editForm?.message)
  check("…prefilled with them", editForm?.requestedSchema?.properties.url?.default === `${API}/v2` && editForm?.requestedSchema?.properties.secret?.default === "agent-new-pass-77", editForm)
  check("…and saved", !proposedEdit.isError && (await read()).get("gen")?.password === "agent-new-pass-77" && (await read()).get("gen")?.url === `${API}/v2`, proposedEdit)

  // Reveal: one approval per read, with the agent's reason.
  modern.answers.push({ action: "accept", content: { confirm: false } })
  const notRevealed = await modern.call("cred_reveal", { name: "gen", reason: "the CLI needs it" })
  check("cred_reveal shows the reason and can be refused", /the CLI needs it/.test(modern.asked.at(-1)?.message ?? "") && notRevealed.structuredContent?.denied === true && !JSON.stringify(notRevealed).includes("agent-new-pass-77"), notRevealed)
  modern.answers.push({ action: "accept", content: { confirm: true } })
  const revealed = await modern.call("cred_reveal", { name: "gen", reason: "the CLI needs it" })
  check("approved: the agent gets the value", revealed.structuredContent?.secret === "agent-new-pass-77", revealed)
  check("…with the hint for hosts that redact it", /\[SECRET:/.test(revealed.content[0]?.text ?? ""))
  const before = modern.asked.length
  modern.answers.push({ action: "decline" })
  await modern.call("cred_reveal", { name: "gen", reason: "again" })
  check("…and the next read asks again", modern.asked.length === before + 1)
  check("cred_reveal needs a reason", (await modern.call("cred_reveal", { name: "gen", reason: " " })).isError === true)

  // cred_show: the user sees the values; the agent never does.
  const showResults: Array<any> = []
  modern.answers.push({ action: "accept", content: { method: "form" } }, { action: "accept", content: { done: true } })
  const showForm = await modern.call("cred_show", { items: [{ name: "github" }, { name: "gen" }], reason: "to copy them into a config" })
  showResults.push(showForm)
  const methodForm = modern.asked.at(-2)
  const formMessage = modern.asked.at(-1)?.message ?? ""
  check("cred_show: both methods → asks how to show them", methodForm?.requestedSchema?.properties.method?.default === "url", methodForm)
  check("…form: every value in one message", formMessage.includes(SECRET) && formMessage.includes("agent-new-pass-77") && /to copy them/.test(formMessage), formMessage)
  check("…result: shown by form, count 2, no value", showForm.structuredContent?.shown === true && showForm.structuredContent?.method === "form" && showForm.structuredContent?.count === 2 && !JSON.stringify(showForm).includes(SECRET) && !JSON.stringify(showForm).includes("agent-new-pass-77"), showForm)

  modern.answers.push({ action: "accept", content: { method: "url" } }, "reveal")
  const showUrl = await modern.call("cred_show", { items: [{ name: "github" }, { name: "gen" }], reason: "to copy them" })
  showResults.push(showUrl)
  const urlAsked = modern.asked.at(-1)
  check("cred_show: choosing url sends a link, without values", urlAsked?.mode === "url" && !JSON.stringify(urlAsked).includes(SECRET) && !JSON.stringify(urlAsked).includes("agent-new-pass-77"), urlAsked)
  check("…the page GET carries no value", !(modern.pageGets.at(-1) ?? "").includes(SECRET) && !(modern.pageGets.at(-1) ?? "").includes("agent-new-pass-77"), modern.pageGets.at(-1)?.slice(0, 300))
  check("…the POST reveals both", modern.pageShows.at(-1)?.status === 200 && modern.pageShows.at(-1)?.html.includes(SECRET) === true && modern.pageShows.at(-1)?.html.includes("agent-new-pass-77") === true, modern.pageShows.at(-1)?.status)
  check("…a second POST is refused as used", modern.pageSecondStatus.at(-1) === 410, modern.pageSecondStatus.at(-1))
  check("…result: shown by url, count 2", showUrl.structuredContent?.shown === true && showUrl.structuredContent?.method === "url" && showUrl.structuredContent?.count === 2, showUrl)
  check(
    "…the page refuses Forwarded and X-Forwarded-* with 403 (GET and POST)",
    modern.forwardedStatus.length === 6 && modern.forwardedStatus.every((status) => status === 403),
    modern.forwardedStatus,
  )

  modern.answers.push({ action: "accept", content: { method: "form" } }, { action: "accept", content: { done: true } })
  const partial = await modern.call("cred_show", { items: [{ name: "gen" }, { name: "nope" }], reason: "look" })
  showResults.push(partial)
  check("cred_show: missing items are skipped and named", partial.structuredContent?.shown === true && partial.structuredContent?.count === 1 && partial.structuredContent?.missing?.[0] === "nope", partial)
  const nothing = await modern.call("cred_show", { items: [{ name: "nope" }], reason: "look" })
  showResults.push(nothing)
  check("cred_show: nothing to show → error", nothing.isError === true && /nope/.test(nothing.content[0]?.text ?? ""), nothing)

  const multi = await read()
  multi.set({ name: "multi", username: "", password: "main-secret-777", url: "", notes: "", fields: { token: "field-secret-666" }, protectedFields: ["token"], kind: "generic" })
  await multi.save()
  modern.answers.push({ action: "accept", content: { method: "form" } }, { action: "accept", content: { done: true } })
  const withField = await modern.call("cred_show", { items: [{ name: "multi" }, { name: "multi", field: "token" }], reason: "check them" })
  showResults.push(withField)
  const fieldMessage = modern.asked.at(-1)?.message ?? ""
  check("cred_show: a protected field can be shown", fieldMessage.includes("main-secret-777") && fieldMessage.includes("field-secret-666") && withField.structuredContent?.count === 2, fieldMessage)

  const askedBeforeDeny = modern.asked.length
  modern.answers.push({ action: "decline" })
  const showDenied = await modern.call("cred_show", { items: [{ name: "gen" }], reason: "look" })
  showResults.push(showDenied)
  check("cred_show: declining the method question", showDenied.structuredContent?.denied === true && modern.asked.length === askedBeforeDeny + 1, showDenied)
  modern.answers.push({ action: "accept", content: { method: "url" } }, { action: "cancel" })
  const showCancelled = await modern.call("cred_show", { items: [{ name: "gen" }], reason: "look" })
  showResults.push(showCancelled)
  check("cred_show: cancelling the link", showCancelled.structuredContent?.cancelled === true, showCancelled)

  const shownSecrets = ["tok-very-secret-123456", "agent-new-pass-77", "main-secret-777", "field-secret-666"]
  const leakedInResults = showResults.flatMap((result) => shownSecrets.filter((secret) => JSON.stringify(result).includes(secret)))
  check("cred_show: no result ever contains a value", leakedInResults.length === 0, leakedInResults)

  // form-only and url-only clients skip the method question; neither gets an error.
  const formOnlyShow = await connect({ era: "modern", elicitation: { form: {} } })
  formOnlyShow.answers.push({ action: "accept", content: { done: true } })
  const formOnlyShown = await formOnlyShow.call("cred_show", { items: [{ name: "gen" }], reason: "look" })
  showResults.push(formOnlyShown)
  check(
    "cred_show: form-only client → no method question",
    formOnlyShow.asked.length === 1 && formOnlyShow.asked[0]?.requestedSchema?.properties.method === undefined && formOnlyShown.structuredContent?.method === "form",
    formOnlyShow.asked,
  )
  await formOnlyShow.client.close()
  const urlOnlyShow = await connect({ era: "modern", elicitation: { url: {} } })
  urlOnlyShow.answers.push("reveal")
  const urlOnlyShown = await urlOnlyShow.call("cred_show", { items: [{ name: "github" }], reason: "look" })
  showResults.push(urlOnlyShown)
  check(
    "cred_show: url-only client → no method question, link sent",
    urlOnlyShow.asked.length === 1 && urlOnlyShow.asked[0]?.mode === "url" && urlOnlyShown.structuredContent?.method === "url",
    urlOnlyShow.asked,
  )
  await urlOnlyShow.client.close()
  const neither = await connect({ era: "modern" })
  const neitherShown = await neither.call("cred_show", { items: [{ name: "gen" }], reason: "look" })
  showResults.push(neitherShown)
  check("cred_show: no elicitation at all → clear error", neitherShown.isError === true && /cannot show a form/.test(neitherShown.content[0]?.text ?? ""), neitherShown)
  await neither.client.close()
  const allLeaks = showResults.flatMap((result) => shownSecrets.filter((secret) => JSON.stringify(result).includes(secret)))
  check("…and still no value in any outcome", allLeaks.length === 0, allLeaks)

  controller.abort()
  await modern.client.close()

  console.log("url mode (page on loopback)")
  const web = await connect({ era: "modern", elicitation: { form: {}, url: {} }, env: { CREDUSE_SECRET_INPUT: "url" } })
  web.answers.push("page")
  web.pageValues.push({ kind: "http-basic", secret: "page-secret-9876", username: "ana", url: API })
  const viaPage = await web.call("cred_add", { name: "via-page" })
  check("preferred url: the client gets a link, not a form", web.asked[0]?.mode === "url" && /^http:\/\/127\.0\.0\.1:\d+\/p\//.test(web.asked[0]?.url ?? ""), web.asked[0])
  check("…the page answer is stored", !viaPage.isError && (await read()).get("via-page")?.password === "page-secret-9876", viaPage)
  const page = await fetch(web.asked[0]!.url!)
  check("…the link is single use", page.status === 410 || page.status === 404, page.status)
  web.answers.push({ action: "accept" })
  web.answers.push("page")
  web.pageValues.push({ kind: "generic", secret: "late-secret-1234" })
  const late = await web.call("cred_add", { name: "late" })
  check("confirming before submitting the page shows the same link again", web.asked.at(-1)?.url === web.asked.at(-2)?.url && !late.isError, web.asked.slice(-2))
  web.answers.push("page")
  web.pageValues.push({ kind: "generic", secret: "page-proposed-555" })
  await web.call("cred_add", { name: "prop-page", secret: "page-proposed-555" })
  const proposedPage = web.pagesSeen.at(-1) ?? ""
  check("page: a proposed secret is shown in clear to check it", /type="text" name="secret" value="page-proposed-555"/.test(proposedPage), proposedPage.slice(0, 300))
  check("page: a secret to type is a password field", /type="password" name="secret" value=""/.test(web.pagesSeen[0] ?? ""))
  const html = await (await fetch(web.asked.at(-1)!.url!.replace(/\/p\/.*/, "/p/" + "x".repeat(30)))).text()
  check("an unknown token gets no form", !html.includes("<form"))
  await web.client.close()

  console.log("fallbacks")
  const formOnly = await connect({ era: "modern", elicitation: { form: {} }, env: { CREDUSE_SECRET_INPUT: "url" } })
  formOnly.answers.push({ action: "cancel" })
  await formOnly.call("cred_add", { name: "y" })
  check("url preferred but client has only forms → form", formOnly.asked[0]?.requestedSchema !== undefined && formOnly.asked[0]?.mode !== "url", formOnly.asked[0])
  await formOnly.client.close()
  const urlOnly = await connect({ era: "modern", elicitation: { url: {} } })
  urlOnly.answers.push({ action: "cancel" })
  await urlOnly.call("cred_add", { name: "z" })
  check("form preferred but client has only URLs → page", urlOnly.asked[0]?.mode === "url", urlOnly.asked[0])
  await urlOnly.client.close()
  const none = await connect({ era: "modern" })
  const noForms = await none.call("cred_add", { name: "z" })
  check("no elicitation at all → clear error", noForms.isError === true && /cannot show forms/.test(noForms.content[0]?.text ?? ""), noForms)
  await none.client.close()
  const nokey = await connect({ era: "modern", elicitation: { form: {} }, env: { CREDUSE_KDBX_PASSWORD: "" } })
  const noKey = await nokey.call("cred_list")
  check("no KDBX key → says which variable to set", noKey.isError === true && /CREDUSE_KDBX_PASSWORD/.test(noKey.content[0]?.text ?? ""), noKey)
  await nokey.client.close()
  const viaEnv = await connect({ era: "modern", elicitation: { form: {} }, env: { CREDUSE_KDBX_PASSWORD: "", CREDUSE_KDBX_PASSWORD_ENV: "CU_TEST_MASTER", CU_TEST_MASTER: PASSWORD } })
  const listedViaEnv = await viaEnv.call("cred_list")
  check("CREDUSE_KDBX_PASSWORD_ENV names the variable with the password", !listedViaEnv.isError, listedViaEnv)
  await viaEnv.client.close()

  console.log("legacy era (2025, initialize)")
  const legacy = await connect({ era: "legacy", elicitation: { form: {} } })
  check("negotiates a 2025 version", legacy.client.getProtocolEra?.() !== "modern", legacy.client.getProtocolEra?.())
  legacy.answers.push({ action: "accept", content: { kind: "generic", secret: "legacy-secret-42" } })
  const legacyAdd = await legacy.call("cred_add", { name: "legacy" })
  check("cred_add works through elicitation/create", !legacyAdd.isError && (await read()).get("legacy")?.password === "legacy-secret-42", legacyAdd)
  await legacy.client.close()
} catch (error) {
  check(`no exceptions: ${String((error as Error)?.stack ?? error)}`, false)
} finally {
  api.stop(true)
  evil.stop(true)
  rmSync(work, { recursive: true, force: true })
}

console.log(`\n${passed} ok, ${failed} failed`)
process.exit(failed ? 1 : 0)
