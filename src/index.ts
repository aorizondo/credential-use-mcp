#!/usr/bin/env node
/**
 * credential-use-mcp: MCP server over stdio. Configuration comes from environment variables
 * (see src/config.ts and the README). Serves both protocol eras: 2026-07-28 and, for older
 * clients, 2025 (`initialize`), where the SDK turns each question into `elicitation/create`.
 */

import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { createRuntime } from "./server.js"

const runtime = await createRuntime()
const handle = serveStdio(() => runtime.createServer(), {
  onerror: (error) => process.stderr.write(`credential-use: ${error.message}\n`),
})

const shutdown = async () => {
  await runtime.close()
  await handle.close?.()
  process.exit(0)
}
process.on("SIGINT", () => void shutdown())
process.on("SIGTERM", () => void shutdown())
process.stdin.on("end", () => void shutdown())
