/** One time the loop ran its task. */
export type Run = {
  n: number
  turnId: string
  startedAt: number
  /** 0 while it is still running. */
  endedAt: number
  /** Tool calls made by the main loop during this run. */
  tools: number
  /** First line of what Claude answered. */
  note: string
  /** Seconds picked before the next run (self-paced loops); 0 when none. */
  delaySec: number
  reason: string
  aborted: boolean
}

export type LoopState = {
  /** 'dynamic' = Claude picks each wait; 'every' = a fixed schedule. */
  kind: 'dynamic' | 'every'
  prompt: string
  status: 'working' | 'waiting' | 'stopped'
  startedAt: number
  /** When the next run is due; 0 when unknown. */
  nextAt: number
  delaySec: number
  reason: string
  /** Schedule of a fixed loop, in words and as cron. */
  every: string
  cron: string
  jobId: string
  /** How late the scheduler runs this job after its cron time. */
  offsetMs: number
  stoppedWhy: string
  /** Newest last; capped. */
  runs: Run[]
  total: number
}

declare module 'claude-code' {
  interface PluginState {
    'loop-mod': { loop: LoopState | null }
  }
}
