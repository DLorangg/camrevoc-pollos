"use server";

import * as XLSX from "xlsx";
import { createCampamentoClient } from "@/lib/supabase/campamento";
import { verificarAdminGeneralSession } from "./admin-general-auth";
import { normalizarEtapa } from "@/config/campamento-coordinadores";
import { coincideFiltroRol } from "@/lib/campamento/filtros-inscriptos";
import {
  calcularEstadoPagoParticipante,
  calcularResumenContableSeparado,
  calcularTotalAprobadoParticipante,
  calcularTotalBecaParticipante,
  calcularTotalReembolsableParticipante,
  esInscriptoDadoDeBaja,
} from "@/lib/campamento/contabilidad";
import type {
  DevolucionCampamento,
  InscriptoCampamento,
  PagoCampamento,
  InscriptoAdminGeneral,
  MetricasAdminGeneral,
  OtroInscriptoComprobante,
  TelefonoInformado,
  DesgloseMetricasCampamento,
} from "@/types/campamento";

function formatFecha(isoStr: string): string {
  try {
    const d = new Date(isoStr);
    return new Intl.DateTimeFormat("es-AR", {
      dateStyle: "short",
      timeStyle: "short",
      timeZone: "America/Argentina/Buenos_Aires",
    }).format(d);
  } catch {
    return isoStr;
  }
}

function inicializarDesglose(): DesgloseMetricasCampamento {
  return {
    totalInscriptos: 0,
    totalBajas: 0,
    totalRecaudado: 0,
    totalCobradoHistorico: 0,
    totalDevuelto: 0,
    totalDevolucionesPendientes: 0,
    totalRecaudadoNeto: 0,
    devolucionesPendientesCount: 0,
    totalPresupuestado: 0,
    totalSaldoPendiente: 0,
    porcentajeCobranza: 0,
    conteoPagados: 0,
    conteoParciales: 0,
    conteoPendientes: 0,
  };
}

/**
 * Determina la tarifa base del inscripto.
 * Si en la base de datos la tarifa es nula o 0, aplica un fallback coherente
 * con el destino (Junín $550.000 / Regina $200.000) o con el número de etapa.
 */
function resolverTarifaInscripto(ins: InscriptoCampamento): number {
  const tarifaCargada = Number(ins.tarifa);
  if (tarifaCargada && tarifaCargada > 0) {
    return tarifaCargada;
  }
  if (ins.destino === "Regina") return 200_000;
  if (ins.destino === "Junín") return 550_000;
  const numEtapa = normalizarEtapa(ins.etapa);
  if (numEtapa === "4" || numEtapa === "5") return 200_000;
  return 550_000;
}

// ─── Consulta Principal de Solo Lectura ──────────────────────────────────────

export async function obtenerDatosAdminGeneral(): Promise<{
  ok: boolean;
  error?: string;
  inscriptos?: InscriptoAdminGeneral[];
  inscriptosBaja?: InscriptoAdminGeneral[];
  metricas?: MetricasAdminGeneral;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  try {
    const supabase = createCampamentoClient();

    // Consultar todos los inscriptos, pagos y devoluciones en paralelo
    const [inscriptosRes, pagosRes, devolucionesRes] = await Promise.all([
      supabase
        .from("inscriptos")
        .select("*")
        .order("apellido", { ascending: true })
        .order("nombre", { ascending: true }),
      supabase
        .from("pagos")
        .select("*")
        .order("created_at", { ascending: false })
        .order("id", { ascending: false }),
      supabase
        .from("devoluciones")
        .select("*")
        .order("created_at", { ascending: false }),
    ]);

    if (inscriptosRes.error) {
      console.error("[obtenerDatosAdminGeneral] Error inscriptos:", inscriptosRes.error);
      return {
        ok: false,
        error: "Error al consultar los inscriptos en la base de datos de campamentos.",
      };
    }

    if (pagosRes.error) {
      console.error("[obtenerDatosAdminGeneral] Error pagos:", pagosRes.error);
      return {
        ok: false,
        error: "Error al consultar los pagos en la base de datos de campamentos.",
      };
    }

    if (devolucionesRes.error) {
      console.warn("[obtenerDatosAdminGeneral] Advertencia devoluciones (puede faltar migración).");
    }

    const inscriptosRaw = (inscriptosRes.data || []) as InscriptoCampamento[];
    const pagosRaw = (pagosRes.data || []) as PagoCampamento[];
    const devolucionesRaw = (devolucionesRes.data || []) as DevolucionCampamento[];

    const devolucionPorInscripto = new Map<string, DevolucionCampamento>();
    for (const dev of devolucionesRaw) {
      if (!devolucionPorInscripto.has(dev.inscripto_id)) {
        devolucionPorInscripto.set(dev.inscripto_id, dev);
      }
    }

    // 1. Mapeo rápido de inscriptos por ID para lookup
    const inscriptosMap = new Map<string, InscriptoCampamento>();
    for (const ins of inscriptosRaw) {
      inscriptosMap.set(ins.id, ins);
    }

    // 2. Agrupar pagos por inscripto_id (conservando orden created_at desc)
    const pagosPorInscripto = new Map<string, PagoCampamento[]>();
    for (const p of pagosRaw) {
      const arr = pagosPorInscripto.get(p.inscripto_id) || [];
      arr.push(p);
      pagosPorInscripto.set(p.inscripto_id, arr);
    }

    // 3. Detectar comprobantes compartidos indexando por comprobante_url
    // Mapa: comprobante_url -> Map<inscriptoId, OtroInscriptoComprobante>
    const comprobantesIndex = new Map<string, Map<string, OtroInscriptoComprobante>>();

    for (const p of pagosRaw) {
      if (p.estado === "REVERTIDO") continue;
      const url = p.comprobante_url?.trim();
      if (!url) continue;

      const ins = inscriptosMap.get(p.inscripto_id);
      if (!ins) continue;

      let mapaUrl = comprobantesIndex.get(url);
      if (!mapaUrl) {
        mapaUrl = new Map<string, OtroInscriptoComprobante>();
        comprobantesIndex.set(url, mapaUrl);
      }

      const existente = mapaUrl.get(ins.id);
      const montoTotalIns = (existente ? existente.monto : 0) + (Number(p.monto) || 0);

      mapaUrl.set(ins.id, {
        inscriptoId: ins.id,
        nombre: ins.nombre,
        apellido: ins.apellido,
        dni: ins.dni,
        etapa: ins.etapa,
        destino: ins.destino,
        monto: montoTotalIns,
      });
    }

    // URLs que tienen más de 1 inscripto asociado
    const urlsCompartidas = new Set<string>();
    for (const [url, participantes] of comprobantesIndex.entries()) {
      if (participantes.size > 1) {
        urlsCompartidas.add(url);
      }
    }

    // 4. Transformar cada inscripto con sus datos contables, teléfonos, devolución y vínculos
    const todosProcesados: InscriptoAdminGeneral[] = inscriptosRaw.map((ins) => {
      const pagos = pagosPorInscripto.get(ins.id) || [];

      // Pagos aprobados (impactan en recaudación y saldo)
      const totalPagado = calcularTotalAprobadoParticipante(pagos);
      const montoBecaAprobado = calcularTotalBecaParticipante(pagos);
      const montoReembolsable = calcularTotalReembolsableParticipante(pagos);

      // Pagos pendientes de revisión
      const montoPendienteRevision = pagos
        .filter((p) => p.estado === "PENDIENTE")
        .reduce((sum, p) => sum + (Number(p.monto) || 0), 0);

      const tarifa = resolverTarifaInscripto(ins);
      const saldoRestante = Math.max(0, tarifa - totalPagado);
      const estadoPago = calcularEstadoPagoParticipante(totalPagado, tarifa);

      // Historial de teléfonos informados (ordenados temporalmente created_at desc)
      const historialTelefonos: TelefonoInformado[] = [];
      for (const p of pagos) {
        const tel = p.contacto_telefono?.trim();
        if (tel && tel.length > 0) {
          historialTelefonos.push({
            telefono: tel,
            fecha: p.created_at,
            pagoId: p.id,
          });
        }
      }

      // Último teléfono disponible (o null si ningún pago informó teléfono)
      const ultimoTelefono =
        historialTelefonos.length > 0
          ? {
              telefono: historialTelefonos[0].telefono,
              fecha: historialTelefonos[0].fecha,
            }
          : null;

      // Comprobantes compartidos de este inscripto
      let tieneComprobanteCompartido = false;
      const comprobantesCompartidosDetalle: Record<string, OtroInscriptoComprobante[]> = {};

      for (const p of pagos) {
        if (p.estado === "REVERTIDO") continue;
        const url = p.comprobante_url?.trim();
        if (url && urlsCompartidas.has(url)) {
          tieneComprobanteCompartido = true;
          const mapaParticipantes = comprobantesIndex.get(url);
          if (mapaParticipantes) {
            // Filtrar a los otros inscriptos (excluyendo al actual)
            const otros = Array.from(mapaParticipantes.values()).filter(
              (o) => o.inscriptoId !== ins.id
            );
            comprobantesCompartidosDetalle[url] = otros;
          }
        }
      }

      return {
        ...ins,
        tarifa,
        pagos,
        totalPagado,
        saldoRestante,
        estadoPago,
        montoBecaAprobado,
        montoReembolsable,
        devolucion: devolucionPorInscripto.get(ins.id) || null,
        montoPendienteRevision,
        ultimoTelefono,
        historialTelefonos,
        tieneComprobanteCompartido,
        comprobantesCompartidosDetalle,
      };
    });

    const inscriptosActivos = todosProcesados.filter((i) => !esInscriptoDadoDeBaja(i));
    const inscriptosBaja = todosProcesados.filter((i) => esInscriptoDadoDeBaja(i));

    const resumenContable = calcularResumenContableSeparado({ inscriptos: todosProcesados });

    // 5. Cálculo de métricas agregadas globales y desglosadas:
    //    - Conteos operativos, presupuesto y saldo: SOLO participantes activos.
    //    - Movimientos históricos, devoluciones y neto retenido: TODOS (activos + bajas) del ámbito.
    const porDestino: Record<string, DesgloseMetricasCampamento> = {
      Junín: inicializarDesglose(),
      Regina: inicializarDesglose(),
    };

    const porEtapa: Record<string, DesgloseMetricasCampamento> = {};
    for (let e = 1; e <= 7; e++) {
      porEtapa[`${e}`] = inicializarDesglose();
    }

    let conteoPagados = 0;
    let conteoParciales = 0;
    let conteoPendientes = 0;
    let conteoDificultad = 0;
    let conteoConPagosRevision = 0;
    let totalMontoRevision = 0;

    for (const item of inscriptosActivos) {
      if (item.estadoPago === "PAGADO") conteoPagados++;
      else if (item.estadoPago === "PARCIAL") conteoParciales++;
      else conteoPendientes++;

      if (item.dificultad_pago) conteoDificultad++;
      if (item.montoPendienteRevision > 0) {
        conteoConPagosRevision++;
        totalMontoRevision += item.montoPendienteRevision;
      }

      // Conteos operativos y presupuesto por Destino (solo activos)
      const dKey = item.destino === "Regina" ? "Regina" : "Junín";
      const dest = porDestino[dKey];
      dest.totalInscriptos++;
      dest.totalPresupuestado += item.tarifa;
      dest.totalSaldoPendiente += item.saldoRestante;
      if (item.estadoPago === "PAGADO") dest.conteoPagados++;
      else if (item.estadoPago === "PARCIAL") dest.conteoParciales++;
      else dest.conteoPendientes++;

      // Conteos operativos y presupuesto por Etapa (solo activos)
      const numEtapa = normalizarEtapa(item.etapa);
      if (numEtapa && porEtapa[numEtapa]) {
        const et = porEtapa[numEtapa];
        et.totalInscriptos++;
        et.totalPresupuestado += item.tarifa;
        et.totalSaldoPendiente += item.saldoRestante;
        if (item.estadoPago === "PAGADO") et.conteoPagados++;
        else if (item.estadoPago === "PARCIAL") et.conteoParciales++;
        else et.conteoPendientes++;
      }
    }

    // Movimientos financieros históricos, devoluciones y neto retenido por Destino y Etapa (activos + bajas)
    for (const item of todosProcesados) {
      const esBaja = esInscriptoDadoDeBaja(item);
      const pagado = Number(item.totalPagado) || 0;
      const devRealizada =
        item.devolucion?.estado === "REALIZADA" ? Number(item.devolucion.monto) || 0 : 0;
      const devPendiente =
        item.devolucion?.estado === "PENDIENTE" ? Number(item.devolucion.monto) || 0 : 0;
      const devPendCount = item.devolucion?.estado === "PENDIENTE" ? 1 : 0;

      const dKey = item.destino === "Regina" ? "Regina" : "Junín";
      const dest = porDestino[dKey];
      if (esBaja) dest.totalBajas++;
      dest.totalCobradoHistorico += pagado;
      dest.totalDevuelto += devRealizada;
      dest.totalDevolucionesPendientes += devPendiente;
      dest.devolucionesPendientesCount += devPendCount;

      const numEtapa = normalizarEtapa(item.etapa);
      if (numEtapa && porEtapa[numEtapa]) {
        const et = porEtapa[numEtapa];
        if (esBaja) et.totalBajas++;
        et.totalCobradoHistorico += pagado;
        et.totalDevuelto += devRealizada;
        et.totalDevolucionesPendientes += devPendiente;
        et.devolucionesPendientesCount += devPendCount;
      }
    }

    // Calcular neto retenido y porcentajes de cobranza (cobranza sobre recaudado de activos vs presupuesto de activos)
    const calcPorcentaje = (rec: number, pres: number) =>
      pres > 0 ? Math.round((rec / pres) * 100) : 0;

    for (const dKey of Object.keys(porDestino)) {
      const d = porDestino[dKey];
      d.totalRecaudadoNeto = Math.max(0, d.totalCobradoHistorico - d.totalDevuelto);
      d.totalRecaudado = d.totalRecaudadoNeto;
      const recaudadoActivosDest = inscriptosActivos
        .filter((i) => (i.destino === "Regina" ? "Regina" : "Junín") === dKey)
        .reduce((s, i) => s + i.totalPagado, 0);
      d.porcentajeCobranza = calcPorcentaje(recaudadoActivosDest, d.totalPresupuestado);
    }

    for (const eKey of Object.keys(porEtapa)) {
      const e = porEtapa[eKey];
      e.totalRecaudadoNeto = Math.max(0, e.totalCobradoHistorico - e.totalDevuelto);
      e.totalRecaudado = e.totalRecaudadoNeto;
      const recaudadoActivosEt = inscriptosActivos
        .filter((i) => normalizarEtapa(i.etapa) === eKey)
        .reduce((s, i) => s + i.totalPagado, 0);
      e.porcentajeCobranza = calcPorcentaje(recaudadoActivosEt, e.totalPresupuestado);
    }

    const metricas: MetricasAdminGeneral = {
      totalInscriptos: resumenContable.totalActivos,
      totalBajas: resumenContable.totalBajas,
      totalRecaudado: resumenContable.totalRecaudadoNeto,
      totalCobradoHistorico: resumenContable.totalCobradoHistorico,
      totalDevuelto: resumenContable.totalDevuelto,
      totalDevolucionesPendientes: resumenContable.totalDevolucionesPendientes,
      totalRecaudadoNeto: resumenContable.totalRecaudadoNeto,
      totalPresupuestado: resumenContable.totalPresupuestadoActivos,
      totalSaldoPendiente: resumenContable.totalSaldoPendienteActivos,
      porcentajeCobranza: resumenContable.porcentajeCobranzaActivos,
      conteoPagados,
      conteoParciales,
      conteoPendientes,
      conteoDificultad,
      conteoConPagosRevision,
      totalMontoRevision,
      devolucionesPendientesCount: resumenContable.devolucionesPendientesCount,
      porDestino,
      porEtapa,
    };

    return {
      ok: true,
      inscriptos: inscriptosActivos,
      inscriptosBaja,
      metricas,
    };
  } catch (err) {
    console.error(
      "[obtenerDatosAdminGeneral] Error inesperado:",
      err instanceof Error ? err.message : err
    );
    return {
      ok: false,
      error: "Ocurrió un error inesperado al procesar los datos de campamentos.",
    };
  }
}

// ─── Exportación a Excel (.xlsx) ─────────────────────────────────────────────

export type ColumnaExportacionCampamento =
  | "apellido"
  | "nombre"
  | "dni"
  | "destino"
  | "etapa"
  | "rol"
  | "tarifa"
  | "totalPagado"
  | "saldoRestante"
  | "estadoPago"
  | "montoPendienteRevision"
  | "dificultadPago"
  | "regimenAlimentario"
  | "detalleAlimentario"
  | "ultimoTelefono"
  | "fechaUltimoTelefono"
  | "quiereAportar"
  | "contactoDonacion";

export interface FiltrosExportacionCampamento {
  destino?: string; // "Junín" | "Regina" | "" (Todos)
  etapa?: string; // "1".."7" | "" (Todas)
  rol?: string; // "TODOS" | rol real presente en los datos
  estadoPago?: string[]; // Los estados seleccionados se combinan con OR
  busqueda?: string;
  columnas?: ColumnaExportacionCampamento[];
  /** Si se indican IDs explícitos (selección múltiple), se exportan exclusivamente esos inscriptos activos. */
  inscriptoIds?: string[];
  /** Enlace de galería privada (sin contraseña) para incluir en la columna "Comprobantes". */
  galeriaUrl?: string;
}

export interface ExportarCampamentoResult {
  ok: boolean;
  base64?: string;
  filename?: string;
  total?: number;
  error?: string;
}

export async function exportarCampamentoExcelAction(
  filtros: FiltrosExportacionCampamento = {}
): Promise<ExportarCampamentoResult> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  try {
    const dataRes = await obtenerDatosAdminGeneral();
    if (!dataRes.ok || !dataRes.inscriptos) {
      return { ok: false, error: dataRes.error || "No se pudieron obtener los datos." };
    }

    // Solo inscriptos activos (las personas dadas de baja se excluyen de exportaciones activas)
    let inscriptos = dataRes.inscriptos;

    if (Array.isArray(filtros.inscriptoIds) && filtros.inscriptoIds.length > 0) {
      const seleccionados = new Set(filtros.inscriptoIds);
      inscriptos = inscriptos.filter((i) => seleccionados.has(i.id));
    } else {
      // Aplicar filtros cuando no se exporta una selección explícita
      if (filtros.destino && filtros.destino !== "TODOS") {
        inscriptos = inscriptos.filter((i) => i.destino === filtros.destino);
      }

      if (filtros.etapa && filtros.etapa !== "TODAS") {
        const numEtapa = normalizarEtapa(filtros.etapa);
        if (numEtapa) {
          inscriptos = inscriptos.filter((i) => normalizarEtapa(i.etapa) === numEtapa);
        }
      }

      if (filtros.rol && filtros.rol !== "TODOS") {
        inscriptos = inscriptos.filter((i) => coincideFiltroRol(i.rol, filtros.rol));
      }

      if (filtros.estadoPago && filtros.estadoPago.length > 0) {
        const estadosSeleccionados = new Set(filtros.estadoPago);
        inscriptos = inscriptos.filter((i) =>
          (estadosSeleccionados.has("PAGADOS") && i.estadoPago === "PAGADO") ||
          (estadosSeleccionados.has("PARCIALES") && i.estadoPago === "PARCIAL") ||
          (estadosSeleccionados.has("PENDIENTES") && i.estadoPago === "PENDIENTE") ||
          (estadosSeleccionados.has("DIFICULTAD") && i.dificultad_pago) ||
          (estadosSeleccionados.has("REVISION") && i.montoPendienteRevision > 0) ||
          (estadosSeleccionados.has("COMPARTIDO") && i.tieneComprobanteCompartido)
        );
      }

      if (filtros.busqueda && filtros.busqueda.trim().length > 0) {
        const q = filtros.busqueda.trim().toLowerCase();
        const qDigits = q.replace(/\D/g, "");
        inscriptos = inscriptos.filter((i) => {
          const nom = `${i.nombre} ${i.apellido}`.toLowerCase();
          const ape = `${i.apellido} ${i.nombre}`.toLowerCase();
          const tel = i.ultimoTelefono?.telefono.replace(/\D/g, "") || "";
          return (
            nom.includes(q) ||
            ape.includes(q) ||
            (qDigits.length >= 1 && i.dni.replace(/\D/g, "").includes(qDigits)) ||
            (qDigits.length >= 4 && tel.includes(qDigits))
          );
        });
      }
    }

    if (inscriptos.length === 0) {
      return { ok: true, total: 0 };
    }

    // Ordenar alfabéticamente por apellido y luego por nombre
    inscriptos.sort((a, b) => {
      const compApe = a.apellido.localeCompare(b.apellido, "es", { sensitivity: "base" });
      if (compApe !== 0) return compApe;
      return a.nombre.localeCompare(b.nombre, "es", { sensitivity: "base" });
    });

    // Columnas permitidas: el cliente solo puede elegir dentro de esta lista explícita.
    const definiciones: Record<ColumnaExportacionCampamento, { header: string; width: number; value: (i: InscriptoAdminGeneral) => string | number }> = {
      apellido: { header: "Apellido", width: 22, value: (i) => i.apellido.trim() },
      nombre: { header: "Nombre", width: 22, value: (i) => i.nombre.trim() },
      dni: { header: "DNI", width: 14, value: (i) => String(i.dni).trim() },
      destino: { header: "Campamento", width: 18, value: (i) => i.destino },
      etapa: { header: "Etapa", width: 14, value: (i) => i.etapa },
      rol: { header: "Rol", width: 16, value: (i) => i.rol },
      tarifa: { header: "Tarifa base", width: 16, value: (i) => Number(i.tarifa) || 0 },
      totalPagado: { header: "Total abonado (aprobado)", width: 22, value: (i) => i.totalPagado },
      saldoRestante: { header: "Saldo pendiente", width: 18, value: (i) => i.saldoRestante },
      estadoPago: { header: "Estado contable", width: 18, value: (i) => i.estadoPago },
      montoPendienteRevision: { header: "Pagos en revisión ($)", width: 20, value: (i) => i.montoPendienteRevision },
      dificultadPago: { header: "Dificultad de pago", width: 18, value: (i) => i.dificultad_pago ? "Sí" : "No" },
      regimenAlimentario: { header: "Régimen alimentario", width: 20, value: (i) => i.regimen_alimentario },
      detalleAlimentario: { header: "Detalle alimentario", width: 30, value: (i) => i.detalle_alimentario ? i.detalle_alimentario.trim() : "Ninguno" },
      ultimoTelefono: { header: "Último teléfono informado", width: 24, value: (i) => i.ultimoTelefono ? i.ultimoTelefono.telefono : "Sin teléfono registrado" },
      fechaUltimoTelefono: { header: "Fecha último teléfono", width: 22, value: (i) => i.ultimoTelefono ? formatFecha(i.ultimoTelefono.fecha) : "-" },
      quiereAportar: { header: "Quiere aportar", width: 15, value: (i) => i.quiere_aportar ? "Sí" : "No" },
      contactoDonacion: { header: "Contacto donación", width: 24, value: (i) => i.contacto_donacion ? i.contacto_donacion.trim() : "-" },
    };
    const columnasDisponibles = Object.keys(definiciones) as ColumnaExportacionCampamento[];
    const columnasSolicitadas = filtros.columnas === undefined ? columnasDisponibles : filtros.columnas;
    const columnas = columnasDisponibles.filter((columna) => columnasSolicitadas.includes(columna));
    if (columnas.length === 0) {
      return { ok: false, error: "Seleccioná al menos una columna para exportar." };
    }
    // Validar enlace de galería privada si se solicitó incluir columna "Comprobantes"
    // Nunca incluye contraseña ni parámetros arbitrarios.
    let galeriaUrlSegura: string | null = null;
    if (typeof filtros.galeriaUrl === "string" && filtros.galeriaUrl.trim().length > 0) {
      const candidate = filtros.galeriaUrl.trim();
      if (/^(?:https?:\/\/[^\s?#]+)?\/campamento\/galeria\/[A-Za-z0-9_-]{24,64}$/.test(candidate)) {
        galeriaUrlSegura = candidate;
      } else {
        return { ok: false, error: "El enlace de galería de comprobantes proporcionado no es válido." };
      }
    }

    const headers = [
      ...columnas.map((columna) => definiciones[columna].header),
      ...(galeriaUrlSegura ? ["Comprobantes"] : []),
    ];
    const rows = [
      headers,
      ...inscriptos.map((i) => [
        ...columnas.map((columna) => definiciones[columna].value(i)),
        ...(galeriaUrlSegura ? [galeriaUrlSegura] : []),
      ]),
    ];

    const ws = XLSX.utils.aoa_to_sheet(rows);

    // Configurar DNI como texto para preservar ceros iniciales, esté donde esté.
    const indiceDni = columnas.indexOf("dni");
    for (let r = 1; indiceDni >= 0 && r <= inscriptos.length; r++) {
      const cellRef = XLSX.utils.encode_cell({ c: indiceDni, r });
      if (ws[cellRef]) {
        ws[cellRef].t = "s";
        ws[cellRef].z = "@";
      }
    }

    // Configurar anchos sugeridos de columnas
    ws["!cols"] = [
      ...columnas.map((columna) => ({ wch: definiciones[columna].width })),
      ...(galeriaUrlSegura ? [{ wch: 52 }] : []),
    ];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Inscriptos Campamentos 2027");

    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    const base64 = Buffer.from(buf).toString("base64");

    // Nombre de archivo descriptivo
    const sufijoDestino = filtros.destino ? `-${filtros.destino.toLowerCase()}` : "";
    const sufijoEtapa = filtros.etapa ? `-etapa-${filtros.etapa}` : "";
    const filename = `campamentos-2027-inscriptos${sufijoDestino}${sufijoEtapa}.xlsx`;

    return {
      ok: true,
      total: inscriptos.length,
      base64,
      filename,
    };
  } catch (err) {
    console.error(
      "[exportarCampamentoExcelAction] Error inesperado:",
      err instanceof Error ? err.message : err
    );
    return {
      ok: false,
      error: "Ocurrió un error inesperado al generar el archivo Excel.",
    };
  }
}
