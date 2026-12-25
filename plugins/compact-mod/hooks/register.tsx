import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { Offer } from '../types'
import { claudeDirOf, findPaths } from './platform'

// Compact Mod: when the context passes 60% of the window, a row above the prompt offers
// /compact (Compact now, After reply, Later). It replaces the question pop-up the
// prompt hook used to ask. Later waits until the context grows another 40k tokens.

const NAME = 'compact-mod'
const CMD = 'compact-mod'
/** Share of the window at which the row appears. */
const ASK_SHARE = 0.6
/** After Later, ask again only once the context has grown this much more. */
const ASK_AGAIN = 40_000

const HIDDEN: Offer = { stage: 'hidden', tokens: 0, window: 0, why: '' }
const offerAtom = atom({ plugin: 'compact-mod', key: 'offer' } as const, HIDDEN)
const askedAtom = atom({ plugin: 'compact-mod', key: 'askedAt' } as const, 0)

// Module variables reset on a reload; the row itself lives in $.state.
let off = false
let draft = ''
// True from the first try to the last, so a second press cannot start a second compaction.
let busy = false
// The size before a compaction that did not report the new one; 0 when nothing is owed.
let owed = 0

const k = (n: number) => `${Math.round(n / 1000)}k`
const pct = (o: Offer) => (o.window ? Math.round((o.tokens / o.window) * 100) : 0)

async function log($: EngineInterface, line: string) {
  try {
    const path = `${claudeDirOf($)}/mods-logs/${NAME}.log`
    const old = (await $.fs.exists(path)) ? String(await $.fs.read(path)) : ''
    await $.fs.write(path, `${old}${new Date(await $.clock.now()).toISOString()} ${line}\n`.slice(-20_000))
  } catch {
    // Nowhere left to report it.
  }
}

async function setOffer($: EngineInterface, change: (cur: Offer) => Offer) {
  await update($, offerAtom, change)
}

/** The context now: tokens and window, or null when the engine has no count yet. */
async function measure($: EngineInterface) {
  // The breakdown carries the window /context measures against: a smaller auto-compact
  // limit (say 400k) rather than the model's own. `summary` counts locally and is free.
  const { context } = await $.session.usage({ breakdown: 'summary' })
  const window = context.breakdown?.rawMaxTokens || context.window
  if (!context.tokens || !window) return null
  return { tokens: context.tokens, window }
}

/** After a reply: show the row, run an armed compaction, or clear a row that no longer applies. */
async function check($: EngineInterface) {
  let cur = await read($, offerAtom)
  // The finished line has had its turn on screen.
  if (cur.stage === 'done' && owed) {
    // The first reply since: the new size is known now, so the line stays one more turn with it.
    const now = (await measure($))?.tokens ?? 0
    const from = owed
    owed = 0
    if (now && now < from) {
      await setOffer($, o => ({ ...o, why: saved(from, now) }))
      return
    }
  }
  if (cur.stage === 'done') {
    await setOffer($, () => HIDDEN)
    cur = HIDDEN
  }
  if (cur.stage === 'armed') {
    // Never awaited here: a compaction takes long enough to hold the reply open.
    $.clock.after(0, () => void compactNow($))
    return
  }
  if (cur.stage === 'compacting') return
  const size = await measure($)
  if (!size) return
  const line = size.window * ASK_SHARE
  if (size.tokens < line) {
    // Back under the line: a compaction happened somewhere else. Forget the old answer.
    await update($, askedAtom, () => 0)
    if (cur.stage === 'ask' || cur.stage === 'failed') await setOffer($, () => HIDDEN)
    return
  }
  const asked = await read($, askedAtom)
  if (cur.stage === 'ask' || (asked && size.tokens < asked + ASK_AGAIN)) {
    if (cur.stage === 'ask') await setOffer($, o => ({ ...o, ...size }))
    return
  }
  await setOffer($, () => ({ stage: 'ask', ...size, why: '' }))
}

/** The finished line: both sizes and the saving, or as much of that as is known. */
function saved(from: number, after: number) {
  if (!from) return 'Session compacted.'
  if (!after || after >= from) return `Session compacted from ${k(from)} tokens. New size after the next reply.`
  return `Session compacted from ${k(from)} to ${k(after)} tokens (${Math.round((1 - after / from) * 100)}% smaller).`
}

/** The new size: the compaction's own count, else the engine's if it has already dropped. */
async function sizeAfter($: EngineInterface, from: number, reported: number) {
  const after = reported || ((await measure($).catch(() => null))?.tokens ?? 0)
  const known = after && after < from ? after : 0
  owed = known ? 0 : from
  return known
}

/** Runs /compact now. The engine refuses while a turn runs, so a refusal is tried again shortly. */
async function compactNow($: EngineInterface, instructions = '', tries = 0): Promise<void> {
  if (tries === 0 && busy) return
  busy = true
  await setOffer($, o => ({ ...o, stage: 'compacting', why: '' }))
  try {
    const before = (await measure($))?.tokens ?? 0
    const r = await $.session.compact(instructions.trim() ? { instructions: instructions.trim() } : {})
    if (r && 'skip' in r && r.skip) {
      busy = false
      await setOffer($, o => ({ ...o, stage: 'failed', why: String(r.skip) }))
      await log($, `compaction skipped: ${r.skip}`)
      return
    }
    busy = false
    draft = ''
    await update($, askedAtom, () => 0)
    const from = r && 'tokensBefore' in r && typeof r.tokensBefore === 'number' && r.tokensBefore ? r.tokensBefore : before
    const after = await sizeAfter($, from, r && 'tokensAfter' in r && typeof r.tokensAfter === 'number' ? r.tokensAfter : 0)
    await setOffer($, o => ({ ...o, stage: 'done', why: saved(from, after) }))
    await log($, `compacted ${k(from)} -> ${after ? k(after) : '?'}`)
    try {
      $.ui.toast(saved(from, after))
    } catch {
      // The toast is only a note.
    }
  } catch (err) {
    const why = String(err instanceof Error ? err.message : err)
    // Most likely still inside a turn: wait and try again, a few times at most.
    if (tries < 5) {
      $.clock.after(1500, () => void compactNow($, instructions, tries + 1))
      return
    }
    busy = false
    await setOffer($, o => ({ ...o, stage: 'failed', why: why.slice(0, 140) }))
    await log($, `compaction failed: ${why}`)
  }
}

async function notNow($: EngineInterface) {
  const o = await read($, offerAtom)
  await update($, askedAtom, () => o.tokens || 1)
  await setOffer($, () => HIDDEN)
}

async function readSwitch($: EngineInterface) {
  try {
    const path = `${claudeDirOf($)}/mods/switches.json`
    const json = (await $.fs.exists(path)) ? (JSON.parse(String(await $.fs.read(path))) as Record<string, unknown>) : {}
    const was = off
    off = json[NAME] === false
    if (off && !was) await setOffer($, () => HIDDEN)
  } catch {
    // A broken file changes nothing.
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await findPaths($)
    await readSwitch($)
    // A reload mid-compaction loses the run that would have cleared the row.
    if (!busy && (await read($, offerAtom)).stage === 'compacting') await setOffer($, () => HIDDEN)
    $.clock.every(3000, () => void readSwitch($))
    return next(e)
  })

  // After each main reply: is the context full enough to offer /compact?
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (!off && e.agentId === undefined) await check($).catch(err => log($, `check failed: ${String(err)}`))
    return result
  })

  // A compaction from anywhere (typed /compact, the engine's own, another mod) ends the offer.
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined || e.trigger === 'precompute') return next(e)
    // Our own run draws its own states; one from anywhere else is shown here.
    const ours = busy
    // Read now, for the line shown meanwhile and in case the result carries no count of its own.
    const size = ours ? null : await measure($).catch(() => null)
    const before = size?.tokens ?? 0
    if (!ours && !off) await setOffer($, o => ({ ...o, ...size, stage: 'compacting', why: '' }))
    let result: Awaited<ReturnType<typeof next>>
    try {
      result = await next(e)
    } catch (err) {
      const why = String(err instanceof Error ? err.message : err).slice(0, 140)
      if (!ours && !off) await setOffer($, o => ({ ...o, stage: 'failed', why }))
      throw err
    }
    const skip = 'skip' in result && result.skip ? String(result.skip) : ''
    if (!skip) await update($, askedAtom, () => 0)
    if (!ours && !off) {
      const from = 'tokensBefore' in result && typeof result.tokensBefore === 'number' && result.tokensBefore ? result.tokensBefore : before
      const after = skip ? 0 : await sizeAfter($, from, 'tokensAfter' in result && typeof result.tokensAfter === 'number' ? result.tokensAfter : 0)
      await setOffer($, o => ({ ...o, stage: skip ? 'failed' : 'done', why: skip || saved(from, after) }))
    }
    return result
  })

  on('command.run', { command: CMD }, async ($, e) => {
    if (off) return { text: 'Compact Mod is off. Turn it on with /mods.' }
    if (e.args.trim().toLowerCase() === 'now') {
      $.clock.after(0, () => void compactNow($))
      return { text: 'Compacting now.' }
    }
    const size = await measure($).catch(() => null)
    await setOffer($, () => ({ stage: 'ask', tokens: size?.tokens ?? 0, window: size?.window ?? 0, why: '' }))
    return {}
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const o = await read($, offerAtom)
    if (off || o.stage === 'hidden' || e.props.hasSurvey) return next(e)
    const below = await next(e)
    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const size = o.window ? `~${k(o.tokens)} of ${k(o.window)} (${pct(o)}%)` : o.tokens ? `~${k(o.tokens)} tokens` : 'size unknown'
    const message = {
      ask: `Context is getting full: ${size}.`,
      armed: 'Will compact after the next reply.',
      compacting: `Session context is nearly full${o.tokens ? ` at ${k(o.tokens)} tokens${o.window ? ` (${pct(o)}%)` : ''}` : ''}. Compacting in process...`,
      done: o.why,
      failed: `Could not compact: ${o.why || 'unknown reason'}.`,
    }[o.stage]
    return (
      <Box flexDirection="column">
        {below}
        {/* One line: the message on the left, cut short if need be, and every button on the right. */}
        <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap={1}>
          <Box flexDirection="row" gap={1} flexShrink={1}>
            <Text color="#d97757">{o.stage === 'compacting' ? '◌' : o.stage === 'done' ? '✔' : '✳'}</Text>
            <Text wrap="truncate-end">{message}</Text>
          </Box>
          <Box flexDirection="row" gap={1} flexShrink={0}>
            {o.stage === 'ask' && !e.props.isWorking && <Button key="now" label="Compact now" variant="primary" onPress={() => compactNow($, draft)} />}
            {o.stage === 'ask' && <Button key="after" label="After reply" onPress={() => setOffer($, cur => ({ ...cur, stage: 'armed' }))} />}
            {o.stage === 'ask' && <Button key="notnow" label="Later" onPress={() => notNow($)} />}
            {o.stage === 'armed' && !e.props.isWorking && <Button key="now" label="Compact now" variant="primary" onPress={() => compactNow($, draft)} />}
            {o.stage === 'armed' && <Button key="cancel" label="Cancel" onPress={() => notNow($)} />}
            {o.stage === 'failed' && !e.props.isWorking && <Button key="retry" label="Try again" variant="primary" onPress={() => compactNow($, draft)} />}
            {o.stage === 'failed' && <Button key="dismiss" label="Dismiss" onPress={() => notNow($)} />}
            {o.stage === 'done' && <Button key="ok" label="Dismiss" onPress={() => setOffer($, () => HIDDEN)} />}
          </Box>
        </Box>
        {/* The second line, only while asking. */}
        {o.stage === 'ask' && !e.props.isWorking && (
          <Input
            key="keep"
            placeholder="Optional: what the summary must keep, then Enter to compact"
            value={draft}
            submitLabel="compact"
            onInput={value => {
              draft = value
            }}
            onSubmit={value => compactNow($, value)}
          />
        )}
      </Box>
    )
  })
}
