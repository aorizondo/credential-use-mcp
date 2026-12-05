/**
 * The credential store: the KDBX file, opened fresh for every operation because KeePassXC (or
 * another tool) may write it at any time. Operations on one file run one after another.
 *
 * It also tells what changed: after each write, and when the file changes on disk, the entries
 * are compared with the last snapshot (title → uuid + modification time) and every added,
 * updated or removed credential is reported to the listeners (the MCP events).
 */

import { statSync, watch, type FSWatcher } from "node:fs"
import { dirname } from "node:path"
import { storeProblem, type Config } from "./config.js"
import { openKdbxStore, publicMeta, type KdbxEntryRecord, type KdbxStore } from "./kdbx.js"

export type ChangeAction = "added" | "updated" | "removed"

export interface CredentialChange {
  readonly action: ChangeAction
  readonly name: string
  /** Public metadata of the entry (absent when removed). */
  readonly credential?: Record<string, unknown>
  /** `tool`: through this server; `file`: the file changed on disk (KeePassXC, another process). */
  readonly source: "tool" | "file"
}

type Snapshot = Map<string, { stamp: string; record: KdbxEntryRecord }>

export class CredentialStore {
  readonly #config: Config
  #queue: Promise<unknown> = Promise.resolve()
  #snapshot: Snapshot | null = null
  #listeners = new Set<(changes: CredentialChange[]) => void>()
  #watcher: FSWatcher | null = null
  /** mtime:size:inode of the file as last read or written here. */
  #stamp: string | null = null

  constructor(config: Config) {
    this.#config = config
  }

  get path(): string {
    return this.#config.kdbx.path
  }

  get minSecretLength(): number {
    return this.#config.minSecretLength
  }

  /** Why the store cannot be used (no key configured), or null. */
  problem(): string | null {
    return storeProblem(this.#config)
  }

  read<T>(run: (kdbx: KdbxStore) => T | Promise<T>): Promise<T> {
    return this.#serial(async (kdbx) => {
      const result = await run(kdbx)
      this.#snapshot ??= snapshotOf(kdbx)
      return result
    })
  }

  /** Runs `run`, saves the file and reports what changed. */
  write<T>(run: (kdbx: KdbxStore) => T | Promise<T>): Promise<T> {
    return this.#serial(async (kdbx) => {
      const before = this.#snapshot ?? snapshotOf(kdbx)
      const result = await run(kdbx)
      await kdbx.save()
      this.#stamp = fileStamp(this.path)
      this.#report(before, "tool", kdbx)
      return result
    })
  }

  onChange(listener: (changes: CredentialChange[]) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Watches the file for changes made elsewhere. The directory is watched, not the file:
   * KeePassXC (and this store) save by writing a temporary file and renaming it, and some
   * runtimes (Bun) only report the temporary name. So any event in the directory leads to a
   * stat of the file, and only a changed mtime/size/inode to a read.
   */
  watchFile(): void {
    if (this.#watcher || this.problem()) return
    let timer: ReturnType<typeof setTimeout> | null = null
    this.#stamp ??= fileStamp(this.path)
    try {
      this.#watcher = watch(dirname(this.path), () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          const stamp = fileStamp(this.path)
          if (stamp === null || stamp === this.#stamp) return
          this.#stamp = stamp
          void this.#serial(async (kdbx) => {
            if (this.#snapshot) this.#report(this.#snapshot, "file", kdbx)
            else this.#snapshot = snapshotOf(kdbx)
          }).catch(() => undefined)
        }, 400)
      })
      this.#watcher.on("error", () => undefined)
    } catch {
      // the directory does not exist yet: it is created with the file on first use
    }
  }

  close(): void {
    this.#watcher?.close()
    this.#watcher = null
  }

  #report(before: Snapshot, source: CredentialChange["source"], kdbx: KdbxStore): void {
    const after = snapshotOf(kdbx)
    this.#snapshot = after
    const changes: CredentialChange[] = []
    for (const [name, entry] of after) {
      const previous = before.get(name)
      if (!previous) changes.push({ action: "added", name, credential: publicMeta(entry.record), source })
      else if (previous.stamp !== entry.stamp) changes.push({ action: "updated", name, credential: publicMeta(entry.record), source })
    }
    for (const name of before.keys()) if (!after.has(name)) changes.push({ action: "removed", name, source })
    if (changes.length > 0) for (const listener of this.#listeners) listener(changes)
  }

  #serial<T>(run: (kdbx: KdbxStore) => Promise<T>): Promise<T> {
    const problem = this.problem()
    if (problem) return Promise.reject(new Error(problem))
    const next = this.#queue.then(async () => {
      const kdbx = await openKdbxStore({
        path: this.#config.kdbx.path,
        password: this.#config.kdbx.password,
        keyFile: this.#config.kdbx.keyFile,
        createIfMissing: this.#config.kdbx.createIfMissing,
        dbName: "credentials",
        group: this.#config.kdbx.group,
      })
      try {
        return await run(kdbx)
      } finally {
        kdbx.close()
      }
    })
    this.#queue = next.catch(() => undefined)
    return next
  }
}

function fileStamp(path: string): string | null {
  try {
    const stat = statSync(path)
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`
  } catch {
    return null
  }
}

function snapshotOf(kdbx: KdbxStore): Snapshot {
  return new Map(kdbx.entries().map((record) => [record.name, { stamp: `${record.uuid}:${record.modifiedAt}`, record }]))
}
