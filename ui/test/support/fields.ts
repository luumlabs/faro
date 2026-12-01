import { FakeElement, FakeEvent, type FakeDocument, type FakeWindow } from './dom.ts'

/*
 * Text fields and forms in the fake page (support/dom.ts), for the tests that type and submit. What react-dom and the
 * interface ask of them, and nothing laid out or measured:
 *  - react-dom decides at its first event whether the page has an `input` event (`'oninput' in document`) and,
 *    without one, falls back to an IE9 polyfill the fake page has not got; and it asks for the text selection on
 *    every key typed in a field (none is selected here);
 *  - a field keeps what it holds as a plain `value`, with `defaultValue` for what `reset()` goes back to, and its
 *    `name` and `type` are attributes;
 *  - a form lists its fields (`elements`), reads them into a `FormData`, and its fields have `dataset`.
 */

type Field = FakeElement & { value?: unknown; defaultValue?: unknown }
const FIELDS = 'input, textarea, select'

/** The page says it has what react-dom and the forms of the interface ask of it. */
export function withFields(page: { document: FakeDocument; window: FakeWindow }): void {
  Object.assign(page.document, { oninput: null })
  Object.assign(page.window, { getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0 }) })
  // `name` and `type` are properties of a field that show as attributes (react-dom sets the property).
  const reflect = (name: string) => ({
    configurable: true,
    get(this: FakeElement) {
      return this.getAttribute(name) ?? ''
    },
    set(this: FakeElement, value: unknown) {
      this.setAttribute(name, value)
    },
  })
  Object.defineProperties(FakeElement.prototype, {
    name: reflect('name'),
    type: reflect('type'),
    elements: {
      configurable: true,
      get(this: FakeElement) {
        return this.querySelectorAll(FIELDS)
      },
    },
    dataset: {
      configurable: true,
      get(this: FakeElement) {
        const out: Record<string, string> = {}
        for (const [name, value] of this.attributes) if (name.startsWith('data-')) out[name.slice(5).replace(/-(\w)/g, (_, c: string) => c.toUpperCase())] = value
        return out
      },
    },
    reset: {
      configurable: true,
      value(this: FakeElement) {
        for (const el of this.querySelectorAll(FIELDS) as Field[]) el.value = el.defaultValue ?? ''
      },
    },
  })
  // The fields of a form, named, as a browser reads them (`new FormData(form)`).
  class Form {
    private readonly list: [string, string][]
    constructor(form: FakeElement) {
      this.list = (form.querySelectorAll(FIELDS) as Field[]).filter((el) => el.getAttribute('name')).map((el) => [el.getAttribute('name')!, String(el.value ?? '')])
    }
    entries() {
      return this.list[Symbol.iterator]()
    }
  }
  Object.assign(globalThis, { FormData: Form, HTMLInputElement: FakeElement })
}

/** What she types: the field now holds `text`, and React hears it (its `onChange`). */
export function typeInto(field: FakeElement, text: string): void {
  Object.assign(field, { value: text })
  field.dispatchEvent(new FakeEvent('input', { bubbles: true, cancelable: false }))
}

/** What the field holds now. */
export const valueOf = (field: FakeElement): string => String((field as Field).value ?? '')
