import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { LoopState } from '../types'
import { cycleSize, cycleSvg, rowsFor, titleSvg, wrap, type Station } from './art'
import { LATE_FIXED_MS, LATE_MS, clockText, endRun, isLoopText, newLoop, nextCron, openRun, patchRun, promptOf, span, startRun } from './loop'
import { claudeDirOf, removeFile } from './platform'

// Loop Mod: a side pane that draws a running /loop. It only watches; it never changes a call.

const NAME = 'loop-mod'
const PANE = 'loop-mod'
const TITLE = 'Loop'
const HIDE_KEY = `${NAME}:hidden`
const COL_PX = 7.5

const loopAtom = atom({ plugin: 'loop-mod', key: 'loop' } as const, null as LoopState | null)

// Module variables reset on a reload; the loop itself lives in $.state.
let off = false
let hidden = false
/** The prompt of a /loop that is about to start its turn. */
let asked: string | null = null
/** The next turn was fired by the loop's own timer. */
let fired = false
/** The main loop's running turn. */
let turn = { id: '', startedAt: 0 }

async function log($: EngineInterface, where: string, err: unknown) {
  try {
    const path = `${claudeDirOf($)}/mods-logs/${NAME}.log`
    const old = (await $.fs.exists(path)) ? String(await $.fs.read(path)) : ''
    await $.fs.write(path, `${old}${new Date(await $.clock.now()).toISOString()} ${where}: ${String(err instanceof Error ? err.message : err)}\n`.slice(-20_000))
  } catch {
    // Nowhere left to report it.
  }
}

/** Watching must never break the turn it watches. */
async function safely($: EngineInterface, where: string, work: () => Promise<unknown>) {
  try {
    if (!off) await work()
  } catch (err) {
    await log($, where, err)
  }
}

async function openPane($: EngineInterface) {
  await $.ui.open({ id: PANE, title: TITLE })
}

async function change($: EngineInterface, fn: (loop: LoopState) => LoopState) {
  await update($, loopAtom, cur => (cur ? fn(cur) : cur))
}

/** A new loop replaces the one on screen and opens the pane once. */
async function begin($: EngineInterface, prompt: string) {
  const now = await $.clock.now()
  await update($, loopAtom, () => newLoop(prompt, now))
  if (!hidden) await openPane($)
}

type WakeInput = { delaySeconds?: number; reason?: string; prompt?: string; stop?: boolean }
type WakeResult = { scheduledFor?: number; clampedDelaySeconds?: number } | undefined

async function onWakeup($: EngineInterface, input: WakeInput, result: WakeResult) {
  const now = await $.clock.now()
  const loop = await read($, loopAtom)
  if (input.stop) {
    if (loop?.kind === 'dynamic') await change($, l => ({ ...l, status: 'stopped', nextAt: 0, stoppedWhy: 'Claude ended the loop: the task is finished' }))
    return
  }
  if (!loop || loop.kind !== 'dynamic' || loop.status === 'stopped') await begin($, promptOf(input.prompt ?? ''))
  const delaySec = result?.clampedDelaySeconds ?? input.delaySeconds ?? 0
  const nextAt = result?.scheduledFor || now + delaySec * 1000
  // Kept for up to 100 runs, so one long reason must not pile up.
  const reason = (input.reason ?? '').slice(0, 200)
  await change($, l => {
    if (!turn.id) return { ...l, nextAt, delaySec, reason, status: 'waiting' }
    const running = { ...startRun(l, turn.id, turn.startedAt || now), nextAt, delaySec, reason }
    return patchRun(running, turn.id, r => ({ ...r, delaySec, reason }))
  })
}

type CronInput = { cron?: string; prompt?: string; recurring?: boolean }
type CronResult = { id?: string; humanSchedule?: string; nextFireAt?: number } | undefined

async function onSchedule($: EngineInterface, input: CronInput, result: CronResult) {
  const loop = await read($, loopAtom)
  const id = result?.id
  // Only the schedule a /loop sets up during its first run: other recurring jobs are not loops.
  if (input.recurring === false || !id || !loop || loop.jobId || !openRun(loop)) return
  const cron = input.cron ?? ''
  const plain = nextCron(cron, await $.clock.now())
  const offsetMs = result?.nextFireAt && plain ? Math.max(0, result.nextFireAt - plain) : 0
  await change($, l => ({ ...l, kind: 'every', cron, every: result?.humanSchedule || cron || 'a fixed schedule', jobId: id, offsetMs }))
}

async function onDelete($: EngineInterface, id: string | undefined, result: { endedLoopWakeup?: boolean } | undefined) {
  await change($, l => {
    // A self-paced loop has no job of its own: the engine says when the deleted task was its wake-up.
    const mine = (!!id && l.jobId === id) || (l.kind === 'dynamic' && !!result?.endedLoopWakeup)
    return mine ? { ...l, status: 'stopped', nextAt: 0, stoppedWhy: 'The schedule was deleted' } : l
  })
}

/** Reads the shared switch file and the open request /mods leaves for this chat. Never throws. */
async function readSwitch($: EngineInterface) {
  try {
    const path = `${claudeDirOf($)}/mods/switches.json`
    const json = (await $.fs.exists(path)) ? (JSON.parse(String(await $.fs.read(path))) as Record<string, unknown>) : {}
    const nowOff = json[NAME] === false
    const nowHidden = json[HIDE_KEY] === true
    if ((nowOff && !off) || (nowHidden && !hidden)) await $.ui.close({ id: PANE }).catch(() => undefined)
    const changed = nowOff !== off
    off = nowOff
    hidden = nowHidden
    if (changed) $.ui.invalidate('ui.render')
    const req = `${claudeDirOf($)}/mods/.open-${NAME}-${await $.session.id()}`
    if (await $.fs.exists(req)) {
      await removeFile($, req)
      if (!off) await openPane($)
    }
  } catch (err) {
    await log($, 'switch', err)
  }
}

async function tick($: EngineInterface) {
  await readSwitch($)
  const loop = await read($, loopAtom)
  if (!off && loop && loop.status !== 'stopped') $.ui.invalidate('ui.render')
}

const runCount = (n: number) => `${n} ${n === 1 ? 'run' : 'runs'}`

/** The four boxes. All about a step is written inside its box. */
function stationsOf(loop: LoopState, now: number, chars: number, rows: number): { stations: Station[]; active: number; handed: boolean } {
  const most = Math.min(rows, 4)
  const run = openRun(loop)
  const left = loop.nextAt ? (loop.nextAt - now) / 1000 : 0
  const late = loop.status === 'waiting' && loop.nextAt > 0 && now - loop.nextAt > (loop.kind === 'every' ? LATE_FIXED_MS : LATE_MS)
  // A self-paced run that has set its wake-up is at box 2 until its answer is done.
  const picked = loop.status === 'working' && loop.kind === 'dynamic' && loop.nextAt > 0
  const active = loop.status === 'stopped' || late ? -1 : loop.status === 'working' ? (picked ? 1 : 0) : left > 0 || !loop.nextAt ? 2 : 3

  const past = [...loop.runs]
    .reverse()
    .filter(r => r.endedAt)
    .map(r => `${r.aborted ? '✕' : '✓'} ${r.n} · ${span((r.endedAt - r.startedAt) / 1000)}`)
  const first: Station = {
    title: 'Run',
    big: run ? `Run ${run.n}` : runCount(loop.total),
    // Two short lines for the running run: one long one is cut in a narrow pane.
    lines: [...(run ? [span((now - run.startedAt) / 1000), `${run.tools} tool calls`] : []), ...past],
  }
  const second: Station =
    loop.kind === 'every'
      ? { title: 'Schedule', big: 'Fixed', lines: wrap(loop.every, chars, most) }
      : { title: 'Pick wait', big: loop.delaySec ? span(loop.delaySec) : '1m to 1h', lines: wrap(loop.reason || 'Claude chooses how long', chars, most) }
  const third: Station =
    loop.status === 'stopped'
      ? { title: 'Wait', big: 'Stopped', lines: wrap(loop.stoppedWhy, chars, most) }
      : late
        ? { title: 'Wait', big: 'Overdue', lines: wrap('The wake-up may have been cancelled', chars, most) }
        : loop.status === 'working'
          ? { title: 'Wait', big: 'Not yet', lines: wrap('Starts when the run ends', chars, most) }
          : { title: 'Wait', big: left > 0 ? span(left) : loop.nextAt ? 'Due now' : 'Waiting', lines: loop.nextAt ? [`next at ${clockText(loop.nextAt)}`] : ['next time unknown'] }
  const fourth: Station = { title: 'Wake up', big: 'Again', lines: [...wrap(loop.prompt, chars, most - 1), `since ${clockText(loop.startedAt)}`] }

  // Nothing has been handed over before the first run.
  return { stations: [first, second, third, fourth], active, handed: !(active === 0 && loop.total <= 1) }
}

/** The square before any loop has started. */
const EMPTY: Station[] = [
  { title: 'Run', big: 'No loop', lines: ['Type /loop 2m', 'and your task'] },
  { title: 'Pick wait', big: '-', lines: [] },
  { title: 'Wait', big: '-', lines: [] },
  { title: 'Wake up', big: '-', lines: [] },
]

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await safely($, 'start', async () => {
      await $.command.register({ name: NAME, description: 'Show the /loop pane: the cycle, the countdown and the run history', immediate: true })
    })
    await readSwitch($)
    $.clock.every(5000, () => {
      void tick($).catch(() => undefined)
    })
    return next(e)
  })

  on('command.run', { command: NAME }, async $ => {
    if (off) return { text: 'Loop Mod is off. Turn it on in /mods.' }
    await openPane($)
    return { text: 'Loop pane opened.' }
  })

  on('command.run', { command: 'loop' }, async ($, e, next) => {
    await safely($, 'loop command', async () => {
      // The timer sends "/loop …" again; that is the next run, not a new loop.
      if (e.origin?.kind === 'scheduled-trigger') fired = true
      else asked = promptOf(`/loop ${e.args}`)
    })
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    await safely($, 'prompt', async () => {
      // Delivered into a running turn, it starts no turn of its own.
      if (e.turnId) return
      if (e.origin?.kind === 'scheduled-trigger') {
        const loop = await read($, loopAtom)
        if (loop && loop.status !== 'stopped' && (isLoopText(e.text) || promptOf(e.text) === loop.prompt)) fired = true
        asked = null
      } else if (isLoopText(e.text)) asked = promptOf(e.text)
    })
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      await safely($, 'turn start', async () => {
        const now = await $.clock.now()
        turn = { id: e.turnId, startedAt: now }
        const loop = await read($, loopAtom)
        // A wake-up can arrive with no submit: the due time and the prompt then say it is the loop.
        const due = !!loop && loop.status === 'waiting' && now >= loop.nextAt - 30_000 && (isLoopText(e.text) || e.text.trim() === loop.prompt)
        if (asked !== null && !fired) await begin($, asked)
        if (asked !== null || fired || due) await change($, l => startRun(l, e.turnId, now))
        asked = null
        fired = false
      })
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) {
      await safely($, 'turn end', async () => {
        const now = await $.clock.now()
        const before = await read($, loopAtom)
        const run = before ? openRun(before) : undefined
        await change($, l => endRun(l, e.turnId, now, e.answer, e.isAborted, e.reason === 'error'))
        turn = { id: '', startedAt: 0 }
        // Only a turn that was a run of the loop.
        if (hidden || run?.turnId !== e.turnId) return
        const loop = await read($, loopAtom)
        if (!loop) return
        const how = e.isAborted ? 'interrupted after' : e.reason === 'error' ? 'failed after' : 'done in'
        const then = loop.status === 'stopped' ? 'loop stopped' : loop.nextAt ? `next at ${clockText(loop.nextAt)}` : 'waiting'
        const said = `${TITLE}: run ${run.n} ${how} ${span((now - run.startedAt) / 1000)}, ${run.tools} tool ${run.tools === 1 ? 'call' : 'calls'}, ${then}`
        // Fire and forget: a toast is only a hint.
        void Promise.resolve()
          .then(() => $.ui.toast(said))
          .catch(() => undefined)
      })
    }
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId) return ran
    await safely($, 'tool', async () => {
      const call = e as unknown as { tool: string; skill?: string; args?: string; id?: string }
      const answer = ran as { result?: unknown; isError?: boolean; deny?: string }
      // A refused or failed call changed nothing.
      const refused = answer.deny !== undefined || !!answer.isError
      // The model can start a loop itself, through the skill.
      if (call.tool === 'Skill' && call.skill === 'loop' && !refused) {
        const current = await read($, loopAtom)
        if (current && openRun(current)?.turnId === turn.id) return
        await begin($, promptOf(call.args ?? ''))
        if (turn.id) await change($, l => startRun(l, turn.id, turn.startedAt))
        return
      }
      if (turn.id) await change($, l => patchRun(l, turn.id, r => ({ ...r, tools: r.tools + 1 })))
      if (refused) return
      if (call.tool === 'ScheduleWakeup') await onWakeup($, call as WakeInput, answer.result as WakeResult)
      else if (call.tool === 'CronCreate') await onSchedule($, call as CronInput, answer.result as CronResult)
      else if (call.tool === 'CronDelete') await onDelete($, call.id, answer.result as { endedLoopWakeup?: boolean } | undefined)
    })
    return ran
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Text } = els
    const Svg = e.surface !== 'terminal' && 'Svg' in els ? els.Svg : undefined
    if (off) return <Text dimColor>Loop Mod is off. Turn it on in /mods.</Text>
    const loop = await read($, loopAtom)
    const now = await $.clock.now()
    const cols = Math.max(30, Number((e.props as { bodyColumns?: number }).bodyColumns) || 50)
    const size = cycleSize(Math.floor((cols - 2) * COL_PX))
    const half = Math.floor((cols - 3) / 2)
    // Characters that fit one line of a box, drawn or in the terminal.
    const chars = Svg ? Math.floor(((size - 72) / 2 - 22) / 7.1) : half - 4
    const { stations, active, handed } = loop ? stationsOf(loop, now, chars, Svg ? rowsFor(size) : 4) : { stations: EMPTY, active: -1, handed: false }

    // These two sit outside the boxes: the loop's prompt above, every run below.
    const heading = loop && Svg ? titleSvg(loop.prompt, size) : null
    const title = !loop ? null : Svg && heading ? <Svg source={heading.source} alt={loop.prompt} width={heading.width} height={heading.height} /> : <Text bold color="claude">{loop.prompt}</Text>
    const older = loop ? loop.total - loop.runs.length : 0
    const history = loop ? (
      <Box flexDirection="column" marginTop={1}>
        <Text bold>Run history</Text>
        {loop.runs.length === 0 ? <Text dimColor>No run seen yet.</Text> : null}
        {[...loop.runs].reverse().map(r => (
          <Box key={`run:${r.n}`} flexDirection="column" marginTop={1}>
            <Text bold color={!r.endedAt ? 'claude' : r.aborted ? 'warning' : 'success'}>
              {`${!r.endedAt ? '●' : r.aborted ? '✕' : '✓'} Run ${r.n} · ${clockText(r.startedAt)} · ${span(((r.endedAt || now) - r.startedAt) / 1000)} · ${r.tools} tool calls`}
            </Text>
            {r.note ? <Text>{r.note}</Text> : null}
            {r.delaySec ? <Text dimColor>{`then waited ${span(r.delaySec)}${r.reason ? `: ${r.reason}` : ''}`}</Text> : null}
          </Box>
        ))}
        {older > 0 ? <Text dimColor>{`… ${older} older runs not kept`}</Text> : null}
      </Box>
    ) : null

    if (Svg) {
      const said = stations.map((s, i) => `${i + 1}. ${s.title}${i === active ? ' (now)' : ''}: ${[s.big, ...s.lines].join(', ')}`).join('; ')
      return (
        <Box flexDirection="column" paddingX={1}>
          {title}
          <Box marginTop={title ? 1 : 0}>
            <Svg source={cycleSvg(stations, active, handed, size, now)} isInteractive alt={said} width={size} height={size} />
          </Box>
          {history}
        </Box>
      )
    }
    const box = (i: number) => (
      <Box key={`box:${i}`} flexDirection="column" borderStyle={i === active ? 'double' : 'round'} borderColor={i === active ? 'claude' : undefined} paddingX={1} width={half}>
        <Text bold wrap="truncate-end">{`${i + 1}. ${stations[i]!.title}${i === active ? ' ◀' : ''}`}</Text>
        <Text wrap="truncate-end">{stations[i]!.big}</Text>
        {stations[i]!.lines.slice(0, 4).map((line, n) => (
          <Text key={`line:${i}:${n}`} dimColor wrap="truncate-end">
            {line}
          </Text>
        ))}
      </Box>
    )
    // Clockwise: 1 and 2 on top, 4 and 3 underneath.
    return (
      <Box flexDirection="column">
        {title}
        <Box flexDirection="row" gap={1}>
          {box(0)}
          {box(1)}
        </Box>
        <Box flexDirection="row" gap={1}>
          {box(3)}
          {box(2)}
        </Box>
        {history}
      </Box>
    )
  })
}
