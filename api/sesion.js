/**
 * Endpoint /api/sesion
 * GET  ?id=<sesion_plan_id> -> detalle completo con bloques, ejercicios (con poster_url) y ultima_marca
 * POST -> action: 'completar' (sesion planificada o libre), 'sustituir_ejercicio', 'hinchazon_pendiente'
 */
import { requireUser } from './_lib/auth.js'
import { getQuery, methodNotAllowed, readJson, sendJson, withErrorHandling } from './_lib/http.js'
import { batch, execute, queryOne, readBatch } from './_lib/turso.js'
import {
  candidatosParaSesion,
  candidatosSustitucion,
  evaluarRodillaUsuario,
  reemplazarSesionPorItems,
  reemplazarSesionPorPlantilla,
} from './_lib/planner-db.js'
import { hoyMadrid, TZ } from '../shared/fechas.js'
import {
  parseDecimal,
  formatDuracion,
  formatRitmo,
  ritmoSegKm,
  prescripcionPorDefecto,
} from '../shared/numeros.js'

function ahoraMadridISO(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date)
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second}`
}

function clampMolestia(val) {
  if (val === null || val === undefined || val === '') return null
  const n = Number(val)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(10, Math.round(n)))
}

function normalizeHinchazon(val) {
  if (val === null || val === undefined || val === '') return null
  if (typeof val === 'boolean') return val ? 1 : 0
  const n = Number(val)
  if (n === 0 || n === 1) return n
  return null
}

function normalizeLado(lado) {
  if (!lado) return 'ambos'
  const s = String(lado).trim().toLowerCase()
  if (s === 'izq' || s === 'izquierda' || s === 'l') return 'izq'
  if (s === 'dcha' || s === 'der' || s === 'derecha' || s === 'r') return 'dcha'
  return 'ambos'
}

function normalizeNonNegInt(val) {
  if (val === null || val === undefined || val === '') return null
  const n = Number(val)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.round(n)
}

function normalizeRpe(val) {
  const n = parseDecimal(val)
  if (n === null || n < 1 || n > 10) return null
  return Math.round(n * 10) / 10
}

export default withErrorHandling(async function sesionHandler(req, res) {
  const user = await requireUser(req, res)
  if (!user) return

  if (req.method === 'GET') {
    const q = getQuery(req)
    const sesionId = Number(q.id)
    if (!Number.isInteger(sesionId) || sesionId <= 0) {
      return sendJson(res, 400, { error: 'ID de sesión no válido.' })
    }

    const [sesionRows, itemsRows, marcasRows, entrenoRows] = await readBatch([
      {
        sql: `SELECT id, fecha, tipo, titulo, descripcion, estado, plantilla_id
              FROM sesiones_plan
              WHERE id = ? AND user_id = ?
              LIMIT 1`,
        args: [sesionId, user.id],
      },
      {
        sql: `SELECT
                se.id AS sesion_ejercicio_id,
                se.bloque_orden,
                se.bloque_nombre,
                se.bloque_tipo,
                se.orden,
                se.rol,
                se.superserie,
                se.series_obj,
                se.reps_obj,
                se.rpe_obj,
                se.descanso_s,
                se.nota,
                se.sustituye_a,
                e.id AS ej_id,
                e.nombre AS ej_nombre,
                e.grupo AS ej_grupo,
                e.patron AS ej_patron,
                e.tipo_registro AS ej_tipo_registro,
                e.unilateral AS ej_unilateral,
                e.impacto AS ej_impacto,
                e.equipamiento AS ej_equipamiento,
                e.instrucciones AS ej_instrucciones,
                e.video_url AS ej_video_url,
                e.poster_url AS ej_poster_url,
                e.video_origen AS ej_video_origen
              FROM sesion_ejercicios se
              JOIN sesiones_plan sp ON sp.id = se.sesion_plan_id
              JOIN ejercicios e ON e.id = se.ejercicio_id
              WHERE se.sesion_plan_id = ? AND sp.user_id = ?
              ORDER BY se.bloque_orden ASC, se.orden ASC, se.id ASC`,
        args: [sesionId, user.id],
      },
      {
        sql: `SELECT
                sr.ejercicio_id,
                substr(en.inicio, 1, 10) AS fecha,
                sr.peso_kg,
                sr.reps,
                sr.segundos
              FROM series_registradas sr
              JOIN entrenos en ON en.id = sr.entreno_id
              WHERE en.user_id = ?
                AND sr.completada = 1
                AND sr.ejercicio_id IN (
                  SELECT ejercicio_id FROM sesion_ejercicios WHERE sesion_plan_id = ?
                )
              ORDER BY
                en.inicio DESC,
                en.id DESC,
                COALESCE(sr.peso_kg, 0) DESC,
                COALESCE(sr.segundos, 0) DESC,
                COALESCE(sr.reps, 0) DESC`,
        args: [user.id, sesionId],
      },
      {
        sql: `SELECT id, sesion_plan_id, inicio, fin,
                     molestia_rodilla_durante AS molestia_durante,
                     molestia_rodilla_despues AS molestia_despues,
                     hinchazon_dia_siguiente AS hinchazon,
                     nota
              FROM entrenos
              WHERE sesion_plan_id = ? AND user_id = ?
              ORDER BY inicio DESC, id DESC
              LIMIT 1`,
        args: [sesionId, user.id],
      },
    ])

    const sesion = sesionRows[0]
    if (!sesion) {
      return sendJson(res, 404, { error: 'Sesión no encontrada.' })
    }

    const ultimaMarcaPorEjercicio = new Map()
    for (const m of marcasRows) {
      if (!ultimaMarcaPorEjercicio.has(m.ejercicio_id)) {
        ultimaMarcaPorEjercicio.set(m.ejercicio_id, {
          fecha: m.fecha,
          peso_kg: m.peso_kg,
          reps: m.reps,
          segundos: m.segundos,
        })
      }
    }

    const bloquesMap = new Map()
    for (const row of itemsRows) {
      if (!bloquesMap.has(row.bloque_orden)) {
        bloquesMap.set(row.bloque_orden, {
          orden: row.bloque_orden,
          nombre: row.bloque_nombre,
          tipo: row.bloque_tipo,
          items: [],
        })
      }
      bloquesMap.get(row.bloque_orden).items.push({
        sesion_ejercicio_id: row.sesion_ejercicio_id,
        orden: row.orden,
        rol: row.rol,
        superserie: row.superserie,
        series_obj: row.series_obj,
        reps_obj: row.reps_obj,
        rpe_obj: row.rpe_obj,
        descanso_s: row.descanso_s,
        nota: row.nota,
        sustituye_a: row.sustituye_a,
        ejercicio: {
          id: row.ej_id,
          nombre: row.ej_nombre,
          grupo: row.ej_grupo,
          patron: row.ej_patron,
          tipo_registro: row.ej_tipo_registro,
          unilateral: row.ej_unilateral,
          impacto: row.ej_impacto,
          equipamiento: row.ej_equipamiento,
          instrucciones: row.ej_instrucciones,
          video_url: row.ej_video_url,
          poster_url: row.ej_poster_url,
          video_origen: row.ej_video_origen,
        },
        ultima_marca: ultimaMarcaPorEjercicio.get(row.ej_id) ?? null,
      })
    }

    const entreno = entrenoRows[0] ?? null
    const bloques = Array.from(bloquesMap.values()).sort((a, b) => a.orden - b.orden)
    return sendJson(res, 200, { sesion, bloques, entreno })
  }

  if (req.method !== 'POST') {
    return methodNotAllowed(res, ['GET', 'POST'])
  }

  const body = await readJson(req)
  const action = String(body.action || '').trim()

  if (action === 'completar') {
    let validSesionPlanId = null
    let esSesionSuperior = false
    if (body.sesionPlanId !== null && body.sesionPlanId !== undefined && body.sesionPlanId !== '') {
      const pid = Number(body.sesionPlanId)
      if (!Number.isInteger(pid) || pid <= 0) {
        return sendJson(res, 400, { error: 'ID de sesión planificada no válido.' })
      }
      const planRow = await queryOne(
        'SELECT id, tipo FROM sesiones_plan WHERE id = ? AND user_id = ? LIMIT 1',
        [pid, user.id],
      )
      if (!planRow) {
        return sendJson(res, 404, { error: 'La sesión planificada indicada no existe.' })
      }
      validSesionPlanId = pid
      esSesionSuperior = planRow.tipo === 'superior'
    }

    const ahora = new Date()
    const duracionSeg = Number(body.duracionSeg) > 0 ? Math.round(Number(body.duracionSeg)) : 0
    const finStr =
      typeof body.fin === 'string' && body.fin.trim()
        ? body.fin.trim()
        : ahoraMadridISO(ahora)
    const inicioStr =
      typeof body.inicio === 'string' && body.inicio.trim()
        ? body.inicio.trim()
        : duracionSeg > 0
          ? ahoraMadridISO(new Date(ahora.getTime() - duracionSeg * 1000))
          : `${hoyMadrid(ahora)} 09:00:00`

    // El tren superior no carga la rodilla: no registra molestia ni cuenta para la progresión de fase
    const molestiaDurante = esSesionSuperior ? null : clampMolestia(body.molestiaDurante)
    const molestiaDespues = esSesionSuperior ? null : clampMolestia(body.molestiaDespues)
    const hinchazon = esSesionSuperior ? null : normalizeHinchazon(body.hinchazonDiaSiguiente)
    const nota = typeof body.nota === 'string' && body.nota.trim() ? body.nota.trim().slice(0, 2000) : null

    const rawSeries = Array.isArray(body.series) ? body.series.slice(0, 400) : []
    const seriesLimpias = []
    for (let i = 0; i < rawSeries.length; i++) {
      const s = rawSeries[i]
      if (!s) continue
      const ejId = Number(s.ejercicio_id)
      if (!Number.isInteger(ejId) || ejId <= 0) continue

      const sesEjId =
        s.sesion_ejercicio_id != null && Number.isInteger(Number(s.sesion_ejercicio_id)) && Number(s.sesion_ejercicio_id) > 0
          ? Number(s.sesion_ejercicio_id)
          : null

      const ronda = Math.max(1, Math.round(Number(s.ronda) || i + 1))
      const lado = normalizeLado(s.lado)
      const reps = normalizeNonNegInt(s.reps)
      const pesoParsed = parseDecimal(s.peso_kg)
      const pesoKg = pesoParsed !== null && pesoParsed >= 0 ? pesoParsed : null
      const segundos = normalizeNonNegInt(s.segundos)
      const rpe = normalizeRpe(s.rpe)
      const completada = s.completada === false || s.completada === 0 ? 0 : 1

      seriesLimpias.push({
        sesEjId,
        ejId,
        ronda,
        lado,
        reps,
        pesoKg,
        segundos,
        rpe,
        completada,
      })
    }

    const stmts = [
      {
        sql: `INSERT INTO entrenos (
                user_id, sesion_plan_id, inicio, fin,
                molestia_rodilla_durante, molestia_rodilla_despues,
                hinchazon_dia_siguiente, nota
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              RETURNING id`,
        args: [
          user.id,
          validSesionPlanId,
          inicioStr,
          finStr,
          molestiaDurante,
          molestiaDespues,
          hinchazon,
          nota,
        ],
      },
    ]

    for (const s of seriesLimpias) {
      stmts.push({
        sql: `INSERT INTO series_registradas (
                entreno_id, sesion_ejercicio_id, ejercicio_id,
                ronda, lado, reps, peso_kg, segundos, rpe, completada
              ) VALUES (
                (SELECT MAX(id) FROM entrenos WHERE user_id = ?),
                ?, ?, ?, ?, ?, ?, ?, ?, ?
              )`,
        args: [
          user.id,
          s.sesEjId,
          s.ejId,
          s.ronda,
          s.lado,
          s.reps,
          s.pesoKg,
          s.segundos,
          s.rpe,
          s.completada,
        ],
      })
    }

    if (validSesionPlanId !== null) {
      stmts.push({
        sql: `UPDATE sesiones_plan SET estado = 'completada' WHERE id = ? AND user_id = ?`,
        args: [validSesionPlanId, user.id],
      })
    }

    // Si hay series completadas de ejercicios de tipo 'carrera' con distancia (reps >= 200m) y tiempo (segundos > 0),
    // sincronizar automáticamente un registro en la tabla `carreras` para que sume km, ritmos y gráficas.
    const ejIdsUnicos = Array.from(new Set(seriesLimpias.map((s) => s.ejId)))
    if (ejIdsUnicos.length > 0) {
      const placeholders = ejIdsUnicos.map(() => '?').join(',')
      const [ejCarreraRows] = await readBatch([
        {
          sql: `SELECT id, nombre, tipo_registro FROM ejercicios WHERE id IN (${placeholders})`,
          args: ejIdsUnicos,
        },
      ])
      const idsTipoCarrera = new Set(
        (ejCarreraRows || [])
          .filter((e) => e.tipo_registro === 'carrera')
          .map((e) => e.id),
      )

      const seriesCarreraValidas = seriesLimpias.filter(
        (s) =>
          s.completada === 1 &&
          idsTipoCarrera.has(s.ejId) &&
          Number(s.reps) >= 200 &&
          Number(s.segundos) > 0,
      )

      if (seriesCarreraValidas.length > 0) {
        const distanciaTotalM = seriesCarreraValidas.reduce((acc, s) => acc + Number(s.reps), 0)
        const duracionTotalS = seriesCarreraValidas.reduce((acc, s) => acc + Number(s.segundos), 0)
        const sonIntervalosPista =
          seriesCarreraValidas.length >= 2 ||
          seriesCarreraValidas.some((s) => Number(s.reps) <= 3000)
        const tipoCarrera = sonIntervalosPista ? 'series' : 'rodaje'
        const superficie = sonIntervalosPista ? 'pista' : 'asfalto'
        const molestiaMax =
          molestiaDurante !== null || molestiaDespues !== null
            ? Math.max(molestiaDurante ?? 0, molestiaDespues ?? 0)
            : null

        const desgloseSeries = seriesCarreraValidas
          .map((s, idx) => {
            const r = ritmoSegKm(s.reps, s.segundos)
            return `#${idx + 1} ${s.reps}m en ${formatDuracion(s.segundos)} (${formatRitmo(r)}/km)`
          })
          .join(' · ')

        stmts.push({
          sql: `INSERT INTO carreras (
                  entreno_id, tipo, distancia_m, duracion_s,
                  superficie, molestia_rodilla, series_detalle, nota
                ) VALUES (
                  (SELECT MAX(id) FROM entrenos WHERE user_id = ?),
                  ?, ?, ?, ?, ?, ?, ?
                )`,
          args: [
            user.id,
            tipoCarrera,
            distanciaTotalM,
            duracionTotalS,
            superficie,
            molestiaMax,
            desgloseSeries,
            nota,
          ],
        })
      }
    }

    const results = await batch(stmts)
    const entrenoId = results[0]?.rows[0]?.id ?? results[0]?.lastInsertRowid
    const rodilla = await evaluarRodillaUsuario(user.id)

    return sendJson(res, 200, {
      ok: true,
      entrenoId,
      evaluacionRodilla: rodilla.evaluacion,
      rodilla,
    })
  }

  if (action === 'sustituir_ejercicio') {
    const sesionEjercicioId = Number(body.sesionEjercicioId)
    if (!Number.isInteger(sesionEjercicioId) || sesionEjercicioId <= 0) {
      return sendJson(res, 400, { error: 'ID de ejercicio de sesión no válido.' })
    }

    if (body.nuevoEjercicioId === undefined || body.nuevoEjercicioId === null || body.nuevoEjercicioId === '') {
      const candidatos = await candidatosSustitucion(user.id, sesionEjercicioId)
      return sendJson(res, 200, { candidatos })
    }

    const nuevoId = Number(body.nuevoEjercicioId)
    if (!Number.isInteger(nuevoId) || nuevoId <= 0) {
      return sendJson(res, 400, { error: 'ID del nuevo ejercicio no válido.' })
    }

    const [actualRows, nuevoEjRows] = await readBatch([
      {
        sql: `SELECT se.id, se.ejercicio_id, se.sustituye_a,
                     se.series_obj, se.reps_obj, se.descanso_s, se.nota,
                     e.grupo AS grupo_anterior, e.tipo_registro AS tipo_anterior
              FROM sesion_ejercicios se
              JOIN sesiones_plan sp ON sp.id = se.sesion_plan_id
              JOIN ejercicios e ON e.id = se.ejercicio_id
              WHERE se.id = ? AND sp.user_id = ?
              LIMIT 1`,
        args: [sesionEjercicioId, user.id],
      },
      {
        sql: `SELECT id, nombre, grupo, patron, tipo_registro, unilateral, instrucciones
              FROM ejercicios
              WHERE id = ? AND activo = 1 AND (user_id IS NULL OR user_id = ?)
              LIMIT 1`,
        args: [nuevoId, user.id],
      },
    ])

    const actual = actualRows[0]
    const nuevoEj = nuevoEjRows[0]
    if (!actual) {
      return sendJson(res, 404, { error: 'Ejercicio de sesión no encontrado.' })
    }
    if (!nuevoEj) {
      return sendJson(res, 404, { error: 'El ejercicio seleccionado no está disponible.' })
    }

    const presc = prescripcionPorDefecto(nuevoEj)
    const cambiaProtocolo =
      nuevoEj.grupo === 'carrera' ||
      nuevoEj.tipo_registro !== actual.tipo_anterior ||
      nuevoEj.grupo !== actual.grupo_anterior ||
      Boolean(body.actualizarPrescripcion)

    const seriesObj =
      body.series_obj != null && Number(body.series_obj) > 0
        ? Math.min(25, Math.max(1, Math.round(Number(body.series_obj))))
        : cambiaProtocolo
          ? presc.series_obj
          : actual.series_obj
    const repsObj =
      typeof body.reps_obj === 'string' && body.reps_obj.trim()
        ? body.reps_obj.trim()
        : cambiaProtocolo
          ? presc.reps_obj
          : actual.reps_obj
    const descansoS =
      body.descanso_s != null && Number.isFinite(Number(body.descanso_s)) && Number(body.descanso_s) >= 0
        ? Math.min(600, Math.round(Number(body.descanso_s)))
        : cambiaProtocolo
          ? presc.descanso_s
          : actual.descanso_s
    const notaNueva =
      body.nota !== undefined
        ? (typeof body.nota === 'string' && body.nota.trim() ? body.nota.trim() : null)
        : cambiaProtocolo
          ? presc.nota
          : actual.nota

    const sustituyeA = actual.sustituye_a ?? actual.ejercicio_id
    await execute(
      `UPDATE sesion_ejercicios
       SET ejercicio_id = ?, sustituye_a = ?, series_obj = ?, reps_obj = ?, descanso_s = ?, nota = ?
       WHERE id = ?`,
      [nuevoId, sustituyeA, seriesObj, repsObj, descansoS, notaNueva, sesionEjercicioId],
    )

    return sendJson(res, 200, { ok: true })
  }

  if (action === 'candidatos_anadir') {
    const sesionPlanId = Number(body.sesionPlanId)
    if (!Number.isInteger(sesionPlanId) || sesionPlanId <= 0) {
      return sendJson(res, 400, { error: 'ID de sesión planificada no válido.' })
    }
    const grupoSugerido =
      typeof body.grupoSugerido === 'string' && body.grupoSugerido.trim()
        ? body.grupoSugerido.trim()
        : null
    const candidatos = await candidatosParaSesion(user.id, sesionPlanId, grupoSugerido)
    return sendJson(res, 200, { candidatos })
  }

  if (action === 'anadir_ejercicio') {
    const sesionPlanId = Number(body.sesionPlanId)
    const ejercicioId = Number(body.ejercicioId)
    if (!Number.isInteger(sesionPlanId) || sesionPlanId <= 0) {
      return sendJson(res, 400, { error: 'ID de sesión planificada no válido.' })
    }
    if (!Number.isInteger(ejercicioId) || ejercicioId <= 0) {
      return sendJson(res, 400, { error: 'ID de ejercicio no válido.' })
    }

    const [sesionRows, ejRows, bloquesRows] = await readBatch([
      {
        sql: 'SELECT id, tipo FROM sesiones_plan WHERE id = ? AND user_id = ? LIMIT 1',
        args: [sesionPlanId, user.id],
      },
      {
        sql: `SELECT id, nombre, grupo, patron, tipo_registro, unilateral, instrucciones
              FROM ejercicios
              WHERE id = ? AND activo = 1 AND (user_id IS NULL OR user_id = ?)
              LIMIT 1`,
        args: [ejercicioId, user.id],
      },
      {
        sql: `SELECT bloque_orden, bloque_nombre, bloque_tipo, MAX(orden) AS max_orden
              FROM sesion_ejercicios
              WHERE sesion_plan_id = ?
              GROUP BY bloque_orden, bloque_nombre, bloque_tipo
              ORDER BY bloque_orden ASC`,
        args: [sesionPlanId],
      },
    ])

    const sesion = sesionRows[0]
    const ej = ejRows[0]
    if (!sesion) {
      return sendJson(res, 404, { error: 'Sesión planificada no encontrada.' })
    }
    if (!ej) {
      return sendJson(res, 404, { error: 'Ejercicio no encontrado.' })
    }

    const reqBloqueOrden = Number(body.bloqueOrden)
    const bloqueExistente =
      Number.isInteger(reqBloqueOrden) && reqBloqueOrden > 0
        ? (bloquesRows || []).find((b) => Number(b.bloque_orden) === reqBloqueOrden)
        : (bloquesRows || [])[bloquesRows.length - 1] || null

    const bloqueOrden = bloqueExistente
      ? Number(bloqueExistente.bloque_orden)
      : Number.isInteger(reqBloqueOrden) && reqBloqueOrden > 0
        ? reqBloqueOrden
        : 1
    const bloqueNombre =
      bloqueExistente?.bloque_nombre ||
      (typeof body.bloqueNombre === 'string' && body.bloqueNombre.trim()
        ? body.bloqueNombre.trim()
        : 'Bloque Principal')
    const bloqueTipo =
      bloqueExistente?.bloque_tipo ||
      (typeof body.bloqueTipo === 'string' && body.bloqueTipo.trim()
        ? body.bloqueTipo.trim()
        : ej.grupo === 'carrera'
          ? 'carrera'
          : ej.grupo === 'movilidad'
            ? 'movilidad'
            : 'fuerza')
    const nuevoOrden = (Number(bloqueExistente?.max_orden) || 0) + 1

    const presc = prescripcionPorDefecto(ej)
    const seriesObj =
      body.series_obj != null && Number(body.series_obj) > 0
        ? Math.min(25, Math.max(1, Math.round(Number(body.series_obj))))
        : presc.series_obj
    const repsObj =
      typeof body.reps_obj === 'string' && body.reps_obj.trim()
        ? body.reps_obj.trim()
        : presc.reps_obj
    const descansoS =
      body.descanso_s != null && Number.isFinite(Number(body.descanso_s)) && Number(body.descanso_s) >= 0
        ? Math.min(600, Math.round(Number(body.descanso_s)))
        : presc.descanso_s
    const nota =
      typeof body.nota === 'string' && body.nota.trim()
        ? body.nota.trim()
        : presc.nota

    const ins = await execute(
      `INSERT INTO sesion_ejercicios (
         sesion_plan_id, bloque_orden, bloque_nombre, bloque_tipo,
         orden, ejercicio_id, rol, superserie, series_obj, reps_obj,
         rpe_obj, descanso_s, nota, sustituye_a
       ) VALUES (?, ?, ?, ?, ?, ?, 'variable', NULL, ?, ?, 8.0, ?, ?, NULL)
       RETURNING id`,
      [
        sesionPlanId,
        bloqueOrden,
        bloqueNombre,
        bloqueTipo,
        nuevoOrden,
        ejercicioId,
        seriesObj,
        repsObj,
        descansoS,
        nota,
      ],
    )

    return sendJson(res, 200, {
      ok: true,
      sesionEjercicioId: ins.rows[0]?.id ?? ins.lastInsertRowid,
    })
  }

  if (action === 'quitar_ejercicio') {
    const sesionEjercicioId = Number(body.sesionEjercicioId)
    if (!Number.isInteger(sesionEjercicioId) || sesionEjercicioId <= 0) {
      return sendJson(res, 400, { error: 'ID de ejercicio de sesión no válido.' })
    }

    const actual = await queryOne(
      `SELECT se.id, se.sesion_plan_id
       FROM sesion_ejercicios se
       JOIN sesiones_plan sp ON sp.id = se.sesion_plan_id
       WHERE se.id = ? AND sp.user_id = ?
       LIMIT 1`,
      [sesionEjercicioId, user.id],
    )
    if (!actual) {
      return sendJson(res, 404, { error: 'Ejercicio de sesión no encontrado.' })
    }

    const conteoRow = await queryOne(
      'SELECT COUNT(*) AS total FROM sesion_ejercicios WHERE sesion_plan_id = ?',
      [actual.sesion_plan_id],
    )
    if (Number(conteoRow?.total || 0) <= 1) {
      return sendJson(res, 400, {
        error: 'La sesión debe mantener al menos un ejercicio. Si prefieres otro, usa el botón Cambiar.',
      })
    }

    await batch([
      {
        sql: 'UPDATE series_registradas SET sesion_ejercicio_id = NULL WHERE sesion_ejercicio_id = ?',
        args: [sesionEjercicioId],
      },
      {
        sql: 'DELETE FROM sesion_ejercicios WHERE id = ?',
        args: [sesionEjercicioId],
      },
    ])

    return sendJson(res, 200, { ok: true })
  }

  if (action === 'editar_ejercicio_sesion') {
    const sesionEjercicioId = Number(body.sesionEjercicioId)
    if (!Number.isInteger(sesionEjercicioId) || sesionEjercicioId <= 0) {
      return sendJson(res, 400, { error: 'ID de ejercicio de sesión no válido.' })
    }

    const actual = await queryOne(
      `SELECT se.id, se.series_obj, se.reps_obj, se.descanso_s, se.nota
       FROM sesion_ejercicios se
       JOIN sesiones_plan sp ON sp.id = se.sesion_plan_id
       WHERE se.id = ? AND sp.user_id = ?
       LIMIT 1`,
      [sesionEjercicioId, user.id],
    )
    if (!actual) {
      return sendJson(res, 404, { error: 'Ejercicio de sesión no encontrado.' })
    }

    const seriesObj =
      body.series_obj != null && Number(body.series_obj) > 0
        ? Math.min(25, Math.max(1, Math.round(Number(body.series_obj))))
        : actual.series_obj
    const repsObj =
      typeof body.reps_obj === 'string' && body.reps_obj.trim()
        ? body.reps_obj.trim()
        : actual.reps_obj
    const descansoS =
      body.descanso_s != null && Number.isFinite(Number(body.descanso_s)) && Number(body.descanso_s) >= 0
        ? Math.min(600, Math.round(Number(body.descanso_s)))
        : actual.descanso_s
    const nota =
      body.nota !== undefined
        ? (typeof body.nota === 'string' && body.nota.trim() ? body.nota.trim() : null)
        : actual.nota

    await execute(
      'UPDATE sesion_ejercicios SET series_obj = ?, reps_obj = ?, descanso_s = ?, nota = ? WHERE id = ?',
      [seriesObj, repsObj, descansoS, nota, sesionEjercicioId],
    )

    return sendJson(res, 200, { ok: true })
  }

  if (action === 'detalle_entreno') {
    const entrenoId = Number(body.entrenoId)
    if (!Number.isInteger(entrenoId) || entrenoId <= 0) {
      return sendJson(res, 400, { error: 'ID de entrenamiento no válido.' })
    }
    const [entRows, serRows] = await readBatch([
      {
        sql: `SELECT id, sesion_plan_id, inicio, fin,
                     molestia_rodilla_durante AS molestia_durante,
                     molestia_rodilla_despues AS molestia_despues,
                     hinchazon_dia_siguiente AS hinchazon, nota
              FROM entrenos WHERE id = ? AND user_id = ? LIMIT 1`,
        args: [entrenoId, user.id],
      },
      {
        sql: `SELECT sr.id, sr.ejercicio_id, sr.sesion_ejercicio_id, sr.ronda, sr.lado,
                     sr.reps, sr.peso_kg, sr.segundos, sr.rpe, sr.completada,
                     e.nombre AS ejercicio_nombre, e.tipo_registro, e.grupo
              FROM series_registradas sr
              JOIN entrenos en ON en.id = sr.entreno_id
              JOIN ejercicios e ON e.id = sr.ejercicio_id
              WHERE sr.entreno_id = ? AND en.user_id = ?
              ORDER BY sr.id ASC`,
        args: [entrenoId, user.id],
      },
    ])
    if (!entRows[0]) {
      return sendJson(res, 404, { error: 'Entrenamiento no encontrado.' })
    }
    return sendJson(res, 200, { entreno: entRows[0], series: serRows })
  }

  if (action === 'editar_entreno') {
    const entrenoId = Number(body.entrenoId)
    if (!Number.isInteger(entrenoId) || entrenoId <= 0) {
      return sendJson(res, 400, { error: 'ID de entrenamiento no válido.' })
    }
    const entreno = await queryOne(
      `SELECT en.id, sp.tipo AS sesion_tipo
       FROM entrenos en
       LEFT JOIN sesiones_plan sp ON sp.id = en.sesion_plan_id
       WHERE en.id = ? AND en.user_id = ? LIMIT 1`,
      [entrenoId, user.id],
    )
    if (!entreno) {
      return sendJson(res, 404, { error: 'Entrenamiento no encontrado.' })
    }

    const stmts = []
    const esSup = entreno.sesion_tipo === 'superior'
    const sets = []
    const args = []
    if (body.nota !== undefined) {
      sets.push('nota = ?')
      args.push(typeof body.nota === 'string' && body.nota.trim() ? body.nota.trim().slice(0, 2000) : null)
    }
    if (!esSup && body.molestiaDurante !== undefined) {
      sets.push('molestia_rodilla_durante = ?')
      args.push(clampMolestia(body.molestiaDurante))
    }
    if (!esSup && body.molestiaDespues !== undefined) {
      sets.push('molestia_rodilla_despues = ?')
      args.push(clampMolestia(body.molestiaDespues))
    }
    if (sets.length > 0) {
      stmts.push({
        sql: `UPDATE entrenos SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
        args: [...args, entrenoId, user.id],
      })
    }

    const series = Array.isArray(body.series) ? body.series.slice(0, 400) : []
    for (const s of series) {
      const sid = Number(s?.id)
      if (!Number.isInteger(sid) || sid <= 0) continue
      stmts.push({
        sql: `UPDATE series_registradas
              SET reps = ?, peso_kg = ?, segundos = ?, rpe = ?, completada = ?
              WHERE id = ? AND entreno_id = ?`,
        args: [
          normalizeNonNegInt(s.reps),
          (() => {
            const p = parseDecimal(s.peso_kg)
            return p !== null && p >= 0 ? p : null
          })(),
          normalizeNonNegInt(s.segundos),
          normalizeRpe(s.rpe),
          s.completada === false || s.completada === 0 ? 0 : 1,
          sid,
          entrenoId,
        ],
      })
    }

    if (stmts.length > 0) await batch(stmts)

    // Recalcular el registro de carrera enlazado (distancia, tiempo, ritmos) si lo hay
    const carrera = await queryOne('SELECT id, nota FROM carreras WHERE entreno_id = ? LIMIT 1', [entrenoId])
    if (carrera) {
      const [runRows] = await readBatch([
        {
          sql: `SELECT sr.reps, sr.segundos
                FROM series_registradas sr
                JOIN ejercicios e ON e.id = sr.ejercicio_id
                WHERE sr.entreno_id = ? AND sr.completada = 1 AND e.tipo_registro = 'carrera'
                  AND sr.reps >= 200 AND sr.segundos > 0
                ORDER BY sr.id ASC`,
          args: [entrenoId],
        },
      ])
      if (runRows.length > 0) {
        const dist = runRows.reduce((a, r) => a + Number(r.reps), 0)
        const dur = runRows.reduce((a, r) => a + Number(r.segundos), 0)
        const detalle = runRows
          .map(
            (r, i) =>
              `#${i + 1} ${r.reps}m en ${formatDuracion(r.segundos)} (${formatRitmo(ritmoSegKm(r.reps, r.segundos))}/km)`,
          )
          .join(' · ')
        await execute('UPDATE carreras SET distancia_m = ?, duracion_s = ?, series_detalle = ? WHERE id = ?', [
          dist,
          dur,
          detalle,
          carrera.id,
        ])
      }
    }

    const rodilla = await evaluarRodillaUsuario(user.id)
    return sendJson(res, 200, { ok: true, evaluacionRodilla: rodilla.evaluacion, rodilla })
  }

  if (action === 'hinchazon_pendiente') {
    const entrenoId = Number(body.entrenoId)
    const hinchazon = normalizeHinchazon(body.hinchazon)

    if (!Number.isInteger(entrenoId) || entrenoId <= 0) {
      return sendJson(res, 400, { error: 'ID de entrenamiento no válido.' })
    }
    if (hinchazon !== 0 && hinchazon !== 1) {
      return sendJson(res, 400, { error: 'El valor de hinchazón debe ser 0 o 1.' })
    }

    const upd = await execute(
      'UPDATE entrenos SET hinchazon_dia_siguiente = ? WHERE id = ? AND user_id = ?',
      [hinchazon, entrenoId, user.id],
    )
    if (upd.rowsAffected === 0) {
      return sendJson(res, 404, { error: 'Entrenamiento no encontrado.' })
    }

    const rodilla = await evaluarRodillaUsuario(user.id)
    return sendJson(res, 200, { ok: true, evaluacionRodilla: rodilla.evaluacion, rodilla })
  }

  if (action === 'eliminar_entreno') {
    let entrenoId = Number(body.entrenoId)
    let sesionPlanId = Number(body.sesionPlanId)
    if (!Number.isInteger(entrenoId) || entrenoId <= 0) {
      entrenoId = null
    }
    if (!Number.isInteger(sesionPlanId) || sesionPlanId <= 0) {
      sesionPlanId = null
    }

    if (!entrenoId && !sesionPlanId) {
      return sendJson(res, 400, { error: 'Se requiere ID de entrenamiento o de sesión planificada.' })
    }

    let entreno = null
    if (entrenoId) {
      entreno = await queryOne(
        'SELECT id, sesion_plan_id FROM entrenos WHERE id = ? AND user_id = ? LIMIT 1',
        [entrenoId, user.id],
      )
    } else if (sesionPlanId) {
      entreno = await queryOne(
        'SELECT id, sesion_plan_id FROM entrenos WHERE sesion_plan_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1',
        [sesionPlanId, user.id],
      )
    }

    const stmts = []
    if (entreno) {
      stmts.push(
        {
          sql: 'DELETE FROM series_registradas WHERE entreno_id = ?',
          args: [entreno.id],
        },
        {
          sql: 'DELETE FROM carreras WHERE entreno_id = ?',
          args: [entreno.id],
        },
        {
          sql: 'DELETE FROM entrenos WHERE id = ? AND user_id = ?',
          args: [entreno.id, user.id],
        },
      )
    }

    const targetSesionPlanId = entreno?.sesion_plan_id || sesionPlanId
    if (targetSesionPlanId) {
      stmts.push({
        sql: "UPDATE sesiones_plan SET estado = 'pendiente' WHERE id = ? AND user_id = ?",
        args: [targetSesionPlanId, user.id],
      })
    }

    if (stmts.length > 0) {
      await batch(stmts)
    }

    const rodilla = await evaluarRodillaUsuario(user.id)
    return sendJson(res, 200, {
      ok: true,
      mensaje: 'Entrenamiento descartado/eliminado correctamente.',
      evaluacionRodilla: rodilla.evaluacion,
      rodilla,
    })
  }

  if (action === 'opciones_cambio_sesion') {
    await execute(
      `CREATE TABLE IF NOT EXISTS rutinas_favoritas (
         id          INTEGER PRIMARY KEY AUTOINCREMENT,
         user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         nombre      TEXT NOT NULL,
         tipo        TEXT NOT NULL DEFAULT 'superior',
         descripcion TEXT,
         items_json  TEXT NOT NULL DEFAULT '[]',
         creado_en   TEXT NOT NULL DEFAULT (datetime('now'))
       )`,
    )

    const [plantillasRows, rutinasRows, catalogoRows] = await readBatch([
      {
        sql: `SELECT id, nombre, tipo, descripcion
              FROM plantillas_sesion
              WHERE activo = 1 AND (user_id IS NULL OR user_id = ?)
              ORDER BY id ASC`,
        args: [user.id],
      },
      {
        sql: `SELECT id, nombre, tipo, descripcion, items_json, creado_en
              FROM rutinas_favoritas
              WHERE user_id = ?
              ORDER BY id DESC`,
        args: [user.id],
      },
      {
        sql: `SELECT id, nombre, grupo, patron, tipo_registro, unilateral, equipamiento, poster_url, video_url
              FROM ejercicios
              WHERE activo = 1 AND (user_id IS NULL OR user_id = ?)
              ORDER BY nombre ASC`,
        args: [user.id],
      },
    ])

    const ejMap = new Map((catalogoRows || []).map((e) => [Number(e.id), e]))
    const rutinasFavoritas = (rutinasRows || []).map((r) => {
      let rawItems = []
      try {
        rawItems = JSON.parse(r.items_json || '[]')
      } catch {
        rawItems = []
      }
      const items = (Array.isArray(rawItems) ? rawItems : [])
        .map((it) => {
          const ej = ejMap.get(Number(it.ejercicio_id))
          if (!ej) return null
          return {
            ...it,
            ejercicio_id: ej.id,
            ejercicio_nombre: ej.nombre,
            ejercicio_grupo: ej.grupo,
            ejercicio_tipo_registro: ej.tipo_registro,
          }
        })
        .filter(Boolean)

      return {
        id: r.id,
        nombre: r.nombre,
        tipo: r.tipo,
        descripcion: r.descripcion,
        creado_en: r.creado_en,
        items,
      }
    })

    const catalogoConPrescripcion = (catalogoRows || []).map((e) => ({
      ...e,
      prescripcion_sugerida: prescripcionPorDefecto(e),
    }))

    return sendJson(res, 200, {
      plantillas: plantillasRows || [],
      rutinasFavoritas,
      catalogo: catalogoConPrescripcion,
    })
  }

  if (action === 'guardar_rutina_favorita') {
    await execute(
      `CREATE TABLE IF NOT EXISTS rutinas_favoritas (
         id          INTEGER PRIMARY KEY AUTOINCREMENT,
         user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         nombre      TEXT NOT NULL,
         tipo        TEXT NOT NULL DEFAULT 'superior',
         descripcion TEXT,
         items_json  TEXT NOT NULL DEFAULT '[]',
         creado_en   TEXT NOT NULL DEFAULT (datetime('now'))
       )`,
    )

    const nombre = String(body.nombre || '').trim().slice(0, 120)
    if (nombre.length < 2) {
      return sendJson(res, 400, { error: 'Indica un nombre para guardar la rutina en favoritos.' })
    }

    let tipo = String(body.tipo || 'superior').trim()
    let descripcion =
      typeof body.descripcion === 'string' && body.descripcion.trim()
        ? body.descripcion.trim().slice(0, 300)
        : null
    let itemsParaGuardar = []

    const desdeSesionId = Number(body.desdeSesionPlanId)
    if (Number.isInteger(desdeSesionId) && desdeSesionId > 0) {
      const [sesRows, sesItemsRows] = await readBatch([
        {
          sql: 'SELECT id, tipo, descripcion FROM sesiones_plan WHERE id = ? AND user_id = ? LIMIT 1',
          args: [desdeSesionId, user.id],
        },
        {
          sql: `SELECT se.bloque_orden, se.bloque_nombre, se.bloque_tipo, se.orden,
                       se.ejercicio_id, se.series_obj, se.reps_obj, se.descanso_s, se.nota
                FROM sesion_ejercicios se
                JOIN sesiones_plan sp ON sp.id = se.sesion_plan_id
                WHERE se.sesion_plan_id = ? AND sp.user_id = ?
                ORDER BY se.bloque_orden ASC, se.orden ASC, se.id ASC`,
          args: [desdeSesionId, user.id],
        },
      ])

      const ses = sesRows[0]
      if (!ses) {
        return sendJson(res, 404, { error: 'La sesión indicada no existe.' })
      }
      tipo = ses.tipo || tipo
      if (!descripcion && ses.descripcion) {
        descripcion = ses.descripcion
      }
      itemsParaGuardar = (sesItemsRows || []).map((row) => ({
        ejercicio_id: Number(row.ejercicio_id),
        bloque_orden: Number(row.bloque_orden) || 1,
        bloque_nombre: row.bloque_nombre || 'Bloque Principal',
        bloque_tipo: row.bloque_tipo || 'fuerza',
        series_obj: Number(row.series_obj) || 3,
        reps_obj: String(row.reps_obj || '8-10'),
        descanso_s: Number(row.descanso_s ?? 90),
        nota: row.nota || null,
      }))
    } else if (Array.isArray(body.items)) {
      itemsParaGuardar = body.items
        .slice(0, 40)
        .map((it) => {
          const ejId = Number(it?.ejercicio_id)
          if (!Number.isInteger(ejId) || ejId <= 0) return null
          return {
            ejercicio_id: ejId,
            bloque_orden: Number(it.bloque_orden) > 0 ? Math.round(Number(it.bloque_orden)) : 1,
            bloque_nombre:
              typeof it.bloque_nombre === 'string' && it.bloque_nombre.trim()
                ? it.bloque_nombre.trim().slice(0, 80)
                : 'Bloque Principal',
            bloque_tipo:
              typeof it.bloque_tipo === 'string' && it.bloque_tipo.trim()
                ? it.bloque_tipo.trim()
                : 'fuerza',
            series_obj:
              Number(it.series_obj) > 0
                ? Math.min(25, Math.max(1, Math.round(Number(it.series_obj))))
                : 3,
            reps_obj:
              typeof it.reps_obj === 'string' && it.reps_obj.trim()
                ? it.reps_obj.trim().slice(0, 60)
                : '8-10',
            descanso_s:
              it.descanso_s != null && Number.isFinite(Number(it.descanso_s)) && Number(it.descanso_s) >= 0
                ? Math.min(600, Math.round(Number(it.descanso_s)))
                : 90,
            nota:
              typeof it.nota === 'string' && it.nota.trim()
                ? it.nota.trim().slice(0, 300)
                : null,
          }
        })
        .filter(Boolean)
    }

    if (itemsParaGuardar.length === 0) {
      return sendJson(res, 400, { error: 'La rutina debe tener al menos un ejercicio.' })
    }

    const ins = await execute(
      `INSERT INTO rutinas_favoritas (user_id, nombre, tipo, descripcion, items_json)
       VALUES (?, ?, ?, ?, ?)
       RETURNING id, nombre, tipo, descripcion, creado_en`,
      [user.id, nombre, tipo, descripcion, JSON.stringify(itemsParaGuardar)],
    )

    return sendJson(res, 201, {
      ok: true,
      rutina: {
        ...(ins.rows[0] || { id: ins.lastInsertRowid, nombre, tipo, descripcion }),
        items: itemsParaGuardar,
      },
    })
  }

  if (action === 'eliminar_rutina_favorita') {
    const rutinaId = Number(body.rutinaId)
    if (!Number.isInteger(rutinaId) || rutinaId <= 0) {
      return sendJson(res, 400, { error: 'ID de rutina favorita no válido.' })
    }
    await execute('DELETE FROM rutinas_favoritas WHERE id = ? AND user_id = ?', [
      rutinaId,
      user.id,
    ])
    return sendJson(res, 200, { ok: true })
  }

  if (action === 'cambiar_sesion_dia') {
    const sesionPlanId = Number(body.sesionPlanId)
    if (!Number.isInteger(sesionPlanId) || sesionPlanId <= 0) {
      return sendJson(res, 400, { error: 'ID de sesión planificada no válido.' })
    }

    const modo = String(body.modo || '').trim()

    if (modo === 'plantilla') {
      const plantillaId = Number(body.plantillaId)
      if (!Number.isInteger(plantillaId) || plantillaId <= 0) {
        return sendJson(res, 400, { error: 'Selecciona una plantilla válida.' })
      }
      await reemplazarSesionPorPlantilla(user.id, sesionPlanId, plantillaId)
      return sendJson(res, 200, { ok: true, sesionPlanId })
    }

    if (modo === 'favorita') {
      const rutinaId = Number(body.rutinaFavoritaId)
      if (!Number.isInteger(rutinaId) || rutinaId <= 0) {
        return sendJson(res, 400, { error: 'Selecciona una rutina favorita válida.' })
      }
      const rutina = await queryOne(
        'SELECT id, nombre, tipo, descripcion, items_json FROM rutinas_favoritas WHERE id = ? AND user_id = ? LIMIT 1',
        [rutinaId, user.id],
      )
      if (!rutina) {
        return sendJson(res, 404, { error: 'Rutina favorita no encontrada.' })
      }
      let items = []
      try {
        items = JSON.parse(rutina.items_json || '[]')
      } catch {
        items = []
      }
      await reemplazarSesionPorItems(user.id, sesionPlanId, {
        titulo: rutina.nombre,
        tipo: rutina.tipo,
        descripcion: rutina.descripcion || 'Rutina favorita personalizada',
        items,
      })
      return sendJson(res, 200, { ok: true, sesionPlanId })
    }

    if (modo === 'manual') {
      const titulo = String(body.titulo || 'Entrenamiento Personalizado').trim().slice(0, 120)
      const tipo = String(body.tipo || 'superior').trim()
      const descripcion =
        typeof body.descripcion === 'string' && body.descripcion.trim()
          ? body.descripcion.trim().slice(0, 300)
          : 'Entrenamiento creado a medida'
      const rawItems = Array.isArray(body.items) ? body.items : []

      await reemplazarSesionPorItems(user.id, sesionPlanId, {
        titulo,
        tipo,
        descripcion,
        items: rawItems,
      })

      if (body.guardarEnFavoritos) {
        await execute(
          `CREATE TABLE IF NOT EXISTS rutinas_favoritas (
             id          INTEGER PRIMARY KEY AUTOINCREMENT,
             user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
             nombre      TEXT NOT NULL,
             tipo        TEXT NOT NULL DEFAULT 'superior',
             descripcion TEXT,
             items_json  TEXT NOT NULL DEFAULT '[]',
             creado_en   TEXT NOT NULL DEFAULT (datetime('now'))
           )`,
        )
        const itemsLimpios = rawItems
          .slice(0, 40)
          .map((it) => ({
            ejercicio_id: Number(it.ejercicio_id),
            bloque_orden: Number(it.bloque_orden) || 1,
            bloque_nombre: it.bloque_nombre || 'Bloque Principal',
            bloque_tipo: it.bloque_tipo || 'fuerza',
            series_obj: Number(it.series_obj) || 3,
            reps_obj: String(it.reps_obj || '8-10'),
            descanso_s: Number(it.descanso_s ?? 90),
            nota: it.nota || null,
          }))
          .filter((it) => Number.isInteger(it.ejercicio_id) && it.ejercicio_id > 0)

        if (itemsLimpios.length > 0) {
          await execute(
            `INSERT INTO rutinas_favoritas (user_id, nombre, tipo, descripcion, items_json)
             VALUES (?, ?, ?, ?, ?)`,
            [user.id, titulo, tipo, descripcion, JSON.stringify(itemsLimpios)],
          )
        }
      }

      return sendJson(res, 200, { ok: true, sesionPlanId })
    }

    return sendJson(res, 400, { error: 'Modo de cambio de sesión no válido.' })
  }

  return sendJson(res, 400, { error: `Acción no reconocida en /api/sesion: ${action}` })
})
