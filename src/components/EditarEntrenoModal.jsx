import { useEffect, useMemo, useState } from 'react'
import { X, Save } from 'lucide-react'
import { obtenerDetalleEntreno, editarEntreno } from '../lib/api'

/**
 * Revisión y edición en detalle de un entrenamiento ya completado:
 * series (reps / kg / segundos / RPE / hecha), molestia de rodilla y nota.
 */
export default function EditarEntrenoModal({ entrenoId, esTorso = false, onGuardado, onClose }) {
  const [cargando, setCargando] = useState(true)
  const [error, setError] = useState('')
  const [guardando, setGuardando] = useState(false)
  const [series, setSeries] = useState([])
  const [nota, setNota] = useState('')
  const [molDurante, setMolDurante] = useState('')
  const [molDespues, setMolDespues] = useState('')

  useEffect(() => {
    let cancelado = false
    obtenerDetalleEntreno(entrenoId)
      .then((res) => {
        if (cancelado) return
        setSeries(res?.series || [])
        setNota(res?.entreno?.nota || '')
        setMolDurante(res?.entreno?.molestia_durante ?? '')
        setMolDespues(res?.entreno?.molestia_despues ?? '')
      })
      .catch((err) => {
        if (!cancelado) setError(err.message || 'No se pudo cargar el entrenamiento')
      })
      .finally(() => {
        if (!cancelado) setCargando(false)
      })
    return () => {
      cancelado = true
    }
  }, [entrenoId])

  const porEjercicio = useMemo(() => {
    const map = new Map()
    for (const s of series) {
      if (!map.has(s.ejercicio_id)) {
        map.set(s.ejercicio_id, { nombre: s.ejercicio_nombre, tipo: s.tipo_registro, filas: [] })
      }
      map.get(s.ejercicio_id).filas.push(s)
    }
    return Array.from(map.values())
  }, [series])

  const setCampo = (id, campo, valor) =>
    setSeries((prev) => prev.map((s) => (s.id === id ? { ...s, [campo]: valor } : s)))

  const guardar = async () => {
    setGuardando(true)
    setError('')
    try {
      await editarEntreno({
        entrenoId,
        nota,
        molestiaDurante: esTorso || molDurante === '' ? undefined : Number(molDurante),
        molestiaDespues: esTorso || molDespues === '' ? undefined : Number(molDespues),
        series: series.map((s) => ({
          id: s.id,
          reps: s.reps,
          peso_kg: s.peso_kg,
          segundos: s.segundos,
          rpe: s.rpe,
          completada: Boolean(s.completada),
        })),
      })
      await onGuardado?.()
      onClose()
    } catch (err) {
      setError(err.message || 'No se pudieron guardar los cambios')
    } finally {
      setGuardando(false)
    }
  }

  const input =
    'w-full h-8 rounded-lg bg-white border border-[#E5E7EB] px-2 text-[12px] text-[#1E2433]'

  return (
    <div className="fixed inset-0 z-50 bg-[#1E2433]/45 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div className="bg-white w-full max-w-[520px] max-h-[90dvh] rounded-t-3xl sm:rounded-3xl flex flex-col shadow-2xl overflow-hidden">
        <div className="px-5 pt-5 pb-3 border-b border-[#ECEEF2] flex items-start justify-between">
          <div>
            <span className="text-[10.5px] uppercase tracking-wider text-[#EE8641] font-semibold">
              Entrenamiento completado
            </span>
            <h3 className="text-base font-semibold text-[#1E2433]">Revisar y editar</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-[#F5F5F7] flex items-center justify-center text-[#4B5563]"
            aria-label="Cerrar"
          >
            <X size={17} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {error && <p className="text-xs text-red-600">{error}</p>}
          {cargando ? (
            <p className="py-8 text-center text-xs text-[#6B7280]">Cargando series registradas...</p>
          ) : (
            <>
              {porEjercicio.map((ej) => (
                <div key={ej.nombre} className="rounded-2xl border border-[#E5E7EB] bg-[#F9FAFB] p-3 space-y-2">
                  <p className="text-[13px] font-semibold text-[#1E2433]">{ej.nombre}</p>
                  {ej.filas.map((s) => (
                    <div key={s.id} className="grid grid-cols-[28px_1fr_1fr_1fr_44px] gap-1.5 items-end">
                      <span className="text-[11px] text-[#6B7280] pb-2">#{s.ronda}</span>
                      <div>
                        <span className="block text-[9.5px] text-[#6B7280]">
                          {ej.tipo === 'carrera' ? 'Metros' : 'Reps'}
                        </span>
                        <input
                          className={input}
                          inputMode="numeric"
                          value={s.reps ?? ''}
                          onChange={(e) => setCampo(s.id, 'reps', e.target.value)}
                        />
                      </div>
                      <div>
                        <span className="block text-[9.5px] text-[#6B7280]">Kg</span>
                        <input
                          className={input}
                          inputMode="decimal"
                          value={s.peso_kg ?? ''}
                          onChange={(e) => setCampo(s.id, 'peso_kg', e.target.value)}
                        />
                      </div>
                      <div>
                        <span className="block text-[9.5px] text-[#6B7280]">Segundos</span>
                        <input
                          className={input}
                          inputMode="numeric"
                          value={s.segundos ?? ''}
                          onChange={(e) => setCampo(s.id, 'segundos', e.target.value)}
                        />
                      </div>
                      <label className="flex flex-col items-center gap-0.5 pb-1">
                        <span className="text-[9.5px] text-[#6B7280]">Hecha</span>
                        <input
                          type="checkbox"
                          checked={Boolean(s.completada)}
                          onChange={(e) => setCampo(s.id, 'completada', e.target.checked ? 1 : 0)}
                        />
                      </label>
                    </div>
                  ))}
                </div>
              ))}

              {!esTorso && (
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <span className="block text-[11px] font-medium text-[#6B7280] mb-1">
                      Molestia rodilla durante (0–10)
                    </span>
                    <input
                      className={input}
                      type="number"
                      min={0}
                      max={10}
                      value={molDurante}
                      onChange={(e) => setMolDurante(e.target.value)}
                    />
                  </div>
                  <div>
                    <span className="block text-[11px] font-medium text-[#6B7280] mb-1">
                      Molestia rodilla al acabar (0–10)
                    </span>
                    <input
                      className={input}
                      type="number"
                      min={0}
                      max={10}
                      value={molDespues}
                      onChange={(e) => setMolDespues(e.target.value)}
                    />
                  </div>
                </div>
              )}

              <div>
                <span className="block text-[11px] font-medium text-[#6B7280] mb-1">Nota de la sesión</span>
                <textarea
                  rows={2}
                  value={nota}
                  onChange={(e) => setNota(e.target.value)}
                  className="w-full rounded-xl bg-[#F5F5F7] border border-[#E5E7EB] px-3 py-2 text-xs text-[#1E2433]"
                />
              </div>
            </>
          )}
        </div>

        <div className="p-4 border-t border-[#ECEEF2]">
          <button
            type="button"
            disabled={guardando || cargando}
            onClick={guardar}
            className="w-full h-11 rounded-full bg-[#242938] text-white text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
          >
            <Save size={14} />
            {guardando ? 'Guardando...' : 'Guardar cambios'}
          </button>
        </div>
      </div>
    </div>
  )
}
