// Under Node: after the server modules load, the XML globals kdbxweb reads are the direct
// @xmldom/xmldom 0.8 (src/xml.ts), and a runtime that already has a DOMParser keeps its own.
import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const root = new URL("..", import.meta.url).pathname
const require = createRequire(import.meta.url)
let failed = 0
const check = (name, ok, detail) => {
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 400)}`}`)
  if (!ok) failed++
}

const url = (path) => pathToFileURL(join(root, path)).href

console.log("node: globals after the server modules load")
await import(url("dist/src/server.js"))
const xml = await import(url("dist/src/xml.js"))
const xmldom = require("@xmldom/xmldom")
const xmldomPackage = require("@xmldom/xmldom/package.json")

const [major, minor, patch] = xmldomPackage.version.split(".").map(Number)
check("the xmldom version xml.ts loads is the direct 0.8 package (>= 0.8.15)", xml.xmldomVersion === xmldomPackage.version && major === 0 && minor === 8 && patch >= 15, {
  loaded: xml.xmldomVersion,
  direct: xmldomPackage.version,
})
check("Node has no native DOMParser, so xml.ts installed both globals", xml.installed.DOMParser === true && xml.installed.XMLSerializer === true, xml.installed)
check("globalThis.DOMParser is the injected parser, an instance of the 0.8 DOMParser", globalThis.DOMParser === xml.ThrowingDOMParser && new globalThis.DOMParser() instanceof xmldom.DOMParser)
check("globalThis.XMLSerializer is the 0.8 serializer", globalThis.XMLSerializer === xmldom.XMLSerializer)

const parsed = new globalThis.DOMParser().parseFromString("<a><![CDATA[x]]>]]&gt;<!--c--></a>", "application/xml")
check("zero-argument parser reads CDATA, entities and comments", parsed.documentElement.textContent === "x]]>", parsed.documentElement.textContent)
let threw = false
try {
  new globalThis.DOMParser().parseFromString("<a><b></a>", "application/xml")
} catch {
  threw = true
}
check("zero-argument parser throws on malformed XML (kdbxweb's throwing errorHandler)", threw)

console.log("node: a native DOMParser is never replaced")
const probe = `
  class Native {}
  globalThis.DOMParser = Native
  const xml = await import(process.env.XML_URL)
  console.log(JSON.stringify({ kept: globalThis.DOMParser === Native, installed: xml.installed }))
`
const kept = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", probe], { env: { ...process.env, XML_URL: url("dist/src/xml.js") }, encoding: "utf8" }))
check("a DOMParser already defined stays; the module installs only the missing XMLSerializer", kept.kept === true && kept.installed.DOMParser === false, kept)

console.log(failed ? `${failed} failed` : "all ok")
process.exit(failed ? 1 : 0)
