import { runner } from './apple.ts'

/*
 * Her Photos library (Fotos), through Photos' own scripting. What she takes on her iPhone reaches the Mac through
 * iCloud Photos and lives there, out of Spotlight's reach and under names that are numbers; so it is searched as she
 * would search it in Photos (its search field: places, what is in the picture, text, titles) or by the days it was
 * taken, and one item is exported as Photos renders it (her edits in it, a JPEG for a photo) to be shown to her in
 * the chat (tools/find-files.ts, tools/visual-media.ts). Read only: nothing in the library is changed.
 *
 * Scripts are constant JXA source; what the model wrote travels as one JSON argument (tools/apple.ts runner). Photos
 * is opened for it only if it was not running, and closed again after. When macOS refuses (Automation › Faro › Fotos)
 * the error says which switch to turn on.
 */

/** One item of her library, as a search gives it. `date`: when it was taken (ISO); `size`: bytes, 0 when unknown. */
export interface PhotoItem {
  id: string
  filename: string
  title: string
  date: string
  size: number
}

export type PhotoKind = 'video' | 'photo' | 'any'

/** A video of her library, by its file's name (what is not one is a photo). */
export const PHOTOS_VIDEO = /\.(mov|mp4|m4v)$/i

/** Items read from a search before the newest are kept: their dates, one question to Photos each. */
const READ_MAX = 3000
/** Items given back at most. */
const KEEP = 20

const SEARCH = `function run(argv) {
  var a = JSON.parse(argv[0]);
  var Photos = Application('Photos');
  var was = Photos.running();
  try {
    var seen = [];
    if (a.words) {
      var found = Photos.search({ for: a.words });
      var n = Math.min(found.length, a.read);
      for (var i = 0; i < n; i++) {
        var ref = found[found.length - 1 - i];
        var at = ref.date();
        seen.push({ ref: ref, at: at ? at.getTime() : 0 });
      }
    } else {
      var items = Photos.mediaItems.whose({ date: { _greaterThan: new Date(a.since) } });
      var ids = items.id();
      var dates = items.date();
      for (var j = 0; j < ids.length; j++) seen.push({ id: ids[j], at: dates[j] ? dates[j].getTime() : 0 });
    }
    seen.sort(function (x, y) { return y.at - x.at; });
    var out = [];
    for (var k = 0; k < seen.length && out.length < a.keep; k++) {
      var s = seen[k];
      if (a.since && s.at < a.since) continue;
      var item = s.ref || Photos.mediaItems.byId(s.id);
      var filename = item.filename() || '';
      var video = /\\.(mov|mp4|m4v)$/i.test(filename);
      if ((a.kind === 'video' && !video) || (a.kind === 'photo' && video)) continue;
      var size = 0;
      try { size = item.size() || 0; } catch (e) {}
      out.push({ id: item.id(), filename: filename, title: item.name() || '', date: new Date(s.at).toISOString(), size: size });
    }
    return JSON.stringify(out);
  } finally {
    if (!was) { try { Photos.quit(); } catch (e) {} }
  }
}`

const EXPORT = `function run(argv) {
  var a = JSON.parse(argv[0]);
  var Photos = Application('Photos');
  var was = Photos.running();
  try {
    var item = Photos.mediaItems.byId(a.id);
    var filename = item.filename();
    Photos.export([item], { to: Path(a.folder), usingOriginals: false });
    return JSON.stringify({ filename: filename });
  } finally {
    if (!was) { try { Photos.quit(); } catch (e) {} }
  }
}`

/**
 * The newest items of her library of a kind, found by `words` as Photos' search field finds them, or, without words,
 * taken in the last `days`; at most KEEP.
 */
async function search(words: string, o: { kind: PhotoKind; days?: number }, signal?: AbortSignal): Promise<PhotoItem[]> {
  const since = o.days ? Date.now() - o.days * 86_400_000 : undefined
  const found = await runner.jxa('Photos', SEARCH, { words, kind: o.kind, since, read: READ_MAX, keep: KEEP }, { timeoutMs: 90_000, signal })
  return Array.isArray(found) ? found.filter((p: any) => typeof p?.id === 'string' && typeof p?.filename === 'string') : []
}

/** One item exported into `folder` (empty, Faro's), as Photos renders it; what it wrote is whatever is there after. */
async function exportTo(id: string, folder: string, signal?: AbortSignal): Promise<void> {
  // A long video kept only in iCloud is downloaded first: minutes.
  await runner.jxa('Photos', EXPORT, { id, folder }, { timeoutMs: 10 * 60_000, signal })
}

/** How her Photos library is asked; a test puts its own in their place. */
export const photosLibrary = { search, export: exportTo }

/** «fotos:…»: how an item of her library is named to show_chart (its id in Photos). */
export const PHOTOS_PREFIX = 'fotos:'

/** The id in Photos a path names («fotos:…»), or undefined when it is not one. */
export function photoId(path: unknown): string | undefined {
  return /^fotos:([A-Za-z0-9][A-Za-z0-9-]*(?:\/[A-Za-z0-9]+){0,3})$/.exec(String(path ?? '').trim())?.[1]
}
