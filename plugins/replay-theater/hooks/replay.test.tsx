import { expect, mock, test } from 'claude-code/testing'

const unix = (p: string) => p.split(String.fromCharCode(92)).join('/')

for (const surface of ['desktop', 'terminal'] as const) {
  test(`Hide on the replay row takes it away in every chat (${surface})`, { timeoutMs: 30000 }, async ($, on) => {
    const files: Record<string, string> = {}
    mock.env(on, { HOME: '/home/u' })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
    on('session.id', async () => ({ value: 'sid' }) as never)
    on('command.register', async () => ({ value: undefined }) as never)
    on('process.run', async () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }) as never)
    on('fs.exists', async ($, e) => ({ value: unix((e as { path: string }).path) in files }) as never)
    on('fs.read', async ($, e) => ({ value: files[unix((e as { path: string }).path)] ?? '' }) as never)
    on('fs.write', async ($, e) => {
      const { path, text } = e as { path: string; text: string }
      files[unix(path)] = text
      return { value: undefined } as never
    })
    on('tool.call', async () => ({ result: {}, text: 'ok' }) as never)
    on('turn.start', async () => ({}) as never)
    on('turn.complete', async () => ({ text: '' }) as never)
    on('ui.render', { component: 'AbovePrompt' }, async ($, e) => {
      const { Text } = $.ui.resolve(e)
      return <Text>REST</Text>
    })
    const props = { isWorking: false, hasSurvey: false, maxRows: 10, bodyColumns: 120 } as never
    const band = () => $.ui.mount({ plugin: 'replay-theater', surface, component: 'AbovePrompt', props })

    await $.session.start({ source: 'startup', cwd: '/home/u/p', surface, isInteractive: true } as never)
    await $.tool.call({ tool: 'Edit', file_path: '/home/u/p/a.ts', old_string: 'a', new_string: 'b' } as never)
    await $.turn.complete({ answer: '' } as never)
    await clock.settle()

    let v = await band()
    expect(await v.find({ key: 'open-replay' }), 'the row shows').toBeDefined()
    await v.press({ key: 'hide-replay' })
    v = await band()
    expect(await v.find({ key: 'open-replay' }), 'hidden').toBeUndefined()
    expect(await v.find({ text: /REST/ }), 'the other rows stay').toBeDefined()
    const saved = Object.entries(files).find(([k]) => k.endsWith('/.claude/mods/switches.json'))
    expect(saved?.[1] ?? Object.keys(files).join(), 'kept for every chat').toContain('"replay-theater:hidden": true')
  })
}

test('the pane shows every changed line, with numbers, and opens the file', { timeoutMs: 30000 }, async ($, on) => {
  const calls: Record<string, unknown>[] = []
  const lines = Array.from({ length: 55 }, (_, i) => `row ${i + 1}`)
  mock.env(on, { HOME: '/home/u' })
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
  on('session.id', async () => ({ value: 'sid' }) as never)
  on('command.register', async () => ({ value: undefined }) as never)
  on('fs.exists', async () => ({ value: false }) as never)
  on('fs.read', async () => ({ value: '' }) as never)
  on('tool.call', async ($, e) => {
    calls.push(e as never)
    return { result: {}, text: 'ok' } as never
  })
  on('turn.complete', async () => ({ text: '' }) as never)

  await $.session.start({ source: 'startup', cwd: '/home/u/p', surface: 'desktop', isInteractive: true } as never)
  await $.tool.call({ tool: 'Write', file_path: '/home/u/p/a.py', content: lines.join('\n') } as never)
  await $.turn.complete({ answer: '' } as never)
  await clock.settle()

  const props = { bodyColumns: 60, scroll: { top: 0, bodyRows: 24 } } as never
  const v = await $.ui.mount({ plugin: 'replay-theater', surface: 'desktop', component: 'Pane', requestId: 'replay-theater', props })
  expect(await v.find({ text: /lines 1-20 of 55/ }), 'a window as tall as the pane').toBeDefined()
  for (let i = 0; i < 3; i++) await v.press({ key: 'down' })
  expect(await v.find({ text: /55 \+ row 55/ }), 'scrolls to the last line').toBeDefined()
  expect(await v.find({ text: /lines 36-55 of 55/ }), 'the window stays full at the end').toBeDefined()
  expect(await v.find({ key: 'close' }), 'no Close button in the pane').toBeUndefined()
  await v.press({ key: 'open-file' })
  const opened = calls.find((c) => c.tool === 'mcp__ccd_view__show_pane')
  expect(opened?.path).toBe('/home/u/p/a.py')
  expect(opened?.line).toBe(1)
})

test('the Replay button closes the tabs in front of the Plugin tab', { timeoutMs: 30000 }, async ($, on) => {
  const shut: unknown[] = []
  mock.env(on, { HOME: '/home/u' })
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
  on('session.id', async () => ({ value: 'sid' }) as never)
  on('command.register', async () => ({ value: undefined }) as never)
  on('fs.exists', async () => ({ value: false }) as never)
  on('fs.read', async () => ({ value: '' }) as never)
  on('ui.open', async () => ({ value: { isPlaced: true } }) as never)
  on('tool.call', async ($, e) => {
    const call = e as unknown as { tool: string; pane?: string }
    if (call.tool === 'mcp__ccd_view__close_pane') shut.push(call.pane)
    if (call.tool !== 'mcp__ccd_view__get_layout') return { result: {}, text: 'ok' } as never
    // A file tab is in front until it is closed; then the Plugin tab shows.
    const tabs = shut.length ? [{ pane: 'other', shown: true }] : [{ pane: 'other', shown: false }, { pane: 'file', shown: true }]
    return { result: {}, text: JSON.stringify({ tabs }) } as never
  })
  on('turn.complete', async () => ({ text: '' }) as never)
  on('ui.render', { component: 'AbovePrompt' }, async ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>REST</Text>
  })

  await $.session.start({ source: 'startup', cwd: '/home/u/p', surface: 'desktop', isInteractive: true } as never)
  await $.tool.call({ tool: 'Edit', file_path: '/home/u/p/a.ts', old_string: 'a', new_string: 'b' } as never)
  await $.turn.complete({ answer: '' } as never)
  await clock.settle()

  const props = { isWorking: false, hasSurvey: false, maxRows: 10, bodyColumns: 120 } as never
  const v = await $.ui.mount({ plugin: 'replay-theater', surface: 'desktop', component: 'AbovePrompt', props })
  const pressed = v.press({ key: 'open-replay' })
  await clock.advance(500)
  await pressed
  await clock.settle()
  expect(shut, 'only the tab in front was closed').toEqual(['file'])
})
