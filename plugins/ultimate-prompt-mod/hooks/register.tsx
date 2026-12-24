import type { EngineInterface, Register } from 'claude-code'
import { claudeDirOf, findPaths } from './platform'

// This mod IS /ultimate-prompt-hook. A long or spoken prompt is held (never sent), and a row
// above the box offers to rewrite it with the user's own ultimate-prompt skill. The rewrite
// runs here on Haiku, so the original never enters the chat. It opens in a side panel, where it
// can be edited by hand or by chatting, and is sent only when the user presses Send.
const NAME = 'ultimate-prompt-mod'
const CMD = 'ultimate-prompt-hook'
// Shorter names for the same command.
const ALIASES = ['up', 'ultimate-prompt-mod']
const COMMAND = `/${CMD}`
const HUMAN = new Set(['composer', 'bridge'])
const MODEL = 'haiku'
const MAX_TOKENS = 8000
const PANE = 'ultimate-prompt'
const TITLE = 'Improved prompt'
const HELD = 'Not sent. Choose above the box. On your phone, send it again to send it as it is.'
const BUSY = 'Not sent: the new prompt is still being written. It opens in the side panel.'
const RULES =
  'Run this skill on the text the user gives you. You cannot ask questions here: take its five answers from that text. ' +
  'Rewrite the text into an excellent prompt, keeping every requirement, constraint, path and name, adding nothing the user did not ask for, ' +
  'marking anything unclear as an open question, and returning ONLY the rewritten prompt.'
const CHANGE_RULES =
  'The user already has a prompt written with this skill and wants one change to it. You cannot ask questions here. ' +
  'Apply the change in <change> to the prompt in <prompt>, keep everything else as it is, and return ONLY the whole changed prompt.'

type Waiting = { original: string; stage: 'ask' | 'writing' | 'shown' | 'editing' | 'failed'; better: string; why: string }

/** The prompt not yet sent, or null when the row is not showing. */
let waiting: Waiting | null = null
/** Goes up whenever the row is answered, so a rewrite that arrives late is thrown away. */
let run = 0
/** What is typed in the change field, kept so that a redraw cannot wipe it. */
let draft = ''
/** The changes asked for in the panel and what came of each. */
let chat: string[] = []
/** The last prompt the row was shown for: sending it again is not asked about twice. */
let seen = ''
let off = false

/** Under this is short, a few lines: never asked about. */
const SHORT_WORDS = 60
/** From this up is medium to long: asked about. In between, only a spoken-sounding one. */
const LONG_WORDS = 100
/** Words per sentence from which text reads as talked, not typed. */
const RUN_ON = 35
const TALK = /\b(um+|uh+|you know|i mean|basically|kind of|sort of|kinda|sorta|so yeah|and then|and also|oh and|or something|or whatever|actually|like)\b/gi

const countWords = (text: string) => text.split(/\s+/).filter(Boolean).length

/** Voice notes and brain dumps: long unbroken sentences, or three or more talking words. */
export function soundsSpoken(text: string) {
  const sentences = text.split(/[.!?]+(?:\s|$)|\n+/).filter(s => s.trim() !== '').length
  return countWords(text) / Math.max(1, sentences) >= RUN_ON || (text.match(TALK)?.length ?? 0) >= 3
}

/** A prompt with a <role> tag is already written as a prompt: never improved. */
export const isEngineered = (text: string) => /<role\b/i.test(text)

const MIN_LINES = 4
const MIN_SENTENCES = 3
const LINE_CHARS = 80
/** Lines as read in the box: a long paragraph counts once per LINE_CHARS characters; blank lines do not count. */
const countLines = (text: string) => text.split('\n').reduce((n, l) => n + (l.trim() === '' ? 0 : Math.ceil(l.trim().length / LINE_CHARS)), 0)
/** Ends at . ! or ? before a space, or at a line break. */
const countSentences = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).filter(x => /[a-z0-9]{2}/i.test(x)).length

export function worthAsking(text: string) {
  if (text.startsWith('/') || isEngineered(text)) return false
  // A floor, not a trigger: a prompt this big still has to pass the word test below.
  if (countLines(text) < MIN_LINES || countSentences(text) < MIN_SENTENCES) return false
  const words = countWords(text)
  return words >= LONG_WORDS || (words >= SHORT_WORDS && soundsSpoken(text))
}
/** The app wraps pasted text in tags. They are not the user's words, so they are never sent. */
export const unwrap = (text: string) =>
  text.replace(/<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content id="\1">/g, '$2').trim()

const rewritePath = ($: EngineInterface) => `${claudeDirOf($)}/logs/.rewrite/last.out`
/** A copy of the held prompt, so closing the chat cannot lose it. */
const heldPath = ($: EngineInterface) => `${claudeDirOf($)}/logs/.rewrite/held.txt`

function show($: EngineInterface, next: Waiting | null) {
  waiting = next
  $.ui.invalidate('ui.render')
}

/** The user's own skill file. No stand-in: without it, nothing is rewritten or sent. */
async function skillText($: EngineInterface) {
  const root = `${claudeDirOf($)}/skills`
  const paths = [`${root}/ultimate-prompt/SKILL.md`]
  for (const d of await $.fs.list(`${root}/synced`).catch(() => [])) {
    if (d.kind === 'dir') paths.push(`${root}/synced/${d.name}/ultimate-prompt/SKILL.md`)
  }
  // The skill now also arrives as a synced plugin: plugins/synced/<account>/ultimate-prompt[~gN]/skills/ultimate-prompt/SKILL.md.
  // Looked at last, so a copy of the user's own in skills/ still wins.
  const synced = `${claudeDirOf($)}/plugins/synced`
  const found: string[] = []
  for (const acct of await $.fs.list(synced).catch(() => [])) {
    if (acct.kind !== 'dir') continue
    for (const p of await $.fs.list(`${synced}/${acct.name}`).catch(() => [])) {
      if (p.kind === 'dir' && /^ultimate-prompt(~g\d+)?$/.test(p.name)) found.push(`${synced}/${acct.name}/${p.name}/skills/ultimate-prompt/SKILL.md`)
    }
  }
  // The plain copy before its ~gN duplicates, since fs.list gives no promised order.
  paths.push(...found.sort((a, b) => a.length - b.length || a.localeCompare(b)))
  for (const path of paths) {
    if (await $.fs.exists(path)) return String(await $.fs.read(path)).replace(/^---[\s\S]*?---\s*/, '')
  }
  throw new Error('your ultimate-prompt skill file was not found (looked in skills/ and plugins/synced/)')
}

const plain = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase()

/** Throws rather than hand back anything that is not a finished prompt different from `before`. */
async function complete($: EngineInterface, rules: string, prompt: string, before: string) {
  const r = await $.model.complete({
    model: MODEL,
    system: `${await skillText($)}\n\n${rules}`,
    prompt,
    maxTokens: MAX_TOKENS,
    timeoutMs: 90_000,
  })
  if (!r.isAnswered) throw new Error(`the model call failed (${r.reason})`)
  if (r.usage.output_tokens >= MAX_TOKENS) throw new Error('the new prompt was cut off')
  const better = unwrap(r.text.trim().replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, ''))
  if (better === '') throw new Error('the new prompt came back empty')
  if (plain(better) === plain(before)) throw new Error('it came back the same as your text')
  await $.fs.write(rewritePath($), better).catch(() => undefined)
  return better
}

const cut = (t: string) => (t.length > 80 ? `${t.slice(0, 80)}…` : t)
const reason = (err: unknown) => (err instanceof Error ? err.message : String(err))

const closePane = ($: EngineInterface) => $.ui.close({ id: PANE }).catch(() => undefined)

/** One already open is closed first, so that it comes to the front of the other panels. */
async function openPane($: EngineInterface) {
  if ((await $.ui.panes().catch(() => [])).some(p => p.id === PANE)) await closePane($)
  await $.ui.open({ id: PANE, title: TITLE, focus: true }).catch(() => $.ui.toast('Ultimate Prompt: could not open the side panel.'))
}

/** Sends one text and closes the row and panel. Other typing in the box is left alone. `from` is set by the panel's buttons, which say what was sent. */
async function send($: EngineInterface, text: string, from?: 'improved' | 'original') {
  if (waiting === null) return
  if (text.trim() === '') return void $.ui.toast('Ultimate Prompt: the prompt is empty, nothing sent.')
  const { original } = waiting
  run += 1
  show($, null)
  await closePane($)
  if ((await $.prompt.read()).text.trim() === original) await $.prompt.fill({ text: '', mode: 'replace' })
  if ((await submitOrPaste($, text)) && from) $.ui.toast(`Ultimate Prompt: sent the ${from} prompt, ${countWords(text)} words.`)
}

/**
 * Submits `text` as a new prompt. If another hook refuses it, the text is not lost back in the chat: it is
 * pasted into the prompt box and the user is told who refused, so one Enter sends it. True once it is sent.
 */
async function submitOrPaste($: EngineInterface, text: string) {
  let refused = ''
  try {
    const r = await $.prompt.submit({ text, asUser: true })
    if (r.drop !== undefined) refused = r.drop || 'another hook'
  } catch (err) {
    refused = reason(err)
  }
  if (refused === '') return true
  await $.prompt.fill({ text, mode: 'replace' }).catch(() => undefined)
  $.ui.toast(`Ultimate Prompt: ${cut(refused)} blocked it, so it is pasted in the box. Press Enter to send.`)
  return false
}

async function finish($: EngineInterface, token: number, original: string) {
  try {
    const better = await complete($, RULES, `<text>\n${original}\n</text>`, original)
    if (token !== run || waiting === null) return
    draft = ''
    show($, { ...waiting, stage: 'shown', better })
    $.ui.toast(`Ultimate Prompt: Haiku improved it, ${countWords(original)} to ${countWords(better)} words. Not sent.`)
  } catch (err) {
    if (token !== run || waiting === null) return
    show($, { ...waiting, stage: 'failed', why: reason(err) })
  }
}

/** Writes the new prompt and shows it in the panel. Nothing is sent. */
function write($: EngineInterface) {
  if (waiting === null || waiting.stage === 'writing') return
  const { original } = waiting
  const token = (run += 1)
  chat = []
  show($, { ...waiting, stage: 'writing', why: '' })
  $.clock.after(0, () => void finish($, token, original))
  // Handed back to the press, so the app counts the panel as asked for and a narrow window still places it.
  return openPane($)
}

/** Changes the prompt in the panel, hand edits included, as the user asked. It never sends. */
async function applyChange($: EngineInterface, token: number, instruction: string) {
  const before = waiting?.better ?? ''
  try {
    const better = await complete($, CHANGE_RULES, `<prompt>\n${before}\n</prompt>\n<change>\n${instruction}\n</change>`, before)
    if (token !== run || waiting === null) return
    // Typing done in the panel meanwhile is never written over.
    if (waiting.better !== before) throw new Error('you edited the prompt while Claude was writing')
    draft = ''
    chat.push('Claude: done.')
    show($, { ...waiting, stage: 'shown', better })
    $.ui.toast(`Ultimate Prompt: Haiku applied your change, ${countWords(before)} to ${countWords(better)} words. Not sent.`)
  } catch (err) {
    if (token !== run || waiting === null) return
    chat.push(`Claude: not changed, ${reason(err)}.`)
    show($, { ...waiting, stage: 'shown' })
  }
}

function change($: EngineInterface, instruction: string) {
  if (waiting?.stage !== 'shown' || instruction.trim() === '') return
  const token = (run += 1)
  chat.push(`You: ${instruction.trim()}`)
  draft = ''
  show($, { ...waiting, stage: 'editing' })
  $.clock.after(0, () => void applyChange($, token, instruction.trim()))
}

function stopChange($: EngineInterface) {
  if (waiting?.stage !== 'editing') return
  run += 1
  chat.push('Claude: stopped.')
  show($, { ...waiting, stage: 'shown' })
}

/** Nothing is sent: the original goes back in the box. */
async function cancel($: EngineInterface) {
  const original = waiting?.original
  if (original === undefined) return
  run += 1
  show($, null)
  await closePane($)
  await $.prompt.fill({ text: original, mode: 'replace' })
}

/** Holds a prompt: copy kept, box emptied (so Enter cannot send it), row shown. False: let it through. */
async function hold($: EngineInterface, original: string) {
  try {
    await $.fs.write(heldPath($), original)
    // Is there a box at all? A session without one is never held.
    if (!(await $.prompt.fill({ text: original, mode: 'replace' })).isFilled) return false
    await $.prompt.fill({ text: '', mode: 'replace' })
  } catch {
    return false
  }
  run += 1
  draft = ''
  show($, { original, stage: 'ask', better: '', why: '' })
  return true
}

/** The offer's rules: long or spoken enough, not asked before, not the rewrite itself. */
async function qualifies($: EngineInterface, text: string) {
  if (!worthAsking(text)) return false
  const sig = `${text.length}:${text.slice(0, 120)}`
  if (sig === seen) return false
  const path = rewritePath($)
  const last = (await $.fs.exists(path).catch(() => false)) ? String(await $.fs.read(path)) : ''
  if (last !== '' && text.slice(0, 80) === last.trim().slice(0, 80)) return false
  seen = sig
  return true
}

/** /ultimate-prompt-hook <prompt>: offers even for a short one; a <role> one is sent straight on. */
async function runCommand($: EngineInterface, prompt: string) {
  if (isEngineered(prompt) || !(await hold($, prompt))) await submitOrPaste($, prompt)
}

// The /mods switchboard: false turns the mod off.
async function readSwitch($: EngineInterface) {
  try {
    const path = `${claudeDirOf($)}/mods/switches.json`
    const json = (await $.fs.exists(path)) ? (JSON.parse(String(await $.fs.read(path))) as Record<string, unknown>) : {}
    off = json[NAME] === false
  } catch {
    // A broken file changes nothing.
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await findPaths($)
    await readSwitch($)
    $.clock.every(3000, () => void readSwitch($))
    for (const name of [CMD, ...ALIASES]) await $.command.register({ name, description: 'Improve a prompt with ultimate-prompt before Claude acts on it', argumentHint: '<your prompt>' })
    return next(e)
  })

  for (const name of [CMD, ...ALIASES]) {
    on('command.run', { command: name }, async ($, e) => {
      if (off) return { text: 'Ultimate Prompt is off. Turn it on with /mods.' }
      const prompt = unwrap(e.args)
      if (prompt === '') return { text: `Type /${name} followed by your prompt.` }
      $.clock.after(0, () => void runCommand($, prompt).catch(() => $.ui.toast('Ultimate Prompt: could not send your prompt.')))
      return {}
    })
  }

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta || !HUMAN.has(e.origin.kind)) return next(e)
    const text = unwrap(e.text)
    const images = (e.attachments?.length ?? 0) > 0
    const w = waiting
    const busy = w?.stage === 'writing' || w?.stage === 'editing'
    if (w !== null && text === w.original) {
      // From the keyboard, only a button sends a held prompt. A phone has no buttons.
      if (busy || e.origin.kind === 'composer') {
        await $.prompt.fill({ text: '', mode: 'replace' })
        return { drop: busy ? BUSY : HELD }
      }
      run += 1
      show($, null)
      await closePane($)
      return next(e)
    }
    // The new prompt lives in the panel: other messages go through and leave it there.
    if (busy || w?.stage === 'shown') return next(e)
    if (w !== null) {
      // The user sent something else before choosing: the row is done.
      run += 1
      show($, null)
      await closePane($)
    }
    // Typed over a running turn, or carrying images: never held.
    if (off || e.turnId !== undefined || images) return next(e)
    if (!(await qualifies($, text)) || !(await hold($, text))) return next(e)
    return { drop: HELD }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const w = waiting
    if (w === null || e.props.hasSurvey) return next(e)
    const below = await next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const message = {
      ask: 'Improve this prompt with the /ultimate-prompt skill? Not sent yet.',
      writing: 'Writing the improved prompt. It opens in the side panel, not sent.',
      shown: 'The new prompt is in the side panel, not sent.',
      editing: 'Making your change. Nothing is sent.',
      failed: `Nothing was sent: ${w.why}.`,
    }[w.stage]
    return (
      <Box flexDirection="column">
        {below}
        <Text>{message}</Text>
        <Box flexDirection="row" gap={1}>
          {w.stage === 'ask' && <Button key="improve" label="Improve prompt" variant="primary" onPress={() => write($)} />}
          {w.stage === 'failed' && <Button key="retry" label="Try again" variant="primary" onPress={() => write($)} />}
          {(w.stage === 'shown' || w.stage === 'editing') && <Button key="open" label="Open panel" onPress={() => openPane($)} />}
          {(w.stage === 'ask' || w.stage === 'failed') && <Button key="asis" label="Send as is" onPress={() => send($, w.original)} />}
          <Button key="cancel" label="Cancel" onPress={() => cancel($)} />
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const w = waiting
    if (w === null || w.stage === 'ask') return <Text dimColor>No improved prompt waiting.</Text>
    const ready = w.stage === 'shown' || w.stage === 'editing'
    const full = e.props.placement === 'full'
    return (
      <Box flexDirection="column" gap={1} flexGrow={1} paddingX={full ? 2 : 0} paddingY={full ? 1 : 0}>
        {w.stage === 'writing' && <Text>Writing the improved prompt. Nothing is sent.</Text>}
        {w.stage === 'failed' && <Text>Nothing was sent: {w.why}.</Text>}
        {ready && (
          <Box flexDirection="column">
            <Text bold>Improved prompt</Text>
            <Text dimColor>Edit it here. Nothing is sent until you press Send. To have Claude change it, type below and press Enter.</Text>
          </Box>
        )}
        {ready && (
          <Input
            key="prompt"
            rows={full ? 34 : 30}
            value={w.better}
            submitLabel=""
            onInput={value => {
              if (waiting !== null) waiting.better = value
            }}
            onSubmit={value => {
              if (waiting !== null) waiting.better = value
            }}
          />
        )}
        {chat.slice(-6).map(line => (
          <Text dimColor>{line}</Text>
        ))}
        {w.stage === 'editing' && <Text>Claude is making your change.</Text>}
        {w.stage === 'shown' && (
          <Box flexDirection="column">
            <Text bold>Ask Claude to change it</Text>
            <Input
              key="change"
              placeholder="e.g. make it shorter, add the file paths"
              value={draft}
              submitLabel=""
              autoFocus
              onInput={value => {
                draft = value
              }}
              onSubmit={value => change($, value.trim() !== '' ? value : draft)}
            />
          </Box>
        )}
        <Box flexDirection="row" gap={1}>
          {w.stage === 'shown' && <Button key="sendnew" label="Send" variant="primary" onPress={() => send($, waiting?.better ?? '', 'improved')} />}
          {w.stage === 'editing' && <Button key="stop" label="Stop change" onPress={() => stopChange($)} />}
          {w.stage === 'failed' && <Button key="retry" label="Try again" variant="primary" onPress={() => write($)} />}
          <Button key="asis" label="Send original" onPress={() => send($, w.original, 'original')} />
          <Button key="cancel" label="Cancel" onPress={() => cancel($)} />
        </Box>
      </Box>
    )
  })
}
