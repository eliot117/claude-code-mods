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
