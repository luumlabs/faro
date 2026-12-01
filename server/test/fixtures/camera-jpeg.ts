import { readFileSync } from 'node:fs'

const photo = readFileSync(new URL('./camera-colours.jpg', import.meta.url))

/** Add JPEG marker-fill bytes before the end marker without changing the decoded pixels. */
export function cameraJpegOfSize(size: number): Buffer {
  return Buffer.concat([photo.subarray(0, -2), Buffer.alloc(size - photo.length, 0xff), photo.subarray(-2)])
}
