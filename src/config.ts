/**
 * Configuration, from environment variables only (an MCP client passes them in the server's `env`).
 *
 * | Variable                       | Default                                        |
 * | ------------------------------ | ---------------------------------------------- |
 * | CREDUSE_KDBX_PATH              | ~/.config/credential-use/credentials.kdbx      |
 * | CREDUSE_KDBX_PASSWORD          | (one of password / password file / key file)   |
 * | CREDUSE_KDBX_PASSWORD_ENV      | name of another variable holding the password  |
 * | CREDUSE_KDBX_PASSWORD_FILE     | file holding the password (first line)         |
 * | CREDUSE_KDBX_KEYFILE           | KeePass key file                               |
 * | CREDUSE_KDBX_GROUP             | credential-use (group for new entries)         |
 * | CREDUSE_KDBX_CREATE            | true (create the file when missing)            |
 * | CREDUSE_MIN_SECRET_LENGTH      | 6                                              |
 * | CREDUSE_SECRET_INPUT           | form · or url (preferred; falls back)          |
 * | CREDUSE_URL_ACCESS             | loopback · or opentunnel, both                 |
 * | CREDUSE_APPROVAL_MINUTES       | 15 (default offered when approving a proxy)    |
 * | CREDUSE_APPROVAL_USES          | 0 (0 = no limit on requests)                   |
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type SecretInput = "form" | "url"
export type UrlAccess = "loopback" | "opentunnel" | "both"

export interface Config {
  readonly kdbx: {
    readonly path: string
    readonly password?: string
    readonly keyFile?: string
    readonly group: string
    readonly createIfMissing: boolean
  }
  readonly minSecretLength: number
  readonly secretInput: SecretInput
  readonly urlAccess: UrlAccess
  readonly approval: { readonly minutes: number; readonly uses: number }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const password =
    env.CREDUSE_KDBX_PASSWORD ||
    (env.CREDUSE_KDBX_PASSWORD_ENV ? env[env.CREDUSE_KDBX_PASSWORD_ENV] : undefined) ||
    readFirstLine(env.CREDUSE_KDBX_PASSWORD_FILE)
  const keyFile = env.CREDUSE_KDBX_KEYFILE ? expandHome(env.CREDUSE_KDBX_KEYFILE) : undefined
  return {
    kdbx: {
      path: expandHome(env.CREDUSE_KDBX_PATH || join(homedir(), ".config", "credential-use", "credentials.kdbx")),
      ...(password ? { password } : {}),
      ...(keyFile ? { keyFile } : {}),
      group: env.CREDUSE_KDBX_GROUP || "credential-use",
      createIfMissing: env.CREDUSE_KDBX_CREATE !== "false",
    },
    minSecretLength: positiveInt(env.CREDUSE_MIN_SECRET_LENGTH, 6),
    secretInput: env.CREDUSE_SECRET_INPUT === "url" ? "url" : "form",
    urlAccess: env.CREDUSE_URL_ACCESS === "opentunnel" || env.CREDUSE_URL_ACCESS === "both" ? env.CREDUSE_URL_ACCESS : "loopback",
    approval: {
      minutes: positiveInt(env.CREDUSE_APPROVAL_MINUTES, 15),
      uses: nonNegativeInt(env.CREDUSE_APPROVAL_USES, 0),
    },
  }
}

/** Why the store cannot open, or null when it has a key. */
export function storeProblem(config: Config): string | null {
  if (config.kdbx.password || config.kdbx.keyFile) return null
  return "No KDBX key: set CREDUSE_KDBX_PASSWORD, CREDUSE_KDBX_PASSWORD_ENV, CREDUSE_KDBX_PASSWORD_FILE or CREDUSE_KDBX_KEYFILE in the MCP server's environment (CREDUSE_KDBX_PASSWORD_ENV must name a variable that is set)."
}

export function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path
}

function readFirstLine(file: string | undefined): string | undefined {
  if (!file) return undefined
  try {
    return readFileSync(expandHome(file), "utf8").split(/\r?\n/)[0]?.trim() || undefined
  } catch {
    return undefined
  }
}

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function nonNegativeInt(value: string | undefined, fallback: number): number {
  const n = Number(value)
  return Number.isInteger(n) && n >= 0 ? n : fallback
}
