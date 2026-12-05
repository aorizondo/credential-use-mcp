/**
 * End to end over stdio: the built server (`node dist/src/index.js`, run `npm run build` first) and the official MCP client, in
 * both protocol eras. Forms are answered by the client's elicitation handler; pages by fetching
 * them like a browser would. The proxy talks to a local fake API that echoes what it received.
 */

import { mkdtempSync, rmSync } from "node:fs"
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

type Answer = { action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean | string[]> } | "page"
type Asked = { mode?: string; message: string; url?: string; requestedSchema?: { properties: Record<string, any>; required?: string[] } }

/** A client that answers forms from `answers`; "page" fills the page of a URL elicitation with `pageValues`. */
async function connect(options: { era: "modern" | "legacy"; elicitation?: Record<string, object>; env?: Record<string, string> }) {
  const answers: Answer[] = []
  const pageValues: Array<Record<string, string>> = []
  const pagesSeen: string[] = []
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
  return { client, answers, pageValues, pagesSeen, asked, notes, call }
}

const read = () => openKdbxStore({ path: KDBX, password: PASSWORD })

// Fake API: echoes method, path and the auth headers it got, and leaks the token in the body.
const api = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) =>
    Response.json({
      method: request.method,
      path: new URL(request.url).pathname,
      bearerOk: request.headers.get("authorization") === `Bearer ${SECRET}`,
      authorization: request.headers.get("authorization") === null ? null : "set",
      apiKeyOk: request.headers.get("x-api-key") === SECRET,
      cookie: request.headers.get("cookie"),
      leak: `token was ${SECRET}`,
    }),
})
const API = `http://127.0.0.1:${api.port}`

try {
  console.log("modern era (2026-07-28), form mode")
  const modern = await connect({ era: "modern", elicitation: { form: {}, url: {} } })
  const info = modern.client.getServerVersion()
  check("server name and instructions", info?.name === "credential-use" && /proxy_open/.test(modern.client.getInstructions() ?? ""), info)
  const tools = (await modern.client.listTools()).tools.map((tool) => tool.name).sort()
  check("eight tools", tools.join() === "cred_add,cred_edit,cred_list,cred_remove,cred_reveal,proxy_close,proxy_list,proxy_open", tools)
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
  check("proxy_open asks for approval and opens", !opened.isError && /^http:\/\/127\.0\.0\.1:\d+$/.test(proxyUrl), opened)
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
  rmSync(work, { recursive: true, force: true })
}

console.log(`\n${passed} ok, ${failed} failed`)
process.exit(failed ? 1 : 0)
