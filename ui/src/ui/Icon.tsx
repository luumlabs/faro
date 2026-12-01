/** Los pocos signos de la interfaz: trazo fino, puntas redondas, 20×20. */
const PATHS: Record<string, string> = {
  gear: 'M10 12.6a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 0 0 0 5.2Zm6.2-2.6c0-.4 0-.8-.1-1.1l1.5-1.2-1.5-2.6-1.8.7c-.6-.5-1.2-.8-1.9-1.1L12.100 2.800H7.900l-.3 1.900c-.7.3-1.300.6-1.900 1.100l-1.800-.7-1.500 2.600 1.500 1.200c-.1.300-.1.700-.1 1.100s0 .8.1 1.100l-1.500 1.200 1.500 2.600 1.800-.7c.6.500 1.200.8 1.900 1.100l.3 1.900h4.200l.3-1.900c.7-.3 1.300-.6 1.900-1.100l1.800.7 1.500-2.600-1.500-1.200c.1-.300.1-.700.1-1.100Z',
  plus: 'M10 4.5v11M4.5 10h11',
  up: 'M10 15.5v-11M5.5 9 10 4.500 14.500 9',
  mic: 'M10 12.500a2.500 2.500 0 0 0 2.500-2.500V5.500a2.500 2.500 0 0 0-5 0V10a2.500 2.500 0 0 0 2.500 2.500ZM5.500 10a4.500 4.500 0 0 0 9 0M10 14.500V17',
  stop: 'M6.500 6.500h7v7h-7z',
  check: 'M4.500 10.500 8.200 14l7.300-8',
  close: 'M5.500 5.500l9 9M14.500 5.500l-9 9',
  chevron: 'M7.500 5 12.500 10 7.500 15',
  down: 'M5 7.500 10 12.500 15 7.500',
  back: 'M12.500 5 7.500 10l5 5',
  pages: 'M5 5.500h10M5 10h10M5 14.500h6',
  eye: 'M2.500 10s2.800-5 7.500-5 7.500 5 7.500 5-2.800 5-7.500 5-7.500-5-7.500-5Zm7.500 2.200a2.200 2.200 0 1 0 0-4.400 2.200 2.200 0 0 0 0 4.400Z',
  lock: 'M6 9V7a4 4 0 0 1 8 0v2M5 9h10v7.500H5z',
  clock: 'M10 17a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm0-11v4l2.600 1.700',
  image: 'M3.500 5h13v10h-13zM3.500 13l3.800-3.600 3 2.800 2.500-2.200 3.700 3.300M13 7.800h.01',
  doc: 'M5.500 3h6l3 3v11h-9zM11.500 3v3h3M8 10h4M8 13h4',
  table: 'M4 4.500h12v11H4zM4 8.200h12M4 11.800h12M9 4.500v11',
  retry: 'M15.500 10a5.500 5.500 0 1 1-1.700-4M14.500 3v3.200h-3.200',
  expand: 'M4.500 8V4.500H8M12 4.500h3.500V8M15.500 12v3.500H12M8 15.500H4.500V12',
  // A video and a sound, drawn with the same hand: a frame with its strip of holes; a speaker and its two waves.
  film: 'M3.500 5h13v10h-13zM3.500 7.600h13M3.500 12.400h13M6.200 5v2.600M9 5v2.600M11.800 5v2.600M6.200 12.400V15M9 12.400V15M11.800 12.400V15',
  sound: 'M4 8.200v3.600h2.700L10.300 15V5L6.700 8.200zM13 7.600a3.400 3.400 0 0 1 0 4.800M15.100 5.600a6.300 6.300 0 0 1 0 8.800',
  play: 'M7.200 5.300v9.400l7.300-4.700z',
  pause: 'M7.300 5.500v9M12.700 5.500v9',
  pencil: 'M13.400 4.300a1.600 1.600 0 0 1 2.300 2.300L7.600 14.700l-3.100.8.8-3.100ZM12 5.700l2.300 2.300',
  // Deleting is not closing: a bin, so it never looks like the sheet's own ×.
  trash: 'M4.500 6h11M8 6V4.500h4V6M6 6l.8 10h6.400l.8-10M8.700 8.800v4.700M11.300 8.800v4.700',
}

export function Icon({ name, size = 20, className }: { name: keyof typeof PATHS | string; size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name] ?? ''} />
    </svg>
  )
}
