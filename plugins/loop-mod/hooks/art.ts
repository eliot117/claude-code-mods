// The picture of the loop: four big boxes in a square, run clockwise, joined by dotted lines. All
// the words are inside the boxes. Pure code, no engine calls.

const COLORS = ['#e0764a', '#9a7fd6', '#4a9bd9', '#4fa86b'] as const
// Lighter tones of the same four, for the line handing work over.
const BRIGHT = ['#ff9466', '#bb9dff', '#63c1ff', '#6ce39a'] as const
const GREY = '#8a8880'
const INK = '#d8d6cf'
const FONT = 'font-family="-apple-system, Segoe UI, Helvetica, Arial, sans-serif"'
/** One lap of the active box's border light, and of the dots along a line. */
const LAP = 2.4
/** Time for a dash to move up one place on the line handing work over. */
const RUSH = 0.6
/** A dash and the space after it. */
const DASH = '16 8'
const STEP = 24
/** The space between two boxes, where the lines live. */
const GAP = 72

export type Station = { title: string; big: string; lines: string[] }

export const cycleSize = (width: number) => Math.round(Math.min(540, Math.max(340, width)))

/** How many small lines fit in one box of a square this big. */
export const rowsFor = (size: number) => Math.floor(((size - GAP) / 2 - 92) / 20) + 1

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s)

/** Breaks a line on spaces to fit a box; the last row ends in … when there is more. */
export function wrap(text: string, chars: number, rows: number): string[] {
  const out: string[] = []
  let line = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word
    if (next.length <= chars) line = next
    else {
      if (line) out.push(line)
      line = word
    }
  }
  if (line) out.push(line)
  const kept = out.slice(0, rows)
  if (out.length > rows) kept[rows - 1] = `${kept[rows - 1]}…`
  return kept.map(l => cut(l, chars))
}

/** The loop's prompt as a large heading: pane text has one size, so it is drawn. */
export function titleSvg(text: string, width: number): { source: string; width: number; height: number } {
  const size = cycleSize(width)
  const rows = wrap(text, Math.floor(size / 15), 3)
  const height = rows.length * 30 + 4
  const body = rows
    .map((row, n) => `<text x="0" y="${24 + n * 30}" ${FONT} font-size="23" font-weight="800" fill="${COLORS[0]}">${esc(row)}</text>`)
    .join('')
  return { source: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${height}" width="${size}" height="${height}">${body}</svg>`, width: size, height }
}

/**
 * `active` is the box the loop is at now, -1 when nothing is going on. `handed` is true when work was
 * handed to that box: the line into it then turns into bright moving dashes until the step is over.
 * `now` starts each animation where the clock says it is, so a redraw does not jump.
 */
export function cycleSvg(stations: Station[], active: number, handed: boolean, width: number, now: number): string {
  const size = cycleSize(width)
  const box = (size - GAP) / 2
  const live = active >= 0
  const color = (i: number) => (live ? COLORS[i]! : GREY)
  const from = (dur: number) => `begin="-${((now % (dur * 1000)) / 1000).toFixed(3)}s" dur="${dur}s" repeatCount="indefinite"`
  // Top left, top right, bottom right, bottom left: the loop's order.
  const far = box + GAP
  const at = [
    { x: 0, y: 0 },
    { x: far, y: 0 },
    { x: far, y: far },
    { x: 0, y: far },
  ]
  // The line out of box i, from its edge to the next box's edge.
  const half = box / 2
  const links = [
    { x1: box, y1: half, x2: far, y2: half },
    { x1: far + half, y1: box, x2: far + half, y2: far },
    { x1: far, y1: far + half, x2: box, y2: far + half },
    { x1: half, y1: far, x2: half, y2: box },
  ]

  const into = live && handed ? (active + 3) % 4 : -1
  const lines = links
    .map((l, i) => {
      if (i !== into) {
        return (
          `<line x1="${l.x1}" y1="${l.y1}" x2="${l.x2}" y2="${l.y2}" stroke="${color(i)}" stroke-width="3" stroke-linecap="round" stroke-dasharray="1 9">` +
          (live ? `<animate attributeName="stroke-dashoffset" from="40" to="0" ${from(LAP)}/>` : '') +
          '</line>'
        )
      }
      // The line handing work over: long square dashes. Stop short of both boxes.
      const dx = Math.sign(l.x2 - l.x1) * 5
      const dy = Math.sign(l.y2 - l.y1) * 5
      const ends = `x1="${l.x1 + dx}" y1="${l.y1 + dy}" x2="${l.x2 - dx}" y2="${l.y2 - dy}" stroke="${BRIGHT[i]!}" stroke-linecap="butt"`
      return (
        `<line ${ends} stroke-width="11" stroke-opacity="0.18"/>` +
        `<line ${ends} stroke-width="5" stroke-dasharray="${DASH}">` +
        `<animate attributeName="stroke-dashoffset" from="${STEP}" to="0" ${from(RUSH)}/></line>`
      )
    })
    .join('')

  const boxes = stations
    .map((s, i) => {
      const { x, y } = at[i]!
      const on = i === active
      const w = box - 4
      const frame = `x="${x + 2}" y="${y + 2}" width="${w}" height="${w}" rx="14"`
      const chars = Math.floor((box - 22) / 7.1)
      const rows = rowsFor(size)
      return (
        `<rect ${frame} fill="${color(i)}" fill-opacity="${on ? 0.2 : 0.09}" stroke="${color(i)}" stroke-opacity="${on ? 0.35 : 0.55}" stroke-width="${on ? 4 : 1.5}"/>` +
        (on
          ? `<rect ${frame} fill="none" stroke="${color(i)}" stroke-width="4" stroke-linecap="round" pathLength="100" stroke-dasharray="30 70"><animate attributeName="stroke-dashoffset" from="100" to="0" ${from(LAP)}/></rect>`
          : '') +
        `<circle cx="${x + 22}" cy="${y + 23}" r="11" fill="${color(i)}"/>` +
        `<text x="${x + 22}" y="${y + 27.5}" text-anchor="middle" ${FONT} font-size="13" font-weight="800" fill="#ffffff">${i + 1}</text>` +
        `<text x="${x + 39}" y="${y + 28}" ${FONT} font-size="15" font-weight="700" fill="${color(i)}">${esc(cut(s.title, Math.floor((box - 46) / 7.4)))}</text>` +
        `<text x="${x + 12}" y="${y + 62}" ${FONT} font-size="24" font-weight="800" fill="${live ? INK : GREY}">${esc(cut(s.big, Math.floor((box - 22) / 12.5)))}</text>` +
        s.lines
          .slice(0, rows)
          .map((line, n) => `<text x="${x + 12}" y="${y + 88 + n * 20}" ${FONT} font-size="13" fill="${GREY}">${esc(cut(line, chars))}</text>`)
          .join('')
      )
    })
    .join('')

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">${lines}${boxes}</svg>`
}
