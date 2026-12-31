// The nested sessions a chat started, so that a handoff can tell the next chat to keep using
// them. Their briefs are kept as they are sent: after a compaction the calls are no
// longer in the chat's messages.

export type Nested = {
  /** The session's id, or '' for a card that may not have been started. */
  id: string
  /** The card's task id, to match a later start or dismissal of it. */
  card: string
  title: string
  model: string
  folder: string
  /** The brief it was started with, word for word. */
  brief: string
  /** Every later message sent to it. */
  later: string[]
}

export const NESTED_TOOLS =
  /^(mcp__ccd_session__(start_session|hand_off_to_session|dismiss_task)|mcp__ccd_session_mgmt__send_message|SendMessage)$/

type Call = { tool: string; input: Record<string, unknown>; text?: string; isError?: boolean }

const text = (v: unknown) => (typeof v === 'string' ? v : '')

/** The list after one finished tool call. `said` is what the tool answered. */
export function noteCall(list: Nested[], tool: string, input: Record<string, unknown>, said: string): Nested[] {
  if (tool === 'mcp__ccd_session__dismiss_task') {
    if (/not withdrawn/i.test(said)) return list
    return list.filter(n => n.id || n.card !== text(input.task_id))
  }
  if (tool === 'SendMessage' || tool === 'mcp__ccd_session_mgmt__send_message') {
    const to = text(input.to) || text(input.session_id) || text(input.sessionId)
    const message = text(input.message) || text(input.prompt)
    if (!to || !message) return list
    return list.map(n => (n.id === to && !n.later.includes(message) ? { ...n, later: [...n.later, message] } : n))
  }
  if (tool !== 'mcp__ccd_session__start_session' && tool !== 'mcp__ccd_session__hand_off_to_session') return list
  const id = said.match(/local_[0-9a-f-]{8,}/)?.[0] ?? ''
  const proposal = text(input.proposal_id)
  // A card being started: its brief is the one the card was made with.
  if (proposal) {
    if (!id) return list
    if (list.some(n => n.card === proposal)) return list.map(n => (n.card === proposal ? { ...n, id } : n))
    // The card was made before this list began: keep the session, without its brief.
    return [...list, { id, card: proposal, title: text(input.title) || 'Untitled session', model: '', folder: '', brief: '', later: [] }]
  }
  const card = id ? '' : (said.match(/task_[0-9a-z]{6,}/i)?.[0] ?? '')
  // Neither a session nor a card: it was refused, or the user chose to do it in the chat itself.
  if (!id && !card) return list
  const made: Nested = {
    id,
    card,
    title: text(input.title) || 'Untitled session',
    model: text(input.model),
    folder: text(input.cwd),
    brief: text(input.prompt) || text(input.remaining_plan),
    later: [],
  }
  const old = list.find(n => (id ? n.id === id : n.card === card))
  if (old) return list.map(n => (n === old ? { ...made, later: old.later } : n))
  return [...list, made]
}

/**
 * The same, read back from the chat's messages: it picks up sessions started before the mod
 * was loaded. A compaction drops the older calls, so it only adds to the saved list.
 */
export function nestedIn(messages: readonly { toolUses: readonly Call[] }[]): Nested[] {
  return messages
    .flatMap(m => m.toolUses)
    .reduce<Nested[]>((list, t) => (NESTED_TOOLS.test(t.tool) && !t.isError ? noteCall(list, t.tool, t.input, t.text ?? '') : list), [])
}

/** Every one of `lists`, each session once. A later copy with more to say wins. */
export function merge(...lists: Nested[][]): Nested[] {
  const by = new Map<string, Nested>()
  for (const n of lists.flat()) {
    const key = n.card && !n.id ? n.card : n.id
    const old = by.get(key)
    by.set(key, old ? { ...old, ...n, later: [...new Set([...old.later, ...n.later])] } : n)
  }
  const all = [...by.values()]
  // A card that another entry shows as started is the same session.
  return all.filter(n => n.id || !all.some(m => m.id && m.card === n.card))
}

/** The file of full briefs. */
export function briefs(list: Nested[], parent: string): string {
  const one = (n: Nested, i: number) =>
    [
      `## ${i + 1}. ${n.title}`,
      `Old session: ${n.id || 'offered as a card, not known to have started'}`,
      n.model ? `Model: ${n.model}` : '',
      n.folder ? `Folder: ${n.folder}` : '',
      '',
      '### Brief, word for word',
      n.brief || '(none was recorded: take its role from the handoff itself)',
      ...(n.later.length ? ['', '### Later instructions, oldest first', ...n.later.map(m => `---\n${m}`)] : []),
    ]
      .filter((line, k) => line !== '' || k > 3)
      .join('\n')
  return `# Nested sessions of the old chat (${parent})\n\n${list.map(one).join('\n\n')}\n`
}

export const HEADING = '## Nested sessions: still running, keep using them'

/** What a session is for: the first line of its brief that says something. */
export function purpose(n: Nested): string {
  const line = n.brief.split('\n').map(l => l.replace(/^[#>*\s-]+/, '').trim()).find(l => l && !l.startsWith('[nested-session'))
  return (line ?? '').slice(0, 200)
}

const RULES = [
  'These nested sessions still exist and are usable. They are not recreated.',
  'Never start a new session for a job one of them is for, and never do that job yourself: pass it on with mcp__ccd_session_mgmt__send_message (session_id below), with all it needs to know.',
  'They report to the chat that started them, not to this one: in your first message give each your own session id and ask it to report back to you; check on it with list_events or get_session. list_sessions {linked:true} may not show them.',
  'If one is archived or gone, tell the user before replacing it.',
]

const row = (n: Nested) => `- ${n.title} \u2014 \`${n.id}\`${purpose(n) ? ` \u2014 for: ${purpose(n)}` : ''}`

/** The part added to the handoff itself. */
export function section(list: Nested[], file: string, parent: string): string {
  const cards = list.filter(n => !n.id)
  return [
    HEADING,
    ...RULES,
    `Their full briefs are in \`${file}\`: read it before other work.`,
    `Old chat: ${parent}`,
    ...list.filter(n => n.id).map(row),
    ...cards.map(n => `- ${n.title} (only offered as a card, not known to have started)`),
  ].join('\n')
}

/** What a handoff pasted into a new chat says of the old chat's sessions. */
export function inheritedIn(prompt: string): { parent: string; list: Nested[] } {
  const at = prompt.indexOf(HEADING)
  const part = at < 0 ? '' : prompt.slice(at).replace(/\r/g, '')
  const list = [...part.matchAll(/^- (.+?) \u2014 `(local_[0-9a-f-]+)`(?: \u2014 for: (.*))?$/gm)].map(
    ([, title, id, what]): Nested => ({ id: id!, card: '', title: title!, model: '', folder: '', brief: what ?? '', later: [] }),
  )
  return { parent: part.match(/^Old chat: (\S+)$/m)?.[1] ?? '', list }
}

/** The note that goes with every prompt while a chat has nested sessions, or ''. */
export function reminder(list: Nested[]): string {
  const live = list.filter(n => n.id)
  if (!live.length) return ''
  return [
    'NESTED SESSIONS of this work exist and are usable. Send each job one is for to it with mcp__ccd_session_mgmt__send_message; do not recreate it or do its job here.',
    ...live.map(row),
  ].join('\n')
}

/** The chat's ids from before it compacted, from the transcript's "derived-from" lines. */
export function earlierIds(sid: string, records: string): string[] {
  for (const line of records.split('\n').reverse()) {
    if (!line.startsWith('{"type":"derived-from"')) continue
    try {
      const r = JSON.parse(line) as { sessionId?: unknown; sessions?: { id?: unknown; via?: unknown }[] }
      if (r.sessionId !== sid) continue
      const ids = (via: string) => (r.sessions ?? []).flatMap(s => (s.via === via && typeof s.id === 'string' ? [s.id] : []))
      // A chat that launched this one is not this chat.
      return [...new Set(ids('compact'))].filter(id => id !== sid && !ids('launch').includes(id))
    } catch {
      // A half-written line: an earlier one still counts.
    }
  }
  return []
}
