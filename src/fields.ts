/**
 * One description of a form, two renderings: the JSON Schema of a form-mode elicitation, and the
 * HTML page of a URL-mode one (where a secret gets a real password field). Answers come back as
 * untrusted values in both cases and are read with `text()` / `count()`.
 */

export interface Field {
  readonly key: string
  readonly label: string
  readonly type: "text" | "secret" | "textarea" | "choice" | "number" | "boolean"
  readonly help?: string
  readonly required?: boolean
  readonly default?: string | number | boolean
  /** A secret the agent proposed (so it knows it already): shown in clear for the user to check. */
  readonly reveal?: boolean
  readonly minLength?: number
  readonly minimum?: number
  readonly options?: ReadonlyArray<{ readonly value: string; readonly label: string }>
}

/** The `requestedSchema` of a form-mode elicitation. */
export function elicitationSchema(fields: readonly Field[]) {
  const properties = Object.fromEntries(fields.map((field) => [field.key, property(field)]))
  const required = fields.filter((field) => field.required).map((field) => field.key)
  return { type: "object" as const, properties, ...(required.length > 0 ? { required } : {}) }
}

function property(field: Field): Record<string, unknown> {
  const base = {
    title: field.label,
    ...(field.help ? { description: field.help } : {}),
    ...(field.default !== undefined && field.default !== "" ? { default: field.default } : {}),
  }
  if (field.type === "boolean") return { type: "boolean", ...base }
  if (field.type === "number") return { type: "integer", ...base, ...(field.minimum !== undefined ? { minimum: field.minimum } : {}) }
  if (field.type === "choice")
    return { type: "string", ...base, oneOf: (field.options ?? []).map((option) => ({ const: option.value, title: option.label })) }
  return { type: "string", ...base, ...(field.minLength ? { minLength: field.minLength } : {}) }
}

/** The answers a page or form must have before they are accepted, or the first problem. */
export function validate(fields: readonly Field[], values: Record<string, unknown>): string | null {
  for (const field of fields) {
    const value = values[field.key]
    const given = field.type === "boolean" ? typeof value === "boolean" : text(value) !== undefined
    if (field.required && !given) return `${field.label} is required.`
    if (field.minLength && given && (text(value) ?? "").length < field.minLength)
      return `${field.label} must have at least ${field.minLength} characters.`
    if (field.type === "choice" && given && !(field.options ?? []).some((option) => option.value === text(value)))
      return `${field.label}: choose one of the options.`
  }
  return null
}

/**
 * An HTML page for the fields. Values are escaped. A secret the user typed is never put back in the
 * page; one the agent proposed (`reveal`) is shown in clear so the user can check it.
 */
export function renderPage(input: {
  readonly title: string
  readonly message: string
  readonly fields: readonly Field[]
  readonly values?: Record<string, unknown>
  readonly problem?: string
  readonly action: string
}): string {
  const rows = input.fields.map((field) => fieldHtml(field, input.values?.[field.key])).join("\n")
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escape(input.title)}</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem;color:#1d1d1f;background:#fafafa}
h1{font-size:1.25rem}label{display:block;margin:.9rem 0 .2rem;font-weight:600}
small{display:block;color:#666;font-weight:400}input,select,textarea{width:100%;box-sizing:border-box;padding:.5rem;font:inherit;border:1px solid #bbb;border-radius:6px}
input[type=checkbox]{width:auto}.problem{background:#fde8e8;border:1px solid #f5b5b5;padding:.6rem;border-radius:6px}
button{margin-top:1.2rem;padding:.6rem 1.2rem;font:inherit;border:0;border-radius:6px;background:#1f6feb;color:#fff;cursor:pointer}
</style></head><body>
<h1>${escape(input.title)}</h1><p>${escape(input.message)}</p>
${input.problem ? `<p class="problem">${escape(input.problem)}</p>` : ""}
<form method="post" action="${escape(input.action)}" autocomplete="off">
${rows}
<button type="submit">Submit</button>
</form></body></html>`
}

export function donePage(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Done</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem}</style></head>
<body><h1>Done</h1><p>${escape(message)}</p></body></html>`
}

function fieldHtml(field: Field, current: unknown): string {
  const id = `f-${field.key}`
  const help = field.help ? `<small>${escape(field.help)}</small>` : ""
  const label = `<label for="${id}">${escape(field.label)}${field.required ? " *" : ""}${help}</label>`
  const value = field.type === "secret" ? (field.reveal ? String(field.default ?? "") : "") : String(current ?? field.default ?? "")
  const required = field.required ? " required" : ""
  if (field.type === "choice") {
    const options = (field.options ?? [])
      .map((option) => `<option value="${escape(option.value)}"${option.value === value ? " selected" : ""}>${escape(option.label)}</option>`)
      .join("")
    return `${label}<select id="${id}" name="${field.key}"${required}>${options}</select>`
  }
  if (field.type === "boolean")
    return `${label}<input id="${id}" type="checkbox" name="${field.key}" value="true"${current === true || (current === undefined && field.default === true) ? " checked" : ""}>`
  if (field.type === "textarea") return `${label}<textarea id="${id}" name="${field.key}" rows="3">${escape(value)}</textarea>`
  const type = field.type === "secret" && !field.reveal ? "password" : field.type === "number" ? "number" : "text"
  const extra = `${field.minLength ? ` minlength="${field.minLength}"` : ""}${field.minimum !== undefined ? ` min="${field.minimum}"` : ""}`
  return `${label}<input id="${id}" type="${type}" name="${field.key}" value="${escape(value)}"${required}${extra}${field.type === "secret" ? ' autocomplete="new-password"' : ""}>`
}

/** Reads a submitted page body (`application/x-www-form-urlencoded`) as the form answers would arrive. */
export function pageValues(fields: readonly Field[], body: string): Record<string, unknown> {
  const params = new URLSearchParams(body)
  return Object.fromEntries(
    fields.map((field) => {
      const raw = params.get(field.key)
      if (field.type === "boolean") return [field.key, raw === "true"]
      if (field.type === "number") return [field.key, raw === null || raw === "" ? undefined : Number(raw)]
      return [field.key, raw ?? undefined]
    }),
  )
}

export function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function count(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
  return Number.isInteger(n) && n >= 0 ? n : undefined
}

function escape(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
}
