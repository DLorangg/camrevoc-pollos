"use server";

import { revalidatePath } from "next/cache";
import { createCampamentoClient } from "@/lib/supabase/campamento";
import { getCampaSession } from "./coordinacion-auth";
import { COORDINADORES_POR_ETAPA } from "@/config/campamento-coordinadores";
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
  MedioDevolucion,
  PagoCampamento,
  InscriptoConPagos,
  MetricasEtapa,
  PagoPendienteRevision,
  PagoRechazadoRevision,
} from "@/types/campamento";

function crearMetricasVacias(): MetricasEtapa {
  return {
    totalInscriptos: 0,
    totalBajas: 0,
    totalRecaudado: 0,
    totalCobradoHistorico: 0,
    totalDevuelto: 0,
    totalDevolucionesPendientes: 0,
    totalRecaudadoNeto: 0,
    totalPresupuestado: 0,
    porcentajeCobranza: 0,
    pagosPendientesCount: 0,
    pagosRechazadosCount: 0,
    devolucionesPendientesCount: 0,
    saldoFondoEtapa: 0,
  };
}

/**
 * Valida estrictamente un identificador de etapa ("1".."7", "1ra".."7ma", "1ra Etapa".."7ma Etapa")
 * rechazando cadenas ambiguas o manipuladas antes de ejecutar cualquier consulta.
 */
function validarEtapaParam(etapaParam: unknown): string | null {
  if (typeof etapaParam !== "string") return null;
  const trimmed = etapaParam.trim();
  const match = trimmed.match(/^([1-7])(?:(?:ra|da|ta|ma)(?:\s+etapa)?)?$/i);
  if (!match) return null;
  const etapaNum = match[1];
  return COORDINADORES_POR_ETAPA[etapaNum] ? etapaNum : null;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Comprueba en el servidor que un inscripto existe y pertenece exactamente a la etapa autorizada.
 */
async function verificarInscriptoPerteneceAEtapa(
  supabase: ReturnType<typeof createCampamentoClient>,
  inscriptoIdRaw: unknown,
  etapaAutorizada: string,
): Promise<
  | { ok: true; inscriptoId: string; etapa: string; estadoInscripcion: "ACTIVO" | "BAJA" }
  | { ok: false; error: string }
> {
  if (typeof inscriptoIdRaw !== "string" || !inscriptoIdRaw.trim()) {
    return { ok: false, error: "Identificador de inscripto inválido." };
  }
  const inscriptoId = inscriptoIdRaw.trim();

  const { data: inscripto, error: inscriptoError } = await supabase
    .from("inscriptos")
    .select("*")
    .eq("id", inscriptoId)
    .maybeSingle();

  if (inscriptoError || !inscripto || !inscripto.id) {
    return {
      ok: false,
      error: "No se pudo verificar el inscripto para la etapa autorizada.",
    };
  }

  const etapaInscripto = validarEtapaParam(inscripto.etapa);
  if (!etapaInscripto || etapaInscripto !== etapaAutorizada) {
    return {
      ok: false,
      error: "No se pudo verificar el inscripto para la etapa autorizada.",
    };
  }

  const estadoInscripcion =
    (inscripto as InscriptoCampamento).estado_inscripcion === "BAJA" ? "BAJA" : "ACTIVO";

  return {
    ok: true,
    inscriptoId: inscripto.id,
    etapa: String(inscripto.etapa),
    estadoInscripcion,
  };
}

/**
 * Comprueba en el servidor que tanto el pago como su inscripto asociado existen
 * y pertenecen exactamente a la etapa de la sesión autenticada.
 */
async function verificarPagoPerteneceAEtapa(
  supabase: ReturnType<typeof createCampamentoClient>,
  pagoIdRaw: unknown,
  etapaAutorizada: string,
): Promise<
  | { ok: true; pagoId: string; inscriptoId: string; estadoInscripcion: "ACTIVO" | "BAJA" }
  | { ok: false; error: string }
> {
  if (typeof pagoIdRaw !== "string" || !pagoIdRaw.trim()) {
    return { ok: false, error: "Identificador de pago inválido." };
  }
  const pagoId = pagoIdRaw.trim();

  const { data: pago, error: pagoError } = await supabase
    .from("pagos")
    .select("id, inscripto_id")
    .eq("id", pagoId)
    .maybeSingle();

  if (pagoError || !pago || !pago.id || !pago.inscripto_id) {
    return {
      ok: false,
      error: "No se pudo verificar el pago para la etapa autorizada.",
    };
  }

  const checkInscripto = await verificarInscriptoPerteneceAEtapa(
    supabase,
    pago.inscripto_id,
    etapaAutorizada,
  );

  if (!checkInscripto.ok) {
    return {
      ok: false,
      error: "No se pudo verificar el pago para la etapa autorizada.",
    };
  }

  return {
    ok: true,
    pagoId: pago.id,
    inscriptoId: checkInscripto.inscriptoId,
    estadoInscripcion: checkInscripto.estadoInscripcion,
  };
}

/**
 * Obtiene los inscriptos de una etapa junto con sus pagos registrados y las métricas acumuladas.
 */
export async function getInscriptosEtapa(etapaParam: string): Promise<{
  ok: boolean;
  error?: string;
  inscriptos: InscriptoConPagos[];
  inscriptosBaja: InscriptoConPagos[];
  pagosPendientes: PagoPendienteRevision[];
  pagosRechazados: PagoRechazadoRevision[];
  metricas: MetricasEtapa;
  etapaConfig?: typeof COORDINADORES_POR_ETAPA[string];
}> {
  // 1. Validar parámetro de etapa antes de ejecutar consultas
  const etapaNum = validarEtapaParam(etapaParam);
  if (!etapaNum) {
    return {
      ok: false,
      error: "Etapa no válida.",
      inscriptos: [],
      inscriptosBaja: [],
      pagosPendientes: [],
      pagosRechazados: [],
      metricas: crearMetricasVacias(),
    };
  }

  // 2. Verificar sesión activa y firmada del coordinador
  const session = await getCampaSession();
  if (!session) {
    return {
      ok: false,
      error: "Sesión no válida o expirada. Por favor iniciá sesión nuevamente.",
      inscriptos: [],
      inscriptosBaja: [],
      pagosPendientes: [],
      pagosRechazados: [],
      metricas: crearMetricasVacias(),
    };
  }

  // 3. Comprobar que session.etapaNum coincida exactamente con etapaNum solicitado
  const sessionEtapaNum = validarEtapaParam(session.etapaNum);
  if (!sessionEtapaNum || sessionEtapaNum !== etapaNum) {
    return {
      ok: false,
      error: "No tenés permisos para consultar los inscriptos de otra etapa.",
      inscriptos: [],
      inscriptosBaja: [],
      pagosPendientes: [],
      pagosRechazados: [],
      metricas: crearMetricasVacias(),
    };
  }

  const etapaConfig = COORDINADORES_POR_ETAPA[sessionEtapaNum];
  const supabase = createCampamentoClient();

  // Traer inscriptos de la etapa autorizada. En la BD se guardan como "1ra Etapa", "2da Etapa", etc.
  const { data: inscriptosRaw, error: inscriptosError } = await supabase
    .from("inscriptos")
    .select("*")
    .ilike("etapa", `${sessionEtapaNum}%`)
    .order("apellido", { ascending: true })
    .order("nombre", { ascending: true });

  if (inscriptosError) {
    console.error("[getInscriptosEtapa] Error al consultar inscriptos en la base de datos.");
    return {
      ok: false,
      error: "Error al consultar la base de datos de inscriptos.",
      inscriptos: [],
      inscriptosBaja: [],
      pagosPendientes: [],
      pagosRechazados: [],
      metricas: crearMetricasVacias(),
    };
  }

  const inscriptosList = ((inscriptosRaw || []) as InscriptoCampamento[]).filter((ins) => {
    const numIns = validarEtapaParam(ins.etapa);
    return numIns === sessionEtapaNum;
  });

  if (inscriptosList.length === 0) {
    return {
      ok: true,
      inscriptos: [],
      inscriptosBaja: [],
      pagosPendientes: [],
      pagosRechazados: [],
      metricas: crearMetricasVacias(),
      etapaConfig,
    };
  }

  const inscriptoIds = inscriptosList.map((i) => i.id);
  const inscriptosMap = new Map<string, InscriptoCampamento>();
  for (const ins of inscriptosList) {
    inscriptosMap.set(ins.id, ins);
  }

  // Traer pagos, devoluciones y saldo disponible (solo lectura) del fondo de la etapa en paralelo
  const [pagosRes, devolucionesRes, fondoMovsRes] = await Promise.all([
    supabase
      .from("pagos")
      .select("*")
      .in("inscripto_id", inscriptoIds)
      .order("created_at", { ascending: false }),
    supabase
      .from("devoluciones")
      .select("*")
      .in("inscripto_id", inscriptoIds)
      .order("created_at", { ascending: false }),
    supabase
      .from("fondos_etapa_movimientos")
      .select("tipo, monto")
      .eq("etapa", sessionEtapaNum),
  ]);

  if (pagosRes.error) {
    console.warn("[getInscriptosEtapa] Advertencia al obtener pagos de la etapa.");
  }
  if (devolucionesRes.error) {
    console.warn("[getInscriptosEtapa] Advertencia al obtener devoluciones de la etapa.");
  }

  // Saldo disponible del fondo colectivo de esta etapa (estrictamente numérico, cero datos privados)
  const saldoFondoEtapa =
    !fondoMovsRes.error && Array.isArray(fondoMovsRes.data)
      ? fondoMovsRes.data.reduce(
          (acc, m) => acc + (m.tipo === "INGRESO" ? Number(m.monto) || 0 : -(Number(m.monto) || 0)),
          0,
        )
      : 0;

  const pagosList = (pagosRes.data || []) as PagoCampamento[];
  const devolucionesList = (devolucionesRes.data || []) as DevolucionCampamento[];

  const devolucionPorInscripto = new Map<string, DevolucionCampamento>();
  for (const dev of devolucionesList) {
    if (!devolucionPorInscripto.has(dev.inscripto_id)) {
      devolucionPorInscripto.set(dev.inscripto_id, dev);
    }
  }

  // Mapear pagos por inscripto_id y separar pendientes y rechazados (solo de activos)
  const pagosPorInscripto = new Map<string, PagoCampamento[]>();
  const pagosPendientes: PagoPendienteRevision[] = [];
  const pagosRechazados: PagoRechazadoRevision[] = [];

  for (const pago of pagosList) {
    const arr = pagosPorInscripto.get(pago.inscripto_id) || [];
    arr.push(pago);
    pagosPorInscripto.set(pago.inscripto_id, arr);

    const ins = inscriptosMap.get(pago.inscripto_id);
    if (!ins || esInscriptoDadoDeBaja(ins)) {
      continue;
    }

    if (pago.estado === "PENDIENTE") {
      pagosPendientes.push({
        ...pago,
        inscripto: {
          id: ins.id,
          nombre: ins.nombre,
          apellido: ins.apellido,
          dni: ins.dni,
          etapa: ins.etapa,
        },
      });
    } else if (pago.estado === "RECHAZADO") {
      pagosRechazados.push({
        ...pago,
        inscripto: {
          id: ins.id,
          nombre: ins.nombre,
          apellido: ins.apellido,
          dni: ins.dni,
          etapa: ins.etapa,
        },
      });
    }
  }

  const todosConPagos: InscriptoConPagos[] = inscriptosList.map((inscripto) => {
    const pagos = pagosPorInscripto.get(inscripto.id) || [];
    const pagadoAprobado = calcularTotalAprobadoParticipante(pagos);
    const montoBecaAprobado = calcularTotalBecaParticipante(pagos);
    const montoReembolsable = calcularTotalReembolsableParticipante(pagos);
    const tarifa = inscripto.tarifa || etapaConfig?.tarifa || 0;
    const saldo = Math.max(0, tarifa - pagadoAprobado);
    const estadoPago = calcularEstadoPagoParticipante(pagadoAprobado, tarifa);

    return {
      ...inscripto,
      remera_entregada: Boolean(inscripto.remera_entregada),
      pagos,
      totalPagado: pagadoAprobado,
      saldoRestante: saldo,
      estadoPago,
      devolucion: devolucionPorInscripto.get(inscripto.id) || null,
      montoBecaAprobado,
      montoReembolsable,
    };
  });

  const inscriptosActivos = todosConPagos.filter((i) => !esInscriptoDadoDeBaja(i));
  const inscriptosBaja = todosConPagos.filter((i) => esInscriptoDadoDeBaja(i));

  const resumen = calcularResumenContableSeparado({ inscriptos: todosConPagos });

  return {
    ok: true,
    inscriptos: inscriptosActivos,
    inscriptosBaja,
    pagosPendientes,
    pagosRechazados,
    metricas: {
      totalInscriptos: resumen.totalActivos,
      totalBajas: resumen.totalBajas,
      totalRecaudado: resumen.totalRecaudadoNeto,
      totalCobradoHistorico: resumen.totalCobradoHistorico,
      totalDevuelto: resumen.totalDevuelto,
      totalDevolucionesPendientes: resumen.totalDevolucionesPendientes,
      totalRecaudadoNeto: resumen.totalRecaudadoNeto,
      totalPresupuestado: resumen.totalPresupuestadoActivos,
      porcentajeCobranza: resumen.porcentajeCobranzaActivos,
      pagosPendientesCount: pagosPendientes.length,
      pagosRechazadosCount: pagosRechazados.length,
      devolucionesPendientesCount: resumen.devolucionesPendientesCount,
      saldoFondoEtapa,
    },
    etapaConfig,
  };
}

/**
 * Server Action para registrar un nuevo pago manual cargado por el propio coordinador.
 * Todo pago cargado manualmente por el propio coordinador se inserta directamente con estado = 'APROBADO' y subido_por = 'COORDINADOR'.
 */
export async function registrarPagoCampamento(
  formData: FormData,
): Promise<{ ok: boolean; error?: string }> {
  const session = await getCampaSession();
  const etapaAutorizada = session ? validarEtapaParam(session.etapaNum) : null;
  if (!session || !etapaAutorizada) {
    return { ok: false, error: "Sesión no válida o expirada. Por favor iniciá sesión nuevamente." };
  }

  const etapaForm = formData.get("etapa");
  if (etapaForm !== null && etapaForm !== "") {
    const etapaSolicitada = validarEtapaParam(etapaForm);
    if (!etapaSolicitada || etapaSolicitada !== etapaAutorizada) {
      return { ok: false, error: "No tenés permisos para registrar pagos en otra etapa." };
    }
  }

  const inscriptoIdRaw = formData.get("inscriptoId");
  const montoStr = formData.get("monto") as string;
  const observaciones = (formData.get("observaciones") as string) || "";
  const comprobanteFile = formData.get("comprobante") as File | null;

  const monto = Number(montoStr);
  if (typeof inscriptoIdRaw !== "string" || !inscriptoIdRaw.trim()) {
    return { ok: false, error: "Identificador de inscripto inválido." };
  }
  if (!Number.isFinite(monto) || monto <= 0) {
    return { ok: false, error: "El monto ingresado debe ser mayor a 0." };
  }

  const supabase = createCampamentoClient();

  // Verificar en base de datos que el inscripto existe y pertenece a la etapa de la sesión
  const checkInscripto = await verificarInscriptoPerteneceAEtapa(
    supabase,
    inscriptoIdRaw,
    etapaAutorizada,
  );
  if (!checkInscripto.ok) {
    return { ok: false, error: checkInscripto.error };
  }
  if (checkInscripto.estadoInscripcion === "BAJA") {
    return {
      ok: false,
      error: "No se pueden registrar pagos para un participante dado de baja.",
    };
  }

  const inscriptoId = checkInscripto.inscriptoId;
  let comprobanteUrl: string | null = null;
  let uploadedFilePath: string | null = null;

  // Subir archivo al bucket comprobantes-campa si se adjuntó
  if (comprobanteFile && comprobanteFile.size > 0) {
    try {
      const sanitizedName = comprobanteFile.name.replace(/[^a-zA-Z0-9.-]/g, "_");
      const filePath = `${etapaAutorizada}/${inscriptoId}/${Date.now()}-${sanitizedName}`;

      const arrayBuffer = await comprobanteFile.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      const { data: uploadData, error: uploadError } = await supabase.storage
        .from("comprobantes-campa")
        .upload(filePath, buffer, {
          contentType: comprobanteFile.type || "application/octet-stream",
          upsert: true,
        });

      if (uploadError || !uploadData?.path) {
        console.error("[registrarPagoCampamento] Error al subir comprobante al almacenamiento.");
        return {
          ok: false,
          error: "No se pudo subir el comprobante adjunto. El pago no fue registrado.",
        };
      }

      uploadedFilePath = uploadData.path;

      const { data: publicUrlData } = supabase.storage
        .from("comprobantes-campa")
        .getPublicUrl(uploadData.path);

      if (!publicUrlData?.publicUrl) {
        console.error("[registrarPagoCampamento] No se pudo obtener URL pública del comprobante.");
        return {
          ok: false,
          error: "No se pudo subir el comprobante adjunto. El pago no fue registrado.",
        };
      }

      comprobanteUrl = publicUrlData.publicUrl;
    } catch {
      console.error("[registrarPagoCampamento] Excepción al procesar archivo de comprobante.");
      return {
        ok: false,
        error: "No se pudo procesar el comprobante adjunto. El pago no fue registrado.",
      };
    }
  }

  const esEfectivo = formData.get("esEfectivo") === "true";
  const rawRecibidoPor = formData.get("recibidoPor") as string | null;
  const recibidoPor = esEfectivo ? rawRecibidoPor?.trim() || session.coordinador : null;

  const montoEntero = Math.trunc(monto);
  if (!Number.isInteger(monto) || montoEntero <= 0 || montoEntero > 5_000_000) {
    return { ok: false, error: "El monto ingresado debe ser un número entero positivo válido." };
  }

  // Insertar mediante RPC atómica centralizada (bloquea inscripto FOR UPDATE y valida tarifa M-03)
  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "campa_registrar_pago_coordinador",
    {
      p_inscripto_id: inscriptoId,
      p_etapa_esperada: etapaAutorizada,
      p_monto: montoEntero,
      p_coordinador: session.coordinador,
      p_es_efectivo: esEfectivo,
      p_recibido_por: recibidoPor,
      p_comprobante_url: comprobanteUrl,
      p_observaciones: observaciones.trim() || null,
    },
  );

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (rpcError || !row || !row.ok) {
    if (uploadedFilePath) {
      const storageBucket = supabase.storage.from("comprobantes-campa") as {
        remove?: (paths: string[]) => Promise<unknown>;
      };
      if (typeof storageBucket.remove === "function") {
        await storageBucket.remove([uploadedFilePath]).catch(() => undefined);
      }
    }
    if (rpcError) {
      console.error("[registrarPagoCampamento] Error al insertar pago en la base de datos.");
      return {
        ok: false,
        error: "No se pudo registrar el pago. Intentá nuevamente.",
      };
    }
    if (row?.error_code === "EXCEEDS_CAMPAMENTO_DEBT") {
      return {
        ok: false,
        error:
          "El monto supera la deuda pendiente del campamento. Verificá si ya se aprobó otro pago o saldo a favor.",
      };
    }
    if (row?.error_code === "INSCRIPTO_BAJA") {
      return {
        ok: false,
        error: "No se pueden registrar pagos para un participante dado de baja.",
      };
    }
    return {
      ok: false,
      error: "No se pudo registrar el pago. Intentá nuevamente.",
    };
  }

  revalidatePath(`/campamento/etapa/${etapaAutorizada}`);
  revalidatePath("/campamento/admin-general");

  return { ok: true };
}

/**
 * Server Action para modificar los datos de pago (efectivo y recibido_por) por parte de coordinación.
 */
export async function actualizarPagoCampamento(
  pagoId: string,
  data: { es_efectivo: boolean; recibido_por: string | null; observaciones?: string | null },
  etapaNum: string,
): Promise<{ ok: boolean; error?: string }> {
  const session = await getCampaSession();
  const etapaAutorizada = session ? validarEtapaParam(session.etapaNum) : null;
  if (!session || !etapaAutorizada) {
    return { ok: false, error: "Sesión no válida o expirada." };
  }

  const etapaSolicitada = validarEtapaParam(etapaNum);
  if (!etapaSolicitada || etapaSolicitada !== etapaAutorizada) {
    return { ok: false, error: "No tenés permisos para modificar pagos de otra etapa." };
  }

  const esEfectivo = Boolean(data.es_efectivo);
  const recibidoPor = esEfectivo ? (data.recibido_por || "").trim() : null;

  if (esEfectivo && !recibidoPor) {
    return { ok: false, error: "Para pagos en efectivo, debés indicar quién recibió el dinero." };
  }

  const supabase = createCampamentoClient();

  // Comprobar en el servidor que tanto el pago como el inscripto pertenecen a la etapa autorizada
  const checkPago = await verificarPagoPerteneceAEtapa(supabase, pagoId, etapaAutorizada);
  if (!checkPago.ok) {
    return { ok: false, error: checkPago.error };
  }
  if (checkPago.estadoInscripcion === "BAJA") {
    return {
      ok: false,
      error: "No se pueden modificar pagos históricos de un participante dado de baja.",
    };
  }

  const actualizarObs = data.observaciones !== undefined;
  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "campa_actualizar_pago_campamento",
    {
      p_pago_id: checkPago.pagoId,
      p_etapa_esperada: etapaAutorizada,
      p_es_efectivo: esEfectivo,
      p_recibido_por: recibidoPor,
      p_observaciones: actualizarObs ? data.observaciones?.trim() || null : null,
      p_actualizar_observaciones: actualizarObs,
    },
  );

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (rpcError || !row || !row.ok) {
    console.error("[actualizarPagoCampamento] Error o registro no encontrado al actualizar pago.");
    if (row?.error_code === "PAGO_REVERTIDO") {
      return { ok: false, error: "No se pueden modificar pagos que ya fueron revertidos." };
    }
    if (row?.error_code === "PAGO_LINKED_TO_SALDO_SOLICITUD") {
      return {
        ok: false,
        error: "Este pago corresponde a una solicitud de saldo a favor y no puede editarse desde coordinación.",
      };
    }
    if (row?.error_code === "PAGO_LINKED_TO_BECA_FONDO") {
      return {
        ok: false,
        error: "Este pago corresponde a una beca del fondo de etapa y solo se gestiona desde Tesorería (Admin General).",
      };
    }
    if (row?.error_code === "INSCRIPTO_BAJA") {
      return {
        ok: false,
        error: "No se pueden modificar pagos históricos de un participante dado de baja.",
      };
    }
    return { ok: false, error: "No se pudo actualizar el pago solicitado." };
  }

  revalidatePath(`/campamento/etapa/${etapaAutorizada}`);
  return { ok: true };
}

/**
 * Server Action para aprobar un pago enviado por una familia.
 * Permite registrar opcionalmente una observación de coordinación (ej: pago conjunto de hermanos).
 */
export async function aprobarPagoCampamento(
  pagoId: string,
  etapaNum: string,
  datosPago?: { es_efectivo?: boolean; recibido_por?: string | null; observaciones?: string | null },
): Promise<{ ok: boolean; error?: string }> {
  const session = await getCampaSession();
  const etapaAutorizada = session ? validarEtapaParam(session.etapaNum) : null;
  if (!session || !etapaAutorizada) {
    return { ok: false, error: "Sesión no válida o expirada." };
  }

  const etapaSolicitada = validarEtapaParam(etapaNum);
  if (!etapaSolicitada || etapaSolicitada !== etapaAutorizada) {
    return { ok: false, error: "No tenés permisos para aprobar pagos de otra etapa." };
  }

  let esEfectivoParam: boolean | null = null;
  let recibidoPorParam: string | null = null;
  let observacionesParam: string | null = null;

  if (datosPago) {
    if (datosPago.es_efectivo !== undefined) {
      const esEfectivo = Boolean(datosPago.es_efectivo);
      const recibidoPor = esEfectivo ? (datosPago.recibido_por || "").trim() : null;
      if (esEfectivo && !recibidoPor) {
        return { ok: false, error: "Para pagos en efectivo, debés indicar quién recibió el dinero." };
      }
      esEfectivoParam = esEfectivo;
      recibidoPorParam = recibidoPor;
    }

    if (datosPago.observaciones !== undefined) {
      const obsTrimmed = datosPago.observaciones?.trim();
      if (obsTrimmed && obsTrimmed.length > 0) {
        observacionesParam = obsTrimmed;
      }
    }
  }

  const supabase = createCampamentoClient();

  // Comprobar en el servidor que tanto el pago como el inscripto pertenecen a la etapa autorizada
  const checkPago = await verificarPagoPerteneceAEtapa(supabase, pagoId, etapaAutorizada);
  if (!checkPago.ok) {
    return { ok: false, error: checkPago.error };
  }
  if (checkPago.estadoInscripcion === "BAJA") {
    return {
      ok: false,
      error: "No se pueden aprobar pagos de un participante dado de baja.",
    };
  }

  // Ejecutar aprobación atómica en PostgreSQL serializada con bajas, solicitudes y M-03
  const { data: rpcData, error: rpcError } = await supabase.rpc("campa_aprobar_pago_campamento", {
    p_pago_id: checkPago.pagoId,
    p_etapa_esperada: etapaAutorizada,
    p_coordinador: session.coordinador,
    p_es_efectivo: esEfectivoParam,
    p_recibido_por: recibidoPorParam,
    p_observaciones: observacionesParam,
  });

  if (rpcError) {
    console.error("[aprobarPagoCampamento] Error ejecutando RPC de aprobación de pago.");
    return { ok: false, error: "No se pudo aprobar el pago solicitado." };
  }

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (!row || !row.ok) {
    if (row?.error_code === "INSCRIPTO_BAJA") {
      return { ok: false, error: "No se pueden aprobar pagos de un participante dado de baja." };
    }
    if (row?.error_code === "PAGO_REVERTIDO") {
      return { ok: false, error: "Este pago fue revertido y no puede volver a aprobarse." };
    }
    if (row?.error_code === "PAGO_LINKED_TO_SALDO_SOLICITUD") {
      return {
        ok: false,
        error: "Este pago pertenece a una solicitud de saldo a favor y se gestiona desde Admin General.",
      };
    }
    if (row?.error_code === "PAGO_LINKED_TO_BECA_FONDO") {
      return {
        ok: false,
        error: "Este pago pertenece a una beca del fondo de etapa y se gestiona desde Tesorería (Admin General).",
      };
    }
    if (row?.error_code === "ALREADY_APPROVED") {
      return { ok: false, error: "Este pago ya fue aprobado anteriormente." };
    }
    if (row?.error_code === "EXCEEDS_CAMPAMENTO_DEBT") {
      return {
        ok: false,
        error:
          "El importe supera la deuda restante del campamento. Si incluye un excedente/donación para el fondo de etapa, debe aprobarlo y desglosarlo Tesorería (Admin General).",
      };
    }
    return { ok: false, error: "No se pudo aprobar el pago solicitado." };
  }

  revalidatePath(`/campamento/etapa/${etapaAutorizada}`);
  revalidatePath("/campamento/admin-general");
  return { ok: true };
}

/**
 * Server Action para observar o rechazar un pago enviado por una familia.
 */
export async function observarPagoCampamento(
  pagoId: string,
  motivo: string,
  etapaNum: string,
): Promise<{ ok: boolean; error?: string }> {
  const session = await getCampaSession();
  const etapaAutorizada = session ? validarEtapaParam(session.etapaNum) : null;
  if (!session || !etapaAutorizada) {
    return { ok: false, error: "Sesión no válida o expirada." };
  }

  const etapaSolicitada = validarEtapaParam(etapaNum);
  if (!etapaSolicitada || etapaSolicitada !== etapaAutorizada) {
    return { ok: false, error: "No tenés permisos para observar o rechazar pagos de otra etapa." };
  }

  const supabase = createCampamentoClient();

  // Comprobar en el servidor que tanto el pago como el inscripto pertenecen a la etapa autorizada
  const checkPago = await verificarPagoPerteneceAEtapa(supabase, pagoId, etapaAutorizada);
  if (!checkPago.ok) {
    return { ok: false, error: checkPago.error };
  }
  if (checkPago.estadoInscripcion === "BAJA") {
    return {
      ok: false,
      error: "No se pueden observar ni modificar pagos históricos de un participante dado de baja.",
    };
  }

  const motivoLimpio = typeof motivo === "string" ? motivo.trim() : "";

  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "campa_observar_pago_campamento",
    {
      p_pago_id: checkPago.pagoId,
      p_etapa_esperada: etapaAutorizada,
      p_coordinador: session.coordinador,
      p_motivo: motivoLimpio || "Pago observado o rechazado por coordinación.",
    },
  );

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (rpcError || !row || !row.ok) {
    console.error("[observarPagoCampamento] Error o registro no encontrado al observar pago.");
    if (row?.error_code === "INVALID_PAGO_STATE") {
      return { ok: false, error: "Solo pueden observarse o rechazarse pagos en estado PENDIENTE." };
    }
    if (row?.error_code === "PAGO_LINKED_TO_SALDO_SOLICITUD") {
      return {
        ok: false,
        error: "Este pago pertenece a una solicitud de saldo a favor y se gestiona desde Admin General.",
      };
    }
    if (row?.error_code === "PAGO_LINKED_TO_BECA_FONDO") {
      return {
        ok: false,
        error: "Este pago pertenece a una beca del fondo de etapa y se gestiona desde Tesorería (Admin General).",
      };
    }
    if (row?.error_code === "INSCRIPTO_BAJA") {
      return {
        ok: false,
        error: "No se pueden observar ni modificar pagos históricos de un participante dado de baja.",
      };
    }
    return { ok: false, error: "No se pudo observar o rechazar el pago solicitado." };
  }

  revalidatePath(`/campamento/etapa/${etapaAutorizada}`);
  return { ok: true };
}

/**
 * Server Action exclusiva del panel de coordinación por etapa para dar de baja
 * administrativamente a un participante sin eliminarlo físicamente ni borrar
 * sus pagos ni comprobantes históricos.
 *
 * - Si no tiene pagos aprobados: registra solo la baja administrativa (sin movimiento contable).
 * - Si tiene pagos aprobados: registra la baja y crea una devolución en estado PENDIENTE.
 */
export async function darDeBajaInscriptoEtapa(
  inscriptoIdRaw: string,
  etapaNum: string,
  opciones?: { motivo?: string | null; medioDevolucion?: MedioDevolucion },
): Promise<{
  ok: boolean;
  error?: string;
  devolucionId?: string | null;
  montoDevolucion?: number;
  montoBecaReintegrado?: number;
}> {
  const session = await getCampaSession();
  const etapaAutorizada = session ? validarEtapaParam(session.etapaNum) : null;
  if (!session || !etapaAutorizada) {
    return { ok: false, error: "Sesión no válida o expirada. Por favor iniciá sesión nuevamente." };
  }

  const etapaSolicitada = validarEtapaParam(etapaNum);
  if (!etapaSolicitada || etapaSolicitada !== etapaAutorizada) {
    return { ok: false, error: "No tenés permisos para dar de baja participantes de otra etapa." };
  }

  const supabase = createCampamentoClient();

  const checkInscripto = await verificarInscriptoPerteneceAEtapa(
    supabase,
    inscriptoIdRaw,
    etapaAutorizada,
  );
  if (!checkInscripto.ok) {
    return { ok: false, error: checkInscripto.error };
  }
  if (checkInscripto.estadoInscripcion === "BAJA") {
    return { ok: false, error: "Este participante ya fue dado de baja previamente." };
  }

  const motivo =
    typeof opciones?.motivo === "string" && opciones.motivo.trim().length > 0
      ? opciones.motivo.trim().slice(0, 500)
      : null;

  const medioDevolucion: MedioDevolucion =
    opciones?.medioDevolucion === "TRANSFERENCIA" || opciones?.medioDevolucion === "OTRO"
      ? opciones.medioDevolucion
      : "EFECTIVO";

  const { data: rpcData, error: rpcError } = await supabase.rpc("campa_dar_de_baja_inscripto", {
    p_inscripto_id: checkInscripto.inscriptoId,
    p_coordinador: session.coordinador,
    p_motivo: motivo,
    p_medio_devolucion: medioDevolucion,
    p_etapa_esperada: etapaAutorizada,
  });

  if (rpcError) {
    console.error("[darDeBajaInscriptoEtapa] Error ejecutando RPC de baja administrativa.");
    return {
      ok: false,
      error:
        "No se pudo registrar la baja administrativa. Verificá que la migración de bajas y devoluciones esté aplicada.",
    };
  }

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (!row || !row.ok) {
    if (row?.error_code === "ALREADY_BAJA") {
      return { ok: false, error: "Este participante ya fue dado de baja previamente." };
    }
    return { ok: false, error: "No se pudo completar la baja administrativa." };
  }

  revalidatePath(`/campamento/etapa/${etapaAutorizada}`);
  revalidatePath("/campamento/admin-general");

  return {
    ok: true,
    devolucionId: row.devolucion_id || null,
    montoDevolucion: Number(row.monto_devolucion) || 0,
    montoBecaReintegrado: Number(row.monto_beca_reintegrado) || 0,
  };
}

/**
 * Server Action exclusiva del panel de coordinación por etapa para confirmar
 * una devolución pendiente como REALIZADA (una única vez, atómica en DB).
 *
 * Mantiene intactos el pago original y todos sus comprobantes.
 */
export async function confirmarDevolucionEtapa(
  devolucionIdRaw: string,
  etapaNum: string,
  opciones?: { observaciones?: string | null },
): Promise<{
  ok: boolean;
  error?: string;
  monto?: number;
  confirmadoAt?: string | null;
}> {
  const session = await getCampaSession();
  const etapaAutorizada = session ? validarEtapaParam(session.etapaNum) : null;
  if (!session || !etapaAutorizada) {
    return { ok: false, error: "Sesión no válida o expirada. Por favor iniciá sesión nuevamente." };
  }

  const etapaSolicitada = validarEtapaParam(etapaNum);
  if (!etapaSolicitada || etapaSolicitada !== etapaAutorizada) {
    return { ok: false, error: "No tenés permisos para confirmar devoluciones de otra etapa." };
  }

  if (typeof devolucionIdRaw !== "string" || !devolucionIdRaw.trim()) {
    return { ok: false, error: "Identificador de devolución inválido." };
  }
  const devolucionId = devolucionIdRaw.trim();

  const supabase = createCampamentoClient();

  const { data: devRow, error: devError } = await supabase
    .from("devoluciones")
    .select("id, inscripto_id, estado")
    .eq("id", devolucionId)
    .maybeSingle();

  if (devError || !devRow || !devRow.inscripto_id) {
    return { ok: false, error: "No se pudo localizar la devolución solicitada." };
  }

  const checkInscripto = await verificarInscriptoPerteneceAEtapa(
    supabase,
    devRow.inscripto_id,
    etapaAutorizada,
  );
  if (!checkInscripto.ok) {
    return { ok: false, error: "No tenés permisos para confirmar esta devolución." };
  }

  if (devRow.estado === "REALIZADA") {
    return { ok: false, error: "Esta devolución ya fue marcada como realizada anteriormente." };
  }

  const observaciones =
    typeof opciones?.observaciones === "string" && opciones.observaciones.trim().length > 0
      ? opciones.observaciones.trim().slice(0, 500)
      : null;

  const { data: rpcData, error: rpcError } = await supabase.rpc("campa_confirmar_devolucion", {
    p_devolucion_id: devolucionId,
    p_coordinador: session.coordinador,
    p_observaciones: observaciones,
  });

  if (rpcError) {
    console.error("[confirmarDevolucionEtapa] Error ejecutando RPC de confirmación de devolución.");
    return {
      ok: false,
      error: "No se pudo confirmar la devolución. Intentá nuevamente.",
    };
  }

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (!row || !row.ok) {
    if (row?.error_code === "ALREADY_CONFIRMED") {
      return { ok: false, error: "Esta devolución ya fue marcada como realizada anteriormente." };
    }
    return { ok: false, error: "No se pudo confirmar la devolución solicitada." };
  }

  revalidatePath(`/campamento/etapa/${etapaAutorizada}`);
  revalidatePath("/campamento/admin-general");

  return {
    ok: true,
    monto: Number(row.monto) || 0,
    confirmadoAt: row.confirmado_at || null,
  };
}

/**
 * Server Action exclusiva del panel de coordinación por etapa para marcar o
 * desmarcar la entrega de remera de un participante activo de la etapa.
 */
export async function toggleRemeraEntregadaAction(
  etapaSlug: string,
  inscriptoId: string,
  entregada: boolean,
): Promise<{ ok: boolean; remera_entregada?: boolean; error?: string }> {
  const session = await getCampaSession();
  const etapaAutorizada = session ? validarEtapaParam(session.etapaNum) : null;
  if (!session || !etapaAutorizada) {
    return {
      ok: false,
      error: "Sesión no válida o expirada. Por favor iniciá sesión nuevamente.",
    };
  }

  const etapaSolicitada = validarEtapaParam(etapaSlug);
  if (!etapaSolicitada || etapaSolicitada !== etapaAutorizada) {
    return {
      ok: false,
      error: "No tenés permisos para modificar participantes de otra etapa.",
    };
  }

  const cleanId = typeof inscriptoId === "string" ? inscriptoId.trim() : "";
  if (!UUID_REGEX.test(cleanId)) {
    return { ok: false, error: "Identificador de inscripto inválido." };
  }

  const nuevoValor = Boolean(entregada);
  const supabase = createCampamentoClient();

  const checkInscripto = await verificarInscriptoPerteneceAEtapa(
    supabase,
    cleanId,
    etapaAutorizada,
  );
  if (!checkInscripto.ok) {
    return { ok: false, error: checkInscripto.error };
  }

  if (checkInscripto.estadoInscripcion === "BAJA") {
    return {
      ok: false,
      error: "No se puede modificar la entrega de remera de un participante dado de baja.",
    };
  }

  const { data: updated, error: updateError } = await supabase
    .from("inscriptos")
    .update({ remera_entregada: nuevoValor })
    .eq("id", checkInscripto.inscriptoId)
    .eq("etapa", checkInscripto.etapa)
    .neq("estado_inscripcion", "BAJA")
    .select("id, remera_entregada")
    .maybeSingle();

  if (updateError || !updated) {
    console.error("[toggleRemeraEntregadaAction] Error actualizando entrega de remera.");
    return {
      ok: false,
      error: "No se pudo actualizar el estado de la remera. Intentá nuevamente.",
    };
  }

  revalidatePath(`/campamento/etapa/${etapaAutorizada}`);

  return {
    ok: true,
    remera_entregada: Boolean(updated.remera_entregada),
  };
}

