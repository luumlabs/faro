const CODES = { 0: 'despejado', 1: 'casi despejado', 2: 'parcialmente nublado', 3: 'nublado', 45: 'niebla', 48: 'niebla', 51: 'llovizna', 53: 'llovizna', 55: 'llovizna intensa', 61: 'lluvia débil', 63: 'lluvia', 65: 'lluvia fuerte', 71: 'nieve débil', 73: 'nieve', 75: 'nieve fuerte', 80: 'chubascos', 81: 'chubascos', 82: 'chubascos fuertes', 95: 'tormenta', 96: 'tormenta con granizo', 99: 'tormenta con granizo' }

async function weatherJson(url) {
  let response
  try { response = await fetch(url, { signal: AbortSignal.timeout(60_000) }) }
  catch { throw new Error('Open-Meteo no respondió. Inténtalo de nuevo en un momento.') }
  const body = await response.json().catch(() => null)
  if (!response.ok || body?.error) throw new Error(`Open-Meteo no pudo consultar el tiempo (HTTP ${response.status}): ${body?.reason ?? 'servicio no disponible'}`)
  if (!body || typeof body !== 'object') throw new Error('Open-Meteo devolvió una respuesta incompleta.')
  return body
}

export default async function ({ ciudad, dias = 3 }) {
  const geo = await weatherJson(`https://geocoding-api.open-meteo.com/v1/search?count=1&language=es&name=${encodeURIComponent(ciudad)}`)
  const place = geo.results?.[0]
  if (!place) return `No encontré la ciudad «${ciudad}».`
  const days = Math.min(7, Math.max(1, Number(dias) || 3))
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&timezone=auto&forecast_days=${days}&current=temperature_2m,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max`
  const w = await weatherJson(url)
  if (!Number.isFinite(w.current?.temperature_2m) || !Number.isFinite(w.current?.wind_speed_10m) || !Array.isArray(w.daily?.time) || !Array.isArray(w.daily?.temperature_2m_min) || !Array.isArray(w.daily?.temperature_2m_max) || !Array.isArray(w.daily?.weather_code) || !Array.isArray(w.daily?.precipitation_probability_max)) throw new Error('Open-Meteo devolvió una respuesta incompleta.')
  const lines = [`${place.name}, ${place.country}: ahora ${Math.round(w.current.temperature_2m)}°C, ${CODES[w.current.weather_code] ?? 'tiempo variable'}, viento ${Math.round(w.current.wind_speed_10m)} km/h.`]
  w.daily.time.forEach((d, i) => {
    lines.push(`${d}: ${Math.round(w.daily.temperature_2m_min[i])}–${Math.round(w.daily.temperature_2m_max[i])}°C, ${CODES[w.daily.weather_code[i]] ?? 'variable'}, lluvia ${w.daily.precipitation_probability_max[i] ?? 0}%`)
  })
  return [...lines, 'Datos: Open-Meteo.com (https://open-meteo.com/), CC BY 4.0.'].join('\n')
}
