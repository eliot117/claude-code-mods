// Tests for hooks/register.tsx under `claude plugin test`. The test's own hooks stand for the engine: the disk,
// the clock, the helper model and the bottom of the tool chain.
import { describe, expect, test } from 'claude-code/testing'

const usage = { input_tokens: 300, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

// What the helper does on one request: 'ok', an unanswered reply, an empty reply, a throw, a hang until the call's
// own timeout, or a reply longer than the text it was given.
type Reply = 'ok' | 'error' | 'empty' | 'throw' | 'hang' | 'long'

const FILE = '/w/big.txt'
const BODY = Array.from({ length: 400 }, (_, i) => `line ${i + 1} ${'x'.repeat(40)}`).join('\n')
const DATA = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: i, name: `record ${i}`, about: `${i} ${'y'.repeat(150)}` })))

function harness(on: any, replies: Reply[] = [], switches?: string) {
  const calls: { timeoutMs: number }[] = []
  let now = 1_000_000
  on('env.get', () => ({ value: undefined }))
  on('session.id', () => ({ value: 's1' }))
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: now }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('fs.stat', (_$: unknown, e: any) => ({ value: { size: String(e.path).endsWith('small.txt') ? 100 : BODY.length, mtimeMs: 1, type: 'file' } }))
  on('fs.exists', (_$: unknown, e: any) => ({ value: switches !== undefined && String(e.path).endsWith('switches.json') }))
  on('fs.read', (_$: unknown, e: any) => ({ value: String(e.path).endsWith('switches.json') ? switches : BODY }))
  on('fs.write', () => ({ value: undefined }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }))
  on('model.complete', (_$: unknown, e: any) => {
    calls.push({ timeoutMs: e.timeoutMs })
    const reply = replies[calls.length - 1] ?? 'ok'
    if (reply === 'throw') throw new Error('boom')
    if (reply === 'hang') {
      now += e.timeoutMs
      return { value: { isAnswered: false, reason: 'timeout' } }
    }
    if (reply === 'error') return { value: { isAnswered: false, reason: 'timeout' } }
    const text = reply === 'empty' ? '  ' : reply === 'long' ? 'n'.repeat(60_000) : 'L1-L400: short notes'
    return { value: { isAnswered: true, text, usage } }
  })
  on('tool.call', (_$: unknown, e: any) => {
    if (e.tool === 'Read') {
      const content = String(e.file_path).endsWith('small.txt') ? 'tiny' : BODY
      const n = content.split('\n').length
      return { result: { type: 'text', file: { filePath: e.file_path, content, numLines: n, startLine: 1, totalLines: n } }, text: content }
    }
    return { result: DATA }
  })
  return { calls }
}

const read = async ($: any, path = FILE) => (await $.tool.call({ tool: 'Read', file_path: path })) as any
const connector = async ($: any) => (await $.tool.call({ tool: 'mcp__crm__list' })) as any
const noted = (out: any) => String(out.result.file.content).startsWith('[Input Router] Notes on')

const PANE = {
  plugin: 'input-router',
  component: 'Pane',
  requestId: 'haiku',
  surface: 'desktop',
  props: { title: 'Input Router', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

const pane = async ($: any) => {
  const ui = await $.ui.mount(PANE as never)
  const texts = (await ui.findAll({ type: 'Text' })).map((x: any) => x.text).join('\n')
  const drawn = JSON.stringify(await ui.drawn())
  await ui.unmount()
  return { texts, drawn }
}

describe('file reads: retries', () => {
  test('a first try that works makes one request', async ($, on) => {
    const h = harness(on)
    expect(noted(await read($))).toBe(true)
    expect(h.calls.length).toBe(1)
  })

  test('succeeds on the 2nd try', async ($, on) => {
    const h = harness(on, ['error'])
    expect(noted(await read($))).toBe(true)
    expect(h.calls.length).toBe(2)
    expect((await pane($)).texts).toContain('after 1 retry')
  })

  test('succeeds on the 3rd try, after a throw and an empty reply', async ($, on) => {
    // A thrown full-id request goes on to the alias inside the same try, so two throws make one failed try.
    const h = harness(on, ['throw', 'throw', 'empty'])
    expect(noted(await read($))).toBe(true)
    expect(h.calls.length).toBe(4)
    expect((await pane($)).texts).toContain('after 2 retries')
  })

  test('3 fails: the whole file passes unchanged, with a red X', async ($, on) => {
    const h = harness(on, ['error', 'empty', 'error', 'ok'])
    const out = await read($)
    expect(h.calls.length).toBe(3)
    expect(out.text).toBe(BODY)
    expect(out.result.file.content).toBe(BODY)
    expect(out.isError).not.toBe(true)
    expect(out.context).toBe(undefined)
    const p = await pane($)
    expect(p.texts).toContain('Haiku failed 3 times, so Claude got the plain file')
    expect(p.texts).toContain('✗')
    expect(p.texts).toContain('3 Haiku requests')
  })

  test('hangs: three tries fit the hand-off time, and none runs past it', async ($, on) => {
    const h = harness(on, ['hang', 'hang', 'hang', 'hang'])
    expect((await read($)).result.file.content).toBe(BODY)
    expect(h.calls.map(c => c.timeoutMs)).toEqual([120_000, 120_000, 120_000])
  })
})

describe('connector results: retries', () => {
  test('succeeds on the 2nd try', async ($, on) => {
    const h = harness(on, ['error'])
    expect(String((await connector($)).result)).toContain('L1-L400: short notes')
    expect(h.calls.length).toBe(2)
  })

  test('succeeds on the 3rd try', async ($, on) => {
    const h = harness(on, ['empty', 'error'])
    expect(String((await connector($)).result)).toContain('L1-L400: short notes')
    expect(h.calls.length).toBe(3)
  })

  test('3 fails: the whole result passes, not the trimmed one', async ($, on) => {
    const h = harness(on, ['error', 'error', 'error'])
    const out = await connector($)
    expect(h.calls.length).toBe(3)
    expect(out.result).toBe(DATA)
    expect(out.isError).not.toBe(true)
    expect((await pane($)).texts).toContain('Haiku failed 3 times, so Claude got the plain result')
  })
})

describe('deliberate skips are never retried', () => {
  test('too small', async ($, on) => {
    const h = harness(on, ['error'])
    await read($, '/w/small.txt')
    expect(h.calls.length).toBe(0)
  })

  test('instruction file', async ($, on) => {
    const h = harness(on, ['error'])
    await read($, '/w/CLAUDE.md')
    expect(h.calls.length).toBe(0)
  })

  test('/input-router full', async ($, on) => {
    const h = harness(on, ['error'])
    await $.command.run({ command: 'input-router', args: 'full' } as never)
    expect((await read($)).result.file.content).toBe(BODY)
    expect(h.calls.length).toBe(0)
  })

  test('the kill switch', async ($, on) => {
    const h = harness(on, ['error'], '{"input-router": false}')
    await $.command.run({ command: 'input-router', args: '' } as never)
    expect((await read($)).result.file.content).toBe(BODY)
    expect((await connector($)).result).toBe(DATA)
    expect(h.calls.length).toBe(0)
  })
})

describe('notes not shorter than the text: correct, not a failure', () => {
  test('a file: one request, plain text, blue tick and no red X', async ($, on) => {
    const h = harness(on, ['long'])
    expect((await read($)).result.file.content).toBe(BODY)
    expect(h.calls.length).toBe(1)
    const p = await pane($)
    expect(p.texts).toContain('Done. The notes were not shorter, so Claude got the plain text')
    expect(p.texts).toContain('✓')
    expect(p.texts).not.toContain('✗')
    expect(p.drawn).toContain('"color":"#3b82f6"')
    expect(p.drawn).not.toContain('#e5484d')
    // Nothing was saved, so nothing is counted as saved.
    expect(p.texts).not.toContain('Show the notes Claude got')
    expect(p.texts).not.toContain('in this chat')
    expect(p.texts).toContain('Haiku $')
  })

  test('a connector result: one request, plain result, blue tick', async ($, on) => {
    const h = harness(on, ['long'])
    expect((await connector($)).result).toBe(DATA)
    expect(h.calls.length).toBe(1)
    const p = await pane($)
    expect(p.texts).toContain('Done. The notes were not shorter, so Claude got the plain result')
    expect(p.texts).toContain('✓')
    expect(p.texts).not.toContain('✗')
    expect(p.drawn).toContain('"color":"#3b82f6"')
  })
})

describe('Graphify agents get exact text', () => {
  for (const type of ['graphify-runner', 'graphify-extractor']) {
    test(`${type}: file and connector results pass unchanged`, async ($, on) => {
      const h = harness(on)
      on('agent.list', () => ({ value: [{ id: 'g1', type }] }))
      const file = (await $.tool.call({ tool: 'Read', file_path: FILE, agentId: 'g1' } as never)) as any
      expect(file.result.file.content).toBe(BODY)
      const got = (await $.tool.call({ tool: 'mcp__crm__list', agentId: 'g1' } as never)) as any
      expect(got.result).toBe(DATA)
      expect(h.calls.length).toBe(0)
    })
  }

  test('another agent still gets notes', async ($, on) => {
    const h = harness(on)
    on('agent.list', () => ({ value: [{ id: 'o1', type: 'general-purpose' }] }))
    expect(noted(await $.tool.call({ tool: 'Read', file_path: FILE, agentId: 'o1' } as never))).toBe(true)
    expect(h.calls.length).toBe(1)
  })
})
