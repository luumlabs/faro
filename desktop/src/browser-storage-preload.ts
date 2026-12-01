import { ipcRenderer } from 'electron'

// Isolated session frame preload, before any page script (including service-worker responses).
// No key or value leaves the frame. The synchronous reply holds only this frame's scripts until
// main has read the quota baseline from a different, empty WebContents in the same partition.
let present: boolean | null = null
try { present = localStorage.length > 0 } catch {}
ipcRenderer.sendSync('faro:storage-baseline', present)
