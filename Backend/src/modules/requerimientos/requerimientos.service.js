import mongoose from 'mongoose'
import Requerimiento from '../../models/Requerimiento.js'
import Articulo from '../../models/Articulo.js'
import Usuario from '../../models/Usuario.js'
import Rol from '../../models/Rol.js'
import { ErrorNoEncontrado, ErrorValidacion, ErrorConflicto } from '../../utils/errores.js'
import { reautenticar } from '../../utils/reautenticacion.js'
import { registrarAuditoria } from '../../utils/auditoria.js'
import { rangoDeDias } from '../../utils/fechas.js'
import { vincularRequerimiento } from '../danos/danos.service.js'
import { usuariosConPermiso } from '../mantenimiento/comun.js'
import { notificarUsuarios as _notificarUsuarios } from '../../utils/sendPush.js'
import { obtenerRequerimiento, puedeVer, auditar } from './comun.js'
import { buscar, coincidenciaExacta, normalizar } from './articulos.busqueda.js'
import { agregarAlias } from './articulos.service.js'

// pendiente = "pendiente por despachar" (recién llega de Financiero),
// aprobada = "despachado", no_aprobada = "no se puede despachar" (exige
// observacion, ver marcarEstadoBodega). Nombres internos sin tocar para no
// migrar datos existentes — el frontend traduce las etiquetas (ver
// RequerimientoDetallePage.jsx/BandejaBodegaPage.jsx).
const ESTADOS_BODEGA = ['pendiente', 'aprobada', 'no_aprobada']

// Cuando Bodega marca "no se puede despachar", además del solicitante se
// avisa a quien puede actuar sobre el bloqueo: Financiero (que aprobó la
// compra) y Admin/Super Admin (supervisión de toda la operación).
async function usuariosAdminYFinanciero() {
  const [rolesAdmin, financieros] = await Promise.all([
    Rol.find({ $or: [{ esSuperAdmin: true }, { slug: 'administrador' }] }).select('_id'),
    usuariosConPermiso('requerimientos:aprobar_financiero'),
  ])
  // Sin `esPrueba: false` (ver comun.js#usuariosConPermiso): destinatario de
  // alerta operativa, no una estadística.
  const admins = await Usuario.find({ rol: { $in: rolesAdmin.map((r) => r._id) }, estado: 'activo' }).select('_id')
  return [...admins.map((u) => u._id), ...financieros]
}

// Categoría fija para todo este módulo (ver notificaciones.catalogo.js).
// Requerimientos es el primer flujo conectado end-to-end al motor nuevo de
// notificaciones (antes no avisaba a nadie en ningún paso) — sirve como caso
// real para las pruebas de integración del sistema.
//
// `actorId` = quien ejecuta la acción: nunca se le avisa de lo que él mismo
// acaba de hacer (p. ej. un usuario de Bodega que despacha un requerimiento
// que él mismo había solicitado recibía "Requerimiento despachado").
const notificarUsuarios = (userIds, payload, actorId) => {
  const destinatarios = (userIds || []).filter((id) => String(id) !== String(actorId))
  return _notificarUsuarios(destinatarios, payload, 'requerimientos')
}

// Datos que acompañan cada aviso por correo (ver notificar#detalles): lo
// justo para reconocer de qué requerimiento se trata sin abrir la plataforma.
function resumenProductos(items = []) {
  const [primero, ...resto] = items
  if (!primero) return ''
  const texto = `${primero.descripcionProducto} (${primero.cantidad})`
  if (!resto.length) return texto
  return `${texto} y ${resto.length} ${resto.length === 1 ? 'producto' : 'productos'} más`
}

function detallesDeRequerimiento(doc, extra = []) {
  return [
    { etiqueta: 'Tipo', valor: doc.tipo === 'compra' ? 'Compra' : 'Servicio' },
    doc.tipo === 'compra'
      ? { etiqueta: 'Productos', valor: resumenProductos(doc.itemsCompra) }
      : { etiqueta: 'Servicio', valor: doc.detalleServicio?.descripcionTipoServicio },
    { etiqueta: 'Área o proceso', valor: doc.areaOProceso },
    ...extra,
  ]
}

// Exportadas para que copiloto.herramientas.js valide el borrador que arma
// la IA con EXACTAMENTE las mismas reglas que exige crearRequerimiento — así
// lo que el usuario ve en el resumen del chat es garantizado aceptado al
// confirmar, sin una segunda copia de estas reglas que pueda desincronizarse.
export function validarItemsCompra(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ErrorValidacion('Debes agregar al menos un producto')
  }
  for (const item of items) {
    if (!item?.descripcionProducto?.trim()) {
      throw new ErrorValidacion('La descripción del producto es obligatoria en cada ítem')
    }
    if (!item.cantidad || Number(item.cantidad) < 1) {
      throw new ErrorValidacion('La cantidad debe ser mayor a 0 en cada ítem')
    }
  }
}

export function normalizarItemsCompra(items, fechaPorDefecto = new Date()) {
  return items.map((item) => {
    const fecha = item.fechaSolicitud ? new Date(item.fechaSolicitud) : null
    return {
      fechaSolicitud: fecha && !Number.isNaN(fecha.getTime()) ? fecha : fechaPorDefecto,
      descripcionProducto: String(item.descripcionProducto).trim(),
      cantidad: Number(item.cantidad),
      destino: item.destino ? String(item.destino).trim() : '',
      // El cliente puede mandar el id o el artículo poblado; la validación contra
      // el catálogo (y el snapshot del nombre) la hace resolverArticulosItems.
      articulo: item.articulo?._id || item.articulo || null,
      presentacion: item.presentacion ? String(item.presentacion).trim() : '',
    }
  })
}

// Cruza cada ítem con el catálogo de Bodega. Un id enviado por el cliente se
// valida y se toma del catálogo (nombre y factor NUNCA se confían al cliente).
// Sin id solo se vincula solo cuando el texto coincide EXACTO con un nombre o
// alias; lo difuso queda "sin identificar" y se sugiere en el consolidado.
export async function resolverArticulosItems(items) {
  const campos = 'nombre nombreNormalizado aliasNormalizados presentaciones'
  const ids = items.map((i) => i.articulo).filter((id) => id && mongoose.isValidObjectId(id))
  const [catalogo, enviados] = await Promise.all([
    Articulo.find({ activo: true }).select(campos).lean(),
    // Por id aunque esté inactivo: un ítem ya vinculado no debe desvincularse
    // solo porque Bodega después dio de baja el artículo.
    ids.length ? Articulo.find({ _id: { $in: ids } }).select(campos).lean() : [],
  ])
  const porId = new Map(enviados.map((a) => [String(a._id), a]))

  return items.map((item) => {
    const valido = item.articulo && mongoose.isValidObjectId(item.articulo) ? porId.get(String(item.articulo)) : null
    const articulo = valido || coincidenciaExacta(item.descripcionProducto, catalogo)
    if (!articulo) return { ...item, articulo: null, articuloNombre: '', presentacion: '', factorPresentacion: 1 }
    const pres = (articulo.presentaciones || []).find((p) => normalizar(p.nombre) === normalizar(item.presentacion))
    return {
      ...item,
      articulo: articulo._id,
      articuloNombre: articulo.nombre,
      presentacion: pres?.nombre || '',
      factorPresentacion: pres?.factor || 1,
    }
  })
}

function validarDetalleServicio(detalle) {
  if (!detalle?.descripcionTipoServicio?.trim()) {
    throw new ErrorValidacion('La descripción del tipo de servicio es obligatoria')
  }
}

function normalizarDetalleServicio(detalle) {
  return {
    descripcionTipoServicio: String(detalle.descripcionTipoServicio).trim(),
    competencia: detalle.competencia ? String(detalle.competencia).trim() : '',
    laboresADesarrollar: detalle.laboresADesarrollar ? String(detalle.laboresADesarrollar).trim() : '',
    requisitosSST: detalle.requisitosSST ? String(detalle.requisitosSST).trim() : '',
  }
}

export async function crearRequerimiento(datos, usuarioActor) {
  const { tipo, cargo, areaOProceso, itemsCompra, detalleServicio, origenDano, dirigidoAlmacen } = datos || {}
  if (!['compra', 'servicio'].includes(tipo)) {
    throw new ErrorValidacion('tipo debe ser "compra" o "servicio"')
  }

  let cargoSolicitante = typeof cargo === 'string' ? cargo.trim() : ''
  if (!cargoSolicitante) {
    const usuario = await Usuario.findById(usuarioActor.id_usuario).select('cargo')
    cargoSolicitante = usuario?.cargo || ''
  }
  if (!cargoSolicitante) {
    throw new ErrorValidacion('El cargo del solicitante es obligatorio')
  }

  const ahora = new Date()
  const datosCreacion = {
    tipo,
    solicitante: usuarioActor.id_usuario,
    cargoSolicitante,
    areaOProceso: areaOProceso ? String(areaOProceso).trim() : '',
    dirigidoAlmacen: dirigidoAlmacen === true,
    estado: 'pendiente_financiero',
    fechaSolicitud: ahora,
  }

  if (tipo === 'compra') {
    validarItemsCompra(itemsCompra)
    datosCreacion.itemsCompra = await resolverArticulosItems(
      normalizarItemsCompra(
        itemsCompra.map((item) => ({ ...item, fechaSolicitud: ahora })),
        ahora
      )
    )
    datosCreacion.versionOriginal = { areaOProceso: datosCreacion.areaOProceso, itemsCompra: datosCreacion.itemsCompra }
  } else {
    validarDetalleServicio(detalleServicio)
    datosCreacion.detalleServicio = normalizarDetalleServicio(detalleServicio)
    datosCreacion.versionOriginal = { areaOProceso: datosCreacion.areaOProceso, detalleServicio: datosCreacion.detalleServicio }
  }

  if (origenDano) datosCreacion.origenDano = origenDano

  const doc = await Requerimiento.create(datosCreacion)
  await auditar(usuarioActor, 'crear', doc, `Creó un requerimiento de ${tipo}`)

  // Cierra el vínculo del otro lado (ReporteDano.requerimientos + su
  // historial). Mejor esfuerzo: si el daño ya no existe, el requerimiento es
  // válido igual — perder la referencia cruzada no justifica rechazarlo.
  if (origenDano) {
    try {
      await vincularRequerimiento(origenDano, doc, usuarioActor)
    } catch (err) {
      console.error('No se pudo vincular el requerimiento al reporte de daño:', String(origenDano), err.message)
    }
  }

  const financieros = await usuariosConPermiso('requerimientos:aprobar_financiero')
  notificarUsuarios(financieros, {
    title: 'Nuevo requerimiento pendiente',
    body: `${usuarioActor.nombre_usuario} solicitó un requerimiento de ${tipo}`,
    url: `/requerimientos/${doc._id}`,
    detalles: detallesDeRequerimiento(doc, [
      { etiqueta: 'Solicitante', valor: usuarioActor.nombre_usuario },
      { etiqueta: 'Cargo', valor: doc.cargoSolicitante },
    ]),
  }, usuarioActor.id_usuario).catch((err) => console.error('Error notificando nuevo requerimiento:', err.message))

  return obtenerRequerimiento(doc._id)
}

function snapshotEditable(doc) {
  return {
    areaOProceso: doc.areaOProceso,
    itemsCompra: doc.tipo === 'compra' ? doc.itemsCompra : undefined,
    detalleServicio: doc.tipo === 'servicio' ? doc.detalleServicio : undefined,
    analisisTecnico: doc.financiero?.analisisTecnico,
  }
}

// Compartido entre editarComoFinanciero (edición sola) y aprobarComoFinanciero
// (edición final justo al aprobar) — ambas guardan el mismo tipo de snapshot
// en financiero.historialEdiciones. Devuelve `true` si de verdad hubo algún
// cambio en el body (para que editar sin cambios sea un 400, no un no-op).
async function aplicarEdicionFinanciero(doc, cambios, usuarioActor) {
  const huboCambios =
    cambios.areaOProceso !== undefined ||
    cambios.itemsCompra !== undefined ||
    cambios.detalleServicio !== undefined ||
    cambios.analisisTecnico !== undefined
  if (!huboCambios) return false

  const snapshotAntes = snapshotEditable(doc)

  if (cambios.areaOProceso !== undefined) doc.areaOProceso = String(cambios.areaOProceso).trim()
  if (doc.tipo === 'compra' && cambios.itemsCompra !== undefined) {
    validarItemsCompra(cambios.itemsCompra)
    doc.itemsCompra = await resolverArticulosItems(
      normalizarItemsCompra(cambios.itemsCompra, doc.fechaSolicitud || new Date())
    )
  }
  if (doc.tipo === 'servicio' && cambios.detalleServicio !== undefined) {
    validarDetalleServicio(cambios.detalleServicio)
    doc.detalleServicio = normalizarDetalleServicio(cambios.detalleServicio)
  }
  if (cambios.analisisTecnico !== undefined) {
    doc.financiero.analisisTecnico = String(cambios.analisisTecnico).trim()
  }

  doc.financiero.historialEdiciones.push({
    editadoPor: usuarioActor.id_usuario,
    nombreEditor: usuarioActor.nombre_usuario,
    snapshotAntes,
    comentario: cambios.comentario ? String(cambios.comentario).trim() : '',
  })
  return true
}

async function obtenerParaMutar(id) {
  const doc = await Requerimiento.findById(id)
  if (!doc) throw new ErrorNoEncontrado('Requerimiento no encontrado')
  return doc
}

export async function editarComoFinanciero(id, cambios, usuarioActor) {
  const doc = await obtenerParaMutar(id)
  if (doc.estado !== 'pendiente_financiero') {
    throw new ErrorConflicto(`No se puede editar un requerimiento en estado "${doc.estado}"`)
  }
  const huboCambios = await aplicarEdicionFinanciero(doc, cambios || {}, usuarioActor)
  if (!huboCambios) throw new ErrorValidacion('No se recibió ningún cambio para guardar')

  await doc.save()
  await auditar(usuarioActor, 'editar_financiero', doc, 'Financiero editó el requerimiento')
  return obtenerRequerimiento(doc._id)
}

export async function aprobarComoFinanciero(id, body, usuarioActor) {
  const doc = await obtenerParaMutar(id)
  if (doc.estado !== 'pendiente_financiero') {
    throw new ErrorConflicto(`No se puede aprobar un requerimiento en estado "${doc.estado}"`)
  }

  // La reautenticación (la "firma") va PRIMERO, antes de tocar el documento:
  // si falla, no debe quedar ningún efecto secundario a medias.
  await reautenticar(usuarioActor.id_usuario, body?.password)

  const aprobador = await Usuario.findById(usuarioActor.id_usuario).select('nombre cargo firma')

  // Ambos tipos (compra y servicio) exigen firma registrada: el PDF de compra
  // la dibuja con dibujarVoboCompra y el PDF de servicio la muestra encima del
  // bloque nombre/cargo (campo 6 del FO-GBS-36).
  if (!aprobador?.firma?.url) {
    throw new ErrorValidacion(
      'No tienes una firma registrada. Regístrala en Requerimientos → Mi firma antes de aprobar.'
    )
  }

  await aplicarEdicionFinanciero(doc, body || {}, usuarioActor)

  doc.financiero.aprobadoPor = usuarioActor.id_usuario
  doc.financiero.nombreAprobador = aprobador?.nombre || usuarioActor.nombre_usuario
  doc.financiero.cargoAprobador = aprobador?.cargo || ''
  // Snapshot de la rúbrica: si el aprobador cambia su firma después, este
  // documento conserva la que realmente firmó al aprobar.
  doc.financiero.firma = {
    url: aprobador.firma.url,
    urlOriginal: aprobador.firma.urlOriginal,
    publicId: aprobador.firma.publicId,
  }
  doc.financiero.fechaDecision = new Date()
  doc.financiero.motivoRechazo = undefined
  // Opcional: "de ser necesario". No confundir con analisisTecnico (campo
  // formal del formato, editable desde antes de aprobar) — esto es una
  // aclaración puntual que el aprobador puede dejar justo al firmar.
  if (body?.observacion !== undefined) doc.financiero.observacion = String(body.observacion).trim()
  // Solo lo dirigido a almacén pasa a Bodega; el resto queda aprobado y se ve
  // únicamente en supervisión (Todos), sin saturar la bandeja de Bodega.
  const vaABodega = doc.dirigidoAlmacen === true
  doc.estado = vaABodega ? 'pendiente_bodega' : 'aprobado'
  if (vaABodega) doc.bodega.estado = 'pendiente'

  await doc.save()
  await auditar(usuarioActor, 'aprobar_financiero', doc, `Financiero aprobó el requerimiento (firma con reautenticación); ${vaABodega ? 'dirigido a Bodega' : 'queda en supervisión'}`, {
    observacion: doc.financiero.observacion || undefined,
  })

  if (!vaABodega) return obtenerRequerimiento(doc._id)

  const bodega = await usuariosConPermiso('requerimientos:gestionar_bodega')
  notificarUsuarios(bodega, {
    title: 'Requerimiento aprobado por Financiero',
    // Si el aprobador dejó una nota, Bodega la ve de una vez en la
    // notificación (es la principal destinataria de esa aclaración).
    body: doc.financiero.observacion || `Pendiente de gestionar en Bodega (${doc.tipo})`,
    url: `/requerimientos/${doc._id}`,
    detalles: detallesDeRequerimiento(doc, [{ etiqueta: 'Aprobado por', valor: doc.financiero.nombreAprobador }]),
  }, usuarioActor.id_usuario).catch((err) => console.error('Error notificando aprobación financiera:', err.message))

  return obtenerRequerimiento(doc._id)
}

export async function rechazarComoFinanciero(id, { motivoRechazo } = {}, usuarioActor) {
  const doc = await obtenerParaMutar(id)
  if (doc.estado !== 'pendiente_financiero') {
    throw new ErrorConflicto(`No se puede rechazar un requerimiento en estado "${doc.estado}"`)
  }
  if (!motivoRechazo?.trim()) {
    throw new ErrorValidacion('El motivo de rechazo es obligatorio')
  }

  const aprobador = await Usuario.findById(usuarioActor.id_usuario).select('nombre cargo')

  // Rechazo definitivo (decisión de negocio confirmada): no hay "devolver
  // para corregir", si el solicitante insiste debe crear un requerimiento
  // nuevo.
  doc.estado = 'rechazado'
  doc.financiero.motivoRechazo = motivoRechazo.trim()
  doc.financiero.aprobadoPor = usuarioActor.id_usuario
  doc.financiero.nombreAprobador = aprobador?.nombre || usuarioActor.nombre_usuario
  doc.financiero.cargoAprobador = aprobador?.cargo || ''
  doc.financiero.fechaDecision = new Date()

  await doc.save()
  await auditar(usuarioActor, 'rechazar_financiero', doc, 'Financiero rechazó el requerimiento', {
    motivoRechazo: doc.financiero.motivoRechazo,
  })

  notificarUsuarios([doc.solicitante], {
    title: 'Requerimiento rechazado',
    body: doc.financiero.motivoRechazo,
    url: `/requerimientos/${doc._id}`,
    detalles: detallesDeRequerimiento(doc, [{ etiqueta: 'Rechazado por', valor: doc.financiero.nombreAprobador }]),
  }, usuarioActor.id_usuario).catch((err) => console.error('Error notificando rechazo financiero:', err.message))

  return obtenerRequerimiento(doc._id)
}

export async function marcarEstadoBodega(id, { estado, observacion, password } = {}, usuarioActor) {
  const doc = await obtenerParaMutar(id)
  if (doc.estado !== 'pendiente_bodega') {
    throw new ErrorConflicto('Solo se puede gestionar en Bodega un requerimiento ya aprobado por Financiero')
  }
  if (doc.dirigidoAlmacen !== true) {
    throw new ErrorConflicto('Este requerimiento no está dirigido a almacén')
  }
  if (!ESTADOS_BODEGA.includes(estado)) {
    throw new ErrorValidacion(`estado debe ser uno de: ${ESTADOS_BODEGA.join(', ')}`)
  }
  // "No se puede despachar" sin motivo deja al solicitante (y a quien deba
  // resolver el bloqueo) sin ninguna pista de qué pasó.
  if (estado === 'no_aprobada' && !observacion?.trim()) {
    throw new ErrorValidacion('Debes indicar el motivo por el cual no se puede despachar')
  }

  // Reautenticación solo para la decisión afirmativa, mismo criterio que
  // aprobarComoFinanciero: "no aprobada" y "pendiente" no exigen
  // reautenticación. A diferencia de Financiero, esto NO es una firma
  // digital (Bodega no tiene rúbrica): solo confirma identidad antes de
  // registrar el despacho — ver dibujarBloquesFirma en requerimientoPdf.js.
  if (estado === 'aprobada') {
    await reautenticar(usuarioActor.id_usuario, password)
  }

  const revisor = await Usuario.findById(usuarioActor.id_usuario).select('nombre cargo')

  doc.bodega.estado = estado
  doc.bodega.revisadoPor = usuarioActor.id_usuario
  doc.bodega.nombreRevisor = revisor?.nombre || usuarioActor.nombre_usuario
  doc.bodega.cargoRevisor = revisor?.cargo || ''
  doc.bodega.fecha = new Date()
  if (observacion !== undefined) doc.bodega.observacion = String(observacion).trim()

  await doc.save()
  await auditar(usuarioActor, 'marcar_estado_bodega', doc, `Bodega marcó el requerimiento como "${estado}"`)

  // 'pendiente' es el estado de entrada (Bodega aún gestionando): no es una
  // decisión que le interese a nadie todavía.
  if (estado === 'aprobada') {
    notificarUsuarios([doc.solicitante], {
      title: 'Requerimiento despachado',
      body: doc.bodega.observacion || 'Tu requerimiento fue despachado por Bodega',
      url: `/requerimientos/${doc._id}`,
      detalles: detallesDeRequerimiento(doc, [{ etiqueta: 'Despachado por', valor: doc.bodega.nombreRevisor }]),
    }, usuarioActor.id_usuario).catch((err) => console.error('Error notificando despacho de bodega:', err.message))
  } else if (estado === 'no_aprobada') {
    // No se puede despachar: además del solicitante, se avisa a quien puede
    // actuar sobre el bloqueo (Financiero y Admin/Super Admin).
    const destinatarios = await usuariosAdminYFinanciero()
    notificarUsuarios([doc.solicitante, ...destinatarios], {
      title: 'Requerimiento no se pudo despachar',
      body: doc.bodega.observacion,
      url: `/requerimientos/${doc._id}`,
      detalles: detallesDeRequerimiento(doc, [{ etiqueta: 'Revisado por', valor: doc.bodega.nombreRevisor }]),
    }, usuarioActor.id_usuario).catch((err) => console.error('Error notificando bloqueo de despacho:', err.message))
  }

  return obtenerRequerimiento(doc._id)
}

// Paso posterior y distinto a marcarEstadoBodega: confirma que un producto
// llegó físicamente. Solo aplica a compra y solo una vez Bodega ya aprobó.
export async function marcarControlRecibidoItem(id, itemId, { recibido, observacion } = {}, usuarioActor) {
  const doc = await obtenerParaMutar(id)
  if (doc.tipo !== 'compra') {
    throw new ErrorValidacion('El control de recibido solo aplica a requerimientos de compra')
  }
  if (doc.dirigidoAlmacen !== true) {
    throw new ErrorConflicto('Este requerimiento no está dirigido a almacén')
  }
  if (doc.bodega.estado !== 'aprobada') {
    throw new ErrorConflicto('Solo se puede marcar el control de recibido cuando el requerimiento está aprobado en Bodega')
  }
  const item = doc.itemsCompra.id(itemId)
  if (!item) throw new ErrorNoEncontrado('Ítem no encontrado')

  const marcarRecibido = Boolean(recibido)
  item.controlRecibido = {
    recibido: marcarRecibido,
    fecha: marcarRecibido ? new Date() : null,
    marcadoPor: usuarioActor.id_usuario,
    observacion: observacion ? String(observacion).trim() : '',
  }

  await doc.save()
  await auditar(
    usuarioActor,
    'marcar_control_recibido',
    doc,
    `Bodega marcó el ítem "${item.descripcionProducto}" como ${marcarRecibido ? 'recibido' : 'pendiente'}`
  )
  return obtenerRequerimiento(doc._id)
}

// Vincula (o desvincula, con articuloId vacío) un ítem de texto libre con un
// artículo del catálogo. Lo usan Financiero, antes de aprobar, y Bodega, ya
// con el requerimiento en su bandeja. Guarda por defecto lo que escribió el
// solicitante como alias, y así el catálogo aprende cómo lo nombra la gente.
export async function vincularItemArticulo(id, itemId, { articuloId, guardarAlias = true } = {}, usuarioActor) {
  const doc = await obtenerParaMutar(id)
  if (doc.tipo !== 'compra') throw new ErrorValidacion('Solo los requerimientos de compra tienen productos')
  // Cada etapa la toca solo su dueño: Financiero antes de aprobar, Bodega ya
  // con el requerimiento en su bandeja y sin despachar.
  const permisos = usuarioActor.permisos
  const esAdmin = usuarioActor.esSuperAdmin === true
  const financieroEnSuEtapa =
    doc.estado === 'pendiente_financiero' && (esAdmin || permisos?.has('requerimientos:aprobar_financiero'))
  const bodegaEnSuEtapa =
    doc.estado === 'pendiente_bodega' &&
    doc.dirigidoAlmacen === true &&
    doc.bodega.estado !== 'aprobada' &&
    (esAdmin || permisos?.has('requerimientos:gestionar_bodega'))
  if (!financieroEnSuEtapa && !bodegaEnSuEtapa) {
    throw new ErrorConflicto('Este requerimiento ya no se puede modificar')
  }
  const item = doc.itemsCompra.id(itemId)
  if (!item) throw new ErrorNoEncontrado('Ítem no encontrado')

  if (!articuloId) {
    item.articulo = null
    item.articuloNombre = ''
    item.presentacion = ''
    item.factorPresentacion = 1
  } else {
    if (!mongoose.isValidObjectId(articuloId)) throw new ErrorValidacion('Artículo inválido')
    const articulo = await Articulo.findById(articuloId).select('nombre')
    if (!articulo) throw new ErrorNoEncontrado('Artículo no encontrado en el catálogo')
    // La presentación pedida era de otro artículo (o no existe): vuelve a unidad.
    // Si es el mismo artículo se conserva, para no achicar lo que se despacha.
    if (String(item.articulo) !== String(articulo._id)) {
      item.presentacion = ''
      item.factorPresentacion = 1
    }
    item.articulo = articulo._id
    item.articuloNombre = articulo.nombre
    if (guardarAlias) await agregarAlias(articulo._id, item.descripcionProducto)
  }

  await doc.save()
  await auditar(
    usuarioActor,
    'vincular_articulo',
    doc,
    articuloId ? `Vinculó "${item.descripcionProducto}" con el artículo "${item.articuloNombre}"` : `Desvinculó "${item.descripcionProducto}" del catálogo`
  )
  return obtenerRequerimiento(doc._id)
}

// Lo que Bodega tiene que despachar HOY: suma, por artículo del catálogo, todo
// lo pedido en los requerimientos aprobados que siguen pendientes por
// despachar. Los ítems de texto libre sin vincular se agrupan por texto
// normalizado y traen sugerencias, para que Bodega los resuelva en un clic.
//
// Con `supervision` el mismo cálculo corre sobre TODOS los requerimientos de
// compra (no solo los pendientes de Bodega), opcionalmente filtrados por
// estado: sirve para que Admin verifique cómo se está identificando cada
// producto, sin tocar nada (vincular sigue siendo de Financiero/Bodega).
export async function consolidadoDespacho({ supervision = false, estado, despachados = false } = {}) {
  const filtro = supervision
    ? { tipo: 'compra', ...(estado ? { estado } : {}) }
    : { tipo: 'compra', estado: 'pendiente_bodega', dirigidoAlmacen: true, 'bodega.estado': despachados ? 'aprobada' : 'pendiente' }
  const docs = await Requerimiento.find(filtro)
    .populate('solicitante', 'nombre')
    .sort({ createdAt: 1 })
    .lean()

  const catalogo = await Articulo.find({}).select('nombre nombreNormalizado grupo existencia alias aliasNormalizados activo').lean()
  const porId = new Map(catalogo.map((a) => [String(a._id), a]))
  const activos = catalogo.filter((a) => a.activo)

  const vinculados = new Map()
  const libres = new Map()
  for (const d of docs) {
    for (const it of d.itemsCompra || []) {
      const unidades = it.cantidad * (it.factorPresentacion || 1)
      const linea = {
        requerimientoId: d._id,
        itemId: it._id,
        solicitante: d.solicitante?.nombre || '',
        estado: d.estado,
        fecha: d.fechaSolicitud || d.createdAt,
        cantidad: it.cantidad,
        presentacion: it.presentacion || '',
        factor: it.factorPresentacion || 1,
        unidades,
        destino: it.destino || '',
        textoOriginal: it.descripcionProducto,
      }
      const articulo = it.articulo && porId.get(String(it.articulo))
      if (articulo) {
        const clave = String(articulo._id)
        const fila = vinculados.get(clave) || { articulo, total: 0, desglose: [] }
        fila.total += unidades
        fila.desglose.push(linea)
        vinculados.set(clave, fila)
      } else {
        const clave = normalizar(it.descripcionProducto) || it.descripcionProducto
        const fila = libres.get(clave) || { texto: it.descripcionProducto, total: 0, desglose: [] }
        fila.total += unidades
        fila.desglose.push(linea)
        libres.set(clave, fila)
      }
    }
  }

  const articulos = [...vinculados.values()]
    .map((f) => ({
      articulo: { _id: f.articulo._id, nombre: f.articulo.nombre, grupo: f.articulo.grupo, existencia: f.articulo.existencia },
      total: f.total,
      faltante: Math.max(0, f.total - (f.articulo.existencia || 0)),
      desglose: f.desglose,
    }))
    .sort((a, b) => (a.articulo.grupo || '').localeCompare(b.articulo.grupo || '') || a.articulo.nombre.localeCompare(b.articulo.nombre))

  const sinIdentificar = [...libres.values()].map((f) => ({
    ...f,
    sugerencias: buscar(f.texto, activos, { limite: 3 }).map((r) => ({
      _id: r.articulo._id,
      nombre: r.articulo.nombre,
      grupo: r.articulo.grupo,
      score: Math.round(r.score * 100) / 100,
    })),
  }))

  return {
    requerimientos: docs.length,
    articulos,
    sinIdentificar,
    sinStock: articulos.filter((a) => a.faltante > 0).length,
  }
}

export function listarMios(usuarioActor) {
  return Requerimiento.find({ solicitante: usuarioActor.id_usuario })
    .populate('financiero.aprobadoPor', 'nombre nombre_usuario')
    .populate('bodega.revisadoPor', 'nombre nombre_usuario')
    .sort({ createdAt: -1 })
}

export function listarBandejaFinanciero() {
  return Requerimiento.find({ estado: 'pendiente_financiero' })
    .populate('solicitante', 'nombre nombre_usuario dependencia')
    .sort({ createdAt: -1 })
}

// Los despachados (bodega.estado 'aprobada') salen de la bandeja y se ven
// solo con despachados=true.
export async function listarBandejaBodega({ despachados = false } = {}, usuarioActor) {
  const filtro = { estado: 'pendiente_bodega', dirigidoAlmacen: true }
  filtro['bodega.estado'] = despachados ? 'aprobada' : { $ne: 'aprobada' }
  const docs = await Requerimiento.find(filtro)
    .populate('solicitante', 'nombre nombre_usuario dependencia')
    .populate('financiero.aprobadoPor', 'nombre nombre_usuario')
    .sort({ createdAt: -1 })
  const yo = String(usuarioActor?.id_usuario)
  return docs.map((d) => {
    const { leidoPorBodega, ...resto } = d.toObject()
    return { ...resto, leido: (leidoPorBodega || []).some((u) => String(u) === yo) }
  })
}

export function listarTodos({ estado, tipo } = {}) {
  const filtro = {}
  if (estado) filtro.estado = estado
  if (tipo) filtro.tipo = tipo
  return Requerimiento.find(filtro)
    .populate('solicitante', 'nombre nombre_usuario dependencia')
    .populate('financiero.aprobadoPor', 'nombre nombre_usuario')
    .populate('bodega.revisadoPor', 'nombre nombre_usuario')
    .sort({ createdAt: -1 })
}

// ── Exportar / purgar por rango de fechas ──────────────────────────────────
// Ambas comparten el mismo filtro (fechaSolicitud entre desde y hasta, ambos
// límites inclusive): es el campo que la UI ya muestra como "Fecha" en cada
// bandeja, así que exportar/borrar "del 1 al 31" se corresponde con lo que
// el usuario ve en pantalla, no con createdAt (metadato técnico).
// Este módulo ya evitaba el setHours() que rompía a los demás, pero anclaba a
// medianoche UTC: correcto respecto a la zona del servidor, y aun así corrido
// 5 horas respecto al día que ve quien usa el sistema. rangoDeDias() ancla a
// la medianoche del Terminal, que es lo que significa "del 1 al 31" para quien
// escribe esas fechas en pantalla. Ver utils/fechas.js.
const rangoFechas = ({ desde, hasta } = {}) => rangoDeDias(desde, hasta)

// "CSV Formula Injection": si una celda empieza con =, +, -, @, tab o CR,
// Excel/Sheets la interpreta como fórmula al abrir el archivo — un
// descripcionProducto tipo "=cmd|'/c calc'!A1" (dato de usuario, no
// controlado) ejecutaría código en la máquina de quien abre el export. El
// apóstrofe inicial fuerza a leerlo como texto plano en ambos programas.
function csvEscapar(valor) {
  let texto = valor === null || valor === undefined ? '' : String(valor)
  if (/^[=+\-@\t\r]/.test(texto)) texto = `'${texto}`
  return /[",\n\r]/.test(texto) ? `"${texto.replace(/"/g, '""')}"` : texto
}

const ENCABEZADOS_CSV = [
  'ID', 'Fecha solicitud', 'Tipo', 'Solicitante', 'Cargo solicitante', 'Área/Proceso',
  'Estado', 'Estado Bodega', 'Aprobado/Rechazado por (Financiero)', 'Fecha decisión Financiero',
  'Motivo rechazo', 'Revisado por (Bodega)', 'Fecha Bodega', 'Observación Bodega',
  'Ítems (compra)', 'Detalle (servicio)', 'Dirigido a almacén',
]

function filaCsv(r) {
  const items = r.tipo === 'compra'
    ? (r.itemsCompra || []).map((it) => `${it.descripcionProducto} x${it.cantidad}${it.destino ? ` (${it.destino})` : ''}`).join(' | ')
    : ''
  const detalleServicio = r.tipo === 'servicio'
    ? [r.detalleServicio?.descripcionTipoServicio, r.detalleServicio?.competencia, r.detalleServicio?.laboresADesarrollar, r.detalleServicio?.requisitosSST]
        .filter(Boolean)
        .join(' | ')
    : ''
  const campos = [
    r._id,
    fmtFechaCsv(r.fechaSolicitud),
    r.tipo,
    r.solicitante?.nombre || '',
    r.cargoSolicitante || '',
    r.areaOProceso || '',
    r.estado,
    r.estado === 'pendiente_bodega' ? r.bodega?.estado || '' : '',
    r.financiero?.nombreAprobador || '',
    fmtFechaCsv(r.financiero?.fechaDecision),
    r.financiero?.motivoRechazo || '',
    r.bodega?.nombreRevisor || '',
    fmtFechaCsv(r.bodega?.fecha),
    r.bodega?.observacion || '',
    items,
    detalleServicio,
    r.dirigidoAlmacen === true ? 'Sí' : 'No',
  ]
  return campos.map(csvEscapar).join(',')
}

function fmtFechaCsv(valor) {
  if (!valor) return ''
  const d = new Date(valor)
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10)
}

// Mismo alcance que cada bandeja ya aplica en su listado (listarBandejaFinanciero/
// listarBandejaBodega/listarTodos) — exportar es una lectura más de lo que
// ese rol ya puede ver, NUNCA una vía para leer lo que su bandeja no
// muestra. Sin esto, un Financiero (sin ver_todos) podía exportar
// requerimientos ya rechazados o en Bodega de cualquier solicitante, no solo
// los que tiene pendientes de aprobar.
function filtroAlcanceExport(usuarioActor) {
  if (usuarioActor.esSuperAdmin || usuarioActor.permisos?.has('requerimientos:ver_todos')) {
    return {}
  }
  const or = []
  if (usuarioActor.permisos?.has('requerimientos:aprobar_financiero')) or.push({ estado: 'pendiente_financiero' })
  if (usuarioActor.permisos?.has('requerimientos:gestionar_bodega')) or.push({ estado: 'pendiente_bodega', dirigidoAlmacen: true })
  if (or.length === 0) throw new ErrorConflicto('No tienes acceso a exportar requerimientos')
  return or.length === 1 ? or[0] : { $or: or }
}

export async function exportarCsv({ desde, hasta } = {}, usuarioActor) {
  const filtro = { fechaSolicitud: rangoFechas({ desde, hasta }), ...filtroAlcanceExport(usuarioActor) }
  const lista = await Requerimiento.find(filtro)
    .populate('solicitante', 'nombre nombre_usuario')
    .populate('financiero.aprobadoPor', 'nombre')
    .populate('bodega.revisadoPor', 'nombre')
    .sort({ fechaSolicitud: 1 })
    .lean()

  // BOM al inicio: sin esto, Excel en Windows (el consumidor esperado de
  // este CSV) interpreta acentos/ñ como caracteres corruptos al abrir el
  // archivo por doble clic en vez de detectar UTF-8.
  const bom = '﻿'
  const filas = [ENCABEZADOS_CSV.join(','), ...lista.map(filaCsv)]
  return { csv: bom + filas.join('\r\n'), total: lista.length }
}

// SuperAdmin únicamente (ver requerimientos.routes.js: soloAdmin). Exige
// reautenticación por el mismo motivo que aprobar/despachar: es la única
// operación de todo el módulo que borra datos en vez de mutar estado, y no
// hay "deshacer".
export async function eliminarPorRangoFecha({ desde, hasta, password } = {}, usuarioActor) {
  await reautenticar(usuarioActor.id_usuario, password)
  const filtro = { fechaSolicitud: rangoFechas({ desde, hasta }) }

  const total = await Requerimiento.countDocuments(filtro)
  const resultado = await Requerimiento.deleteMany(filtro)

  await registrarAuditoria({
    usuario: usuarioActor,
    accion: 'eliminar_masivo',
    modulo: 'requerimientos',
    entidad: 'Requerimiento',
    descripcion: `Eliminó ${resultado.deletedCount} requerimiento(s) con fecha entre ${desde} y ${hasta}`,
    cambios: { desde, hasta, total },
  })

  return { eliminados: resultado.deletedCount }
}

// SuperAdmin únicamente (ver requerimientos.routes.js: soloAdmin). Mismo
// blindaje de reautenticación que eliminarPorRangoFecha, pero sobre un solo
// documento: borrado puntual desde el listado, no una purga por rango.
// No cascadea hacia ReporteDano.requerimientos (mismo comportamiento que la
// purga masiva de arriba — si un daño referenciaba este requerimiento,
// queda con un id que ya no resuelve en populate; consistente con el
// precedente ya establecido, no un vacío nuevo).
export async function eliminarUno(id, password, usuarioActor) {
  await reautenticar(usuarioActor.id_usuario, password)
  const doc = await obtenerRequerimiento(id)
  if (!doc) throw new ErrorNoEncontrado('Requerimiento no encontrado')

  await Requerimiento.deleteOne({ _id: id })

  await auditar(usuarioActor, 'eliminar', doc, `Eliminó el requerimiento de ${doc.tipo} de ${doc.solicitante?.nombre || doc.solicitante}`)

  return { eliminado: true }
}

export async function obtenerDetalle(id, usuarioActor) {
  const doc = await obtenerRequerimiento(id)
  if (!doc) throw new ErrorNoEncontrado('Requerimiento no encontrado')
  if (!puedeVer(doc, usuarioActor)) {
    throw new ErrorConflicto('No tienes acceso a este requerimiento')
  }
  // Abrir el detalle lo marca "leído" para este usuario de Bodega.
  if (usuarioActor.permisos?.has('requerimientos:gestionar_bodega') && doc.estado === 'pendiente_bodega') {
    await Requerimiento.updateOne({ _id: doc._id }, { $addToSet: { leidoPorBodega: usuarioActor.id_usuario } })
  }
  return doc
}
