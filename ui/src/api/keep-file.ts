import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { platform } from './platform.ts'
import { api } from './store.ts'

/*
 * Keeping a file Faro handed her on the iPhone and the iPad (chat/Media.tsx useKeep): the app downloads it itself,
 * straight to a file (mobile/ios/App/App/FaroFiles.swift), telling the page how much has come, and opens the system's
 * share sheet on that file (Save Video, Save to Files…). The page's own share (navigator.share) reads the whole file
 * into the web view's memory, and again to hand it over, which a video of a gigabyte does not survive; and it opens
 * only within ~5 s of a tap, long gone by the time a big file is here. The file leaves the phone's temporary folder
 * once the sheet is done with it.
 */

interface FaroFilesPlugin {
  share(o: { id: string; url: string; authorization: string; name: string }): Promise<{ completed: boolean }>
  addListener(event: 'progress', fn: (e: { id: string; part: number }) => void): Promise<PluginListenerHandle>
}

const FaroFiles = registerPlugin<FaroFilesPlugin>('FaroFiles')

/** This app keeps files natively (a build of the iPhone app that has FaroFiles). */
export const nativeKeep = () => platform === 'mobile' && Capacitor.isPluginAvailable('FaroFiles')

/** Keeps the file at `path` of the Mac (GET, with her token) under `name`; `onProgress` hears how much has come (0–1). */
export async function keepNatively(path: string, name: string, onProgress: (part: number) => void): Promise<void> {
  const { url, authorization } = await api().fileRequest(path)
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  const heard = await FaroFiles.addListener('progress', (e) => {
    if (e?.id === id && Number.isFinite(e.part)) onProgress(Math.min(1, Math.max(0, e.part)))
  })
  try {
    await FaroFiles.share({ id, url, authorization, name })
  } finally {
    void heard.remove()
  }
}
