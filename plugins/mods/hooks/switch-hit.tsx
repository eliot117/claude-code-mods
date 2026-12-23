import type { ClientModule } from 'claude-code'

// The click area over a drawn switch (register.tsx): draws nothing, posts one 'press' per left click.
// It has a size of its own, in cells, so the whole drawn switch catches the pointer.
const SwitchHit: ClientModule = (_props, surface) => {
  const { Box } = surface.elements
  surface.onPointer(e => {
    // On the way down: a redraw or a small drag before the release loses nothing.
    if (e.type === 'down' && e.button === 'left') surface.post('press')
  })
  return <Box width={7} height={2} />
}

export default SwitchHit
