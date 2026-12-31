import { expect, test } from 'claude-code/testing'

import { briefs, earlierIds, merge, nestedIn, noteCall, section, inheritedIn, reminder, type Nested } from './nested'

const START = 'mcp__ccd_session__start_session'
const DISMISS = 'mcp__ccd_session__dismiss_task'

test('a started session, a card, its start and a dismissal', () => {
  let list: Nested[] = []
  list = noteCall(list, START, { title: 'A', prompt: 'brief A' }, 'Started local_aaaaaaaa-1.')
  list = noteCall(list, START, { title: 'B', prompt: 'brief B' }, 'Card task_abc123def shown.')
  list = noteCall(list, START, { title: 'C', prompt: 'brief C' }, 'Card task_zzz999yyy shown.')
  list = noteCall(list, START, { title: 'D', prompt: 'brief D' }, 'The user chose to do it here.')
  expect(list.map(n => n.title)).toEqual(['A', 'B', 'C'])
  // The card is started: it keeps the brief the card was made with.
  list = noteCall(list, START, { proposal_id: 'task_abc123def' }, 'Started local_bbbbbbbb-2.')
  expect(list[1]).toMatchObject({ id: 'local_bbbbbbbb-2', brief: 'brief B' })
  // A started one stays; a dismissed card goes, unless the app says it was not withdrawn.
  expect(noteCall(list, DISMISS, { task_id: 'task_zzz999yyy' }, 'Not withdrawn.')).toHaveLength(3)
  expect(noteCall(list, DISMISS, { task_id: 'task_zzz999yyy' }, 'Withdrawn.').map(n => n.title)).toEqual(['A', 'B'])
  // Later instructions are kept once, for that session alone.
  list = noteCall(list, 'SendMessage', { to: 'local_aaaaaaaa-1', message: 'rule' }, 'Sent.')
  list = noteCall(list, 'SendMessage', { to: 'local_aaaaaaaa-1', message: 'rule' }, 'Sent.')
  expect(list.map(n => n.later)).toEqual([['rule'], [], []])
})

test('the saved list and the messages merge into one entry per session', () => {
  const saved = noteCall([], START, { title: 'B', prompt: 'brief B' }, 'Card task_abc123def shown.')
  const read = nestedIn([
    { toolUses: [{ tool: START, input: { title: 'B', prompt: 'brief B' }, text: 'Card task_abc123def shown.' }] },
    { toolUses: [{ tool: START, input: { proposal_id: 'task_abc123def' }, text: 'Started local_bbbbbbbb-2.' }] },
    { toolUses: [{ tool: START, input: { title: 'refused' }, text: 'Refused.', isError: true }] },
  ])
  const all = merge(saved, read)
  expect(all).toHaveLength(1)
  expect(all[0]).toMatchObject({ id: 'local_bbbbbbbb-2', title: 'B' })
})

test('the briefs carry every word; the handoff part points at them', () => {
  const list = noteCall([], START, { title: 'A', model: 'opus', cwd: 'C:/x', prompt: 'line one\n\nline two' }, 'Started local_aaaaaaaa-1.')
  const full = briefs(list, 'parent')
  expect(full).toContain('Model: opus')
  expect(full).toContain('line one\n\nline two')
  const part = section(list, '~/.claude/handoffs/f.md', 'parent')
  expect(part).toContain('~/.claude/handoffs/f.md')
  expect(part).toContain('- A')
})

test('earlier ids come from the newest record naming this chat, never from its parent', () => {
  const line = (sessionId: string, sessions: unknown[]) => JSON.stringify({ type: 'derived-from', sessionId, sessions })
  const records = [
    line('me', [{ id: 'old', via: 'compact' }, { id: 'dad', via: 'compact' }, { id: 'dad', via: 'launch' }]),
    line('other', [{ id: 'x', via: 'compact' }]),
    '{"type":"derived-from","half',
  ].join('\n')
  expect(earlierIds('me', records)).toEqual(['old'])
  expect(earlierIds('nobody', records)).toEqual([])
})

test('a pasted handoff hands its nested sessions to the new chat', () => {
  const list = noteCall([], START, { title: 'A', prompt: '[nested-session depth=1]\nOwn the inventory repo.' }, 'Started local_aaaaaaaa-1.')
  const got = inheritedIn(`Carry on.\n\n${section(list, 'f.md', 'parent')}`)
  expect(got.parent).toBe('parent')
  expect(got.list).toMatchObject([{ id: 'local_aaaaaaaa-1', title: 'A', brief: 'Own the inventory repo.' }])
  expect(reminder(got.list)).toContain('local_aaaaaaaa-1')
  expect(reminder(got.list)).toContain('do not recreate')
  expect(inheritedIn('no handoff here').list).toEqual([])
})
