import { expect, mock, test } from 'claude-code/testing'

// Following a parent's keep warm (with a transcript that fails or answers slowly), and how long keep warm lasts.
type Body = Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>

const unix = (p: string) => p.split(String.fromCharCode(92)).join('/')

function world(on: Parameters<Body>[1], cache: '5m' | '1h' = '5m') {
  const lines = [
    JSON.stringify({ type: 'derived-from', sessionId: 'sid', sessions: [{ id: 'parent', via: 'launch' }] }),
    JSON.stringify({ type: 'assistant', message: { usage: { cache_creation: { ephemeral_5m_input_tokens: cache === '5m' ? 900 : 0, ephemeral_1h_input_tokens: cache === '1h' ? 900 : 0 } } } }),
  ]
  const transcript = `${lines.join('\n')}\n`
  const isTranscript = (p: string) => p.endsWith('/projects/-Users-test-vault/sid.jsonl')
  const files: Record<string, string> = {}
  const store: Record<string, unknown> = {}
  const toasts: string[] = []
  const read = { fail: false, hold: undefined as Promise<void> | undefined }
  const pinged: number[] = []

  on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
  on('turn.start', async () => ({}) as never)
  on('turn.complete', async () => ({ text: '' }) as never)
  on('command.register', async () => ({ value: undefined }) as never)
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.id', async () => ({ value: 'sid' }) as never)
  on('session.usage', async () => ({ value: { context: { tokens: 182_000, window: 1_000_000 } } }) as never)
  on('process.run', async () => ({ value: { exitCode: 1, stdout: '', stderr: 'no process in this test' } }) as never)
  on('fs.list', async ($, e) =>
    ({ value: unix((e as { path: string }).path).endsWith('/projects') ? [{ name: '-Users-test-vault', kind: 'dir' }] : [] }) as never)
  on('fs.stat', async ($, e) => ({ value: { size: isTranscript(unix((e as { path: string }).path)) ? transcript.length : 0 } }) as never)
  on('fs.exists', async ($, e) => {
    const p = unix((e as { path: string }).path)
    return { value: p in files || isTranscript(p) } as never
  })
  on('fs.read', async ($, e) => {
    const p = unix((e as { path: string }).path)
    if (!isTranscript(p)) return { value: files[p] ?? '' } as never
    if (read.hold) await read.hold
    if (read.fail) throw new Error('transcript locked')
    return { value: transcript } as never
  })
  on('fs.write', async ($, e) => {
    files[unix((e as { path: string }).path)] = (e as { text: string }).text
    return { value: undefined } as never
  })
  on('store.keys', async () => ({ value: Object.keys(store) }) as never)
  on('store.get', async ($, e) => ({ value: store[(e as { key: string }).key] }) as never)
  on('store.set', async ($, e) => {
    const { key, value } = e as { key: string; value: unknown }
    store[key] = value
    return { value: undefined } as never
  })
  on('store.delete', async ($, e) => {
    delete store[(e as { key: string }).key]
    return { value: undefined } as never
  })
  on('ui.toast', async ($, e) => {
    toasts.push((e as { text: string }).text)
    return { value: undefined } as never
  })
  on('model.fork', async () => {
    pinged.push((await clock.now()) - 1_000_000)
    return { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 182_000, cache_creation_input_tokens: 0 } } } as never
  })

  // The parent chat saying, just now, that it is keeping warm.
  const parent = async () => {
    store['warm:parent'] = { startedAt: 1_000_000, beat: await clock.now(), ids: ['parent'] }
  }
  const followed = () => toasts.filter(t => t.includes('following the parent chat')).length
  return { clock, store, toasts, read, parent, followed, pinged }
}

async function start($: Parameters<Body>[0], clock: ReturnType<typeof world>['clock']) {
  await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface: 'desktop', isInteractive: true } as never)
  await $.turn.complete({ answer: '' } as never)
  await clock.settle()
}

test('a failed transcript read is tried again, and the nested chat then follows', { timeoutMs: 30000 }, async ($, on) => {
  const w = world(on)
  await start($, w.clock)
  w.read.fail = true
  await w.parent()
  await w.clock.advance(5000)
  await w.clock.settle()
  expect(w.followed(), 'nothing to follow with while the read fails').toBe(0)
  w.read.fail = false
  await w.parent()
  await w.clock.advance(5000)
  await w.clock.settle()
  expect(w.followed(), 'it follows once the read works').toBe(1)
})

test('keep warm still tells nested chats it is on when its transcript cannot be read', { timeoutMs: 30000 }, async ($, on) => {
  const w = world(on)
  await start($, w.clock)
  w.read.fail = true
  await $.command.run({ command: 'keepwarm', args: '' } as never)
  await w.clock.advance(5000)
  await w.clock.settle()
  expect((w.store['warm:sid'] as { ids?: string[] } | undefined)?.ids, 'its own id is still shared').toEqual(['sid'])
})

test('keep warm turned on by hand while the parent is being read is not taken over', { timeoutMs: 30000 }, async ($, on) => {
  const w = world(on)
  await start($, w.clock)
  let release = () => {}
  w.read.hold = new Promise<void>(done => {
    release = done
  })
  await w.parent()
  await w.clock.advance(5000)
  const said = JSON.stringify(await $.command.run({ command: 'keepwarm', args: '' } as never))
  expect(said, 'turned on by hand').toContain('Keep warm is on')
  w.read.hold = undefined
  release()
  await w.clock.settle()
  delete w.store['warm:parent']
  await w.clock.advance(5000)
  await w.clock.settle()
  expect(w.followed(), 'the follow did not write over it').toBe(0)
  expect(w.toasts.join('\n'), 'so losing the parent does not stop it').not.toContain('the parent chat stopped')
})

const HOUR = 60 * 60_000
for (const [cache, least, most] of [['1h', 3, 3], ['5m', 54, 58]] as const) {
  test(`keep warm keeps a ${cache} cache warm for about 4 hours, then stops`, { timeoutMs: 240000 }, async ($, on) => {
    const w = world(on, cache)
    await start($, w.clock)
    await $.command.run({ command: 'keepwarm', args: '' } as never)
    for (let i = 0; i < 250; i++) await w.clock.advance(60_000)
    await w.clock.settle()
    expect(w.pinged.length >= least && w.pinged.length <= most, `${w.pinged.length} pings`).toBe(true)
    // The last ping plus the cache's own life is when the chat goes cold.
    const warmTo = w.pinged.at(-1)! + (cache === '1h' ? HOUR : 5 * 60_000)
    expect(warmTo >= 4 * HOUR - 5 * 60_000 && warmTo <= 4 * HOUR + 5 * 60_000, `warm for ${warmTo / HOUR} h`).toBe(true)
    expect(w.toasts.join(' '), 'and says why it stopped').toContain('4 hours')
  })
}
