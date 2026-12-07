/**
 * The user's approvals to use a credential through a proxy: for some minutes, for a number of
 * requests, or both. While one is valid the agent can (re)open the proxy without asking again;
 * every request through the proxy uses one. They live in memory, as long as this process.
 */

import type { Field } from "./fields.js"
import { count, text } from "./fields.js"

export interface Grant {
  readonly credential: string
  readonly createdAt: number
  /** null: no time limit. */
  readonly expiresAt: number | null
  /** null: no request limit. */
  usesLeft: number | null
  /** Whether the grant allows methods other than GET, HEAD and OPTIONS. */
  readonly writes: boolean
}

export type Decision = "deny" | "once" | "time" | "uses" | "both"

export class Approvals {
  readonly #grants = new Map<string, Grant>()

  /** The credential's approval if it still allows a request. */
  valid(credential: string, now = Date.now()): Grant | undefined {
    const grant = this.#grants.get(credential)
    if (!grant) return undefined
    if ((grant.expiresAt !== null && grant.expiresAt <= now) || grant.usesLeft === 0) {
      this.#grants.delete(credential)
      return undefined
    }
    return grant
  }

  /** Records the user's answer; null for "deny". */
  grant(credential: string, answer: { decision: Decision; minutes?: number; uses?: number; writes?: boolean }, now = Date.now()): Grant | null {
    if (answer.decision === "deny") {
      this.#grants.delete(credential)
      return null
    }
    const timed = answer.decision === "time" || answer.decision === "both"
    const counted = answer.decision === "uses" || answer.decision === "both"
    const grant: Grant = {
      credential,
      createdAt: now,
      expiresAt: timed ? now + Math.max(1, answer.minutes ?? 15) * 60_000 : null,
      usesLeft: answer.decision === "once" ? 1 : counted ? Math.max(1, answer.uses ?? 1) : null,
      writes: answer.writes === true,
    }
    this.#grants.set(credential, grant)
    return grant
  }

  /** Spends one request of the approval; false when there is none left. */
  consume(credential: string): boolean {
    const grant = this.valid(credential)
    if (!grant) return false
    if (grant.usesLeft !== null) grant.usesLeft--
    return true
  }

  /** Gives a spent request back (the upstream was unreachable): no effect without a live grant. */
  refund(credential: string): void {
    const grant = this.#grants.get(credential)
    if (grant && grant.usesLeft !== null) grant.usesLeft++
  }

  revoke(credential: string): boolean {
    return this.#grants.delete(credential)
  }

  list(): Grant[] {
    return [...this.#grants.keys()].map((name) => this.valid(name)).filter((grant): grant is Grant => grant !== undefined)
  }
}

/** The approval form. Defaults come from CREDUSE_APPROVAL_MINUTES / CREDUSE_APPROVAL_USES. */
export function approvalFields(defaults: { minutes: number; uses: number }, writesRequested = false): Field[] {
  return [
    {
      key: "decision",
      label: "Decision",
      type: "choice",
      required: true,
      default: defaults.uses > 0 ? "both" : "time",
      options: [
        { value: "time", label: "Allow for some minutes" },
        { value: "uses", label: "Allow a number of requests" },
        { value: "both", label: "Allow for some minutes, up to a number of requests" },
        { value: "once", label: "Allow one request" },
        { value: "deny", label: "Deny" },
      ],
    },
    { key: "minutes", label: "Minutes", type: "number", minimum: 1, default: defaults.minutes },
    { key: "uses", label: "Requests", type: "number", minimum: 1, default: defaults.uses > 0 ? defaults.uses : 20 },
    {
      key: "writes",
      label: "Allow writes and deletes (POST, PUT, PATCH, DELETE)",
      type: "boolean",
      default: writesRequested,
    },
  ]
}

export function readDecision(values: Record<string, unknown>): { decision: Decision; minutes?: number; uses?: number; writes: boolean } {
  const decision = text(values.decision)
  const known: Decision[] = ["deny", "once", "time", "uses", "both"]
  return {
    decision: known.includes(decision as Decision) ? (decision as Decision) : "deny",
    minutes: count(values.minutes),
    uses: count(values.uses),
    writes: values.writes === true,
  }
}

export function describeGrant(grant: Grant, now = Date.now()): string {
  const parts: string[] = []
  if (grant.expiresAt !== null) parts.push(`${Math.max(0, Math.round((grant.expiresAt - now) / 60_000))} min left`)
  if (grant.usesLeft !== null) parts.push(`${grant.usesLeft} request(s) left`)
  parts.push(grant.writes ? "writes allowed" : "read-only")
  return parts.join(", ")
}
