/** What the row above the prompt shows. */
export type Stage = 'hidden' | 'ask' | 'armed' | 'compacting' | 'failed'

export type Offer = {
  stage: Stage
  /** Context tokens when the row was drawn. */
  tokens: number
  /** The model's context window. */
  window: number
  /** Why the last try failed; '' otherwise. */
  why: string
}

declare module 'claude-code' {
  interface PluginState {
    'compact-mod': {
      offer: Offer
      /** Tokens when the person last answered Not now; 0 when never, or after a compaction. */
      askedAt: number
    }
  }
}
