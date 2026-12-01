// Give the native Android WebView a dedicated, non-resolving origin for Faro's pairing allowlist.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

if (process.env.CAPACITOR_PLATFORM_NAME === 'android') {
  const file = fileURLToPath(new URL('../android/app/src/main/assets/capacitor.config.json', import.meta.url))
  const config = JSON.parse(readFileSync(file, 'utf8'))
  config.server = { ...config.server, hostname: 'faro-mobile.invalid', androidScheme: 'https' }
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
}
