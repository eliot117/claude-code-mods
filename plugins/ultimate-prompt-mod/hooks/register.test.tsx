import { expect, mock, test } from 'claude-code/testing'

type Body = Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>

const tidy = (n: number) => Array.from({ length: n / 10 }, (_, i) => `Item ${i} needs a clear owner and a due date set.`).join(' ')
const talk = `um so basically I want the weekly review page. It is for Sunday. you know, ${'with the numbers from last week on it '.repeat(7)}`.trim()

const BETTER = '<role>planner</role>\nPlan the weekly review.'
type Reply = { text?: string; fail?: boolean; wait?: Promise<void> }
function world(on: Parameters<Body>[1]) {
  mock.env(on, { HOME: '/home/u' })
  const clock = mock.clock(on)
  const w = { pluginOnly: false, sent: [] as string[], box: '', canFill: true, reply: {} as Reply, systems: [] as string[], prompts: [] as string[], toasts: [] as string[], opened: 0, clock }
  on('ui.toast', async ($, e) => {
    w.toasts.push(e.text)
    return { value: undefined } as never
  })
  // `pluginOnly`: the skill exists only as a synced plugin, as it does once the standalone copy is gone.
  on('fs.list', async ($, e) => {
    const path = e.path.split(String.fromCharCode(92)).join('/')
    if (w.pluginOnly && path.endsWith('/plugins/synced')) return { value: [{ name: 'acct', kind: 'dir' }] } as never
    if (w.pluginOnly && path.endsWith('/plugins/synced/acct')) return { value: [{ name: 'caveman', kind: 'dir' }, { name: 'ultimate-prompt~g4', kind: 'dir' }] } as never
    return { value: [{ name: 'abc', kind: 'dir' }] } as never
  })
  on('fs.exists', async ($, e) => {
    const path = e.path.split(String.fromCharCode(92)).join('/')
    return { value: w.pluginOnly ? path.endsWith('/plugins/synced/acct/ultimate-prompt~g4/skills/ultimate-prompt/SKILL.md') : path.endsWith('/synced/abc/ultimate-prompt/SKILL.md') } as never
  })
  on('fs.read', async () => ({ value: '---\nname: ultimate-prompt\n---\nSKILL BODY' }) as never)
  on('fs.write', async () => ({ value: undefined }) as never)
  on('model.complete', async ($, e) => {
    w.systems.push(e.system ?? '')
    w.prompts.push(String(e.prompt))
    await w.reply.wait
    if (w.reply.fail) return { value: { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: {} } } as never
    return { value: { isAnswered: true, text: w.reply.text ?? BETTER, usage: { output_tokens: 50 } } } as never
  })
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
  on('ui.open', async () => {
    w.opened += 1
    return { value: { isPlaced: true } } as never
  })
  on('ui.close', async () => ({ value: undefined }) as never)
  return w
}
type $T = Parameters<Body>[0]
const say = async ($: $T, text: string) => (await $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false } as never)) as { drop?: string }
const mount = ($: $T, surface: 'terminal' | 'desktop' = 'desktop') =>
  $.ui.mount({ plugin: 'ultimate-prompt-mod', surface, component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 80 } as never })
const panel = ($: $T, surface: 'terminal' | 'desktop' = 'desktop') =>
  $.ui.mount({ plugin: 'ultimate-prompt-mod', surface, component: 'Pane', requestId: 'ultimate-prompt', props: { title: 'Improved prompt', isFocused: true, bodyColumns: 60, placement: 'dock' } as never })
async function press($: $T, w: ReturnType<typeof world>, key: string, where = mount) {
  const ui = await where($)
  await ui.press({ key })
  await ui.unmount()
  await w.clock.settle()
}
async function type($: $T, w: ReturnType<typeof world>, key: 'prompt' | 'change', text: string, surface: 'terminal' | 'desktop' = 'desktop') {
  const ui = await panel($, surface)
  await ui.input({ key, text })
  await ui.unmount()
  await w.clock.settle()
}
/** The prompt text the panel shows. */
async function shown($: $T) {
  const ui = await panel($)
  const field = (await ui.findAll({ type: 'Input' })).find(f => f.key === 'prompt')
  await ui.unmount()
  return (field as { props?: { value?: string } } | undefined)?.props?.value
}
async function buttons($: $T, surface: 'terminal' | 'desktop' = 'desktop', where = mount) {
  const ui = await where($, surface)
  const keys = (await ui.findAll({ type: 'Button' })).map(b => b.key)
  await ui.unmount()
  return keys
}
const OLD = tidy(120)

test('only long or spoken prompts are held, never short or <role> ones', async ($, on) => {
  const w = world(on)
  const held = async (text: string) => {
    const r = await say($, text)
    if (r.drop !== undefined) await press($, w, 'cancel')
    return r.drop !== undefined
  }
  expect(await held('write me a short plan for the weekly review')).toEqual(false)
  expect(await held(tidy(40))).toEqual(false)
  expect(await held(tidy(70))).toEqual(false)
  expect(await held(talk)).toEqual(true)
  // Spoken and long, but one sentence, or three sentences on too few lines: not held.
  expect(await held(`um so basically you know ${'with the numbers from last week on it '.repeat(7)}`.trim())).toEqual(false)
  expect(await held('um so basically I want it. you know, like, the page. kind of soon.')).toEqual(false)
  expect(await held(OLD)).toEqual(true)
  expect(await held(`<role>planner</role> ${tidy(130)}`)).toEqual(false)
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`the held prompt leaves the box empty and offers the buttons (${surface})`, async ($, on) => {
    const w = world(on)
    expect(await buttons($, surface)).toEqual([])
    await say($, OLD)
    expect(w.box).toEqual('')
    expect(await buttons($, surface)).toEqual(['improve', 'asis', 'cancel'])
  })
}

test('Improve prompt opens the panel with the new prompt and sends nothing', async ($, on) => {
  const w = world(on)
  await say($, OLD)
  await press($, w, 'improve')
  expect(w.opened).toEqual(1)
  expect(w.sent).toEqual([])
  expect(w.systems[0]?.startsWith('SKILL BODY')).toEqual(true)
  expect(w.box).toEqual('')
  expect(await shown($)).toEqual(BETTER)
  expect(await buttons($, 'desktop', panel)).toEqual(['sendnew', 'asis', 'cancel'])
  expect(await buttons($)).toEqual(['open', 'cancel'])
  await press($, w, 'sendnew', panel)
  expect(w.sent).toEqual([BETTER])
  expect(await buttons($)).toEqual([])
})

test('finds the skill in the synced plugin when no standalone copy exists', async ($, on) => {
  const w = world(on)
  w.pluginOnly = true
  await say($, OLD)
  await press($, w, 'improve')
  expect(w.systems[0]?.startsWith('SKILL BODY')).toEqual(true)
  expect(await shown($)).toEqual(BETTER)
})

const WRAPPED = `\n\n<pasted_content id="9c7a">\n${OLD}\n</pasted_content id="9c7a">\n`

test('paste tags are never sent or shown to the rewriter, and sending needs no Enter', async ($, on) => {
  const w = world(on)
  await say($, WRAPPED)
  await press($, w, 'asis')
  expect(w.sent).toEqual([OLD])
  await say($, `fix this:\n\n<pasted_content id="ab12">\n${tidy(130)}\n</pasted_content id="ab12">\n`)
  await press($, w, 'improve')
  expect(w.prompts[0]?.includes('pasted_content')).toEqual(false)
  await press($, w, 'asis', panel)
  expect(w.sent[1]).toEqual(`fix this:\n\n${tidy(130)}`)
})

test('a lone mention of the paste tag is the user\'s own words and is kept', async ($, on) => {
  const w = world(on)
  const text = `${OLD} <pasted_content id="x">`
  await say($, text)
  await press($, w, 'asis')
  expect(w.sent).toEqual([text])
})

test('while it is writing the original is blocked, other messages go through, nothing is auto-sent', async ($, on) => {
  const w = world(on)
  let release = () => {}
  w.reply = { wait: new Promise<void>(done => (release = done)) }
  await say($, OLD)
  const ui = await mount($)
  await ui.press({ key: 'improve' })
  await ui.unmount()
  void w.clock.settle()
  expect((await say($, OLD)).drop !== undefined).toEqual(true)
  expect((await say($, 'and add dates')).drop).toEqual(undefined)
  release()
  await w.clock.settle()
  expect(w.sent).toEqual(['and add dates'])
  expect(await shown($)).toEqual(BETTER)
})

test('a failed rewrite, or one that echoes the text, sends nothing', async ($, on) => {
  const w = world(on)
  w.reply = { fail: true }
  await say($, OLD)
  await press($, w, 'improve')
  expect(await buttons($)).toEqual(['retry', 'asis', 'cancel'])
  w.reply = { text: OLD }
  await press($, w, 'retry', panel)
  w.reply = {}
  await press($, w, 'retry')
  expect(w.sent).toEqual([])
  expect(await shown($)).toEqual(BETTER)
})

test('Cancel while writing returns the text to the box and drops the late rewrite', async ($, on) => {
  const w = world(on)
  let release = () => {}
  w.reply = { wait: new Promise<void>(done => (release = done)) }
  await say($, OLD)
  const ui = await mount($)
  await ui.press({ key: 'improve' })
  await ui.press({ key: 'cancel' })
  await ui.unmount()
  release()
  await w.clock.settle()
  expect(w.box).toEqual(OLD)
  expect(w.sent).toEqual([])
})

test('only a button sends the original; a session with no box is never held', async ($, on) => {
  const w = world(on)
  await say($, OLD)
  expect((await say($, OLD)).drop !== undefined).toEqual(true)
  await press($, w, 'improve')
  expect((await say($, OLD)).drop !== undefined).toEqual(true)
  expect(w.sent).toEqual([])
  await press($, w, 'asis', panel)
  expect(w.sent).toEqual([OLD])
  w.canFill = false
  expect((await say($, tidy(130))).drop).toEqual(undefined)
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`hand edits and chat changes build on each other and send nothing (${surface})`, async ($, on) => {
    const w = world(on)
    await say($, OLD)
    await press($, w, 'improve')
    await type($, w, 'prompt', 'Plan the weekly review, edited by hand.', surface)
    w.reply = { text: 'Plan it, shorter.' }
    await type($, w, 'change', 'make it shorter', surface)
    expect(w.prompts[1]?.includes('edited by hand')).toEqual(true)
    expect(w.prompts[1]?.includes('make it shorter')).toEqual(true)
    expect(await shown($)).toEqual('Plan it, shorter.')
    await type($, w, 'prompt', 'My own wording.', surface)
    expect(w.sent).toEqual([])
    await press($, w, 'sendnew', panel)
    expect(w.sent).toEqual(['My own wording.'])
  })
}

test('a failed change keeps the prompt; typing during a change is not written over; Stop drops it', async ($, on) => {
  const w = world(on)
  await say($, OLD)
  await press($, w, 'improve')
  w.reply = { fail: true }
  await type($, w, 'change', 'add dates')
  expect(await shown($)).toEqual(BETTER)
  let release = () => {}
  w.reply = { text: 'Changed.', wait: new Promise<void>(done => (release = done)) }
  let ui = await panel($)
  await ui.input({ key: 'change', text: 'add dates' })
  // The model call is under way before the typing starts.
  void w.clock.settle()
  await new Promise<void>(done => setTimeout(done, 20))
  await ui.input({ key: 'prompt', text: 'typed meanwhile' })
  await ui.unmount()
  expect(await buttons($, 'desktop', panel)).toEqual(['stop', 'asis', 'cancel'])
  release()
  await w.clock.settle()
  expect(await shown($)).toEqual('typed meanwhile')
  w.reply = { text: 'Changed again.', wait: new Promise<void>(done => (release = done)) }
  ui = await panel($)
  await ui.input({ key: 'change', text: 'add owners' })
  await ui.press({ key: 'stop' })
  await ui.unmount()
  release()
  await w.clock.settle()
  expect(await shown($)).toEqual('typed meanwhile')
  expect(w.sent).toEqual([])
})

test('a <role> tag anywhere skips the whole process: no hold, no row, no model call', async ($, on) => {
  const w = world(on)
  for (const text of [`<role>planner</role> ${tidy(130)}`, `${tidy(130)}
<ROLE>
planner
</ROLE>`, `${talk} <role id="a">x</role>`]) {
    expect((await say($, text)).drop).toEqual(undefined)
  }
  expect(await buttons($)).toEqual([])
  expect(w.systems).toEqual([])
  expect(w.sent.length).toEqual(3)
})

test('one toast each for the rewrite, an applied change and a send from the panel, with sizes', async ($, on) => {
  const w = world(on)
  await say($, OLD)
  await press($, w, 'improve')
  expect(w.toasts).toEqual(['Ultimate Prompt: Haiku improved it, 132 to 5 words. Not sent.'])
  w.reply = { text: 'Plan it, shorter.' }
  await type($, w, 'change', 'make it shorter')
  expect(w.toasts[1]).toEqual('Ultimate Prompt: Haiku applied your change, 5 to 3 words. Not sent.')
  await press($, w, 'sendnew', panel)
  expect(w.toasts.slice(2)).toEqual(['Ultimate Prompt: sent the improved prompt, 3 words.'])
})

test('the panel says the original was sent; a failed rewrite and the row send toast nothing', async ($, on) => {
  const w = world(on)
  w.reply = { fail: true }
  await say($, OLD)
  await press($, w, 'improve')
  expect(w.toasts).toEqual([])
  await press($, w, 'asis', panel)
  expect(w.toasts).toEqual(['Ultimate Prompt: sent the original prompt, 132 words.'])
  await say($, tidy(130))
  await press($, w, 'asis')
  expect(w.toasts.length).toEqual(1)
})
