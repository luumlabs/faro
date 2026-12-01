// Copyright Luum Labs. See NOTICE.md for the terms on Faro's mark.
import { ROOF, TOWER, LIGHT, GALLERY, SHORE } from '../../../shared/faro-mark.ts'

export const MARK = { w: 140, h: 117 }
export const LOOKS = {
  light: { paper: '#FDFCF9', ink: '#181614', lamp: '#B8502D' },
  dark: { paper: '#181715', ink: '#F3F0EA', lamp: '#E89266' },
  tinted: { paper: '#101010', ink: '#FFFFFF', lamp: '#BEBEBE' },
}

export function svg(look, { mark = false, transparent = false } = {}) {
  const { paper, ink, lamp } = LOOKS[look]
  const width = mark ? MARK.w : 1024
  const height = mark ? MARK.h : 1024
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="-3 -3 30 30">
    ${mark || transparent ? '' : `<rect x="-3" y="-3" width="30" height="30" fill="${paper}"/>`}
    <path d="${ROOF} ${TOWER} ${GALLERY} ${SHORE}" fill="${ink}"/>
    <path d="${LIGHT}" fill="${lamp}"/>
  </svg>`
}
