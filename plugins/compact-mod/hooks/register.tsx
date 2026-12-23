import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { Offer } from '../types'
import { claudeDirOf, findPaths } from './platform'

// Compact Mod: when the context passes 60% of the window, a row above the prompt offers
// /compact (Compact now, After the next reply, Not now). It replaces the question pop-up the
// prompt hook used to ask. Not now waits until the context grows another 40k tokens.

const NAME = 'compact-mod'
const CMD = 'compact-mod'
/** Share of the window at which the row appears. */
const ASK_SHARE = 0.6
/** After Not now, ask again only once the context has grown this much more. */
const ASK_AGAIN = 40_000

const HIDDEN: Offer = { stage: 'hidden', tokens: 0, window: 0, why: '' }
const offerAtom = atom({ plugin: 'compact-mod', key: 'offer' } as const, HIDDEN)
const askedAtom = atom({ plugin: 'compact-mod', key: 'askedAt' } as const, 0)

// Module variables reset on a reload; the row itself lives in $.state.
let off = false
let draft = ''
// True from the first try to the last, so a second press cannot start a second compaction.
let busy = false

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
  const { context } = await $.session.usage()
  if (!context.tokens || !context.window) return null
  return { tokens: context.tokens, window: context.window }
}

/** After a reply: show the row, run an armed compaction, or clear a row that no longer applies. */
async function check($: EngineInterface) {
  const cur = await read($, offerAtom)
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
    await setOffer($, () => HIDDEN)
    const after = r && 'tokensAfter' in r && typeof r.tokensAfter === 'number' ? r.tokensAfter : 0
    const from = r && 'tokensBefore' in r && typeof r.tokensBefore === 'number' ? r.tokensBefore : before
    await log($, `compacted ${k(from)} -> ${after ? k(after) : '?'}`)
    try {
      $.ui.toast(after ? `Compacted: ${k(from)} → ${k(after)} tokens.` : 'Compacted.')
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
    const result = await next(e)
    if (e.agentId === undefined && e.trigger !== 'precompute' && !('skip' in result && result.skip)) {
      await update($, askedAtom, () => 0)
      const cur = await read($, offerAtom)
      if (cur.stage !== 'compacting') await setOffer($, () => HIDDEN)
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
    // Hidden while Claude works, except to say a compaction is waiting or running.
    if (e.props.isWorking && o.stage !== 'armed' && o.stage !== 'compacting') return next(e)
    const below = await next(e)
    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const size = o.window ? `~${k(o.tokens)} of ${k(o.window)} (${pct(o)}%)` : o.tokens ? `~${k(o.tokens)} tokens` : 'size unknown'
    const message = {
      ask: `Context is getting full: ${size}. Compact it now?`,
      armed: 'Will compact after the next reply.',
      compacting: `Compacting ${size}…`,
      failed: `Could not compact: ${o.why || 'unknown reason'}.`,
    }[o.stage]
    return (
      <Box flexDirection="column">
        {below}
        <Box flexDirection="row" gap={1}>
          <Text color="#d97757">{o.stage === 'compacting' ? '◌' : '✳'}</Text>
          <Text>{message}</Text>
        </Box>
        {o.stage === 'ask' && (
          <Input
            key="keep"
            placeholder="Optional: what the summary must keep, then press Enter to compact"
            value={draft}
            submitLabel="compact"
            onInput={value => {
              draft = value
            }}
            onSubmit={value => compactNow($, value)}
          />
        )}
        <Box flexDirection="row" gap={1}>
          {o.stage === 'ask' && <Button key="now" label="Compact now" variant="primary" onPress={() => compactNow($, draft)} />}
          {o.stage === 'ask' && <Button key="after" label="After the next reply" onPress={() => setOffer($, cur => ({ ...cur, stage: 'armed' }))} />}
          {o.stage === 'ask' && <Button key="notnow" label="Not now" onPress={() => notNow($)} />}
          {o.stage === 'armed' && !e.props.isWorking && <Button key="now" label="Compact now" variant="primary" onPress={() => compactNow($, draft)} />}
          {o.stage === 'armed' && <Button key="cancel" label="Cancel" onPress={() => notNow($)} />}
          {o.stage === 'failed' && <Button key="retry" label="Try again" variant="primary" onPress={() => compactNow($, draft)} />}
          {o.stage === 'failed' && <Button key="dismiss" label="Dismiss" onPress={() => notNow($)} />}
        </Box>
      </Box>
    )
  })
}
