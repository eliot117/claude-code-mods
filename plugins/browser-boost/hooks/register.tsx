import type { EngineInterface, Register } from 'claude-code'
import {
  type Action,
  HINTS,
  NUDGE_AFTER,
  PLAYBOOK,
  formatStatus,
  resultHints,
  scaledShots,
  staleCoordinateAction,
  tokensSaved,
  withScale,
} from './lib.ts'
import { claudeDirOf, findPaths, mkdirs, removeFile } from './platform'

// Browser Boost: a browsing playbook in the prompt, smaller default screenshots, a stop on
// coordinate clicks that would fail, and a nudge to batch. Added for this mods pack:
// the /mods switch (switches.json), a side pane with this chat's numbers, the
// /browser-boost-mod command that opens it, and the /mods Open button.

const NAME = 'browser-boost'
const PANE = 'browser-boost'
const TITLE = 'Browser Boost'
const HIDE_KEY = `${NAME}:hidden`
const RECENT_MAX = 8
const ACCENT = '#2563eb'

// Browser MCP servers whose `computer` tool takes a `scale` and that have a `browser_batch`.
const BATCHING = /^mcp__(Claude_Browser|claude-in-chrome)__/
const BROWSER = /^mcp__(Claude_Browser|claude-in-chrome|playwright)__/

type Recent = { at: number; name: string; note: string; failed: boolean }

// Module variables reset on a reload; the switches live in switches.json.
let off = false
let hidden = false
let polling = false
let streak = 0
let calls = 0
let batched = 0
let saved = 0
let scaled = 0
let stopped = 0
let nudges = 0
let recent: Recent[] = []

async function log($: EngineInterface, where: string, err: unknown) {
  try {
    const dir = `${claudeDirOf($)}/mods-logs`
    await mkdirs($, dir)
    const path = `${dir}/${NAME}.log`
    const old = (await $.fs.exists(path)) ? String(await $.fs.read(path)) : ''
    await $.fs.write(path, `${old}${new Date(await $.clock.now()).toISOString()} ${where}: ${String(err instanceof Error ? err.message : err)}\n`.slice(-20_000))
  } catch {
    // Nowhere left to report it.
  }
}

async function openPane($: EngineInterface) {
  return $.ui.open({ id: PANE, title: TITLE })
}

/** Reads the shared switch file and the open request /mods leaves for this chat. Never throws. */
async function readSwitch($: EngineInterface) {
  try {
    await findPaths($)
    const path = `${claudeDirOf($)}/mods/switches.json`
    const json = (await $.fs.exists(path)) ? (JSON.parse(String(await $.fs.read(path))) as Record<string, unknown>) : {}
    const nowOff = json[NAME] === false
    const nowHidden = json[HIDE_KEY] === true
    if ((nowOff && !off) || (nowHidden && !hidden)) {
      await $.ui.close({ id: PANE }).catch(() => undefined)
      // Off or hidden also takes its numbers off the status bar.
      $.ui.status('')
    }
    const changed = nowOff !== off
    off = nowOff
    hidden = nowHidden
    if (changed) $.ui.invalidate('ui.render')
    const req = `${claudeDirOf($)}/mods/.open-${NAME}-${await $.session.id()}`
    if (await $.fs.exists(req)) {
      await removeFile($, req)
      if (!off && !hidden) await openPane($)
    }
  } catch (err) {
    await log($, 'switch', err)
  }
}

function remember(r: Recent) {
  recent = [r, ...recent].slice(0, RECENT_MAX)
}

const clockOf = (ms: number) => (ms ? new Date(ms).toTimeString().slice(0, 8) : '')
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))

// Fire and forget: a toast is only a hint.
function toast($: EngineInterface, text: string) {
  void Promise.resolve()
    .then(() => $.ui.toast(`${TITLE}: ${text}`))
    .catch(() => undefined)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({ name: 'browser-boost-mod', description: 'Open the Browser Boost side pane: this chat\'s browser calls, batches and tokens saved', immediate: true })
    } catch (err) {
      await log($, 'command not registered', err)
    }
    await readSwitch($)
    if (!polling) {
      polling = true
      $.clock.every(3000, () => {
        void readSwitch($).catch(() => undefined)
      })
    }
    return next(e)
  })

  on('command.run', { command: 'browser-boost-mod' }, async $ => {
    await readSwitch($)
    if (off) return { text: 'Browser Boost is off. Turn it on in /mods.' }
    if (hidden) return { text: 'Browser Boost is hidden. Press Shown in /mods to show it.' }
    const opened = await openPane($).catch(async err => {
      await log($, 'pane open', err)
      return null
    })
    if (opened === null) return { text: `The pane did not open. The reason is in ~/.claude/mods-logs/${NAME}.log.` }
    return { text: 'Browser Boost pane opened.' }
  })

  // Rides the first user message's context blocks, so it stays in the prompt cache.
  on('prompt.context', async ($, e, next) => {
    const ctx = await next(e)
    if (off) return ctx
    return { ...ctx, blocks: [...ctx.blocks, { name: 'browserPlaybook', text: PLAYBOOK }] }
  })

  // The pattern is written inline (not BROWSER) so the event type narrows to the browser tools.
  on('tool.call', { tool: /^mcp__(Claude_Browser|claude-in-chrome|playwright)__/ }, async ($, e, next) => {
    if (off) return next(e)
    const name = e.tool.replace(BROWSER, '')
    const isBatching = BATCHING.test(e.tool)
    const now = await $.clock.now().catch(() => 0)
    let input = e
    let note = ''

    if (isBatching && name === 'computer') {
      input = withScale(e as Record<string, unknown>) as typeof e
      if ((input as Record<string, unknown>).scale !== (e as Record<string, unknown>).scale) {
        scaled++
        note = 'screenshot scaled down'
      }
    } else if (isBatching && name === 'browser_batch' && Array.isArray(e.actions)) {
      // The browser refuses a coordinate click on a page it hasn't screenshotted; catch it before any step runs.
      const stale = staleCoordinateAction(e.actions as Action[])
      if (stale !== -1) {
        stopped++
        remember({ at: now, name, note: `stopped: step ${stale + 1} clicks a stale coordinate`, failed: true })
        $.ui.invalidate('ui.render')
        if (!hidden) toast($, `stopped a ${e.actions.length}-step batch before it ran, step ${stale + 1} would have failed`)
        return {
          deny: `browser-boost: actions[${stale}] clicks by coordinate after a navigate with no screenshot in between, so it would fail. Batch navigate + find first, then click by ref in a second batch.`,
        }
      }
      const actions = (e.actions as Action[]).map(a => {
        if (a.name !== 'computer' || !a.input) return a
        const scaledInput = withScale(a.input)
        if (scaledInput.scale !== a.input.scale) scaled++
        return { ...a, input: scaledInput }
      })
      input = { ...e, actions } as typeof e
      note = `${actions.length} step${actions.length === 1 ? '' : 's'} in one call`
    }

    const ran = await next(input)
    if (ran.deny !== undefined) return ran

    const text = ran.text ?? ''
    calls++
    const spared = tokensSaved(text)
    saved += spared
    if (spared > 0 && !hidden) {
      const { count, full } = scaledShots(text)
      toast($, `${count === 1 ? 'screenshot' : `${count} screenshots`} ${k(full)} to ${k(full - spared)} tokens`)
    }
    if (name === 'browser_batch') {
      batched++
      streak = 0
    } else if (isBatching) {
      streak++
    }
    if (!hidden) $.ui.status(formatStatus(calls, batched, saved))

    const hints = resultHints(text)
    if (streak === NUDGE_AFTER && ran.isError === undefined) {
      hints.push(HINTS.batch)
      nudges++
    }
    remember({ at: now, name, note: note || (hints.length ? 'hint added' : ''), failed: ran.isError === true })
    $.ui.invalidate('ui.render')
    return hints.length > 0 ? { ...ran, context: [...(ran.context ?? []), ...hints] } : ran
  }).catch(($, e, next) => next(e))

  on('ui.press', { plugin: NAME, element: 'hide' }, async $ => {
    await $.ui.close({ id: PANE }).catch(() => undefined)
    return { element: 'hide' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    if (off) return <Text dimColor>Browser Boost is off. Turn it on in /mods.</Text>
    const cols = Math.max(30, Number((e.props as { bodyColumns?: number }).bodyColumns) || 50)
    const noop = () => undefined
    const stat = (label: string, value: string) => (
      <Box key={`stat-${label}`} flexDirection="row" justifyContent="space-between" width={cols}>
        <Text dimColor>{label}</Text>
        <Text bold>{value}</Text>
      </Box>
    )
    return (
      <Box flexDirection="column" width={cols}>
        <Box flexDirection="row" justifyContent="space-between" width={cols}>
          <Text bold color={ACCENT}>
            In this chat
          </Text>
          <Button key="hide" onPress={noop}>
            Hide
          </Button>
        </Box>
        <Box flexDirection="column" marginTop={1}>
          {stat('Browser calls', String(calls))}
          {stat('Batched calls', String(batched))}
          {stat('Screenshots scaled down', String(scaled))}
          {stat('Tokens saved (about)', k(saved))}
          {stat('Failing clicks stopped', String(stopped))}
          {stat('Batch nudges', String(nudges))}
        </Box>
        <Box flexDirection="column" marginTop={1}>
          <Text bold>Recent</Text>
          {recent.length === 0 ? (
            <Text dimColor>No browser calls yet.</Text>
          ) : (
            recent.map((r, i) => (
              <Text key={`recent-${i}`} wrap="truncate-end" color={r.failed ? 'red' : undefined}>
                {`${clockOf(r.at)}  ${r.name}${r.note ? ` · ${r.note}` : ''}`}
              </Text>
            ))
          )}
        </Box>
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor wrap="wrap">
            Adds a browsing playbook to the prompt, takes screenshots at 0.6 scale unless asked, stops coordinate clicks that would fail, and nudges toward browser_batch.
          </Text>
        </Box>
      </Box>
    )
  })
}
