import { useEffect, useState } from 'react'
import { X, Star, Sparkles } from 'lucide-react'
import { formatLargo } from '../../shared/fechas'
import { obtenerOpcionesCambioSesion } from '../lib/api'

/**
 * Crea una sesión nueva en cualquier día (p. ej. un día libre) eligiendo una
 * plantilla del sistema o una de Mis Rutinas Favoritas.
 */
export default function NuevaSesionModal({ fecha, onCrear, onClose }) {
  const [tab, setTab] = useState('plantilla')
  const [cargando, setCargando] = useState(true)
  const [plantillas, setPlantillas] = useState([])
  const [favoritas, setFavoritas] = useState([])
  const [creando, setCreando] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelado = false
    obtenerOpcionesCambioSesion()
      .then((res) => {
        if (cancelado) return
        setPlantillas(res?.plantillas || [])
        setFavoritas(res?.rutinasFavoritas || [])
      })
      .catch((err) => {
        if (!cancelado) setError(err.message || 'No se pudieron cargar las opciones')
      })
      .finally(() => {
        if (!cancelado) setCargando(false)
      })
    return () => {
      cancelado = true
    }
  }, [])

  const crear = async (payload) => {
    setCreando(true)
    setError('')
    try {
      await onCrear({ fecha, ...payload })
      onClose()
    } catch (err) {
      setError(err.message || 'No se pudo crear la sesión')
    } finally {
      setCreando(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-[#1E2433]/45 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div className="bg-white w-full max-w-[480px] max-h-[85dvh] rounded-t-3xl sm:rounded-3xl flex flex-col shadow-2xl overflow-hidden">
        <div className="px-5 pt-5 pb-3 border-b border-[#ECEEF2] space-y-3">
          <div className="flex items-start justify-between">
            <div>
              <span className="inline-flex items-center gap-1 text-[10.5px] uppercase tracking-wider text-[#EE8641] font-semibold">
                <Sparkles size={12} /> Nueva sesión
              </span>
              <h3 className="text-base font-semibold text-[#1E2433] capitalize">
                {formatLargo(fecha)}
              </h3>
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
          <div className="grid grid-cols-2 gap-1.5 bg-[#F5F5F7] p-1 rounded-2xl">
            {[
              ['plantilla', 'Tipo de sesión'],
              ['favoritas', `Favoritas (${favoritas.length})`],
            ].map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                className={`h-8 rounded-xl text-[11.5px] font-semibold transition ${
                  tab === id ? 'bg-white text-[#1E2433] shadow-2xs' : 'text-[#6B7280]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
          {error && <p className="text-xs text-red-600">{error}</p>}
          {cargando ? (
            <p className="py-8 text-center text-xs text-[#6B7280]">Cargando...</p>
          ) : tab === 'plantilla' ? (
            <>
              <p className="text-xs text-[#6B7280] leading-relaxed">
                Se generará respetando tu fase de rodilla y rotando los ejercicios variables
                para no repetir los de las otras sesiones de esta semana.
              </p>
              {plantillas.map((pl) => (
                <div
                  key={pl.id}
                  className="p-3.5 rounded-2xl bg-[#F9FAFB] border border-[#E5E7EB] flex items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-[13.5px] font-semibold text-[#1E2433] truncate">{pl.nombre}</p>
                    {pl.descripcion && (
                      <p className="text-[11.5px] text-[#6B7280] line-clamp-2 mt-0.5">{pl.descripcion}</p>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={creando}
                    onClick={() => crear({ modo: 'plantilla', plantillaId: pl.id })}
                    className="h-8 px-3.5 rounded-full bg-[#242938] text-white text-[11px] font-semibold shrink-0 disabled:opacity-50"
                  >
                    Añadir
                  </button>
                </div>
              ))}
            </>
          ) : favoritas.length === 0 ? (
            <div className="py-8 text-center space-y-2">
              <Star size={24} className="mx-auto text-amber-400" />
              <p className="text-xs text-[#6B7280]">
                Aún no tienes rutinas favoritas. Guárdalas con el botón «Favorita» dentro de una sesión.
              </p>
            </div>
          ) : (
            favoritas.map((r) => (
              <div
                key={r.id}
                className="p-3.5 rounded-2xl bg-[#F9FAFB] border border-[#E5E7EB] flex items-center justify-between gap-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-[13.5px] font-semibold text-[#1E2433] truncate">{r.nombre}</p>
                  <p className="text-[11px] text-[#6B7280]">{r.items?.length || 0} ejercicios</p>
                </div>
                <button
                  type="button"
                  disabled={creando}
                  onClick={() => crear({ modo: 'favorita', rutinaFavoritaId: r.id })}
                  className="h-8 px-3.5 rounded-full bg-[#242938] text-white text-[11px] font-semibold shrink-0 disabled:opacity-50"
                >
                  Añadir
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
