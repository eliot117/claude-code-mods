import type { EngineInterface, ModelForkResult, Register } from 'claude-code'
import { claudeDirOf, copyText, findPaths, isWin, mkdirs, ps, removeFile } from './platform'
import { FLAG, RECORD, STALE, isFlag, ownRecord, parseFamily, type Family, type Flag } from './family'

import type { Clock, Warm } from '../types'

const CLOCK = { plugin: 'cache-clock', key: 'clock' } as const
const WARM = { plugin: 'cache-clock', key: 'warm' } as const
// The followed run this chat turned down, by its start time.
const DECLINED = { plugin: 'cache-clock', key: 'declined' } as const

const FIVE_MIN = 5 * 60_000
// A followed cache with less than this left counts as cold.
const COLD_MARGIN = 5_000
const ONE_HOUR = 60 * 60_000
const DEMO_MS = 60_000
// A cold chat this big gets the handoff button: re-reading it costs the most.
const BIG = 150_000
// From this size up, a message sent into a cold cache is held until you say so.
const ASK_FROM = 50_000
// Who typed it: only a person has buttons to press, or a box to send from again.
const PERSON = new Set(['composer', 'bridge'])
const NEEDS_MSG = 'Keep warm can\'t start yet: after a compact, reload or resume Claude Code has no last request to repeat. Send one message here, then type /keepwarm again.'
const HELD = 'Not sent: the cache is cold. Press Send anyway above the box, or send it again.'
const BAR = 20

// Keep warm: one small background ping about 45 s before the cache would go cold.
// $.model.fork repeats the main thread's last request (same model, system prompt,
// tools, messages) with this one line after it, so the API reads the chat from its
// cache and the cache's timer starts again. The fork never writes the transcript.
const LEAD = 45_000
// Keep warm covers 4 hours. A 5 min cache takes about 57 pings for that, a 1 hour cache 3.
const MAX_PINGS = 65
const MAX_MS = 4 * 60 * 60_000
// A cache already good to within this of the 4 hours gets no more pings.
const END_SLACK = 5 * 60_000
const MAX_FAILS = 3
const RETRY_MS = 20_000
const PING_PROMPT = 'Reply with the single word: ok'
// Turns that are not the person typing: they do not count as "they are back".
const BACKGROUND = new Set(['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'channel', 'coordinator', 'observer', 'observer-activity', 'auto-continuation'])

const GOOD = '#16a34a'
const WARN = '#ca8a04'
const BAD = '#dc2626'
const COLD = '#2563eb'

// Module variables reset on a reload; the clock itself lives in $.state.
let sid = ''
let home = ''
let claudeDir = ''
let demo = false
let detected: 'unknown' | '5m' | '1h' = 'unknown'
let working = false
let pinging = false
// True once this plugin has seen a main-chat reply finish: only then can a ping repeat the last request.
let canFork = false
// The message held back because the cache is cold, or null when the row is not showing.
let held: { text: string; tokens: number; note: string } | null = null
// Who is above this chat, read once per chat id from its transcript.
let kin: { sid: string; family: Family; until: number } | undefined
let following = false

// The /mods switchboard turns this mod off in every chat with switches.json.
// "cache-clock:hidden": true in the same file hides the clock in every chat.
const NAME = 'cache-clock'
const HIDE_KEY = `${NAME}:hidden`
let off = false
let hidden = false
// The row's Hide button: hidden until the person's next message, in this chat only.
let snoozed = false

const switchesPath = ($: EngineInterface) => `${claudeDirOf($)}/mods/switches.json`

async function readSwitches($: EngineInterface): Promise<Record<string, unknown>> {
  const path = switchesPath($)
  if (!(await $.fs.exists(path))) return {}
  const json = JSON.parse(String(await $.fs.read(path))) as unknown
  return json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : {}
}

async function readSwitch($: EngineInterface) {
  let nowOff = off
  let nowHidden = hidden
  try {
    const json = await readSwitches($)
    nowOff = json[NAME] === false
    nowHidden = json[HIDE_KEY] === true
  } catch {
    // A broken or missing file changes nothing.
  }
  if (nowOff === off && nowHidden === hidden) return
  off = nowOff
  hidden = nowHidden
  if (off) await stopWarm($, 'Keep warm stopped: Cache Clock was turned off in /mods.')
  else if (hidden) await stopWarm($, 'Keep warm stopped: Cache Clock is hidden.')
  await redraw($)
}

async function redraw($: EngineInterface) {
  try {
    const c = await getClock($)
    if (c) await setClock($, { ...c, now: await $.clock.now() })
    $.ui.invalidate('ui.render')
  } catch {
    // The next tick redraws anyway.
  }
}

// Read, change, write the whole file, so every chat sees the choice within 3 s.
async function setHidden($: EngineInterface, value: boolean) {
  try {
    const json = await readSwitches($)
    if (value) json[HIDE_KEY] = true
    else delete json[HIDE_KEY]
    await mkdirs($, `${claudeDirOf($)}/mods`)
    await $.fs.write(switchesPath($), `${JSON.stringify(json, null, 2)}\n`)
  } catch (err) {
    await log($, `save hidden failed: ${String(err)}`)
  }
  hidden = value
  if (value) await stopWarm($, 'Keep warm stopped: Cache Clock is hidden.')
  await redraw($)
}

const short = (tokens: number) => `${Math.round(tokens / 1000)}k`
const mmss = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
const ago = (ms: number) => {
  const m = Math.floor(ms / 60_000)
  return m < 1 ? 'just now' : m === 1 ? '1 min ago' : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ago`
}

/** Where the cache length comes from: Anthropic's own reply, the demo, or a guess before the first reply. */
function lengthLabel(c: Clock) {
  if (c.ttlSource === 'demo') return '60 s demo cache, this chat only'
  if (c.ttlSource === 'detected') return `${c.ttlMs === ONE_HOUR ? '1 hour' : '5 min'} cache`
  return '5 min cache, a guess until the first reply'
}

function ttl(): { ttlMs: number; ttlSource: Clock['ttlSource'] } {
  if (demo) return { ttlMs: DEMO_MS, ttlSource: 'demo' }
  if (detected === '1h') return { ttlMs: ONE_HOUR, ttlSource: 'detected' }
  if (detected === '5m') return { ttlMs: FIVE_MIN, ttlSource: 'detected' }
  return { ttlMs: FIVE_MIN, ttlSource: 'default' }
}

async function getClock($: EngineInterface): Promise<Clock | null> {
  const { value } = await $.state.get(CLOCK)
  return value ?? null
}

async function setClock($: EngineInterface, c: Clock | null) {
  await $.state.set(CLOCK, c)
}

async function getWarm($: EngineInterface): Promise<Warm | null> {
  const { value } = await $.state.get(WARM)
  return value ?? null
}

async function setWarm($: EngineInterface, w: Warm | null) {
  await $.state.set(WARM, w)
  try {
    $.ui.invalidate('ui.render')
  } catch {
    // The next tick redraws anyway.
  }
}

// Cache read tokens of every good ping since keep warm was last turned on, for the stop toast.
let totalRead = 0

function toast($: EngineInterface, text: string) {
  try {
    $.ui.toast(text)
  } catch {
    // The toast is only a hint.
  }
}

// After a compact, a plugin reload or a resume the clock has no reply to count from. The
// chat's last reply is still in the transcript, with its time, so the clock is rebuilt from it.
async function bootClock($: EngineInterface): Promise<Clock | null> {
  try {
    const tail = await transcriptTail($)
    if (!tail) return null
    const lines = tail.split(/\r?\n/).slice(1)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let j: { type?: string; isSidechain?: boolean; timestamp?: string; message?: { usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } } }
      try {
        j = JSON.parse(lines[i] ?? '')
      } catch {
        continue
      }
      if (!j || j.type !== 'assistant' || j.isSidechain || !j.timestamp) continue
      const at = Date.parse(j.timestamp)
      if (!Number.isFinite(at)) continue
      const u = j.message?.usage ?? {}
      const tokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
      await detect($).catch(() => undefined)
      const now = await $.clock.now()
      const c: Clock = { lastEnd: at, ...ttl(), tokens, now, note: '' }
      await setClock($, c)
      await log($, `clock rebuilt from the transcript: last reply ${Math.round((now - at) / 1000)} s ago, ${short(tokens)} tokens`)
      return c
    }
  } catch (err) {
    await log($, `clock rebuild failed: ${String(err).slice(0, 200)}`)
  }
  return null
}

// Turns keep warm on. 'none' when there is no reply at all whose cache could be kept.
async function startWarm($: EngineInterface): Promise<'on' | 'none' | 'needs-message'> {
  if (!canFork) return 'needs-message'
  let c = await getClock($)
  if (!c || !c.lastEnd) c = await bootClock($)
  if (!c || !c.lastEnd) return 'none'
  // Keep warm never runs out of sight: it shows the clock first.
  if (hidden) await setHidden($, false)
  totalRead = 0
  const at = await $.clock.now()
  // Pressed on a cold cache: the person asked for that one rewrite.
  await setWarm($, { startedAt: at, pings: 0, read: 0, write: 0, cold: false, error: '', sending: false, failures: 0, retryAt: 0, rewrite: c.lastEnd + c.ttlMs <= at })
  await log($, `keep warm on (${c.ttlMs / 1000} s cache, ${short(c.tokens)} tokens)`)
  return 'on'
}

// summary: keep warm stopped by itself, so the toast also says what it did.
async function stopWarm($: EngineInterface, why: string, shout = true, summary = false) {
  const w = await getWarm($)
  if (!w) return
  await setWarm($, null)
  if (!w.from) await $.store.delete(`${FLAG}${sid}`).catch(() => undefined)
  await log($, `keep warm off after ${w.pings} pings: ${why}`)
  if (shout) toast($, summary ? `Cache Clock: ${why} Pings made: ${w.pings}, read ${short(totalRead)} cached tokens in total.` : why)
}

// Once a second: sends the ping when the cache is 45 s from going cold, and keeps the caps.
async function warmTick($: EngineInterface) {
  const w = await getWarm($)
  if (!w || pinging || working) return
  if (off) return stopWarm($, 'Keep warm stopped: Cache Clock was turned off in /mods.')
  const now = await $.clock.now()
  if (now - w.startedAt >= MAX_MS) await decline($)
  if (now - w.startedAt >= MAX_MS) return stopWarm($, 'Keep warm stopped after 4 hours. Type /keepwarm to start it again.', true, true)
  if (w.pings >= MAX_PINGS) await decline($)
  if (w.pings >= MAX_PINGS) return stopWarm($, `Keep warm stopped after ${MAX_PINGS} pings. Type /keepwarm to start it again.`, true, true)
  if (now < w.retryAt) return
  const c = await getClock($)
  if (!c || !c.lastEnd) return
  if (c.lastEnd + c.ttlMs - now > LEAD) return
  // A cache that went cold since (the computer slept) is not written again unasked.
  if (!w.rewrite && c.lastEnd + c.ttlMs <= now) return stopWarm($, 'Keep warm stopped: this chat\'s cache had gone cold.', false)
  // One more ping would only run the cache past the 4 hours.
  if (c.lastEnd + c.ttlMs >= w.startedAt + MAX_MS - END_SLACK) {
    await decline($)
    return stopWarm($, 'Keep warm is done: that covers the 4 hours. Type /keepwarm to start it again.', true, true)
  }
  pinging = true
  // Cleared only once the clock and the retry time are saved, or a tick pays for a second ping.
  void ping($, now)
    .catch(err => log($, `ping failed: ${String(err)}`))
    .finally(() => {
      pinging = false
    })
}

async function ping($: EngineInterface, start: number) {
  const w0 = await getWarm($)
  if (w0) await setWarm($, { ...w0, sending: true })
  let r: ModelForkResult | null = null
  let thrown = ''
  try {
    r = await $.model.fork({ prompt: PING_PROMPT })
  } catch (err) {
    thrown = String(err)
  }
  const n = (w0?.pings ?? 0) + 1
  if (r && !r.isAnswered && r.reason === 'nothing-to-fork') {
    await log($, `ping ${n}: nothing to fork yet`)
    canFork = false
    return stopWarm($, 'Keep warm stopped: after a compact, reload or resume Claude Code has no last request to repeat. Send one message here, then type /keepwarm again.')
  }
  const usage = r && 'usage' in r ? r.usage : null
  const read = usage?.cache_read_input_tokens ?? 0
  const write = usage?.cache_creation_input_tokens ?? 0
  // An answer, or a reply with no words, still read the chat: the cache timer restarted.
  const ok = r !== null && (r.isAnswered || r.reason === 'empty-reply')
  const error = ok ? '' : thrown ? 'error' : r && !r.isAnswered && r.reason === 'api-error' ? `${r.error}${r.status ? ` ${r.status}` : ''}` : r && !r.isAnswered ? r.reason : 'error'
  await log($, `ping ${n}: cache read ${read}, cache write ${write}, error ${error || 'none'}${thrown ? ` (${thrown.slice(0, 200)})` : ''}`)
  const w = await getWarm($)
  // Stopped while the ping was out (a prompt, /keepwarm off): only the log keeps it.
  if (!w) return
  const now = await $.clock.now()
  if (ok) {
    // Pings that keep rewriting are not keeping anything warm, and each is paid in full.
    const colds = write > read && !w.rewrite ? (w.colds ?? 0) + 1 : 0
    await setWarm($, { ...w, pings: n, read, write, cold: write > read, error: '', sending: false, failures: 0, retryAt: 0, rewrite: false, colds })
    const c = await getClock($)
    if (c) await setClock($, { ...c, lastEnd: Math.max(c.lastEnd, start), now })
    totalRead += read
    if (colds >= 2) return stopWarm($, 'Keep warm stopped: two pings in a row found the cache cold.', true, true)
    // The last ping has no toast of its own: the stop summary below is the one toast.
    if (n < MAX_PINGS)
      toast(
        $,
        write > read
          ? `Cache Clock: ping ${n} found the cache cold and wrote ${short(write)} tokens to it again`
          : `Cache Clock: ping ${n} kept the cache warm, read ${short(read)} cached tokens instead of rewriting them (about a tenth of the cost of a cold rewrite)`,
      )
  } else {
    const failures = w.failures + 1
    await setWarm($, { ...w, pings: n, error, sending: false, failures, retryAt: now + RETRY_MS })
    if (failures >= MAX_FAILS) await decline($)
    if (failures >= MAX_FAILS) return stopWarm($, `Keep warm stopped: ${MAX_FAILS} pings in a row failed (${error}).`, true, true)
  }
  if (n >= MAX_PINGS) await decline($)
  if (n >= MAX_PINGS) await stopWarm($, `Keep warm stopped after ${MAX_PINGS} pings. Type /keepwarm to start it again.`, true, true)
}

// The record lines of a transcript. A long one is streamed, never read whole.
async function readRecords($: EngineInterface, path: string): Promise<string> {
  if ((await $.fs.stat(path)).size <= 4 * 1024 * 1024) return String(await $.fs.read(path))
  if (await isWin($)) {
    const r = await ps(
      $,
      `$s=[IO.File]::Open($env:MODS_PATH,'Open','Read','ReadWrite'); $f=[IO.StreamReader]::new($s); try { while ($null -ne ($l=$f.ReadLine())) { if ($l.StartsWith($env:MODS_RECORD,[StringComparison]::Ordinal)) { [Console]::Out.Write($l + [char]10) } } } finally { $f.Close() }`,
      { MODS_PATH: path, MODS_RECORD: RECORD },
      { timeoutMs: 20_000 },
    )
    if (r.exitCode !== 0) throw new Error(r.stderr.slice(0, 200))
    return r.stdout
  }
  const r = await $.process.run(['grep', `^${RECORD}`, path], { timeoutMs: 20_000 })
  // grep answers 1 when no line matches.
  if (r.exitCode > 1) throw new Error(r.stderr.slice(0, 200))
  return r.stdout
}

async function family($: EngineInterface): Promise<Family | null> {
  const now = await $.clock.now()
  if (kin?.sid === sid && now < kin.until) return kin.family
  const path = await transcriptPath($)
  if (!path) return null
  const line = ownRecord(sid, await readRecords($, path))
  // No record may only mean not written yet: look again in a minute.
  kin = { sid, family: parseFamily(sid, line), until: line ? Infinity : now + 60_000 }
  return kin.family
}

// The flag of a chat above this one that is keeping warm right now, or null.
async function flagAbove($: EngineInterface, now: number): Promise<{ from: string; flag: Flag } | null> {
  const live: { from: string; flag: Flag }[] = []
  for (const key of await $.store.keys()) {
    if (!key.startsWith(FLAG) || key === `${FLAG}${sid}`) continue
    const flag = await $.store.get(key)
    if (!isFlag(flag) || now - flag.beat > MAX_MS) await $.store.delete(key).catch(() => undefined)
    else if (now - flag.beat <= STALE) live.push({ from: key.slice(FLAG.length), flag })
  }
  // Nobody is keeping warm: no need to read the transcript.
  if (!live.length) return null
  const above = (await family($))?.above ?? []
  return live.find(l => l.flag.ids.some(id => above.includes(id))) ?? null
}

// Every 5 s: tells nested chats this one is keeping warm, or follows a chat above.
// Only a cache that is still hot is followed: a cold one is left cold.
async function follow($: EngineInterface) {
  // Reading a long transcript can outlast the 5 s: one run at a time.
  if (following) return
  following = true
  try {
    await followOnce($)
  } finally {
    following = false
  }
}

async function followOnce($: EngineInterface) {
  if (!sid || off || hidden) return
  const now = await $.clock.now()
  const w = await getWarm($)
  if (w && !w.from) {
    // A transcript that cannot be read must not stop the beat: followers would think this chat is gone.
    const ids = (await family($).catch(() => null))?.mine ?? (kin?.sid === sid ? kin.family.mine : [sid])
    // Stopped while the ids were read: nothing to share.
    if (await getWarm($)) await $.store.set(`${FLAG}${sid}`, { startedAt: w.startedAt, beat: now, ids })
    return
  }
  const up = await flagAbove($, now)
  // Turned on or off by hand while that was read: leave it alone, look again next time.
  if ((await getWarm($))?.startedAt !== w?.startedAt) return
  if (w) {
    if (!up) await stopWarm($, 'Keep warm stopped: the parent chat stopped keeping warm.', false)
    return
  }
  if (!up || !canFork || working) return
  if ((await $.state.get(DECLINED)).value === up.flag.startedAt) return
  if (now - up.flag.startedAt >= MAX_MS) return
  const c = await getClock($)
  if (!c?.lastEnd || c.lastEnd + c.ttlMs - now <= COLD_MARGIN) return
  if ((await getWarm($)) || working) return
  totalRead = 0
  await setWarm($, { startedAt: up.flag.startedAt, pings: 0, read: 0, write: 0, cold: false, error: '', sending: false, failures: 0, retryAt: 0, from: up.from })
  await log($, `keep warm on, following ${up.from.slice(0, 8)} (${short(c.tokens)} tokens)`)
  toast($, 'Cache Clock: keep warm is on here too, following the parent chat.')
}

// A followed run turned down here (by hand, or by its own limits) stays off.
async function decline($: EngineInterface) {
  const w = await getWarm($)
  if (w?.from) await $.state.set(DECLINED, w.startedAt)
}

function warmLine(w: Warm, left: number): string {
  const parts = [w.from ? 'Keeping warm with the parent chat' : 'Keeping warm']
  if (w.sending) parts.push(`sending ping ${w.pings + 1}`)
  else if (w.pings === 0) parts.push(`first ping in ${mmss(left - LEAD)}`)
  else parts.push(`ping ${w.pings}`, `next in ${mmss(left - LEAD)}`)
  if (w.error) parts.push(`last ping failed (${w.error}), trying again`)
  else if (w.pings > 0 && w.cold) parts.push(`the cache had gone cold, so ping ${w.pings} wrote ${short(w.write)} tokens to it again`)
  else if (w.pings > 0) parts.push(`last ping read ${short(w.read)} cached tokens`)
  return parts.join(' · ')
}

async function log($: EngineInterface, line: string) {
  try {
    const path = `${claudeDirOf($)}/mods-logs/cache-clock.log`
    const old = (await $.fs.exists(path)) ? String(await $.fs.read(path)) : ''
    const lines = old ? old.trimEnd().split('\n').slice(-200) : []
    lines.push(`${new Date(await $.clock.now()).toISOString()} ${sid.slice(0, 8)} ${line}`)
    await $.fs.write(path, `${lines.join('\n')}\n`)
  } catch {
    // The log must never break the clock.
  }
}

// Reads which cache length this chat's replies were written with (5 min or 1 hour):
// finds <config>/projects/*/<sid>.jsonl, reads its last 3 MB, and returns the cache length of
// the newest main-thread reply. Was bin/ttl.py; in TypeScript no system needs Python.
async function transcriptPath($: EngineInterface): Promise<string> {
  const projects = `${claudeDirOf($)}/projects`
  let path = ''
  for (const d of await $.fs.list(projects).catch(() => [])) {
    if (d.kind !== 'dir' || d.name.startsWith('.')) continue
    if (await $.fs.exists(`${projects}/${d.name}/${sid}.jsonl`)) {
      path = `${projects}/${d.name}/${sid}.jsonl`
      break
    }
  }
  return path
}

async function transcriptTail($: EngineInterface): Promise<string | null> {
  const path = await transcriptPath($)
  if (!path) return null
  const TAIL = 3_000_000
  // $.fs.read stops at 4 MiB; a bigger transcript has only its tail read.
  const size = (await $.fs.stat(path)).size
  let tail: string
  if (size <= 4 * 1024 * 1024) {
    const text = String(await $.fs.read(path))
    tail = text.length > TAIL ? text.slice(-TAIL) : text
  } else if (await isWin($)) {
    const r = await ps(
      $,
      `$f=[IO.File]::Open($env:MODS_PATH,'Open','Read','ReadWrite'); try { $n=[long]$env:MODS_BYTES; if ($f.Length -gt $n) { [void]$f.Seek(-$n,'End') }; $b=New-Object byte[] ($f.Length - $f.Position); $r=0; while ($r -lt $b.Length) { $k=$f.Read($b,$r,$b.Length-$r); if ($k -le 0) { break }; $r+=$k }; [Console]::Out.Write([Text.Encoding]::UTF8.GetString($b,0,$r)) } finally { $f.Close() }`,
      { MODS_PATH: path, MODS_BYTES: String(TAIL) },
      { timeoutMs: 20_000 },
    )
    if (r.exitCode !== 0) throw new Error(r.stderr.slice(0, 200))
    tail = r.stdout
  } else {
    const r = await $.process.run(['tail', '-c', String(TAIL), path], { timeoutMs: 20_000 })
    if (r.exitCode !== 0) throw new Error(r.stderr.slice(0, 200))
    tail = r.stdout
  }
  return tail
}

/** The chat's title from the transcript: a name the user set wins over the automatic one. Empty if none. */
async function sessionTitle($: EngineInterface): Promise<string> {
  try {
    const tail = await transcriptTail($)
    if (!tail) return ''
    let custom = ''
    let auto = ''
    for (const line of tail.split('\n')) {
      if (!line.includes('-title"')) continue
      try {
        const o = JSON.parse(line) as { type?: string; customTitle?: string; aiTitle?: string }
        if (o.type === 'custom-title' && o.customTitle) custom = o.customTitle
        else if (o.type === 'ai-title' && o.aiTitle) auto = o.aiTitle
      } catch {
        // A line cut in half at the start of the tail.
      }
    }
    return (custom || auto).replace(/\s+/g, ' ').trim().slice(0, 120)
  } catch {
    return ''
  }
}

async function readTtl($: EngineInterface): Promise<string> {
  const tail = await transcriptTail($)
  if (tail === null) return 'unknown'
  const lines = tail.split(/\r?\n/).slice(1)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let j: { type?: string; isSidechain?: boolean; message?: { usage?: { cache_creation?: Record<string, number> } } }
    try {
      j = JSON.parse(lines[i] ?? '')
    } catch {
      continue
    }
    if (!j || j.type !== 'assistant' || j.isSidechain) continue
    const cc = j.message?.usage?.cache_creation ?? {}
    if ((cc.ephemeral_1h_input_tokens ?? 0) > 0) return '1h'
    if ((cc.ephemeral_5m_input_tokens ?? 0) > 0) return '5m'
  }
  return 'unknown'
}

async function detect($: EngineInterface) {
  if (!sid) return
  const out = await readTtl($).catch(async err => {
    await log($, `ttl check failed: ${String(err).slice(0, 200)}`)
    return 'unknown'
  })
  if (out === '5m' || out === '1h') detected = out
}

// A main-chat reply just ended: the cache is warm again from now.
async function restart($: EngineInterface) {
  const now = await $.clock.now()
  const { context } = await $.session.usage()
  await detect($).catch(() => undefined)
  await setClock($, { lastEnd: now, ...ttl(), tokens: context.tokens ?? 0, now, note: '' })
}

// Once a second: moves the countdown while the band shows.
async function tick($: EngineInterface) {
  const c = await getClock($)
  if (!c || off || hidden || !c.lastEnd) return
  const now = await $.clock.now()
  // A cold clock only needs a redraw once a minute, for its "went cold" line.
  const cold = now - c.lastEnd >= c.ttlMs
  if (cold && Math.floor((now - c.lastEnd) / 60_000) === Math.floor((c.now - c.lastEnd) / 60_000) && c.now - c.lastEnd >= c.ttlMs) return
  await setClock($, { ...c, now })
}

function setHeld($: EngineInterface, next: typeof held) {
  held = next
  try {
    $.ui.invalidate('ui.render')
  } catch {
    // The next draw shows it.
  }
}

/** Holds a message that would be re-read at full cost. False: let it through. */
async function holdCold($: EngineInterface, text: string) {
  const c = await getClock($)
  if (!c || !c.lastEnd || (await $.clock.now()) - c.lastEnd < c.ttlMs) return false
  // The 60 s demo asks in a small chat too, so the row can be tried in a minute.
  if (c.tokens < ASK_FROM && c.ttlSource !== 'demo') return false
  // The text goes back in the box. A session with no box is never held.
  if (!(await $.prompt.fill({ text, mode: 'replace' })).isFilled) return false
  setHeld($, { text, tokens: c.tokens, note: '' })
  await log($, `asked before a cold send of ${short(c.tokens)}`)
  toast($, `Cache Clock: held your message, the cache is cold. Sending it cold rewrites ${short(c.tokens)} tokens`)
  return true
}

/** Send anyway: what is in the box goes, or the held text if the box is empty. */
async function sendHeld($: EngineInterface) {
  const w = held
  if (!w) return
  setHeld($, null)
  const text = (await $.prompt.read()).text.trim() || w.text
  await $.prompt.fill({ text: '', mode: 'replace' })
  await $.prompt.submit({ text, asUser: true })
}

/** Shows a line under the button, in whichever of the two places it is drawn. */
async function handoffNote($: EngineInterface, text: string) {
  const c = await getClock($)
  if (c) await setClock($, { ...c, note: text })
  if (held) setHeld($, { ...held, note: text })
}

// One handoff is watched at a time: what Refresh says, once a second, until it ends or 10 minutes pass.
let watching: { since: number; request: string; backedUp: boolean; backupNote: string; timer: { cancel: () => void } | null } | null = null

type Status = { at: number; phase: string; message: string; stepAt: number }

async function readStatus($: EngineInterface): Promise<Status | null> {
  try {
    const path = `${claudeDirOf($)}/handoffs/.status-${sid}`
    if (!(await $.fs.exists(path))) return null
    return JSON.parse(String(await $.fs.read(path))) as Status
  } catch {
    return null
  }
}

function stopWatching() {
  watching?.timer?.cancel()
  watching = null
}

/** The backup: this mod writes a plain handoff from the chat itself and copies it. Needs nothing from Refresh. */
async function backupHandoff($: EngineInterface, why: string) {
  const w = watching
  if (!w || w.backedUp) return
  w.backedUp = true
  w.backupNote = 'Refresh is not answering. Making a backup handoff myself…'
  await log($, `backup handoff: ${why}`)
  try {
    const dir = `${claudeDirOf($)}/handoffs`
    await mkdirs($, dir)
    const slow = new Promise<never>((_, reject) => {
      $.clock.after(30_000, () => reject(new Error('reading the chat took over 30 s')))
    })
    const messages = await Promise.race([$.session.messages(), slow])
    const cwd = await $.session.cwd()
    const clean = (t: string) =>
      t
        .replace(/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g, '<secret removed>')
        .replace(/(Bearer\s+)[A-Za-z0-9._-]{20,}/g, '$1<secret removed>')
    const asks = messages
      .filter(m => m.role === 'user' && m.text.trim() && !m.text.trim().startsWith('<'))
      .slice(-20)
      .map(m => `- ${clean(m.text.trim().replace(/\s+/g, ' ').slice(0, 400))}`)
    const last = [...messages].reverse().find(m => m.role === 'assistant' && m.text.trim())
    const title = await sessionTitle($)
    const text = `${title ? `${title}\n\n` : ''}# Handoff (backup, from Cache Clock)

Working folder: ${cwd}

This is a plain summary built from the chat, not a written handoff. Read the last asks and the last reply, then carry on.

## What was asked (oldest first)
${asks.join('\n') || '- (nothing found)'}

## The last reply
${last ? clean(last.text.trim().slice(0, 3000)) : '(none)'}
`
    const d = new Date(await $.clock.now())
    const pad = (n: number) => String(n).padStart(2, '0')
    const path = `${dir}/${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}-backup.md`
    await $.fs.write(path, text)
    const bytes = new TextEncoder().encode(text).length
    toast($, `Cache Clock: backup handoff saved, ${path.slice(path.lastIndexOf('/') + 1)} (${bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KB`})`)
    const r = await copyText($, text).catch(err => ({ exitCode: 1, stderr: String(err) }))
    const where = path.replace(await homeFor($), '~')
    w.backupNote =
      r.exitCode === 0
        ? COPIED
        : `Backup handoff saved to ${where}. Copy failed, open the file.`
    await log($, `backup handoff saved ${where}, copy ${r.exitCode === 0 ? 'ok' : 'failed'}`)
  } catch (err) {
    w.backupNote = `The backup handoff failed too: ${String(err instanceof Error ? err.message : err).slice(0, 120)}`
    await log($, `backup handoff failed: ${String(err)}`)
  }
}

const COPIED = '✔ Copied to your clipboard. Open a new chat and paste it (Ctrl+V). That is all.'
const STEP_GOLD = '#d97757'

/** Draws a handoff note in colour: a segmented progress bar while Refresh works, a big green line when copied. */
function noteView(ui: { Box: any; Text: any }, note: string) {
  const { Box, Text } = ui
  if (note === COPIED) return <Text bold color={GOOD}>{note}</Text>
  const m = /step (\d) of (\d): ([^,(]+)(.*)$/.exec(note)
  if (m) {
    const at = Number(m[1])
    const total = Number(m[2])
    const segs = Array.from({ length: total }, (_, i) =>
      i + 1 < at ? <Text key={i} color={GOOD}>{'██ '}</Text> : i + 1 === at ? <Text key={i} color={STEP_GOLD}>{'▓▓ '}</Text> : <Text key={i} dimColor>{'░░ '}</Text>,
    )
    return (
      <Box flexDirection="row">
        {segs}
        <Text bold color={STEP_GOLD}>{`${at}/${total} `}</Text>
        <Text color={COLD}>{m[3].trim()}</Text>
        <Text dimColor>{m[4]}</Text>
      </Box>
    )
  }
  if (/failed|Copy failed|off in/i.test(note)) return <Text color={BAD}>{note}</Text>
  if (/Waiting|Asked|awake|opening/i.test(note)) return <Text color={WARN}>{note}</Text>
  return <Text color={GOOD}>{note}</Text>
}

async function homeFor($: EngineInterface) {
  return (await findPaths($)).home
}

/** Once a second after a press: show what Refresh is doing, and start the backup if it fails or is too slow. */
async function watchTick($: EngineInterface) {
  const w = watching
  if (!w) return
  const now = await $.clock.now()
  const secs = Math.round((now - w.since) / 1000)
  if (secs > 600) {
    stopWatching()
    return
  }
  const st = await readStatus($)
  const fresh = st !== null && now - st.at < 5000
  const pending = await $.fs.exists(w.request).catch(() => false)
  let line: string
  let done = false
  if (st && fresh) {
    if (st.phase === 'ready') {
      line = st.message
      done = true
      const m = /done: (.+?)\. Copy/.exec(st.message)
      if (m) {
        try {
          const file = m[1].replace(/^~/, await homeFor($))
          const r = await copyText($, String(await $.fs.read(file)))
          line = r.exitCode === 0 ? COPIED : `Handoff ready but the copy failed. Open ${m[1]} and copy it.`
        } catch {
          line = `Handoff ready but the copy failed. Open ${m[1]} and copy it.`
        }
      }
    } else if (st.phase === 'failed') {
      line = st.message
      void backupHandoff($, 'Refresh failed')
    } else if (st.phase === 'off') {
      line = st.message
      void backupHandoff($, 'Refresh is off')
    } else if (st.phase === 'working') {
      line = `${st.message}, ${secs} s so far`
      if (now - st.stepAt > 90_000) void backupHandoff($, `step stuck for ${Math.round((now - st.stepAt) / 1000)} s`)
    } else {
      line = pending ? `Refresh is awake and about to start (${secs} s)` : `Refresh took the request and is opening its panel (${secs} s)`
      if (secs > 20) void backupHandoff($, 'Refresh answered but did not start in 20 s')
    }
  } else {
    line = `Waiting for the Refresh mod. Nothing heard from it yet (${secs} s)`
    if (secs >= 10) void backupHandoff($, 'no sign of Refresh in 10 s')
  }
  if (w.backupNote) line = `${w.backupNote} ${st && fresh && st.phase === 'working' ? `Refresh is still going: ${line}` : ''}`.trim()
  await handoffNote($, line)
  if (done) stopWatching()
}

async function handoff($: EngineInterface) {
  if (watching) {
    await handoffNote($, `Already asked. ${watching.backupNote || 'Watching Refresh…'}`)
    return
  }
  const request = `${claudeDirOf($)}/handoffs/.request-${sid}`
  const c = await getClock($)
  await mkdirs($, `${claudeDirOf($)}/handoffs`).catch(() => undefined)
  // An old file from before a reload would count as "already asked" for ever: start clean.
  await removeFile($, request).catch(() => undefined)
  const since = await $.clock.now()
  await $.fs.write(request, String(since))
  await log($, `asked for a handoff at ${short(c?.tokens ?? 0)}`)
  watching = { since, request, backedUp: false, backupNote: '', timer: null }
  await handoffNote($, 'Asked for a handoff. Waiting for the Refresh mod…')
  watching.timer = $.clock.every(1000, () => {
    void watchTick($).catch(err => log($, `watch: ${String(err)}`))
  })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    sid = await $.session.id()
    home = (await findPaths($)).home
    claudeDir = claudeDirOf($)
    // The 60 s demo is for one chat only. Older versions saved it for every chat, so clear that.
    demo = false
    if ((await $.store.get('demo').catch(() => undefined)) === true) {
      await $.store.set('demo', false).catch(() => undefined)
      await log($, 'cleared a demo setting saved by an older version')
    }
    await readSwitch($).catch(() => undefined)
    $.clock.every(3000, () => {
      void readSwitch($).catch(() => undefined)
    })
    await $.command.register({
      name: 'cacheclock',
      description: 'Cache Clock: show or hide it. "/cacheclock hide" hides it, "/cacheclock demo" uses a 60 s cache for filming, "/cacheclock auto" goes back',
      argumentHint: '[hide|demo|auto]',
      immediate: true,
    })
    await $.command.register({
      name: 'keepwarm',
      description: 'Cache Clock: keep the cache warm with a small background ping 45 s before it goes cold. "/keepwarm off" stops it',
      argumentHint: '[off]',
      immediate: true,
    })
    $.clock.every(1000, () => {
      void tick($).catch(() => undefined)
      void warmTick($).catch(err => log($, `keep warm tick failed: ${String(err)}`))
    })
    $.clock.every(5000, () => {
      void follow($).catch(err => log($, `follow failed: ${String(err).slice(0, 200)}`))
    })
    void detect($).catch(() => undefined)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (off) return next(e)
    // Should the engine ever raise a turn for the ping's own fork, it is not the person's turn.
    if (!(pinging && e.text === PING_PROMPT)) {
      working = true
      if (held) setHeld($, null)
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (off) return next(e)
    const result = await next(e)
    // A helper's turn does not touch the main chat's cache.
    if (e.agentId === undefined) {
      working = false
      canFork = true
      void restart($).catch(err => log($, `restart failed: ${String(err)}`))
    }
    return result
  })

  // The person is back: a prompt of theirs ends keep warm. Its own commands do not.
  on('prompt.submit', async ($, e, next) => {
    if (off) return next(e)
    const text = e.text.trim().toLowerCase()
    const own = text.startsWith('/keepwarm') || text.startsWith('/cacheclock') || text === PING_PROMPT.toLowerCase()
    if (!own && !BACKGROUND.has(e.origin?.kind ?? '')) {
      if (snoozed) {
        snoozed = false
        $.ui.invalidate('ui.render')
      }
      void stopWarm($, 'Keep warm stopped: you sent a message.').catch(() => undefined)
    }
    // Commands, background prompts and messages typed over a running turn are never held.
    if (own || text.startsWith('/') || e.command || e.isMeta || e.turnId !== undefined || !PERSON.has(e.origin?.kind ?? '')) {
      return next(e)
    }
    // The row is showing and they sent anyway: that is the yes.
    if (held) {
      setHeld($, null)
      return next(e)
    }
    // A held message is sent again from its text alone, which would lose its images.
    if ((e.attachments?.length ?? 0) > 0) return next(e)
    if (!(await holdCold($, e.text.trim()).catch(() => false))) return next(e)
    return { drop: HELD }
  })

  // A new or compacted conversation has no old cache to warn about.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      held = null
      await setClock($, null).catch(() => undefined)
    }
    return next(e)
  })
  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    canFork = false
    await setClock($, null).catch(() => undefined)
    return result
  })

  // A reopened chat: how long ago the last reply was, and how big it is.
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    const { source, seconds_since_last_response: secs, context_tokens: tokens } = e
    if (off || (source !== 'resume' && source !== 'fork') || typeof secs !== 'number' || !tokens) return result
    if (e.session_id) sid = e.session_id
    await detect($).catch(() => undefined)
    const now = await $.clock.now()
    await setClock($, { lastEnd: now - secs * 1000, ...ttl(), tokens, now, note: '' }).catch(() => undefined)
    return result
  })

  on('command.run', { command: 'keepwarm' }, async ($, e) => {
    if (off) return { text: 'Cache Clock is off. Turn it on with /mods.' }
    const arg = e.args.trim().toLowerCase()
    const w = await getWarm($)
    if (arg === 'off' || (arg !== 'on' && w)) {
      await decline($)
      await stopWarm($, 'Keep warm is off.', false)
      return { text: 'Keep warm is off. Type /keepwarm to start it again.' }
    }
    if (w) return { text: 'Keep warm is already on. Type /keepwarm off to stop it.' }
    const started = await startWarm($)
    if (started === 'needs-message') return { text: NEEDS_MSG }
    if (started === 'none') return { text: "Keep warm can't start yet: this chat has no reply to repeat. Send one message, then type /keepwarm again." }
    return { text: 'Keep warm is on: one small background ping about 45 s before the cache goes cold. It keeps the cache warm for about 4 hours, and stops as soon as you send a message. Type /keepwarm off to stop it.' }
  })

  on('ui.press', { plugin: 'cache-clock', element: 'keepwarm' }, async ($, e) => {
    if (off) return { element: e.element }
    if (await getWarm($)) {
      await decline($)
      await stopWarm($, 'Keep warm is off.')
    } else {
      const started = await startWarm($)
      if (started === 'on') toast($, 'Keep warm is on. Type /keepwarm off to stop it.')
      else if (started === 'needs-message') toast($, NEEDS_MSG)
    }
    return { element: e.element }
  })

  on('command.run', { command: 'cacheclock' }, async ($, e) => {
    if (off) return { text: 'Cache Clock is off. Turn it on with /mods.' }
    const arg = e.args.trim().toLowerCase()
    const hide = arg === 'hide' || (arg !== 'demo' && arg !== 'auto' && arg !== 'show' && !hidden)
    if (arg === 'demo' || arg === 'auto') {
      // This chat only: a new chat starts with the real cache length again.
      demo = arg === 'demo'
    }
    await setHidden($, hide)
    const c = await getClock($)
    if (c) await setClock($, { ...c, ...ttl(), now: await $.clock.now() })
    if (hide) return { text: 'Cache Clock hidden in every chat. Type /cacheclock or open /mods to show it.' }
    const t = ttl()
    const how = lengthLabel({ ttlMs: t.ttlMs, ttlSource: t.ttlSource } as Clock)
    return { text: `Cache Clock is on: ${how}. Type /cacheclock hide or open /mods to hide it.` }
  })

  on('ui.press', { plugin: 'cache-clock', element: 'send' }, async ($, e) => {
    void sendHeld($).catch(err => log($, `send anyway failed: ${String(err)}`))
    return { element: e.element }
  })
  on('ui.press', { plugin: 'cache-clock', element: 'keep' }, async ($, e) => {
    // Not sent. The text stays in the box.
    const w = held
    setHeld($, null)
    if (w && !(await $.prompt.read()).text.trim()) await $.prompt.fill({ text: w.text, mode: 'replace' })
    return { element: e.element }
  })

  on('ui.press', { plugin: 'cache-clock', element: 'handoff' }, async ($, e) => {
    if (off) return { element: e.element }
    await handoff($)
    return { element: e.element }
  })
  on('ui.press', { plugin: 'cache-clock', element: 'hide' }, async ($, e) => {
    snoozed = true
    $.ui.invalidate('ui.render')
    return { element: e.element }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (off) return next(e)
    const w0 = held
    // The question shows even when the clock itself is hidden.
    if (w0 && !e.props.hasSurvey) {
      const below = await next(e)
      const { Box, Text, Button } = $.ui.resolve(e)
      const noop = () => undefined
      return (
        <Box flexDirection="column">
          {below}
          <Text>
            <Text color={COLD}>❄ Cache cold, not sent.</Text>
            <Text> Sending re-reads {short(w0.tokens)} tokens at full cost. Send it?</Text>
          </Text>
          <Box flexDirection="row" gap={1}>
            <Button key="send" label="Send anyway" variant="primary" onPress={noop} />
            <Button key="keep" label="Don't send" onPress={noop} />
            {w0.tokens >= BIG ? <Button key="handoff" label="Hand off to a fresh chat" onPress={noop} /> : null}
          </Box>
          {w0.note ? noteView({ Box, Text }, w0.note) : null}
        </Box>
      )
    }
    const c = await getClock($)
    if (hidden || snoozed || e.props.hasSurvey) return next(e)
    const rest = await next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const noop = () => undefined
    // No countdown yet, or a turn is running: the row stays, with a line saying so.
    if (!c || !c.lastEnd || working || e.props.isWorking) {
      const busy = working || e.props.isWorking
      const warm = await getWarm($)
      return (
        <Box flexDirection="column">
          {rest}
          <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap={1}>
            <Text color={busy ? GOOD : COLD}>{busy ? '◷ Cache warm, in use while Claude works.' : '◷ Cache clock starts after the first reply.'}</Text>
            <Box flexDirection="row" gap={1}>
              <Button key="keepwarm" label={warm ? 'Stop keeping warm' : 'Keep warm'} onPress={noop} />
              <Button key="hide" label="Hide" role="dismiss" onPress={noop} />
            </Box>
          </Box>
        </Box>
      )
    }
    const left = c.lastEnd + c.ttlMs - c.now
    const cost = `${short(c.tokens)} tokens`
    const w = await getWarm($)
    // A cold cache has nothing to keep warm, so it gets no button (/keepwarm still works).
    const warmButton = w ? <Button key="keepwarm" label="Stop keeping warm" onPress={noop} /> : left > 0 ? <Button key="keepwarm" label="Keep warm" onPress={noop} /> : null
    const warmRow = w ? <Text color={w.cold || w.error ? BAD : COLD}>{warmLine(w, left)}</Text> : null

    if (left > 0) {
      const share = left / c.ttlMs
      const filled = Math.max(1, Math.round(share * BAR))
      const color = left <= 60_000 ? BAD : share < 0.5 ? WARN : GOOD
      return (
        <Box flexDirection="column">
          {rest}
          <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap={1}>
            <Text>
              <Text color={color}>◷ Cache warm </Text>
              <Text bold color={color}>
                {mmss(left)}
              </Text>
              <Text> </Text>
              <Text color={color}>{'━'.repeat(filled)}</Text>
              <Text dimColor>{'━'.repeat(BAR - filled)}</Text>
              <Text dimColor>{` ${lengthLabel(c)}.`}</Text>
            </Text>
            <Box flexDirection="row" gap={1}>
              {warmButton}
              <Button key="hide" label="Hide" role="dismiss" onPress={noop} />
            </Box>
          </Box>
          {warmRow}
        </Box>
      )
    }

    // The 60 s demo always shows the button, so it can be filmed in a small chat.
    const big = c.tokens >= BIG || c.ttlSource === 'demo'
    return (
      <Box flexDirection="column">
        {rest}
        <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap={1}>
          <Text>
            <Text color={COLD}>❄ Cache cold</Text>
            <Text dimColor> since {ago(-left)}. Your next message re-reads {cost} at full cost.</Text>
          </Text>
          <Box flexDirection="row" gap={1}>
            {big ? <Button key="handoff" label="Hand off to a fresh chat" variant="primary" onPress={noop} /> : null}
            {warmButton}
            <Button key="hide" label="Hide" role="dismiss" onPress={noop} />
          </Box>
        </Box>
        {warmRow}
        {c.note ? noteView({ Box, Text }, c.note) : null}
      </Box>
    )
  })
}
