import { expect, mock, test } from 'claude-code/testing'

type Body = Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>
type $T = Parameters<Body>[0]

/** A fake engine: the context size, the switch file, and every compaction asked for. */
function world(on: Parameters<Body>[1]) {
  mock.env(on, { HOME: '/home/u' })
  const clock = mock.clock(on)
  const w = { tokens: 50_000, window: 200_000, limit: 0, compacts: [] as Array<string | undefined>, files: {} as Record<string, string>, skip: '', toasts: [] as string[], clock }
  const key = (p: string) => p.split(String.fromCharCode(92)).join('/').replace(/^.*\/\.claude\//, '~/.claude/')
  on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
  on('session.usage', async () => ({ value: { context: { tokens: w.tokens, window: w.window, ...(w.limit ? { breakdown: { rawMaxTokens: w.limit, totalTokens: w.tokens } } : {}) } } }) as never)
  on('session.compact', async ($, e) => {
    if (w.skip) return { skip: w.skip } as never
    w.compacts.push(e.instructions)
    const before = w.tokens
    w.tokens = 20_000
    return { messages: [{ role: 'user', text: 'Summary of the chat.', toolUses: [] }], tokensBefore: before, tokensAfter: 20_000 } as never
  })
  on('command.register', async () => ({ value: undefined }) as never)
  on('fs.exists', async ($, e) => ({ value: key(e.path) in w.files }) as never)
  on('fs.read', async ($, e) => ({ value: w.files[key(e.path)] ?? '' }) as never)
  on('fs.write', async ($, e) => {
    w.files[key(e.path)] = e.text
    return { value: undefined } as never
  })
  on('ui.toast', async ($, e) => {
    w.toasts.push(String((e as { text?: string }).text ?? ''))
    return { value: undefined } as never
  })
  on('turn.complete', async () => ({ text: '' }) as never)
  on('ui.render', async () => ({ type: 'Box', props: {}, children: [] }) as never)
  return w
}

const start = async ($: $T, w: ReturnType<typeof world>) => {
  await $.session.start({ source: 'startup', cwd: '/home/u', surface: 'desktop', isInteractive: true } as never)
  await w.clock.advance(500)
  await w.clock.settle()
}
const reply = async ($: $T, w: ReturnType<typeof world>) => {
  await $.turn.complete({ answer: '' } as never)
  await w.clock.advance(500)
  await w.clock.settle()
}
const mount = ($: $T, surface: 'terminal' | 'desktop' = 'desktop', isWorking = false) =>
  $.ui.mount({ plugin: 'compact-mod', surface, component: 'AbovePrompt', props: { hasSurvey: false, isWorking, maxRows: 10, bodyColumns: 80 } as never })
async function shown($: $T, surface: 'terminal' | 'desktop' = 'desktop') {
  const ui = await mount($, surface)
  const keys = (await ui.findAll({ type: 'Button' })).map(b => b.key)
  const text = (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '').join(' | ')
  await ui.unmount()
  return { keys, text }
}
async function press($: $T, w: ReturnType<typeof world>, key: string) {
  const ui = await mount($)
  await ui.press({ key })
  await ui.unmount()
  await w.clock.advance(500)
  await w.clock.settle()
}

for (const surface of ['desktop', 'terminal'] as const) {
  test(`no row under 60% of the window; a row with three buttons above it (${surface})`, async ($, on) => {
    const w = world(on)
    await start($, w)
    await reply($, w)
    expect((await shown($, surface)).keys, 'nothing at 25%').toEqual([])

    w.tokens = 130_000
    await reply($, w)
    const row = await shown($, surface)
    expect(row.keys, 'the three answers').toEqual(['now', 'after', 'notnow'])
    expect(row.text, 'the size').toContain('~130k of 200k (65%)')
    expect(w.compacts, 'nothing compacted by itself').toEqual([])
  })
}

test('Compact now compacts, shows it finished and says how much it saved', async ($, on) => {
  const w = world(on)
  await start($, w)
  w.tokens = 150_000
  await reply($, w)
  await press($, w, 'now')
  expect(w.compacts.length, 'one compaction').toBe(1)
  const done = await shown($)
  expect(done.text, 'finished, in the row').toContain('from 150k to 20k tokens (10% context)')
  expect(done.keys, 'only dismiss').toEqual(['ok'])
  expect(w.toasts.join(' '), 'the saving').toContain('from 150k to 20k tokens (10% context)')
})

test('the text field becomes the compaction instructions', async ($, on) => {
  const w = world(on)
  await start($, w)
  w.tokens = 150_000
  await reply($, w)
  const ui = await mount($)
  await ui.input({ key: 'keep', text: 'the plan and the file list' })
  await ui.unmount()
  await w.clock.advance(500)
  await w.clock.settle()
  expect(w.compacts, 'instructions passed on').toEqual(['the plan and the file list'])
})

test('After the next reply waits, then compacts when the next reply ends', async ($, on) => {
  const w = world(on)
  await start($, w)
  w.tokens = 150_000
  await reply($, w)
  await press($, w, 'after')
  expect(w.compacts, 'not yet').toEqual([])
  expect((await shown($)).text, 'it says so').toContain('after the next reply')
  await reply($, w)
  expect(w.compacts.length, 'compacted after the reply').toBe(1)
})

test('Later hides it until the context grows another 40k', async ($, on) => {
  const w = world(on)
  await start($, w)
  w.tokens = 130_000
  await reply($, w)
  await press($, w, 'notnow')
  expect((await shown($)).keys, 'hidden').toEqual([])
  w.tokens = 160_000
  await reply($, w)
  expect((await shown($)).keys, 'still hidden at +30k').toEqual([])
  w.tokens = 171_000
  await reply($, w)
  expect((await shown($)).keys, 'back at +41k').toEqual(['now', 'after', 'notnow'])
})

test('while Claude works the row stays without Compact now; a skipped compaction shows why with Try again', async ($, on) => {
  const w = world(on)
  await start($, w)
  w.tokens = 150_000
  await reply($, w)
  const busy = await mount($, 'desktop', true)
  expect((await busy.findAll({ type: 'Button' })).map(b => b.key), 'still shown, nothing that compacts mid-turn').toEqual(['after', 'notnow'])
  await busy.unmount()
  w.skip = 'a hook said no'
  await press($, w, 'now')
  const row = await shown($)
  expect(row.text, 'the reason').toContain('a hook said no')
  expect(row.keys, 'try again or dismiss').toEqual(['retry', 'dismiss'])
})

test('/compact-mod shows the row at any size; off in /mods it does nothing', async ($, on) => {
  const w = world(on)
  await start($, w)
  await $.command.run({ command: 'compact-mod', args: '' } as never)
  expect((await shown($)).keys, 'shown by the command at 25%').toEqual(['now', 'after', 'notnow'])

  w.files['~/.claude/mods/switches.json'] = JSON.stringify({ 'compact-mod': false })
  await w.clock.advance(3500)
  expect((await shown($)).keys, 'off clears it').toEqual([])
  const ran = (await $.command.run({ command: 'compact-mod', args: '' } as never)) as { text?: string }
  expect(ran.text ?? '', 'says it is off').toContain('off')
  w.tokens = 190_000
  await reply($, w)
  expect((await shown($)).keys, 'no row while off').toEqual([])
})

test('a second press while compacting does nothing; the armed row offers no Compact now mid-reply', async ($, on) => {
  const w = world(on)
  await start($, w)
  w.tokens = 150_000
  await reply($, w)
  await press($, w, 'after')
  const working = await mount($, 'desktop', true)
  expect((await working.findAll({ type: 'Button' })).map(b => b.key), 'only Cancel while Claude works').toEqual(['cancel'])
  await working.unmount()

  await press($, w, 'now')
  await press($, w, 'cancel').catch(() => undefined)
  expect(w.compacts.length, 'one compaction').toBe(1)
})

test('a compaction from elsewhere shows finished, and the line goes after the next reply', async ($, on) => {
  const w = world(on)
  await start($, w)
  w.tokens = 150_000
  await $.session.compact({ messages: [{ role: 'user', text: 'hi', toolUses: [] }], trigger: 'manual' } as never)
  await w.clock.advance(500)
  await w.clock.settle()
  expect((await shown($)).text, 'finished').toContain('from 150k to 20k tokens (10% context)')
  await reply($, w)
  expect((await shown($)).keys, 'gone').toEqual([])
})

test('a smaller auto-compact limit is the window measured against', async ($, on) => {
  const w = world(on)
  w.window = 1_000_000
  w.limit = 400_000
  w.tokens = 300_000
  await start($, w)
  await reply($, w)
  expect((await shown($)).text).toContain('~300k of 400k (75%)')
})
