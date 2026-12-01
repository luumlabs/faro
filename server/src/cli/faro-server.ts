import { request } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import QRCode from 'qrcode'
import { serverDataDir } from '../host-paths.ts'
import { launchdPlist } from '../headless/launchd.ts'
import { ownerSocket } from '../headless/base.ts'
import { guestLimit, readGuestBody } from '../headless/desktop.ts'

const help = 'Usage: faro-server serve | status | health | pair | devices | revoke <device-id>\n       faro-server desktop status | observe [new-frame.jpg] | act < action.json | assign <conversation-id> | take\n       faro-server claude login\n       faro-server launchd-plist [--system] (macOS)'
const [command, id, ...extra] = process.argv.slice(2)
async function run() {
  if ((command === '--help' || command === '-h') && !id && !extra.length) {
    console.log(help)
    return
  }
  if (command === 'launchd-plist' && !extra.length && (id === undefined || id === '--system')) {
    process.stdout.write(launchdPlist(id === '--system'))
    return
  }
  if (!command) throw new Error(help)
  let route: string[] | undefined
  let payload: string | undefined
  if (command === 'desktop') {
    if (id === 'observe' && extra.length <= 1) route = ['GET', '/desktop/observe']
    if (id === 'status' && !extra.length) route = ['GET', '/desktop/status']
    if (id === 'act' && !extra.length) {
      route = ['POST', '/desktop/act']
      payload = JSON.stringify(await readGuestBody(process.stdin))
    }
    if ((id === 'take' && !extra.length) || (id === 'assign' && extra.length === 1 && /^[A-Za-z0-9_-]{1,100}$/.test(extra[0]!))) {
      route = ['POST', '/desktop/handoff']
      payload = JSON.stringify({ conversation: id === 'take' ? null : extra[0] })
    }
    if (!route) throw new Error(help)
  } else if (extra.length || (command === 'revoke' ? !id?.match(/^[A-Za-z0-9_-]{1,120}$/) : id !== undefined)) throw new Error(help)
  const data = serverDataDir()
  if (command === 'serve') {
    if (process.platform !== 'linux' && process.platform !== 'darwin') throw new Error('Faro Server requires Linux or macOS.')
    if (process.platform === 'darwin') {
      if (process.getuid?.() === 0) throw new Error('Run Faro Server as its own user account.')
      process.env.FARO_TAILNET_HOSTNAME ??= 'faro-mac-server'
      process.env.FARO_WORK_DIR ??= join(homedir(), 'Faro Server', 'Work')
    }
    process.env.FARO_SERVER_ONLY = '1'
    process.env.FARO_DATA_DIR = data
    await import('../main.ts')
    return
  }
  route ??= { status: ['GET', '/status'], health: ['GET', '/status'], pair: ['POST', '/pair'], devices: ['GET', '/devices'], revoke: ['DELETE', '/devices/' + id] }[command]
  if (!route) throw new Error(help)
  const response: unknown = await new Promise((accept, reject) => {
    const req = request({ socketPath: ownerSocket(data), path: route[1], method: route[0], timeout: 10_000 }, res => {
      res.setEncoding('utf8')
      let body = ''
      res.on('data', chunk => {
        if (body.length + chunk.length > (command === 'desktop' && id === 'observe' ? guestLimit : 1024 * 1024)) {
          res.destroy(new Error('Owner command response is too large.'))
          return
        }
        body += chunk
      })
      res.on('error', reject)
      res.on('end', () => {
        try {
          const value = JSON.parse(body)
          if (res.statusCode !== 200) reject(new Error(typeof value?.error === 'string' ? value.error : 'Owner command failed.'))
          else accept(value)
        } catch (err) { reject(err) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('Timed out waiting for the local Faro base.')))
    req.on('error', reject)
    req.end(payload)
  })
  if (command === 'health') return
  if (command === 'desktop' && id === 'observe' && (extra[0] || process.stdout.isTTY)) {
    const { image, ...frame } = response as { image: string; frame: string }
    if (extra[0]) await writeFile(extra[0], Buffer.from(image, 'base64'), { flag: 'wx', mode: 0o600 })
    console.log(JSON.stringify(frame, null, 2))
  } else if (command === 'pair') {
    if (!response || typeof response !== 'object' || !('code' in response) || typeof response.code !== 'string') {
      throw new Error('Faro returned an invalid pairing response.')
    }
    if (process.stdout.isTTY) console.log(await QRCode.toString(response.code, { type: 'terminal', small: true }))
    console.log(response.code)
  } else console.log(JSON.stringify(response, null, 2))
}
run().catch(err => { console.error(err.message); process.exitCode = 1 })
