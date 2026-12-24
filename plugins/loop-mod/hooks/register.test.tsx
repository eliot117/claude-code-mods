import { expect, mock, test } from 'claude-code/testing'
import { cycleSvg } from './art'
import { fireAfter, nextCron, promptOf } from './loop'

const props = { title: 'Loop', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } as never
const START = new Date(2026, 11, 8, 21, 0).getTime()

// The hooks that stand for the engine.
function engine(on: any, results: Record<string, unknown> = {}, toasts: string[] = []) {
  const opened: string[] = []
  on('ui.toast', async (_: unknown, e: any) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('session.start', async (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.id', async () => ({ value: 'sid-1' }))
  on('command.register', async () => ({ value: undefined }))
  on('command.run', async () => ({ text: '' }))
  on('prompt.submit', async (_: unknown, e: any) => ({ text: e.text }))
  on('turn.start', async (_: unknown, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', async (_: unknown, e: any) => ({ text: e.answer }))
  on('tool.call', async (_: unknown, e: any) => (e.command === 'refuse' || e.reason === 'refuse' ? { deny: 'no' } : { result: results[e.tool] ?? {} }))
  on('ui.open', async (_: unknown, e: any) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', async () => ({ value: undefined }))
  on('fs.exists', async () => ({ value: false }))
  mock.env(on, {})
  return opened
}

const mount = ($: any, surface: 'desktop' | 'terminal') => $.ui.mount({ plugin: 'loop-mod', surface, component: 'Pane', requestId: 'loop-mod', props })
const says = async (ui: any, what: RegExp) => {
  const pictures = await ui.findAll({ type: 'Svg' })
  return pictures.length ? what.test(pictures.map((p: any) => String(p.props.alt)).join('; ')) : !!(await ui.find({ text: what }))
}
const done = (turnId: string, answer: string) => ({ turnId, answer, durationMs: 1, isAborted: false, reason: 'completed' }) as never

for (const surface of ['desktop', 'terminal'] as const) {
  test(`a self-paced loop runs, waits, runs again and ends (${surface})`, { timeoutMs: 20000 }, async ($, on) => {
    const toasts: string[] = []
    const opened = engine(on, {}, toasts)
    const clock = mock.clock(on, { now: START })
    await $.session.start({ source: 'startup', cwd: '/', surface, isInteractive: true } as never)
    await $.command.run({ command: 'loop', args: 'check the build', origin: { kind: 'composer' } } as never)
    await $.turn.start({ text: '/loop check the build', turnId: 't1' } as never)
    expect(opened).toEqual(['loop-mod'])
    await $.tool.call({ tool: 'Bash', command: 'ls' } as never)
    await $.tool.call({ tool: 'ScheduleWakeup', delaySeconds: 600, reason: 'watching CI', prompt: '/loop check the build' } as never)
    await $.turn.complete(done('t1', 'Build still running.'))

    let ui = await mount($, surface)
    expect(await says(ui, /check the build/), 'the prompt').toBe(true)
    expect(await says(ui, /next at 21:10/), 'waiting').toBe(true)
    expect(await says(ui, /✓ 1 · \d+s/), 'history').toBe(true)
    expect(await says(ui, /watching CI/), 'the reason').toBe(true)
    if (surface === 'terminal') expect(await ui.find({ type: 'Text', text: /^check the build$/ }), 'the prompt as title').toBeDefined()
    else {
      const heading = (await ui.findAll({ type: 'Svg' }))[0] as any
      expect(heading.props.alt, 'the prompt as title').toBe('check the build')
      expect(String(heading.props.source), 'large and bold').toMatch(/font-size="23" font-weight="800"/)
    }
    expect(await ui.find({ type: 'Text', text: /Run 1 · .*2 tool calls/ }), 'history row').toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Build still running\.$/ }), 'the answer').toBeDefined()
    expect(await ui.find({ type: 'Text', text: /then waited 10m: watching CI/ }), 'the wait').toBeDefined()
    await ui.unmount()

    // The timer fires: a second run, and no second pane.
    await clock.advance(600_000)
    await $.prompt.submit({ text: '/loop check the build', wait: false, origin: { kind: 'scheduled-trigger' } } as never)
    await $.turn.start({ text: '/loop check the build', turnId: 't2' } as never)
    await $.tool.call({ tool: 'ScheduleWakeup', stop: true } as never)
    await $.turn.complete(done('t2', 'Build passed.'))
    expect(opened).toEqual(['loop-mod'])
    await clock.settle()
    expect(toasts, 'one toast per finished run').toEqual([
      'Loop: run 1 done in 0s, 2 tool calls, next at 21:10',
      'Loop: run 2 done in 0s, 1 tool call, loop stopped',
    ])

    ui = await mount($, surface)
    expect(await says(ui, /Stopped/)).toBe(true)
    expect(await says(ui, /✓ 2 ·/)).toBe(true)
    expect(await says(ui, /Claude ended/)).toBe(true)
    await ui.unmount()
  })
}

test('a fixed-schedule loop is drawn from its cron job and stops when the job is deleted', { timeoutMs: 20000 }, async ($, on) => {
  engine(on, { CronCreate: { id: 'job1', humanSchedule: 'Every 5 minutes', recurring: true } })
  mock.clock(on, { now: START })
  await $.session.start({ source: 'startup', cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await $.command.run({ command: 'loop', args: '5m ping', origin: { kind: 'composer' } } as never)
  await $.turn.start({ text: '/loop 5m ping', turnId: 't1' } as never)
  await $.tool.call({ tool: 'CronCreate', cron: '*/5 * * * *', prompt: 'ping' } as never)
  await $.turn.complete(done('t1', 'pong'))

  let ui = await mount($, 'terminal')
  expect(await says(ui, /Every 5 minutes/)).toBe(true)
  expect(await ui.find({ text: /next at 21:05/ })).toBeDefined()
  await ui.unmount()

  // A message of the person's own while it waits is not a run.
  await $.turn.start({ text: 'what time is it', turnId: 't2' } as never)
  await $.turn.complete(done('t2', 'late'))
  await $.tool.call({ tool: 'CronDelete', id: 'job1' } as never)
  ui = await mount($, 'terminal')
  expect(await says(ui, /^1 run$/)).toBe(true)
  expect(await says(ui, /schedule was deleted/)).toBe(true)
  await ui.unmount()
})

test('ordinary work draws nothing', { timeoutMs: 20000 }, async ($, on) => {
  const toasts: string[] = []
  const opened = engine(on, { CronCreate: { id: 'x' } }, toasts)
  mock.clock(on, { now: START })
  await $.session.start({ source: 'startup', cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await $.turn.start({ text: 'remind me daily', turnId: 't1' } as never)
  await $.tool.call({ tool: 'CronCreate', cron: '0 9 * * *', prompt: 'remind' } as never)
  const ui = await mount($, 'terminal')
  expect(await says(ui, /^No loop$/)).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Run history/ }), 'no history before a loop').toBeUndefined()
  expect(opened).toEqual([])
  await $.turn.complete(done('t1', 'ok'))
  expect(toasts, 'no toast for ordinary work').toEqual([])
  await ui.unmount()
})

test('reads the prompt and the next time of a schedule', async () => {
  expect(promptOf('/loop 5m check the deploy')).toBe('check the deploy')
  expect(promptOf('/loop check the deploy every 10 minutes')).toBe('check the deploy')
  expect(promptOf('<<autonomous-loop-dynamic>>')).toBe('Self-directed loop')
  expect(nextCron('*/5 * * * *', START)).toBe(START + 5 * 60_000)
  expect(nextCron('7 * * * *', START)).toBe(START + 7 * 60_000)
  expect(nextCron('bad', START)).toBe(0)
  // A job the scheduler runs 4 minutes late is still due at 21:04.
  expect(fireAfter('0 * * * *', START + 60_000, 4 * 60_000)).toBe(START + 4 * 60_000)
})

test('a refused wake-up sets no timer, and deleting the wake-up stops the loop', { timeoutMs: 20000 }, async ($, on) => {
  engine(on, { CronDelete: { id: 'w', endedLoopWakeup: true } })
  mock.clock(on, { now: START })
  await $.session.start({ source: 'startup', cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await $.command.run({ command: 'loop', args: 'watch', origin: { kind: 'composer' } } as never)
  await $.turn.start({ text: '/loop watch', turnId: 't1' } as never)
  await $.tool.call({ tool: 'ScheduleWakeup', delaySeconds: 600, reason: 'refuse', prompt: '/loop watch' } as never)
  await $.turn.complete(done('t1', 'ok'))
  let ui = await mount($, 'terminal')
  expect(await says(ui, /^Stopped$/)).toBe(true)
  await ui.unmount()

  await $.command.run({ command: 'loop', args: 'watch', origin: { kind: 'composer' } } as never)
  await $.turn.start({ text: '/loop watch', turnId: 't2' } as never)
  await $.tool.call({ tool: 'ScheduleWakeup', delaySeconds: 600, reason: 'r', prompt: '/loop watch' } as never)
  await $.turn.complete(done('t2', 'ok'))
  await $.tool.call({ tool: 'CronDelete', id: 'w' } as never)
  ui = await mount($, 'terminal')
  expect(await says(ui, /schedule was deleted/)).toBe(true)
  await ui.unmount()
})

test('only the line into the working box has dashes; a stopped loop stands still', async () => {
  const four = ['Run', 'Pick wait', 'Wait', 'Wake up'].map(title => ({ title, big: '-', lines: [] }))
  const handed = cycleSvg(four, 2, true, 480, 0)
  expect(handed.match(/stroke-dasharray="16 8"/g)).toHaveLength(1)
  expect(handed.match(/stroke-dasharray="1 9"/g)).toHaveLength(3)
  expect(handed).toMatch(/stroke-linecap="butt"/)
  expect(handed).toMatch(/dur="0.6s"/)
  expect(handed).not.toMatch(/<path/)
  const firstRun = cycleSvg(four, 0, false, 480, 0)
  expect(firstRun).not.toMatch(/stroke-dasharray="16 8"|dur="0.6s"/)
  expect(cycleSvg(four, -1, false, 480, 0)).not.toMatch(/<animate/)
})
