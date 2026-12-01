import { TURNSTILE_TEST_KEYS, type TurnstileMode } from './keys.ts'

/**
 * One page per official test key. Real Turnstile, loaded from challenges.cloudflare.com exactly as a site loads it;
 * the only local part is where the outcome is shown. A test that cannot reach Cloudflare must skip, never fail.
 */
export function turnstilePage(mode: TurnstileMode): string {
  const key = TURNSTILE_TEST_KEYS[mode]
  const title = mode === 'pass' ? 'Turnstile: clave oficial que siempre pasa' : mode === 'fail' ? 'Turnstile: clave oficial que siempre falla' : 'Turnstile: clave oficial de reto interactivo'
  const expected = mode === 'pass' ? 'Debe terminar en veredicto clear.' : mode === 'fail' ? 'Debe terminar en veredicto blocked (sin afirmar éxito).' : 'Requiere que una persona marque la casilla; sin interacción el veredicto honesto es unknown.'
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>body{font:16px -apple-system,system-ui;margin:24px;max-width:640px}iframe{border:1px solid #ddd;border-radius:8px}#out{margin-top:16px;font-weight:600}</style>
</head><body>
<h1>${title}</h1>
<p>Sitekey oficial de prueba: <code>${key}</code> (solo localhost/127.0.0.1). ${expected}</p>
<div class="cf-turnstile" data-sitekey="${key}" data-theme="light" data-size="normal"></div>
<p id="out" role="status" aria-live="polite">Sin resolver todavía.</p>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<script>
  window.__faroTurnstile = { mode: ${JSON.stringify(mode)}, sitekey: ${JSON.stringify(key)}, solved: false, token: null, error: null };
  window.onTurnstileSuccess = (token) => { window.__faroTurnstile.solved = true; window.__faroTurnstile.token = String(token).slice(0, 24); document.getElementById('out').textContent = 'Resuelto por un humano (token recibido).'; };
  window.onTurnstileError = (code) => { window.__faroTurnstile.error = String(code); document.getElementById('out').textContent = 'El sitio rechazó el reto (código ' + code + ').'; };
  // The widget's callbacks, without any evasion: the page only records what Cloudflare says.
  window.addEventListener('message', (event) => {
    if (!/^https:\\/\\/challenges\\.cloudflare\\.com$/.test(event.origin)) return;
    const data = event.data || {};
    if (data.event === 'success' && data.token) window.onTurnstileSuccess(data.token);
    if (data.event === 'error' || data.event === 'fail') window.onTurnstileError(data.code || 'unknown');
  });
</script>
</body></html>`
}
