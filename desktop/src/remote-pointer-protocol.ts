/** Reserved screen coordinates on our terminal event; ordinary physical releases are never filtered. */
export const CANCEL_SCREEN_POINT = -1_000_000
/** CDP session coordinates shift inside same-process descendants; only an opted-in child owner uses this region. */
export const CANCEL_CHILD_BOUNDARY = -500_000
