/**
 * Estimación aproximada del ritmo equivalente de 10K a partir de los esfuerzos
 * reales registrados (series de pista, tempos, fartlek, competiciones).
 * Función pura (sin acceso a BD) para poder testearla.
 *
 * Método: para cada esfuerzo de 600 m a 10 km se convierte su ritmo a ritmo equivalente
 * de 10K con Riegel (ritmo10k = ritmo * (10000 / d)^0.06). Se usan los 3 esfuerzos más
 * rápidos de los últimos 90 días (mínimo 3) y se promedian. Es una aproximación: la
 * decisión final sigue siendo tuya (puedes fijar marcas de referencia manuales).
 */
export const DIAS_VENTANA_RITMOS = 90
export const MIN_ESFUERZOS = 3

function diasEntre(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000)
}

/**
 * @param {Array<{distancia_m:number, segundos:number, fecha:string}>} esfuerzos
 * @param {string} hoy  YYYY-MM-DD
 * @returns {null | {ritmo10k:number, basadoEn:number, fecha:string}}
 */
export function estimarRitmo10kDesdeEsfuerzos(esfuerzos = [], hoy) {
  const validos = []
  for (const e of esfuerzos) {
    const d = Number(e?.distancia_m)
    const s = Number(e?.segundos)
    if (!(d >= 600 && d <= 10000) || !(s > 0) || !e.fecha) continue
    if (hoy) {
      const dias = diasEntre(e.fecha, hoy)
      if (dias < 0 || dias > DIAS_VENTANA_RITMOS) continue
    }
    const ritmo = (s / d) * 1000
    if (ritmo < 150 || ritmo > 480) continue
    validos.push({ equiv: ritmo * Math.pow(10000 / d, 0.06), fecha: e.fecha })
  }
  if (validos.length < MIN_ESFUERZOS) return null
  validos.sort((a, b) => a.equiv - b.equiv)
  const top = validos.slice(0, MIN_ESFUERZOS)
  const ritmo10k = Math.round(top.reduce((acc, v) => acc + v.equiv, 0) / top.length)
  const fecha = validos.reduce((max, v) => (v.fecha > max ? v.fecha : max), '')
  return { ritmo10k, basadoEn: validos.length, fecha }
}
