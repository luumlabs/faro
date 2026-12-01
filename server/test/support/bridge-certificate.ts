import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'

/** A new local TLS identity for each fake Bridge. The private key only lives in the test process and OpenSSL's stdin. */
export function bridgeCertificate(): { cert: string; key: string } {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const cert = execFileSync('openssl', [
    'req', '-new', '-x509', '-key', '/dev/stdin', '-days', '2', '-sha256',
    '-subj', '/C=CH/O=Proton AG/OU=Proton Mail/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'basicConstraints=critical,CA:TRUE',
  ], { input: key, encoding: 'utf8', timeout: 10_000 })
  return { cert, key }
}
