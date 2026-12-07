/**
 * XML for kdbxweb. kdbxweb parses and serializes its inner XML with `globalThis.DOMParser` and
 * `globalThis.XMLSerializer` when they exist, and otherwise requires `@xmldom/xmldom` itself. Installed
 * from npm, that require resolves to the nested 0.7.x that kdbxweb 2.1.1 pins (`^0.7.4`): the
 * `overrides` field of this package only applies to its own checkout, never to a consumer.
 *
 * This module installs the direct `@xmldom/xmldom` 0.8 (`^0.8.15`, the patched line) as those globals,
 * so every install parses and serializes with the patched version. Why it is safe:
 * - Only a missing global is installed, tested the way kdbxweb tests it (`!globalThis.DOMParser`). A
 *   native parser (a browser, Deno) is never replaced. Node 24 and Bun 1.3 define neither, so both get
 *   the injected one; the test suite checks this under Bun and Node.
 * - The DOMParser's zero-argument constructor applies the throwing `errorHandler` that kdbxweb passes
 *   on its own path, so a malformed document throws here too and the parse result is the same.
 *   XMLSerializer is used as is: kdbxweb's own fallback also uses the xmldom serializer directly.
 *
 * The package is loaded with `createRequire` and a local type, not `import`: its typings pull the DOM
 * library into the whole program, which changes the types of `fetch` and the rest of the code.
 */

import { createRequire } from "node:module"

const requireHere = createRequire(import.meta.url)
const xmldom = requireHere("@xmldom/xmldom") as {
  DOMParser: new (options: object) => object
  XMLSerializer: new () => object
}

/** Version of the `@xmldom/xmldom` package this module loads (the direct dependency, 0.8.x). */
export const xmldomVersion: string = (requireHere("@xmldom/xmldom/package.json") as { version: string }).version

const state = { DOMParser: false, XMLSerializer: false }

/** Which globals this module installed; `false` means the runtime already had its own. */
export const installed: Readonly<typeof state> = state

/** The same throwing handlers kdbxweb passes to its own DOMParser. */
function throwingOptions(): object {
  const fail = (error: unknown): never => {
    throw error
  }
  return { errorHandler: { warning: fail, error: fail, fatalError: fail } }
}

/** A DOMParser whose zero-argument constructor behaves as kdbxweb's own xmldom path does. */
export class ThrowingDOMParser extends xmldom.DOMParser {
  constructor() {
    super(throwingOptions())
  }
}

const globals = globalThis as unknown as Record<string, unknown>

function defineGlobal(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false })
}

if (!globals.DOMParser) {
  defineGlobal("DOMParser", ThrowingDOMParser)
  state.DOMParser = true
}
if (!globals.XMLSerializer) {
  defineGlobal("XMLSerializer", xmldom.XMLSerializer)
  state.XMLSerializer = true
}
