import { expect, mock, test } from 'claude-code/testing'
import { parseFamily } from './family'

type Body = Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>
type $T = Parameters<Body>[0]

const unix = (p: string) => p.split(String.fromCharCode(92)).join('/')
const record = (sessions: object[], sessionId = 'kid') => JSON.stringify({ type: 'derived-from', v: 1, sessionId, sessions })
const FIVE_MIN_REPLY = JSON.stringify({ type: 'assistant', message: { usage: { cache_creation: { ephemeral_5m_input_tokens: 900, ephemeral_1h_input_tokens: 0 } } } })

/** A chat with id `kid`, launched by `dad`, on a 5 min cache. */
function world(on: Parameters<Body>[1]) {
  const clock = mock.clock(on, { now: 1_000_000 })
  const w = { clock, store: {} as Record<string, unknown>, files: {} as Record<string, string>, forks: 0, toasts: [] as string[] }
  const transcript = `${record([{ id: 'dad', via: 'launch', started: 'kid' }])}\n${FIVE_MIN_REPLY}\n`
  const isTranscript = (p: string) => p.endsWith('/projects/-p/kid.jsonl')
  const path = (e: unknown) => unix((e as { path: string }).path)
  on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
  on('turn.start', async () => ({}) as never)
  on('turn.complete', async () => ({ text: '' }) as never)
  on('command.register', async () => ({ value: undefined }) as never)
  on('session.id', async () => ({ value: 'kid' }) as never)
  on('session.usage', async () => ({ value: { context: { tokens: 90_000, window: 1_000_000 } } }) as never)
  on('session.cwd', async () => ({ value: '/p' }) as never)
  on('process.run', async () => ({ value: { exitCode: 1, stdout: '', stderr: '' } }) as never)
  on('model.fork', async () => {
    w.forks += 1
    return { value: { isAnswered: true, text: 'ok', usage: { cache_read_input_tokens: 90_000, cache_creation_input_tokens: 0 } } } as never
  })
  on('fs.list', async ($, e) => ({ value: path(e).endsWith('/projects') ? [{ name: '-p', kind: 'dir' }] : [] }) as never)
  on('fs.stat', async ($, e) => ({ value: { size: isTranscript(path(e)) ? transcript.length : 0 } }) as never)
  on('fs.exists', async ($, e) => ({ value: path(e) in w.files || isTranscript(path(e)) }) as never)
  on('fs.read', async ($, e) => ({ value: isTranscript(path(e)) ? transcript : (w.files[path(e)] ?? '') }) as never)
  on('fs.write', async ($, e) => {
    w.files[path(e)] = (e as { text: string }).text
    return { value: undefined } as never
  })
  on('store.get', async ($, e) => ({ value: w.store[(e as { key: string }).key] }) as never)
  on('store.keys', async () => ({ value: Object.keys(w.store) }) as never)
  on('store.set', async ($, e) => {
    const { key, value } = e as { key: string; value: unknown }
    w.store[key] = value
    return { value: undefined } as never
  })
  on('store.delete', async ($, e) => {
    delete w.store[(e as { key: string }).key]
    return { value: undefined } as never
  })
  on('ui.toast', async ($, e) => {
    w.toasts.push((e as { text: string }).text)
    return { value: undefined } as never
  })
  return w
}

const begin = async ($: $T, w: ReturnType<typeof world>) => {
  await $.session.start({ source: 'startup', cwd: '/p', surface: 'desktop', isInteractive: true } as never)
  await $.turn.complete({ answer: '' } as never)
  await w.clock.settle()
}
const dadFlag = (w: ReturnType<typeof world>) => {
  w.store['warm:dad'] = { startedAt: w.clock.now(), beat: w.clock.now(), ids: ['dad'] }
}
/** Time passes while the parent's heartbeat stays fresh. */
async function pass(w: ReturnType<typeof world>, ms: number) {
  for (let t = 0; t < ms; t += 5000) {
    const flag = w.store['warm:dad'] as { beat: number } | undefined
    if (flag) flag.beat = w.clock.now()
    await w.clock.advance(5000)
  }
}
const followed = (w: ReturnType<typeof world>) => w.toasts.filter(t => t.includes('following the parent chat')).length

test('a record names the chats above, and this chat before it compacted', async () => {
  const f = parseFamily('now', record([
    { id: 'top', via: 'compact' },
    { id: 'old', via: 'compact' },
    { id: 'top', via: 'launch', started: 'old' },
  ], 'now'))
  expect(f.mine).toEqual(['now', 'old'])
  expect(f.above).toEqual(['top'])
  expect(parseFamily('now', '{"type":"derived').above).toEqual([])
})

test('records copied from another chat by a fork are ignored', async () => {
  const copied = record([{ id: 'x', via: 'compact' }], 'other')
  const own = record([{ id: 'other', via: 'compact' }, { id: 'other', via: 'launch', started: 'now' }], 'now')
  const f = parseFamily('now', `${copied}\n${own}\n${copied}\n`)
  expect(f.mine).toEqual(['now'])
  expect(f.above).toEqual(['other'])
  expect(parseFamily('now', copied).above).toEqual([])
})

test('a hot nested chat follows the parent and pings, and stops when the parent does', async ($, on) => {
  const w = world(on)
  await begin($, w)
  dadFlag(w)
  await pass(w, 5000)
  expect(followed(w), 'joined').toBe(1)
  await pass(w, 5 * 60_000)
  expect(w.forks, 'one ping before it goes cold').toBe(1)
  delete w.store['warm:dad']
  await pass(w, 10 * 60_000)
  expect(w.forks, 'no ping after the parent stopped').toBe(1)
})

test('a cold nested chat is left cold', async ($, on) => {
  const w = world(on)
  await begin($, w)
  await w.clock.advance(6 * 60_000)
  dadFlag(w)
  await pass(w, 10 * 60_000)
  expect(followed(w)).toBe(0)
  expect(w.forks).toBe(0)
})

test('a parent whose heartbeat stopped, or another chat, is not followed', async ($, on) => {
  const w = world(on)
  await begin($, w)
  w.store['warm:dad'] = { startedAt: w.clock.now(), beat: w.clock.now() - 60_000, ids: ['dad'] }
  w.store['warm:other'] = { startedAt: w.clock.now(), beat: w.clock.now(), ids: ['other'] }
  await w.clock.advance(10_000)
  expect(followed(w)).toBe(0)
})

test('turning it off here keeps it off for that run; a new run is followed', async ($, on) => {
  const w = world(on)
  await begin($, w)
  dadFlag(w)
  await pass(w, 5000)
  await $.command.run({ command: 'keepwarm', args: 'off' } as never)
  await pass(w, 20_000)
  expect(followed(w), 'not joined again').toBe(1)
  dadFlag(w)
  await pass(w, 5000)
  expect(followed(w), 'the new run').toBe(2)
})

test('a chat keeping warm shares its flag, and removes it when stopped', async ($, on) => {
  const w = world(on)
  await begin($, w)
  await $.command.run({ command: 'keepwarm', args: '' } as never)
  await w.clock.advance(5000)
  expect(w.store['warm:kid']).toMatchObject({ ids: ['kid'] })
  await $.command.run({ command: 'keepwarm', args: 'off' } as never)
  expect(w.store['warm:kid']).toBeUndefined()
})
