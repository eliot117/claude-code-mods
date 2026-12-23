import { expect, mock, test } from 'claude-code/testing'

// The /mods switch, the side pane and /browser-boost-mod (added for this mods pack).
const props = { title: 'Browser Boost', isFocused: false, bodyColumns: 50, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } as never
const SHOT = 'mcp__Claude_Browser__computer'

type Opts = { switches?: Record<string, unknown> | null; openRequest?: boolean }

// The hooks that stand for the engine. Returns the panes opened, the browser calls seen and the request state.
function engine(on: any, { switches = null, openRequest = false }: Opts = {}) {
  const opened: string[] = []
  const seen: Record<string, unknown>[] = []
  const req = { pending: openRequest }
  on('session.start', async (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.id', async () => ({ value: 'sid-1' }))
  on('command.register', async () => ({ value: undefined }))
  on('command.run', async () => ({ text: '' }))
  on('tool.call', async (_: unknown, e: any) => {
    seen.push(e)
    return { result: 'ok' }
  })
  on('ui.open', async (_: unknown, e: any) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', async () => ({ value: undefined }))
  on('ui.status', async () => ({ value: undefined }))
  on('clock.every', async () => ({ value: undefined }))
  on('fs.exists', async (_: unknown, e: any) => {
    const p = String(e.path).replace(/\\/g, '/')
    if (p.endsWith('/mods/.open-browser-boost-sid-1')) return { value: req.pending }
    return { value: switches !== null && p.endsWith('switches.json') }
  })
  on('fs.read', async () => ({ value: JSON.stringify(switches ?? {}) }))
  on('process.run', async (_: unknown, e: any) => {
    // Only the delete (rm -f on Mac/Linux) clears the request; uname is the system check.
    // On Windows the delete is a PowerShell Remove-Item of MODS_PATH.
    const argv = (e.argv ?? e.command ?? e.args ?? []) as string[]
    if (argv[0] === 'rm' || (argv[0] === 'powershell.exe' && String(e.env?.MODS_PATH ?? '').includes('.open-browser-boost'))) req.pending = false
    return { value: { exitCode: 0, stdout: argv[0] === 'uname' ? 'Darwin\n' : '', stderr: '' } }
  })
  mock.env(on, {})
  return { opened, seen, req }
}

const mount = ($: any) => $.ui.mount({ plugin: 'browser-boost', surface: 'terminal', component: 'Pane', requestId: 'browser-boost', props })
const start = ($: any) => $.session.start({ source: 'startup', cwd: '/', surface: 'terminal', isInteractive: true } as never)
const command = async ($: any) => String(((await $.command.run({ command: 'browser-boost-mod', args: '', origin: { kind: 'composer' } } as never)) as { text?: string }).text)

test('/browser-boost-mod opens the pane, which counts this chat\'s browser calls', async ($, on) => {
  const { opened, seen } = engine(on)
  await start($)
  expect(await command($)).toContain('opened')
  expect(opened).toEqual(['browser-boost'])
  await $.tool.call({ tool: SHOT, action: 'screenshot' } as never)
  expect(seen[0]?.scale, 'on: default scale added').toBe(0.6)
  const ui = await mount($)
  expect(await ui.find({ text: 'Browser calls' }), 'the calls row').toBeDefined()
  expect(await ui.find({ text: /computer · screenshot scaled down/ }), 'the recent call').toBeDefined()
  await ui.unmount()
})

test('hidden in /mods, the command does not open the pane, but calls still get boosted', async ($, on) => {
  const { opened, seen } = engine(on, { switches: { 'browser-boost:hidden': true } })
  await start($)
  expect(await command($)).toContain('hidden')
  expect(opened).toEqual([])
  await $.tool.call({ tool: SHOT, action: 'screenshot' } as never)
  expect(seen[0]?.scale, 'still on, so still scaled').toBe(0.6)
})

test('the /mods Open request opens the pane once and is removed', async ($, on) => {
  const { opened, req } = engine(on, { openRequest: true })
  await start($)
  expect(opened).toEqual(['browser-boost'])
  expect(req.pending, 'request file removed').toBe(false)
})

test('switched off in /mods, it adds no playbook, leaves calls alone and opens no pane', async ($, on) => {
  const { opened, seen } = engine(on, { switches: { 'browser-boost': false } })
  await start($)
  await $.tool.call({ tool: SHOT, action: 'screenshot' } as never)
  expect(seen.length, 'the call went through').toBe(1)
  expect(seen[0]?.scale, 'no default scale while off').toBe(undefined)
  expect(await command($)).toContain('off')
  expect(opened).toEqual([])
  const ui = await mount($)
  expect(await ui.find({ text: /Browser Boost is off/ })).toBeDefined()
  await ui.unmount()
})
