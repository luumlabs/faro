'use strict'
/*
 * Loaded first (`node --require`) by the server that the packaged Faro starts from its app bundle
 * (Contents/Resources/server/guard.cjs; desktop/src/server.ts). Every module the server loads must come from inside
 * Faro.app/Contents/Resources, Node's built-ins aside. Without this Node also looks in node_modules folders above the
 * app and in ~/.node_modules, where any program of the person could leave code (the `ws` package, for one, asks for
 * an optional `bufferutil` the app does not ship) and have it run inside the server, with its tokens and secrets.
 * Electron's own main process limits its module paths the same way. A module from elsewhere is reported as missing.
 */
const Module = require('node:module')
const path = require('node:path')
const { fileURLToPath } = require('node:url')

const root = path.resolve(__dirname, '..') + path.sep

function inside(file) {
  return typeof file === 'string' && path.resolve(file).startsWith(root)
}

function refuse(specifier) {
  const e = new Error(`Faro no carga módulos de fuera de la app: ${specifier}`)
  e.code = 'MODULE_NOT_FOUND'
  return e
}

if (typeof Module.registerHooks === 'function') {
  // Both require() and import, in this thread.
  Module.registerHooks({
    resolve(specifier, context, nextResolve) {
      const r = nextResolve(specifier, context)
      if (r.url.startsWith('node:')) return r
      if (r.url.startsWith('file:') && inside(fileURLToPath(r.url))) return r
      throw refuse(specifier)
    },
  })
} else {
  // Older Node: at least require() searches only inside the app.
  Module.globalPaths.length = 0
  const original = Module._nodeModulePaths
  Module._nodeModulePaths = function (from) {
    return original.call(this, from).filter((p) => inside(p))
  }
}
