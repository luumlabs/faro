import net from 'node:net'
import tls from 'node:tls'
import { X509Certificate } from 'node:crypto'

/*
 * Proton Mail Bridge serves IMAP and SMTP on 127.0.0.1 with a self-signed certificate it creates on install.
 * Faro pins it: during setup it reads the certificate over STARTTLS before sending any password (trust on
 * first use), keeps it in the Keychain, and from then on TLS only completes against that exact certificate.
 * Any other process listening on Bridge's ports gets no password.
 */

export interface CertPin {
  pem: string
  sha256: string
}

export function normalizeFingerprint(f: string | undefined | null): string {
  return String(f ?? '').replace(/[^a-f0-9]/gi, '').toUpperCase()
}

export function certFromPem(pem: string): CertPin {
  const x = new X509Certificate(pem)
  return { pem: x.toString(), sha256: x.fingerprint256 }
}

/** TLS options that accept only the pinned certificate (works for imapflow and nodemailer STARTTLS). */
export function pinnedTls(pin: CertPin): tls.ConnectionOptions {
  const expected = normalizeFingerprint(pin.sha256)
  return {
    ca: [pin.pem],
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    checkServerIdentity: (_host, cert) =>
      normalizeFingerprint(cert?.fingerprint256) === expected ? undefined : Object.assign(new Error('El certificado de Bridge no es el que Faro conoce; no envié tu contraseña.'), { code: 'CERT_PIN_MISMATCH' }),
  }
}

/**
 * Reads the server certificate after STARTTLS without authenticating. IMAP: greeting, `a1 STARTTLS`.
 * SMTP: greeting, EHLO, STARTTLS. Nothing secret is sent.
 */
export function probeStartTls(host: string, port: number, protocol: 'imap' | 'smtp', timeoutMs = 8000): Promise<CertPin> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    let buffer = ''
    let stage = 0
    let done = false
    const finish = (err: Error | null, value?: CertPin) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.removeAllListeners('data')
      socket.destroy()
      if (err) reject(err)
      else resolve(value!)
    }
    const timer = setTimeout(() => finish(new Error(`Bridge no respondió en el puerto ${port}`)), timeoutMs)
    socket.on('error', (e: any) => finish(e?.code === 'ECONNREFUSED' ? Object.assign(new Error('Proton Mail Bridge no está abierto en esta Mac.'), { code: 'ECONNREFUSED' }) : e))
    const upgrade = () => {
      socket.removeAllListeners('data')
      const secure = tls.connect({ socket, rejectUnauthorized: false, minVersion: 'TLSv1.2' }, () => {
        const x = secure.getPeerX509Certificate()
        secure.destroy()
        if (!x) return finish(new Error('Bridge no presentó un certificado'))
        finish(null, { pem: x.toString(), sha256: x.fingerprint256 })
      })
      secure.on('error', (e) => finish(e))
    }
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1')
      let nl: number
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '')
        buffer = buffer.slice(nl + 1)
        if (protocol === 'imap') {
          if (stage === 0 && /^\* (OK|PREAUTH)/i.test(line)) {
            stage = 1
            socket.write('a1 STARTTLS\r\n')
          } else if (stage === 1 && /^a1 /i.test(line)) {
            if (!/^a1 OK/i.test(line)) return finish(new Error('Bridge no aceptó STARTTLS'))
            return upgrade()
          }
        } else {
          if (/^\d{3}-/.test(line)) continue
          if (stage === 0 && /^220 /.test(line)) {
            stage = 1
            socket.write('EHLO faro.local\r\n')
          } else if (stage === 1 && /^250 /.test(line)) {
            stage = 2
            socket.write('STARTTLS\r\n')
          } else if (stage === 2) {
            if (!/^220 /.test(line)) return finish(new Error('Bridge no aceptó STARTTLS'))
            return upgrade()
          } else if (/^[45]\d\d /.test(line)) return finish(new Error(`Bridge respondió: ${line.slice(0, 120)}`))
        }
      }
    })
  })
}
