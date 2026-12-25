// ---- Which chats sit above this one ----
// A nested session's transcript starts with a "derived-from" record: the chats that
// launched it ("launch") and this chat's own earlier ids ("compact"). A chat keeping
// warm publishes its ids in $.store, and a nested one below it follows while its own
// cache is still hot.

export type Family = {
  /** This chat's own ids: the current one and those it had before compacting. */
  mine: string[]
  /** The chats that started this one, and theirs. */
  above: string[]
}

/** What a chat keeping warm shares under `warm:<its id>`. */
export type Flag = { startedAt: number; beat: number; ids: string[] }

export const FLAG = 'warm:'
// The publisher writes `beat` every 5 s: older than this, its process is gone.
export const STALE = 45_000
export const RECORD = '{"type":"derived-from"'

// A forked chat starts with records copied from the chat it came from: only the newest
// one naming this chat itself counts.
export function ownRecord(sid: string, text: string): string {
  for (const line of text.split('\n').reverse()) {
    if (!line.startsWith(RECORD)) continue
    try {
      if ((JSON.parse(line) as { sessionId?: unknown }).sessionId === sid) return line
    } catch {
      // A half-written last line: an earlier one still counts.
    }
  }
  return ''
}

export function parseFamily(sid: string, line: string): Family {
  const above: string[] = []
  const earlier: string[] = []
  try {
    const { sessions } = JSON.parse(ownRecord(sid, line) || '{}') as { sessions?: { id?: unknown; via?: unknown }[] }
    for (const s of sessions ?? []) {
      if (typeof s.id !== 'string') continue
      if (s.via === 'launch') above.push(s.id)
      else if (s.via === 'compact') earlier.push(s.id)
    }
  } catch {
    // A half-written record names nobody.
  }
  // A parent's history can show up as "compact" too: an id that launched us is not us.
  const mine = [...new Set([sid, ...earlier.filter(id => !above.includes(id))])]
  return { mine, above: [...new Set(above)].filter(id => id !== sid) }
}

export function isFlag(v: unknown): v is Flag {
  const f = v as Partial<Flag> | null | undefined
  return !!f && typeof f.startedAt === 'number' && typeof f.beat === 'number' && Array.isArray(f.ids)
}
