import { expect, mock, test } from 'claude-code/testing'

type Body = Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>

// Windows hands paths over with backslashes; the checks below are written with slashes.
const unix = (p: string) => p.split(String.fromCharCode(92)).join('/')

for (const surface of ['desktop', 'terminal'] as const) {
  test(`counts down, goes cold, offers a handoff on a big chat (${surface})`, { timeoutMs: 30000 }, async ($, on) => {
    const files: Record<string, string> = {}
    // An older version saved the 60 s demo for every chat; a new chat must not use it.
    const store: Record<string, unknown> = { demo: true }
    on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
    on('turn.start', async () => ({}) as never)
    on('prompt.submit', async ($, e) => ({ text: (e as { text: string }).text }) as never)
    on('command.register', async () => ({ value: undefined }) as never)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('session.id', async () => ({ value: 'sid' }) as never)
    on('session.usage', async () => ({ value: { context: { tokens: 182_000, window: 1_000_000 } } }) as never)
    // This chat's transcript, <config>/projects/<folder>/sid.jsonl: its last reply wrote a 5 min cache.
    const transcript = `${JSON.stringify({ type: 'user' })}\n${JSON.stringify({ type: 'assistant', message: { usage: { cache_creation: { ephemeral_5m_input_tokens: 900, ephemeral_1h_input_tokens: 0 } } } })}\n`
    const isTranscript = (p: string) => p.endsWith('/projects/-Users-test-vault/sid.jsonl')
    on('process.run', async () => ({ value: { exitCode: 1, stdout: '', stderr: 'no process in this test' } }) as never)
    on('session.cwd', async () => ({ value: '/Users/test/vault' }) as never)
    on('session.messages', async () =>
      ({ value: [{ role: 'user', text: 'Build the newsletter', toolUses: [] }, { role: 'assistant', text: 'Done, it is in drafts.', toolUses: [] }] }) as never)
    on('fs.list', async ($, e) =>
      ({ value: unix((e as { path: string }).path).endsWith('/projects') ? [{ name: '-Users-test-vault', kind: 'dir' }] : [] }) as never)
    on('fs.stat', async ($, e) => ({ value: { size: isTranscript(unix((e as { path: string }).path)) ? transcript.length : 0 } }) as never)
    on('fs.exists', async ($, e) => {
      const p = unix((e as { path: string }).path)
      return { value: p in files || isTranscript(p) } as never
    })
    on('fs.read', async ($, e) => {
      const p = unix((e as { path: string }).path)
      return { value: isTranscript(p) ? transcript : (files[p] ?? '') } as never
    })
    on('fs.write', async ($, e) => {
      const { text } = e as { path: string; text: string }
      const path = unix((e as { path: string }).path)
      files[path] = text
      return { value: undefined } as never
    })
    on('store.get', async ($, e) => ({ value: store[(e as { key: string }).key] }) as never)
    on('store.set', async ($, e) => {
      const { key, value } = e as { key: string; value: unknown }
      store[key] = value
      return { value: undefined } as never
    })
    const toasts: string[] = []
    on('ui.toast', async ($, e) => {
      toasts.push((e as { text: string }).text)
      return { value: undefined } as never
    })
    on('turn.complete', async () => ({ text: '' }) as never)
    on('ui.render', { component: 'AbovePrompt' }, async ($, e) => {
      const { Text } = $.ui.resolve(e)
      return <Text>REST</Text>
    })
    const props = { isWorking: false, hasSurvey: false, maxRows: 10, bodyColumns: 100 } as never
    await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface, isInteractive: true } as never)

    let v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /starts after the first reply/ }), 'the row is there before the first reply').toBeDefined()

    await $.turn.complete({ answer: '' } as never)
    await clock.settle()
    await clock.advance(30_000)
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Cache\ warm/ }), 'warm with time left').toBeDefined()
    expect(await v.find({ text: /4:30/ }), '4:30 left after 30 s of a 5 min cache').toBeDefined()
    expect(await v.find({ text: /5 min cache/ }), 'says where the length comes from').toBeDefined()
    expect(store.demo, 'the old demo setting is cleared').toBe(false)
    expect(await v.find({ key: 'handoff' }), 'no handoff while warm').toBeUndefined()

    await clock.advance(5 * 60_000)
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Cache\ cold/ }), 'cold after 5 min').toBeDefined()
    expect(await v.find({ text: /182k tokens/ }), '182k tokens').toBeDefined()
    expect(await v.find({ key: 'keepwarm' }), 'no Keep warm on a cold cache').toBeUndefined()
    await v.press({ key: 'handoff' })
    const req = Object.keys(files).find(k => k.endsWith('/.claude/handoffs/.request-sid'))
    expect(req ?? '', 'handoff request file written').toContain('.request-sid')

    // Live status: while Refresh reports a step, the note under the button says which.
    const statusFile = (req ?? '').replace('.request-sid', '.status-sid')
    files[statusFile] = JSON.stringify({ at: clock.now(), phase: 'working', message: 'Refresh, step 2 of 5: Finding the files you used', stepAt: clock.now() })
    await clock.advance(2000)
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Finding the files you used/ }), 'live step shown').toBeDefined()
    // Refresh goes quiet: after 10 s the backup writes its own handoff.
    await clock.advance(9000)
    const backup = Object.keys(files).find(k => k.endsWith('-backup.md'))
    expect(backup, 'backup handoff written').toBeDefined()
    expect(files[backup!], 'backup holds what was asked').toContain('Build the newsletter')
    expect(files[backup!], 'backup holds the last reply').toContain('Done, it is in drafts.')
    const saved = toasts.filter(x => x.startsWith('Cache Clock: backup handoff saved'))
    expect(saved.length, 'one backup toast').toBe(1)
    expect(saved[0], 'file name and size').toMatch(/-backup\.md \((\d+ bytes|\d+\.\d KB)\)/)
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Copied to your clipboard|Copy failed/ }), 'the note says so').toBeDefined()

    await v.press({ key: 'hide' })
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ key: 'hide' }), 'hidden').toBeUndefined()
    expect(Object.keys(files).some(k => k.endsWith('/.claude/mods/switches.json')), 'Hide saves nothing').toBe(false)

    // Hidden through this reply, back with the next message.
    await $.turn.complete({ answer: '' } as never)
    await clock.settle()
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ key: 'hide' }), 'still hidden after the reply').toBeUndefined()
    await $.prompt.submit({ text: 'next', origin: { kind: 'composer' } } as never)
    await clock.settle()
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ key: 'hide' }), 'back with the next message').toBeDefined()
  })
}

for (const surface of ['desktop', 'terminal'] as const) {
  test(`clearing the hidden flag draws the clock again (${surface})`, { timeoutMs: 30000 }, async ($, on) => {
    const files: Record<string, string> = {}
    let flag = JSON.stringify({ 'cache-clock:hidden': true })
    const isSwitches = (e: unknown) => unix((e as { path: string }).path).endsWith('/.claude/mods/switches.json')
    on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
    on('turn.start', async () => ({}) as never)
    on('command.register', async () => ({ value: undefined }) as never)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('session.id', async () => ({ value: 'sid' }) as never)
    on('session.usage', async () => ({ value: { context: { tokens: 182_000, window: 1_000_000 } } }) as never)
    on('process.run', async () => ({ value: { exitCode: 0, stdout: '5m\n', stderr: '' } }) as never)
    on('fs.exists', async ($, e) => ({ value: isSwitches(e) ? flag !== '' : unix((e as { path: string }).path) in files }) as never)
    on('fs.read', async ($, e) => ({ value: isSwitches(e) ? flag : (files[unix((e as { path: string }).path)] ?? '') }) as never)
    on('fs.write', async ($, e) => {
      const { text } = e as { path: string; text: string }
      const path = unix((e as { path: string }).path)
      if (isSwitches(e)) flag = text
      else files[path] = text
      return { value: undefined } as never
    })
    on('store.get', async () => ({ value: undefined }) as never)
    on('store.set', async () => ({ value: undefined }) as never)
    on('turn.complete', async () => ({ text: '' }) as never)
    on('ui.render', { component: 'AbovePrompt' }, async ($, e) => {
      const { Text } = $.ui.resolve(e)
      return <Text>REST</Text>
    })
    const props = { isWorking: false, hasSurvey: false, maxRows: 10, bodyColumns: 100 } as never
    await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface, isInteractive: true } as never)
    await $.turn.complete({ answer: '' } as never)
    await clock.settle()
    let v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Cache\ warm/ }), 'hidden while the flag is set').toBeUndefined()
    expect(await v.find({ text: 'REST' }), 'other bands still draw').toBeDefined()

    // /mods (or another chat) clears the flag: the 3 s poll brings the clock back.
    flag = '{}'
    await clock.advance(3100)
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Cache\ warm/ }), 'clock back').toBeDefined()

    // /cacheclock hide, then /cacheclock shows it again; each reply names the way back.
    let said = JSON.stringify(await $.command.run({ command: 'cacheclock', args: 'hide' } as never))
    expect(said, 'hide reply').toContain('Cache Clock hidden')
    expect(said, 'hide reply names the way back').toContain('/cacheclock or open /mods')
    expect(JSON.parse(flag), 'flag set by /cacheclock hide').toEqual({ 'cache-clock:hidden': true })
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Cache\ warm/ }), 'hidden by the command').toBeUndefined()
    said = JSON.stringify(await $.command.run({ command: 'cacheclock', args: '' } as never))
    expect(said, 'show reply').toContain('Cache Clock is on')
    expect(JSON.parse(flag), 'flag cleared by /cacheclock').toEqual({})
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Cache\ warm/ }), 'shown by the command').toBeDefined()
  })
}

for (const surface of ['desktop', 'terminal'] as const) {
  test(`draws nothing of its own when switched off in /mods (${surface})`, { timeoutMs: 30000 }, async ($, on) => {
    let switches = ''
    const isSwitches = (e: unknown) => unix((e as { path: string }).path).endsWith('/.claude/mods/switches.json')
    on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
    on('turn.start', async () => ({}) as never)
    on('command.register', async () => ({ value: undefined }) as never)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('session.id', async () => ({ value: 'sid' }) as never)
    on('session.usage', async () => ({ value: { context: { tokens: 182_000, window: 1_000_000 } } }) as never)
    on('process.run', async () => ({ value: { exitCode: 0, stdout: '5m\n', stderr: '' } }) as never)
    on('fs.exists', async ($, e) => ({ value: isSwitches(e) && switches !== '' }) as never)
    on('fs.read', async ($, e) => ({ value: isSwitches(e) ? switches : '' }) as never)
    on('fs.write', async () => ({ value: undefined }) as never)
    on('store.get', async () => ({ value: undefined }) as never)
    on('store.set', async () => ({ value: undefined }) as never)
    on('turn.complete', async () => ({ text: '' }) as never)
    on('ui.render', { component: 'AbovePrompt' }, async ($, e) => {
      const { Text } = $.ui.resolve(e)
      return <Text>REST</Text>
    })
    const props = { isWorking: false, hasSurvey: false, maxRows: 10, bodyColumns: 100 } as never
    await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface, isInteractive: true } as never)
    await $.turn.complete({ answer: '' } as never)
    await clock.settle()
    let v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Cache\ warm/ }), 'clock shows while on').toBeDefined()

    switches = JSON.stringify({ 'cache-clock': false })
    await clock.advance(3100)
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ key: 'hide' }), 'no clock when off').toBeUndefined()
    expect(await v.find({ text: 'REST' }), 'other bands still draw').toBeDefined()
    const said = await $.command.run({ command: 'cacheclock', args: '' } as never)
    expect(JSON.stringify(said), 'the command says it is off').toContain('Turn it on with /mods')
  })
}

for (const surface of ['desktop', 'terminal'] as const) {
  test(`keep warm: the button turns it on, a ping fires before expiry, a prompt stops it (${surface})`, { timeoutMs: 60000 }, async ($, on) => {
    on('prompt.submit', async ($, e) => ({ text: (e as { text: string }).text }) as never)
    const files: Record<string, string> = {}
    const toasts: string[] = []
    const forks: string[] = []
    on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
    on('turn.start', async () => ({}) as never)
    on('command.register', async () => ({ value: undefined }) as never)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('session.id', async () => ({ value: 'sid' }) as never)
    on('session.usage', async () => ({ value: { context: { tokens: 182_000, window: 1_000_000 } } }) as never)
    // This chat's transcript, <config>/projects/<folder>/sid.jsonl: its last reply wrote a 5 min cache.
    const transcript = `${JSON.stringify({ type: 'user' })}\n${JSON.stringify({ type: 'assistant', message: { usage: { cache_creation: { ephemeral_5m_input_tokens: 900, ephemeral_1h_input_tokens: 0 } } } })}\n`
    const isTranscript = (p: string) => p.endsWith('/projects/-Users-test-vault/sid.jsonl')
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
      return { value: isTranscript(p) ? transcript : (files[p] ?? '') } as never
    })
    on('fs.write', async ($, e) => {
      const { text } = e as { path: string; text: string }
      const path = unix((e as { path: string }).path)
      files[path] = text
      return { value: undefined } as never
    })
    on('store.get', async () => ({ value: undefined }) as never)
    on('store.set', async () => ({ value: undefined }) as never)
    on('ui.toast', async ($, e) => {
      toasts.push((e as { text: string }).text)
      return { value: undefined } as never
    })
    on('model.fork', async ($, e) => {
      forks.push((e as { prompt: string }).prompt)
      return { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 182_000, cache_creation_input_tokens: 0 } } } as never
    })
    on('turn.complete', async () => ({ text: '' }) as never)
    on('ui.render', { component: 'AbovePrompt' }, async ($, e) => {
      const { Text } = $.ui.resolve(e)
      return <Text>REST</Text>
    })
    const props = { isWorking: false, hasSurvey: false, maxRows: 10, bodyColumns: 120 } as never
    await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface, isInteractive: true } as never)
    await $.turn.complete({ answer: '' } as never)
    await clock.settle()

    let v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Each ping reads the chat from cache/ }), 'the tip line is gone').toBeUndefined()
    expect(await v.find({ text: /Reply now and/ }), 'the reply-now line is gone').toBeUndefined()
    expect(await v.find({ text: /\$/ }), 'no money amounts').toBeUndefined()
    await v.press({ key: 'keepwarm' })
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Keeping warm · first ping in 4:15/ }), 'on, first ping 45 s before the end').toBeDefined()

    // 4 min in: 60 s left, still too early.
    await clock.advance(4 * 60_000)
    expect(forks.length, 'no ping with 60 s left').toBe(0)
    // 45 s before the end: one ping, with the tiny prompt.
    await clock.advance(16_000)
    await clock.settle()
    expect(forks.length, 'one ping before expiry').toBe(1)
    expect(forks[0], 'the tiny prompt').toBe('Reply with the single word: ok')
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Keeping warm · ping 1 · next in 4:1\d · last ping read 182k cached tokens/ }), 'band after the ping').toBeDefined()
    expect(await v.find({ text: /Cache warm/ }), 'the clock went back to a full cache').toBeDefined()
    expect(await v.find({ text: /4:[45]\d/ }), 'close to 5:00 left again').toBeDefined()
    const logPath = Object.keys(files).find(k => k.endsWith('/.claude/mods-logs/cache-clock.log')) ?? ''
    expect(files[logPath] ?? '', 'the ping is logged').toContain('ping 1: cache read 182000, cache write 0, error none')

    // The next ping comes one cycle later: about 4:15 after the first.
    await clock.advance(4 * 60_000 + 16_000)
    await clock.settle()
    expect(forks.length, 'a second ping one cycle later').toBe(2)

    // Its own command does not stop it; a real prompt does.
    await $.prompt.submit({ text: '/keepwarm' } as never)
    await clock.settle()
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Keeping warm/ }), 'still on after its own command').toBeDefined()
    await $.prompt.submit({ text: 'back again' } as never)
    await clock.settle()
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Keeping warm/ }), 'stopped by a prompt').toBeUndefined()
    expect(toasts.join(' '), 'the toast says why').toContain('you sent a message')
    await clock.advance(10 * 60_000)
    expect(forks.length, 'no more pings once stopped').toBe(2)
  })
}

for (const surface of ['desktop', 'terminal'] as const) {
  test(`keep warm stops by itself after 65 pings, and says when the cache had gone cold (${surface})`, { timeoutMs: 120000 }, async ($, on) => {
    const files: Record<string, string> = {}
    const store: Record<string, unknown> = {}
    const toasts: string[] = []
    let forks = 0
    let cold = false
    on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
    on('turn.start', async () => ({}) as never)
    on('command.register', async () => ({ value: undefined }) as never)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('session.id', async () => ({ value: 'sid' }) as never)
    on('session.usage', async () => ({ value: { context: { tokens: 182_000, window: 1_000_000 } } }) as never)
    // This chat's transcript, <config>/projects/<folder>/sid.jsonl: its last reply wrote a 5 min cache.
    const transcript = `${JSON.stringify({ type: 'user' })}\n${JSON.stringify({ type: 'assistant', message: { usage: { cache_creation: { ephemeral_5m_input_tokens: 900, ephemeral_1h_input_tokens: 0 } } } })}\n`
    const isTranscript = (p: string) => p.endsWith('/projects/-Users-test-vault/sid.jsonl')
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
      return { value: isTranscript(p) ? transcript : (files[p] ?? '') } as never
    })
    on('fs.write', async ($, e) => {
      const { text } = e as { path: string; text: string }
      const path = unix((e as { path: string }).path)
      files[path] = text
      return { value: undefined } as never
    })
    on('store.get', async ($, e) => ({ value: store[(e as { key: string }).key] }) as never)
    on('store.set', async ($, e) => {
      const { key, value } = e as { key: string; value: unknown }
      store[key] = value
      return { value: undefined } as never
    })
    on('ui.toast', async ($, e) => {
      toasts.push((e as { text: string }).text)
      return { value: undefined } as never
    })
    on('model.fork', async () => {
      forks += 1
      const usage = cold
        ? { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 182_000 }
        : { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 182_000, cache_creation_input_tokens: 0 }
      return { value: { isAnswered: true, text: 'ok', usage } } as never
    })
    on('turn.complete', async () => ({ text: '' }) as never)
    on('ui.render', { component: 'AbovePrompt' }, async ($, e) => {
      const { Text } = $.ui.resolve(e)
      return <Text>REST</Text>
    })
    const props = { isWorking: false, hasSurvey: false, maxRows: 10, bodyColumns: 120 } as never
    await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface, isInteractive: true } as never)
    // The 60 s demo cache pings every 15 s, so 65 pings fit well inside the 4 hour cap.
    await $.command.run({ command: 'cacheclock', args: 'demo' } as never)
    const early = JSON.stringify(await $.command.run({ command: 'keepwarm', args: '' } as never))
    expect(early, 'nothing to keep warm before the first reply').toContain("can't start yet")
    await $.turn.complete({ answer: '' } as never)
    await clock.settle()
    const said = JSON.stringify(await $.command.run({ command: 'keepwarm', args: '' } as never))
    expect(said, '/keepwarm turns it on').toContain('Keep warm is on')

    // A cache write in place of a read is said plainly.
    cold = true
    for (let i = 0; i < 16; i++) await clock.advance(1000)
    await clock.settle()
    expect(forks, 'first ping').toBe(1)
    let v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /the cache had gone cold, so ping 1 wrote 182k tokens to it again/ }), 'cold write said plainly').toBeDefined()
    cold = false

    for (let i = 0; i < 1300 && forks < 66; i++) await clock.advance(1000)
    await clock.settle()
    expect(forks, 'exactly 65 pings').toBe(65)
    expect(toasts.join(' '), 'the stop toast names the cap').toContain('after 65 pings')
    expect(toasts, 'a cold ping says it wrote').toContain('Cache Clock: ping 1 found the cache cold and wrote 182k tokens to it again')
    expect(toasts, 'a warm ping says what it read').toContain('Cache Clock: ping 2 kept the cache warm, read 182k cached tokens instead of rewriting them (about a tenth of the cost of a cold rewrite)')
    expect(toasts.filter(x => /ping \d+ (kept|found)/.test(x)).length, 'one per ping, the last one is the summary').toBe(64)
    const summary = toasts.filter(x => x.includes('Pings made'))
    expect(summary.length, 'one summary').toBe(1)
    expect(summary[0], 'pings and total read').toContain(`Pings made: 65, read ${64 * 182}k cached tokens in total.`)
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Keeping warm/ }), 'off after the cap').toBeUndefined()
    expect(await v.find({ key: 'keepwarm' }), 'stopped, and cold by now, so no button').toBeUndefined()

    // /keepwarm toggles; /keepwarm off stops it.
    await $.command.run({ command: 'keepwarm', args: '' } as never)
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Keeping warm/ }), 'on again').toBeDefined()
    const offSaid = JSON.stringify(await $.command.run({ command: 'keepwarm', args: 'off' } as never))
    expect(offSaid, '/keepwarm off').toContain('Keep warm is off')
    v = await $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props })
    expect(await v.find({ text: /Keeping warm/ }), 'off by the command').toBeUndefined()
  })
}

for (const surface of ['desktop', 'terminal'] as const) {
  test(`keep warm stops when Cache Clock is switched off in /mods (${surface})`, { timeoutMs: 30000 }, async ($, on) => {
    let switches = ''
    const toasts: string[] = []
    let forks = 0
    const isSwitches = (e: unknown) => unix((e as { path: string }).path).endsWith('/.claude/mods/switches.json')
    on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
    on('turn.start', async () => ({}) as never)
    on('command.register', async () => ({ value: undefined }) as never)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('session.id', async () => ({ value: 'sid' }) as never)
    on('session.usage', async () => ({ value: { context: { tokens: 182_000, window: 1_000_000 } } }) as never)
    on('process.run', async () => ({ value: { exitCode: 0, stdout: '5m\n', stderr: '' } }) as never)
    on('fs.exists', async ($, e) => ({ value: isSwitches(e) && switches !== '' }) as never)
    on('fs.read', async ($, e) => ({ value: isSwitches(e) ? switches : '' }) as never)
    on('fs.write', async () => ({ value: undefined }) as never)
    on('store.get', async () => ({ value: undefined }) as never)
    on('store.set', async () => ({ value: undefined }) as never)
    on('ui.toast', async ($, e) => {
      toasts.push((e as { text: string }).text)
      return { value: undefined } as never
    })
    on('model.fork', async () => {
      forks += 1
      return { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } } } as never
    })
    on('turn.complete', async () => ({ text: '' }) as never)
    on('ui.render', { component: 'AbovePrompt' }, async ($, e) => {
      const { Text } = $.ui.resolve(e)
      return <Text>REST</Text>
    })
    await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface, isInteractive: true } as never)
    await $.turn.complete({ answer: '' } as never)
    await clock.settle()
    await $.command.run({ command: 'keepwarm', args: '' } as never)
    switches = JSON.stringify({ 'cache-clock': false })
    await clock.advance(3100)
    expect(toasts.join(' '), 'the toast says it was turned off').toContain('turned off in /mods')
    await clock.advance(10 * 60_000)
    expect(forks, 'no ping while off').toBe(0)
    const said = JSON.stringify(await $.command.run({ command: 'keepwarm', args: '' } as never))
    expect(said, '/keepwarm says it is off').toContain('Turn it on with /mods')
  })
}

type $T = Parameters<Body>[0]
function coldWorld(on: Parameters<Body>[1], tokens: number, hidden = false) {
  const w = { sent: [] as string[], box: '', canFill: true, toasts: [] as string[] }
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.env(on, { HOME: '/home/u' })
  const isSwitches = (e: unknown) => unix((e as { path: string }).path).endsWith('/.claude/mods/switches.json')
  on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
  on('command.register', async () => ({ value: undefined }) as never)
  on('session.id', async () => ({ value: 'sid' }) as never)
  on('session.usage', async () => ({ value: { context: { tokens, window: 1_000_000 } } }) as never)
  on('process.run', async () => ({ value: { exitCode: 1, stdout: '', stderr: '' } }) as never)
  on('fs.list', async () => ({ value: [] }) as never)
  on('fs.exists', async ($, e) => ({ value: hidden && isSwitches(e) }) as never)
  on('fs.read', async ($, e) => ({ value: isSwitches(e) ? '{"cache-clock:hidden": true}' : '' }) as never)
  on('fs.write', async () => ({ value: undefined }) as never)
  on('store.get', async () => ({ value: undefined }) as never)
  on('turn.complete', async () => ({ text: '' }) as never)
  on('prompt.read', async () => ({ value: { text: w.box, cursor: 0 } }) as never)
  on('prompt.fill', async ($, e) => {
    if (w.canFill) w.box = e.text
    return { isFilled: w.canFill } as never
  })
  on('prompt.submit', async ($, e) => {
    w.sent.push(e.text)
    return { text: e.text }
  })
  on('ui.render', async () => ({ type: 'Box', props: {}, children: [] }) as never)
  on('ui.toast', async ($, e) => {
    w.toasts.push((e as { text: string }).text)
    return { value: undefined } as never
  })
  return { w, clock }
}
const say = async ($: $T, text: string, kind = 'composer') =>
  (await $.prompt.submit({ text, origin: { kind }, wait: false } as never)) as { drop?: string }
const bandProps = { isWorking: false, hasSurvey: false, maxRows: 10, bodyColumns: 100 } as never
async function reply($: $T, clock: ReturnType<typeof coldWorld>['clock'], surface: 'desktop' | 'terminal') {
  await $.session.start({ source: 'startup', cwd: '/x', surface, isInteractive: true } as never)
  await $.turn.complete({ answer: '' } as never)
  await clock.settle()
}
const band = ($: $T, surface: 'desktop' | 'terminal') => $.ui.mount({ plugin: 'cache-clock', surface, component: 'AbovePrompt', props: bandProps })

for (const surface of ['desktop', 'terminal'] as const) {
  test(`a cold send is held in the row, and Send anyway sends it (${surface})`, { timeoutMs: 30000 }, async ($, on) => {
    const { w, clock } = coldWorld(on, 182_000, true)
    await reply($, clock, surface)
    expect((await say($, 'warm one')).drop, 'warm goes straight through').toBeUndefined()
    await clock.advance(6 * 60_000)
    expect((await say($, '/mods')).drop, 'commands are never held').toBeUndefined()
    expect((await say($, 'cold one')).drop !== undefined, 'cold is held').toBe(true)
    expect(w.sent).toEqual(['warm one', '/mods'])
    expect(w.box, 'the text stays in the box').toBe('cold one')
    expect(w.toasts, 'one toast for the one hold').toEqual(['Cache Clock: held your message, the cache is cold. Sending it cold rewrites 182k tokens'])
    let v = await band($, surface)
    expect(await v.find({ text: /Cache cold, not sent/ }), 'asked in the row, even with the clock hidden').toBeDefined()
    expect(await v.find({ key: 'handoff' }), 'a big chat can hand off').toBeDefined()
    await v.press({ key: 'send' })
    await clock.settle()
    expect(w.sent).toEqual(['warm one', '/mods', 'cold one'])
    expect(w.box).toBe('')
    v = await band($, surface)
    expect(await v.find({ key: 'send' }), 'the row is gone').toBeUndefined()
  })
}

test("Don't send keeps the text and asks again; sending twice is a yes", { timeoutMs: 30000 }, async ($, on) => {
  const { w, clock } = coldWorld(on, 90_000)
  await reply($, clock, 'desktop')
  await clock.advance(6 * 60_000)
  await say($, 'first')
  const v = await band($, 'desktop')
  await v.press({ key: 'keep' })
  expect(w.sent).toEqual([])
  expect(w.box).toBe('first')
  expect((await say($, 'first')).drop !== undefined, 'asked again').toBe(true)
  expect((await say($, 'first')).drop, 'sent again from the box').toBeUndefined()
  expect(w.sent).toEqual(['first'])
})

test('small chats, background prompts and a session with no box are never held', { timeoutMs: 30000 }, async ($, on) => {
  const { w, clock } = coldWorld(on, 90_000)
  await reply($, clock, 'desktop')
  await clock.advance(6 * 60_000)
  expect((await say($, 'from a task', 'task-notification')).drop).toBeUndefined()
  w.canFill = false
  expect((await say($, 'no box')).drop).toBeUndefined()
})

test('under 50k tokens a cold send goes straight through', { timeoutMs: 30000 }, async ($, on) => {
  const { w, clock } = coldWorld(on, 20_000)
  await reply($, clock, 'desktop')
  await clock.advance(6 * 60_000)
  expect((await say($, 'small')).drop).toBeUndefined()
  expect(w.sent).toEqual(['small'])
})

// Keep warm must never pay for rewrites nobody asked for.
async function warmWorld($: $T, on: Parameters<Body>[1], ping: (n: number) => 'read' | 'write' | 'fail') {
  const { w, clock } = coldWorld(on, 182_000)
  const seen = { forks: 0 }
  on('store.set', async () => ({ value: undefined }) as never)
  on('store.delete', async () => ({ value: undefined }) as never)
  on('store.keys', async () => ({ value: [] }) as never)
  on('model.fork', async () => {
    const kind = ping(++seen.forks)
    if (kind === 'fail') return { value: { isAnswered: false, reason: 'api-error', error: 'overloaded', status: 529 } } as never
    const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: kind === 'read' ? 182_000 : 0, cache_creation_input_tokens: kind === 'write' ? 182_000 : 0 }
    return { value: { isAnswered: true, text: 'ok', usage } } as never
  })
  await reply($, clock, 'desktop')
  await $.command.run({ command: 'cacheclock', args: 'demo' } as never)
  const run = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) await clock.advance(1000)
    await clock.settle()
  }
  const warm = () => $.command.run({ command: 'keepwarm', args: '' } as never)
  return { w, seen, run, warm }
}

test('keep warm stops after two pings in a row find the cache cold', { timeoutMs: 30000 }, async ($, on) => {
  const { w, seen, run, warm } = await warmWorld($, on, () => 'write')
  await warm()
  await run(120)
  expect(seen.forks, 'two paid rewrites, no more').toBe(2)
  expect(w.toasts.join(' ')).toContain('two pings in a row found the cache cold')
})

test('pressed on a cold cache, keep warm rewrites it once and carries on', { timeoutMs: 30000 }, async ($, on) => {
  const { seen, run, warm } = await warmWorld($, on, n => (n === 1 ? 'write' : 'read'))
  await run(90)
  await warm()
  await run(40)
  expect(seen.forks, 'the rewrite, then ordinary pings').toBeGreaterThan(1)
})

test('a cache that went cold while keep warm was on is not written again', { timeoutMs: 30000 }, async ($, on) => {
  // Turned on with 10 s left: the ping fails, and the retry 20 s later would find the cache run out.
  const { seen, run, warm } = await warmWorld($, on, n => (n === 1 ? 'fail' : 'write'))
  await run(50)
  await warm()
  await run(120)
  expect(seen.forks, 'no ping once cold').toBe(1)
  const v = await band($, 'desktop')
  expect(await v.find({ text: /Keeping warm/ }), 'keep warm is off').toBeUndefined()
})
