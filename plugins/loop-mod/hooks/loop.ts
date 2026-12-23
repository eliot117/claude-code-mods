// Pure rules of a loop: reading the command, the schedule and the clock.
import type { LoopState, Run } from '../types'

export const MAX_RUNS = 100
/** A run this late means the wake-up was most likely cancelled. */
export const LATE_MS = 3 * 60_000
/** A fixed schedule also waits for the chat to be idle, so it gets longer. */
export const LATE_FIXED_MS = 15 * 60_000

export const isLoopText = (text: string) => /^\s*\/loop(\s|$)/.test(text) || /<command-name>\/?loop<\/command-name>/.test(text) || text.includes('<<autonomous-loop')

/** "/loop 5m check the deploy" gives "check the deploy". */
export function promptOf(text: string): string {
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1] ?? text.replace(/^\s*\/loop(?=\s|$)/, '')
  const bare = args.trim().replace(/^\d+\s*[smhd]\b\s*/i, '').replace(/\s+every\s+\d+\s*[a-z]+\s*$/i, '')
  return !bare || bare.startsWith('<<autonomous-loop') ? 'Self-directed loop' : bare
}

export const firstLine = (text: string) => (text.split('\n').find(l => l.trim()) ?? '').replace(/[*_`#>]/g, '').trim().slice(0, 160)

export function span(sec: number): string {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 60)}h`
}

export const clockText = (ms: number) => new Date(ms).toTimeString().slice(0, 5)

function fits(field: string, value: number, min: number): boolean {
  return field.split(',').some(part => {
    const [range = '', step] = part.split('/')
    const [lo = NaN, hi] = range === '*' ? [min, Infinity] : range.split('-').map(Number)
    const end = hi ?? (step ? Infinity : lo)
    return value >= lo && value <= end && (value - lo) % (Number(step) || 1) === 0
  })
}

/** The next minute after `from` that a 5-field cron matches, local time; 0 if none within 8 days. */
export function nextCron(cron: string, from: number): number {
  const f = cron.trim().split(/\s+/)
  if (f.length !== 5) return 0
  let t = Math.floor(from / 60_000) * 60_000
  for (let i = 0; i < 8 * 1440; i++) {
    t += 60_000
    const d = new Date(t)
    if (fits(f[0]!, d.getMinutes(), 0) && fits(f[1]!, d.getHours(), 0) && fits(f[2]!, d.getDate(), 1) && fits(f[3]!, d.getMonth() + 1, 1) && fits(f[4]!, d.getDay(), 0)) return t
  }
  return 0
}

/** The next real run: the cron time plus the scheduler's own delay for this job. */
export function fireAfter(cron: string, now: number, offsetMs: number): number {
  const at = nextCron(cron, now - offsetMs)
  return at ? at + offsetMs : 0
}

export function newLoop(prompt: string, now: number): LoopState {
  return { kind: 'dynamic', prompt, status: 'working', startedAt: now, nextAt: 0, delaySec: 0, reason: '', every: '', cron: '', jobId: '', offsetMs: 0, stoppedWhy: '', runs: [], total: 0 }
}

export const openRun = (loop: LoopState): Run | undefined => {
  const last = loop.runs[loop.runs.length - 1]
  return last && !last.endedAt ? last : undefined
}

export function startRun(loop: LoopState, turnId: string, now: number): LoopState {
  if (openRun(loop)?.turnId === turnId) return loop
  const run: Run = { n: loop.total + 1, turnId, startedAt: now, endedAt: 0, tools: 0, note: '', delaySec: 0, reason: '', aborted: false }
  // A run that never reported its end is closed here, so only one is ever open.
  const done = loop.runs.map(r => (r.endedAt ? r : { ...r, endedAt: now }))
  return { ...loop, status: 'working', nextAt: 0, stoppedWhy: '', total: run.n, runs: [...done, run].slice(-MAX_RUNS) }
}

export const patchRun = (loop: LoopState, turnId: string, change: (r: Run) => Run): LoopState => ({
  ...loop,
  runs: loop.runs.map(r => (r.turnId === turnId && !r.endedAt ? change(r) : r)),
})

/** The turn of a run is over: wait for the next one, or say why there is none. */
export function endRun(loop: LoopState, turnId: string, now: number, answer: string, aborted: boolean, failed = false): LoopState {
  const run = openRun(loop)
  if (!run || run.turnId !== turnId) return loop
  const next = patchRun(loop, turnId, r => ({ ...r, endedAt: now, note: aborted ? 'Interrupted' : failed ? 'Ended with an error' : firstLine(answer), aborted: aborted || failed }))
  if (next.status === 'stopped') return next
  if (next.kind === 'every') return { ...next, status: 'waiting', nextAt: fireAfter(next.cron, now, next.offsetMs) }
  if (next.nextAt) return { ...next, status: 'waiting' }
  return { ...next, status: 'stopped', stoppedWhy: aborted ? 'You interrupted the run' : failed ? 'The run ended with an error' : 'The run ended without setting a next wake-up' }
}
