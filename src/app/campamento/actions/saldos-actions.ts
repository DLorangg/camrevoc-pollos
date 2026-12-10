"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { createCampamentoClient } from "@/lib/supabase/campamento";
import { verificarAdminGeneralSession } from "./admin-general-auth";
import {
  CATEGORIAS_SALDO_VALIDAS,
  calcularTotalesSaldo,
  normalizarDniCsv,
} from "@/lib/campamento/saldos";
import type {
  CategoriaMovimientoSaldo,
  EstadoInscripcion,
  EstadoSolicitudPagoSaldo,
  MovimientoSaldo,
  PersonaCampamento,
  ResumenSaldoPersona,
  SolicitudPagoSaldoAdmin,
  TipoErrorCargaSaldos,
  TipoMovimientoSaldo,
} from "@/types/campamento";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSTGREST_PAGE_SIZE = 1000;
const MAX_PAGINATION_PAGES = 200; // Hasta 200.000 registros por tabla como guarda de seguridad

interface SupabaseErrorLike {
  code?: string;
  message?: string;
  details?: string;
  hint?: string;
}

function clasificarErrorSupabase(error: SupabaseErrorLike | null | undefined): {
  tipo: TipoErrorCargaSaldos;
  mensaje: string;
} {
  const code = String(error?.code || "").toUpperCase();
  const msg = String(error?.message || "").toLowerCase();

  if (
    code === "42P01" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the table")
  ) {
    return {
      tipo: "MIGRACION_PENDIENTE",
      mensaje:
        "Las tablas de saldos a favor aún no fueron creadas en Supabase (migración SQL pendiente).",
    };
  }

  if (
    code === "42501" ||
    msg.includes("permission denied") ||
    msg.includes("unauthorized") ||
    msg.includes("jwt")
  ) {
    return {
      tipo: "PERMISOS",
      mensaje:
        "Error de permisos al consultar saldos en la base de datos. Verificá los privilegios de service_role y RLS.",
    };
  }

  if (
    code === "57014" ||
    msg.includes("fetch failed") ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("econnrefused") ||
    msg.includes("network")
  ) {
    return {
      tipo: "CONEXION",
      mensaje:
        "No se pudo conectar con la base de datos para cargar los saldos. Reintentá en unos instantes.",
    };
  }

  return {
    tipo: "INESPERADO",
    mensaje: "Ocurrió un error inesperado al consultar los saldos a favor.",
  };
}

/**
 * Lee todas las filas de una consulta paginando de a `POSTGREST_PAGE_SIZE` (1000)
 * mediante `.range(from, to)` para evitar el truncamiento silencioso de PostgREST (H-03).
 * Si cualquier página falla, aborta y devuelve error para jamás mostrar saldos parciales.
 */
async function fetchAllRowsPaginated<T>(
  buildPageQuery: (
    from: number,
    to: number,
  ) => PromiseLike<{ data: T[] | null; error: SupabaseErrorLike | null }>,
): Promise<{ ok: true; data: T[] } | { ok: false; error: SupabaseErrorLike }> {
  const allRows: T[] = [];

  for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
    const from = page * POSTGREST_PAGE_SIZE;
    const to = from + POSTGREST_PAGE_SIZE - 1;
    const { data, error } = await buildPageQuery(from, to);

    if (error) {
      return { ok: false, error };
    }

    const batch = Array.isArray(data) ? data : [];
    allRows.push(...batch);

    if (batch.length < POSTGREST_PAGE_SIZE) {
      return { ok: true, data: allRows };
    }
  }

  return {
    ok: false,
    error: {
      code: "PAGINATION_LIMIT_EXCEEDED",
      message: "Se excedió el máximo de páginas permitidas al leer saldos.",
    },
  };
}

// ─── Consulta consolidada de personas y saldos (Admin General) ───────────────

export async function obtenerSaldosAdminGeneralAction(): Promise<{
  ok: boolean;
  error?: string;
  errorTipo?: TipoErrorCargaSaldos;
  migracionPendiente?: boolean;
  resumenes: ResumenSaldoPersona[];
  totalesGlobales: {
    totalPersonas: number;
    personasConSaldoPositivo: number;
    totalCreditos: number;
    totalDebitos: number;
    saldoDisponibleTotal: number;
  };
}> {
  const emptyTotales = {
    totalPersonas: 0,
    personasConSaldoPositivo: 0,
    totalCreditos: 0,
    totalDebitos: 0,
    saldoDisponibleTotal: 0,
  };

  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return {
      ok: false,
      error: "No autorizado. Iniciá sesión en el panel general.",
      errorTipo: "PERMISOS",
      resumenes: [],
      totalesGlobales: emptyTotales,
    };
  }

  try {
    const supabase = createCampamentoClient();

    const [personasRes, movimientosRes, inscriptosRes] = await Promise.all([
      fetchAllRowsPaginated<PersonaCampamento>((from, to) =>
        supabase
          .from("personas")
          .select("id, created_at, updated_at, dni, apellido, nombre, etapa_referencia")
          .order("apellido", { ascending: true })
          .order("nombre", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to),
      ),
      fetchAllRowsPaginated<MovimientoSaldo>((from, to) =>
        supabase
          .from("saldos_movimientos")
          .select(
            "id, created_at, persona_id, tipo, importe, concepto, categoria, responsable, referencia_origen, reversion_de_id, idempotency_key, metadata",
          )
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to),
      ),
      fetchAllRowsPaginated<{ dni: string | null; estado_inscripcion: string | null }>((from, to) =>
        supabase
          .from("inscriptos")
          .select("dni, estado_inscripcion")
          .order("id", { ascending: true })
          .range(from, to),
      ),
    ]);

    if (!personasRes.ok || !movimientosRes.ok) {
      const primaryErr = !personasRes.ok ? personasRes.error : (!movimientosRes.ok ? movimientosRes.error : null);
      const clasificado = clasificarErrorSupabase(primaryErr);

      if (clasificado.tipo === "MIGRACION_PENDIENTE") {
        return {
          ok: true,
          migracionPendiente: true,
          errorTipo: "MIGRACION_PENDIENTE",
          resumenes: [],
          totalesGlobales: emptyTotales,
        };
      }

      console.error("[obtenerSaldosAdminGeneralAction] Error al consultar saldos:", clasificado.tipo);
      return {
        ok: false,
        error: clasificado.mensaje,
        errorTipo: clasificado.tipo,
        resumenes: [],
        totalesGlobales: emptyTotales,
      };
    }

    if (!inscriptosRes.ok) {
      const clasificado = clasificarErrorSupabase(inscriptosRes.error);
      console.error("[obtenerSaldosAdminGeneralAction] Error al consultar inscriptos:", clasificado.tipo);
      return {
        ok: false,
        error: clasificado.mensaje,
        errorTipo: clasificado.tipo,
        resumenes: [],
        totalesGlobales: emptyTotales,
      };
    }

    const personas = personasRes.data;
    const movimientos = movimientosRes.data;

    const dnisActivos = new Set<string>();
    for (const ins of inscriptosRes.data) {
      if (ins.estado_inscripcion !== "BAJA" && typeof ins.dni === "string") {
        dnisActivos.add(ins.dni.replace(/\D/g, ""));
      }
    }

    const movsPorPersona = new Map<string, MovimientoSaldo[]>();
    const revertidosSet = new Set<string>();

    for (const mov of movimientos) {
      const normalizedMov: MovimientoSaldo = {
        ...mov,
        importe: Math.trunc(Number(mov.importe) || 0),
      };
      const arr = movsPorPersona.get(mov.persona_id) || [];
      arr.push(normalizedMov);
      movsPorPersona.set(mov.persona_id, arr);

      if (mov.reversion_de_id) {
        revertidosSet.add(mov.reversion_de_id);
      }
    }

    let totalCreditosGlobal = 0;
    let totalDebitosGlobal = 0;
    let personasConSaldoPositivo = 0;

    const resumenes: ResumenSaldoPersona[] = personas.map((persona) => {
      const movs = movsPorPersona.get(persona.id) || [];
      const { totalCreditos, totalDebitos, saldoDisponible } = calcularTotalesSaldo(movs);

      totalCreditosGlobal += totalCreditos;
      totalDebitosGlobal += totalDebitos;
      if (saldoDisponible > 0) personasConSaldoPositivo++;

      const movimientosRevertidosIds = movs
        .filter((m) => revertidosSet.has(m.id))
        .map((m) => m.id);

      return {
        persona,
        tieneInscripcionActiva: dnisActivos.has(persona.dni.replace(/\D/g, "")),
        saldoDisponible,
        totalCreditos,
        totalDebitos,
        cantidadMovimientos: movs.length,
        movimientos: movs,
        movimientosRevertidosIds,
      };
    });

    return {
      ok: true,
      resumenes,
      totalesGlobales: {
        totalPersonas: personas.length,
        personasConSaldoPositivo,
        totalCreditos: totalCreditosGlobal,
        totalDebitos: totalDebitosGlobal,
        saldoDisponibleTotal: totalCreditosGlobal - totalDebitosGlobal,
      },
    };
  } catch (err) {
    console.error(
      "[obtenerSaldosAdminGeneralAction] Error inesperado:",
      err instanceof Error ? err.message : "unknown",
    );
    return {
      ok: false,
      error: "Ocurrió un error al consultar los saldos a favor.",
      resumenes: [],
      totalesGlobales: emptyTotales,
    };
  }
}

// ─── Acreditar / Debitar / Revertir (operaciones transaccionales) ────────────

export interface RegistrarMovimientoSaldoInput {
  personaId: string;
  tipo: TipoMovimientoSaldo;
  importe: number;
  concepto: string;
  categoria: CategoriaMovimientoSaldo;
  responsable?: string;
  referenciaOrigen?: string | null;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

export async function registrarMovimientoSaldoAction(
  input: RegistrarMovimientoSaldoInput,
): Promise<{
  ok: boolean;
  error?: string;
  alreadyExisted?: boolean;
  movimientoId?: string;
  nuevoSaldo?: number;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  const personaId = typeof input?.personaId === "string" ? input.personaId.trim() : "";
  if (!UUID_REGEX.test(personaId)) {
    return { ok: false, error: "Identificador de persona inválido." };
  }

  const tipo = input?.tipo;
  if (tipo !== "CREDITO" && tipo !== "DEBITO") {
    return { ok: false, error: "Tipo de movimiento inválido (debe ser CREDITO o DEBITO)." };
  }

  const importe = Number(input?.importe);
  if (!Number.isSafeInteger(importe) || importe <= 0 || importe > 100_000_000) {
    return {
      ok: false,
      error: "El importe debe ser un número entero positivo válido.",
    };
  }

  const categoria = input?.categoria;
  if (!CATEGORIAS_SALDO_VALIDAS.includes(categoria)) {
    return { ok: false, error: "Categoría de movimiento inválida." };
  }

  const concepto = typeof input?.concepto === "string" ? input.concepto.trim() : "";
  if (concepto.length < 2 || concepto.length > 240) {
    return {
      ok: false,
      error: "El concepto debe tener entre 2 y 240 caracteres.",
    };
  }

  const responsable =
    typeof input?.responsable === "string" && input.responsable.trim().length >= 2
      ? input.responsable.trim().slice(0, 120)
      : "Admin General";

  const referenciaOrigen =
    typeof input?.referenciaOrigen === "string" && input.referenciaOrigen.trim().length > 0
      ? input.referenciaOrigen.trim().slice(0, 200)
      : null;

  const idempotencyKey =
    typeof input?.idempotencyKey === "string" && input.idempotencyKey.trim().length >= 8
      ? input.idempotencyKey.trim().slice(0, 160)
      : `manual:${randomUUID()}`;

  const supabase = createCampamentoClient();

  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "campa_registrar_movimiento_saldo",
    {
      p_persona_id: personaId,
      p_tipo: tipo,
      p_importe: importe,
      p_concepto: concepto,
      p_categoria: categoria,
      p_responsable: responsable,
      p_idempotency_key: idempotencyKey,
      p_referencia_origen: referenciaOrigen,
      p_metadata: input?.metadata || {},
    },
  );

  if (rpcError) {
    console.error("[registrarMovimientoSaldoAction] Error ejecutando RPC de movimiento de saldo.");
    return {
      ok: false,
      error:
        "No se pudo registrar el movimiento. Verificá que la migración SQL de saldos a favor esté aplicada.",
    };
  }

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (!row || !row.ok) {
    if (row?.error_code === "INSUFFICIENT_BALANCE") {
      return {
        ok: false,
        error: `El débito supera el saldo disponible actual ($${Number(row.nuevo_saldo || 0).toLocaleString("es-AR")}).`,
      };
    }
    if (row?.error_code === "PERSONA_NOT_FOUND") {
      return { ok: false, error: "La persona seleccionada no existe en el padrón." };
    }
    if (
      row?.error_code === "IDEMPOTENCY_KEY_CONFLICT" ||
      row?.error_code === "IDEMPOTENCY_KEY_PERSONA_MISMATCH"
    ) {
      return {
        ok: false,
        error: "Conflicto de idempotencia: la clave de operación ya fue utilizada para otra persona.",
      };
    }
    return { ok: false, error: "No se pudo registrar el movimiento de saldo." };
  }

  revalidatePath("/campamento/admin-general");

  return {
    ok: true,
    alreadyExisted: Boolean(row.already_existed),
    movimientoId: row.movimiento_id,
    nuevoSaldo: Number(row.nuevo_saldo) || 0,
  };
}

export async function revertirMovimientoSaldoAction(input: {
  movimientoId: string;
  motivo: string;
  responsable?: string;
}): Promise<{
  ok: boolean;
  error?: string;
  movimientoId?: string;
  nuevoSaldo?: number;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  const movimientoId = typeof input?.movimientoId === "string" ? input.movimientoId.trim() : "";
  if (!UUID_REGEX.test(movimientoId)) {
    return { ok: false, error: "Identificador de movimiento inválido." };
  }

  const motivo = typeof input?.motivo === "string" ? input.motivo.trim() : "";
  if (motivo.length < 3 || motivo.length > 180) {
    return { ok: false, error: "Ingresá un motivo de reversión (entre 3 y 180 caracteres)." };
  }

  const responsable =
    typeof input?.responsable === "string" && input.responsable.trim().length >= 2
      ? input.responsable.trim().slice(0, 120)
      : "Admin General";

  const supabase = createCampamentoClient();

  // Impedir reversión aislada de un débito vinculado a una solicitud de pago con saldo APROBADA
  // (fail-closed si la lectura previa falla; además reforzado en PostgreSQL con capacidades)
  const movQuery = supabase
    .from("saldos_movimientos")
    .select("id, referencia_origen")
    .eq("id", movimientoId);
  const movRes =
    typeof (movQuery as { maybeSingle?: unknown }).maybeSingle === "function"
      ? await (
          movQuery as unknown as {
            maybeSingle: () => Promise<{
              data: { id?: string; referencia_origen?: string | null } | null;
              error?: SupabaseErrorLike | null;
            }>;
          }
        ).maybeSingle()
      : await (movQuery as unknown as Promise<{
          data:
            | { id?: string; referencia_origen?: string | null }
            | Array<{ id?: string; referencia_origen?: string | null }>
            | null;
          error?: SupabaseErrorLike | null;
        }>);

  if (movRes?.error) {
    console.error("[revertirMovimientoSaldoAction] Error al verificar origen del movimiento.");
    return {
      ok: false,
      error: "No se pudo verificar el origen del movimiento. Intentá nuevamente.",
    };
  }

  const movRow = Array.isArray(movRes?.data) ? movRes.data[0] : movRes?.data;

  if (
    typeof movRow?.referencia_origen === "string" &&
    movRow.referencia_origen.startsWith("campamento:solicitud-saldo:")
  ) {
    return {
      ok: false,
      error:
        "Este débito corresponde a una solicitud de pago de campamento aprobada. Revertilo desde la pestaña «Solicitudes Saldo» para anular también el pago asociado.",
    };
  }

  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "campa_revertir_movimiento_saldo",
    {
      p_movimiento_id: movimientoId,
      p_responsable: responsable,
      p_motivo: motivo,
      p_idempotency_key: `rev:${movimientoId}`,
    },
  );

  if (rpcError) {
    console.error("[revertirMovimientoSaldoAction] Error ejecutando RPC de reversión.");
    return { ok: false, error: "No se pudo revertir el movimiento solicitado." };
  }

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (!row || !row.ok) {
    if (row?.error_code === "LINKED_TO_SOLICITUD_PAGO_SALDO") {
      return {
        ok: false,
        error:
          "Este débito corresponde a una solicitud de pago de campamento aprobada. Revertilo desde la pestaña «Solicitudes Saldo» para anular también el pago asociado.",
      };
    }
    if (row?.error_code === "ALREADY_REVERSED") {
      return { ok: false, error: "Este movimiento ya fue revertido anteriormente." };
    }
    if (row?.error_code === "INSUFFICIENT_BALANCE_FOR_REVERSAL") {
      return {
        ok: false,
        error: "No se puede revertir este crédito porque el saldo disponible actual es menor al importe original.",
      };
    }
    if (row?.error_code === "MOVIMIENTO_NOT_FOUND") {
      return { ok: false, error: "No se encontró el movimiento solicitado." };
    }
    return { ok: false, error: "No se pudo completar la reversión." };
  }

  revalidatePath("/campamento/admin-general");

  return {
    ok: true,
    movimientoId: row.movimiento_id,
    nuevoSaldo: Number(row.nuevo_saldo) || 0,
  };
}

// ─── Alta manual de persona sin inscripción (H-06) ───────────────────────────

export async function crearPersonaAdminGeneralAction(input: {
  dni: string;
  apellido: string;
  nombre: string;
  etapaReferencia?: string | null;
}): Promise<{
  ok: boolean;
  error?: string;
  persona?: PersonaCampamento;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  const dniNorm = normalizarDniCsv(input?.dni);
  if (!dniNorm.ok || !dniNorm.dni) {
    return {
      ok: false,
      error: dniNorm.motivo || "Ingresá un DNI válido de 7 a 9 dígitos.",
    };
  }

  const apellido = typeof input?.apellido === "string" ? input.apellido.trim() : "";
  if (apellido.length < 1 || apellido.length > 120) {
    return { ok: false, error: "Ingresá un apellido válido (entre 1 y 120 caracteres)." };
  }

  const nombre = typeof input?.nombre === "string" ? input.nombre.trim() : "";
  if (nombre.length < 1 || nombre.length > 120) {
    return { ok: false, error: "Ingresá un nombre válido (entre 1 y 120 caracteres)." };
  }

  const etapaReferencia =
    typeof input?.etapaReferencia === "string" && input.etapaReferencia.trim().length > 0
      ? input.etapaReferencia.trim().slice(0, 60)
      : null;

  const supabase = createCampamentoClient();

  const { data, error } = await supabase
    .from("personas")
    .insert({
      dni: dniNorm.dni,
      apellido,
      nombre,
      etapa_referencia: etapaReferencia,
    })
    .select("id, created_at, updated_at, dni, apellido, nombre, etapa_referencia")
    .single();

  if (error) {
    if (error.code === "23505") {
      return { ok: false, error: "Ya existe una persona registrada con ese DNI en el padrón." };
    }
    const clasificado = clasificarErrorSupabase(error);
    console.error("[crearPersonaAdminGeneralAction] Error al crear persona:", clasificado.tipo);
    return { ok: false, error: clasificado.mensaje };
  }

  revalidatePath("/campamento/admin-general");

  return {
    ok: true,
    persona: data as PersonaCampamento,
  };
}

// ─── Solicitudes Familiares de Pago con Saldo a Favor (Admin General) ────────

interface SolicitudPagoSaldoRow {
  id: string;
  created_at: string;
  updated_at: string;
  inscripto_id: string;
  persona_id: string;
  destino: string;
  etapa: string;
  tarifa_snapshot: number | string;
  deuda_snapshot: number | string;
  monto_saldo: number | string;
  monto_complemento: number | string;
  es_efectivo: boolean;
  recibido_por: string | null;
  comprobante_url: string | null;
  comprobante_sha256: string | null;
  contacto_telefono: string | null;
  observaciones: string | null;
  estado: EstadoSolicitudPagoSaldo;
  saldo_movimiento_id: string | null;
  pago_saldo_id: string | null;
  pago_complemento_id: string | null;
  reversion_movimiento_id: string | null;
  resuelto_por: string | null;
  resuelto_at: string | null;
  motivo_rechazo: string | null;
  revertido_por: string | null;
  revertido_at: string | null;
  motivo_reversion: string | null;
}

export interface SolicitudesPagoSaldoAdminResult {
  ok: boolean;
  error?: string;
  errorTipo?: TipoErrorCargaSaldos;
  migracionPendiente?: boolean;
  solicitudes?: SolicitudPagoSaldoAdmin[];
}

export async function obtenerSolicitudesPagoSaldoAdminGeneralAction(): Promise<SolicitudesPagoSaldoAdminResult> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado.", solicitudes: [] };
  }

  try {
    const supabase = createCampamentoClient();

    const solRes = await fetchAllRowsPaginated<SolicitudPagoSaldoRow>((from, to) =>
      supabase
        .from("solicitudes_pago_saldo")
        .select(
          "id, created_at, updated_at, inscripto_id, persona_id, destino, etapa, tarifa_snapshot, deuda_snapshot, monto_saldo, monto_complemento, es_efectivo, recibido_por, comprobante_url, comprobante_sha256, contacto_telefono, observaciones, estado, saldo_movimiento_id, pago_saldo_id, pago_complemento_id, reversion_movimiento_id, resuelto_por, resuelto_at, motivo_rechazo, revertido_por, revertido_at, motivo_reversion",
        )
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to),
    );

    if (!solRes.ok) {
      const clasificado = clasificarErrorSupabase(solRes.error);
      if (clasificado.tipo === "MIGRACION_PENDIENTE") {
        return {
          ok: true,
          migracionPendiente: true,
          errorTipo: "MIGRACION_PENDIENTE",
          solicitudes: [],
        };
      }
      return {
        ok: false,
        error: clasificado.mensaje,
        errorTipo: clasificado.tipo,
        solicitudes: [],
      };
    }

    const solicitudesRaw = solRes.data;
    if (solicitudesRaw.length === 0) {
      return { ok: true, solicitudes: [] };
    }

    const [inscriptosRes, pagosRes, movsRes, devolucionesRes] = await Promise.all([
      fetchAllRowsPaginated<{
        id: string;
        nombre: string;
        apellido: string;
        dni: string;
        tarifa: number;
        estado_inscripcion: EstadoInscripcion | null;
      }>((from, to) =>
        supabase
          .from("inscriptos")
          .select("id, nombre, apellido, dni, tarifa, estado_inscripcion")
          .order("id", { ascending: true })
          .range(from, to),
      ),
      fetchAllRowsPaginated<{
        inscripto_id: string;
        monto: number;
        estado: string | null;
      }>((from, to) =>
        supabase
          .from("pagos")
          .select("inscripto_id, monto, estado")
          .order("id", { ascending: true })
          .range(from, to),
      ),
      fetchAllRowsPaginated<{
        persona_id: string;
        tipo: TipoMovimientoSaldo;
        importe: number;
      }>((from, to) =>
        supabase
          .from("saldos_movimientos")
          .select("persona_id, tipo, importe")
          .order("id", { ascending: true })
          .range(from, to),
      ),
      fetchAllRowsPaginated<{ inscripto_id: string }>((from, to) =>
        supabase
          .from("devoluciones")
          .select("inscripto_id")
          .order("id", { ascending: true })
          .range(from, to),
      ),
    ]);

    if (!inscriptosRes.ok || !pagosRes.ok || !movsRes.ok) {
      const errObj = !inscriptosRes.ok
        ? inscriptosRes.error
        : !pagosRes.ok
          ? pagosRes.error
          : !movsRes.ok
            ? movsRes.error
            : null;
      const clasificado = clasificarErrorSupabase(errObj);
      return {
        ok: false,
        error: clasificado.mensaje,
        errorTipo: clasificado.tipo,
        solicitudes: [],
      };
    }

    const inscriptosConDevolucion = new Set<string>(
      devolucionesRes.ok ? devolucionesRes.data.map((d) => d.inscripto_id) : [],
    );

    const inscriptoById = new Map(inscriptosRes.data.map((i) => [i.id, i]));

    const aprobadoPorInscripto = new Map<string, number>();
    const pendienteTradicionalPorInscripto = new Map<string, number>();
    for (const pg of pagosRes.data) {
      if (pg.estado === "APROBADO" || !pg.estado) {
        aprobadoPorInscripto.set(
          pg.inscripto_id,
          (aprobadoPorInscripto.get(pg.inscripto_id) || 0) + (Number(pg.monto) || 0),
        );
      } else if (pg.estado === "PENDIENTE") {
        pendienteTradicionalPorInscripto.set(
          pg.inscripto_id,
          (pendienteTradicionalPorInscripto.get(pg.inscripto_id) || 0) + (Number(pg.monto) || 0),
        );
      }
    }

    const saldoPorPersona = new Map<string, number>();
    for (const m of movsRes.data) {
      const prev = saldoPorPersona.get(m.persona_id) || 0;
      const imp = Number(m.importe) || 0;
      saldoPorPersona.set(m.persona_id, m.tipo === "CREDITO" ? prev + imp : prev - imp);
    }

    // M-05: contar reutilización de `comprobante_sha256` entre solicitudes activas (PENDIENTE / APROBADA)
    const shaActivosCount = new Map<string, number>();
    for (const s of solicitudesRaw) {
      const sha = typeof s.comprobante_sha256 === "string" ? s.comprobante_sha256.trim().toLowerCase() : "";
      if (sha && (s.estado === "PENDIENTE" || s.estado === "APROBADA")) {
        shaActivosCount.set(sha, (shaActivosCount.get(sha) || 0) + 1);
      }
    }

    const solicitudes: SolicitudPagoSaldoAdmin[] = solicitudesRaw.map((s) => {
      const ins = inscriptoById.get(s.inscripto_id);
      const tarifaActual = Number(ins?.tarifa ?? s.tarifa_snapshot) || 0;
      const abonadoActual = aprobadoPorInscripto.get(s.inscripto_id) || 0;
      const deudaActualCampamento = Math.max(0, tarifaActual - abonadoActual);
      const saldoDisponibleActual = saldoPorPersona.get(s.persona_id) || 0;
      const montoSaldo = Number(s.monto_saldo) || 0;
      const shaNorm =
        typeof s.comprobante_sha256 === "string" && s.comprobante_sha256.trim().length > 0
          ? s.comprobante_sha256.trim().toLowerCase()
          : null;
      const shaCount = shaNorm ? shaActivosCount.get(shaNorm) || 0 : 0;

      return {
        id: s.id,
        created_at: s.created_at,
        updated_at: s.updated_at,
        inscripto_id: s.inscripto_id,
        persona_id: s.persona_id,
        destino: s.destino,
        etapa: s.etapa,
        tarifa_snapshot: Number(s.tarifa_snapshot) || 0,
        deuda_snapshot: Number(s.deuda_snapshot) || 0,
        monto_saldo: montoSaldo,
        monto_complemento: Number(s.monto_complemento) || 0,
        es_efectivo: Boolean(s.es_efectivo),
        recibido_por: s.recibido_por ?? null,
        comprobante_url: s.comprobante_url ?? null,
        contacto_telefono: s.contacto_telefono ?? null,
        observaciones: s.observaciones ?? null,
        estado: s.estado,
        saldo_movimiento_id: s.saldo_movimiento_id ?? null,
        pago_saldo_id: s.pago_saldo_id ?? null,
        pago_complemento_id: s.pago_complemento_id ?? null,
        reversion_movimiento_id: s.reversion_movimiento_id ?? null,
        resuelto_por: s.resuelto_por ?? null,
        resuelto_at: s.resuelto_at ?? null,
        motivo_rechazo: s.motivo_rechazo ?? null,
        revertido_por: s.revertido_por ?? null,
        revertido_at: s.revertido_at ?? null,
        motivo_reversion: s.motivo_reversion ?? null,
        inscriptoNombre: ins?.nombre || "Sin datos",
        inscriptoApellido: ins?.apellido || "",
        inscriptoDni: ins?.dni || "",
        inscriptoEstado: ins?.estado_inscripcion === "BAJA" ? "BAJA" : "ACTIVO",
        tieneDevolucion: inscriptosConDevolucion.has(s.inscripto_id),
        montoPagosPendientesTradicionales: pendienteTradicionalPorInscripto.get(s.inscripto_id) || 0,
        comprobanteSha256: shaNorm,
        comprobanteDuplicadoCount: shaCount > 1 ? shaCount : 0,
        deudaActualCampamento,
        saldoDisponibleActual,
        saldoSuficienteAhora: saldoDisponibleActual >= montoSaldo,
      };
    });

    return { ok: true, solicitudes };
  } catch (err) {
    console.error(
      "[obtenerSolicitudesPagoSaldoAdminGeneralAction] Error inesperado:",
      err instanceof Error ? err.message : "unknown",
    );
    return {
      ok: false,
      error: "Ocurrió un error al consultar las solicitudes de pago con saldo.",
      solicitudes: [],
    };
  }
}

export async function aprobarSolicitudPagoSaldoAction(input: {
  solicitudId: string;
  responsable?: string;
  observacionAdmin?: string | null;
}): Promise<{
  ok: boolean;
  error?: string;
  saldoMovimientoId?: string;
  pagoSaldoId?: string;
  pagoComplementoId?: string | null;
  nuevoSaldo?: number;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  const solicitudId = typeof input?.solicitudId === "string" ? input.solicitudId.trim() : "";
  if (!UUID_REGEX.test(solicitudId)) {
    return { ok: false, error: "Identificador de solicitud inválido." };
  }

  const responsable =
    typeof input?.responsable === "string" && input.responsable.trim().length >= 2
      ? input.responsable.trim().slice(0, 120)
      : "Admin General";

  const observacionAdmin =
    typeof input?.observacionAdmin === "string" && input.observacionAdmin.trim().length > 0
      ? input.observacionAdmin.trim().slice(0, 300)
      : null;

  const supabase = createCampamentoClient();
  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "campa_aprobar_solicitud_pago_saldo",
    {
      p_solicitud_id: solicitudId,
      p_responsable: responsable,
      p_observacion_admin: observacionAdmin,
    },
  );

  if (rpcError) {
    console.error("[aprobarSolicitudPagoSaldoAction] Error ejecutando RPC de aprobación.");
    return {
      ok: false,
      error:
        "No se pudo aprobar la solicitud. La transacción fue revertida por completo sin debitar saldo ni registrar pagos.",
    };
  }

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (!row || row.ok !== true) {
    switch (row?.error_code) {
      case "ALREADY_APPROVED":
        return { ok: false, error: "Esta solicitud ya fue aprobada anteriormente." };
      case "INVALID_STATE":
        return {
          ok: false,
          error: "Solo pueden aprobarse solicitudes en estado PENDIENTE.",
        };
      case "INSUFFICIENT_BALANCE":
        return {
          ok: false,
          error: `Saldo insuficiente al momento de aprobar. Saldo disponible actual: $${Number(row.nuevo_saldo || 0).toLocaleString("es-AR")}.`,
        };
      case "EXCEEDS_CAMPAMENTO_DEBT":
        return {
          ok: false,
          error:
            "El importe total de la solicitud supera la deuda pendiente actual del campamento (posiblemente se aprobó otro pago en el interín).",
        };
      case "INSCRIPTO_DADO_DE_BAJA":
        return {
          ok: false,
          error: "El participante fue dado de baja y no puede recibir nuevos pagos.",
        };
      case "PERSONA_MISMATCH":
        return {
          ok: false,
          error: "Inconsistencia de identidad canónica entre el inscripto y la persona titular del saldo.",
        };
      case "SOLICITUD_NOT_FOUND":
        return { ok: false, error: "No se encontró la solicitud indicada." };
      default:
        return { ok: false, error: "No se pudo aprobar la solicitud de pago con saldo." };
    }
  }

  revalidatePath("/campamento/admin-general");
  revalidatePath("/campamento/pagos");

  return {
    ok: true,
    saldoMovimientoId: row.saldo_movimiento_id,
    pagoSaldoId: row.pago_saldo_id,
    pagoComplementoId: row.pago_complemento_id ?? null,
    nuevoSaldo: Number(row.nuevo_saldo) || 0,
  };
}

export async function rechazarSolicitudPagoSaldoAction(input: {
  solicitudId: string;
  motivo: string;
  responsable?: string;
}): Promise<{ ok: boolean; error?: string }> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  const solicitudId = typeof input?.solicitudId === "string" ? input.solicitudId.trim() : "";
  if (!UUID_REGEX.test(solicitudId)) {
    return { ok: false, error: "Identificador de solicitud inválido." };
  }

  const motivo = typeof input?.motivo === "string" ? input.motivo.trim() : "";
  if (motivo.length < 3 || motivo.length > 300) {
    return { ok: false, error: "Ingresá un motivo de rechazo (entre 3 y 300 caracteres)." };
  }

  const responsable =
    typeof input?.responsable === "string" && input.responsable.trim().length >= 2
      ? input.responsable.trim().slice(0, 120)
      : "Admin General";

  const supabase = createCampamentoClient();
  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "campa_rechazar_solicitud_pago_saldo",
    {
      p_solicitud_id: solicitudId,
      p_motivo: motivo,
      p_responsable: responsable,
    },
  );

  if (rpcError) {
    console.error("[rechazarSolicitudPagoSaldoAction] Error ejecutando RPC de rechazo.");
    return { ok: false, error: "No se pudo rechazar la solicitud." };
  }

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (!row || row.ok !== true) {
    if (row?.error_code === "INVALID_STATE") {
      return { ok: false, error: "Solo pueden rechazarse solicitudes en estado PENDIENTE." };
    }
    if (row?.error_code === "SOLICITUD_NOT_FOUND") {
      return { ok: false, error: "No se encontró la solicitud indicada." };
    }
    return { ok: false, error: "No se pudo completar el rechazo de la solicitud." };
  }

  revalidatePath("/campamento/admin-general");
  revalidatePath("/campamento/pagos");

  return { ok: true };
}

export async function revertirSolicitudPagoSaldoAction(input: {
  solicitudId: string;
  motivo: string;
  responsable?: string;
}): Promise<{
  ok: boolean;
  error?: string;
  reversionMovimientoId?: string;
  nuevoSaldo?: number;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  const solicitudId = typeof input?.solicitudId === "string" ? input.solicitudId.trim() : "";
  if (!UUID_REGEX.test(solicitudId)) {
    return { ok: false, error: "Identificador de solicitud inválido." };
  }

  const motivo = typeof input?.motivo === "string" ? input.motivo.trim() : "";
  if (motivo.length < 3 || motivo.length > 180) {
    return { ok: false, error: "Ingresá un motivo de reversión (entre 3 y 180 caracteres)." };
  }

  const responsable =
    typeof input?.responsable === "string" && input.responsable.trim().length >= 2
      ? input.responsable.trim().slice(0, 120)
      : "Admin General";

  const supabase = createCampamentoClient();
  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "campa_revertir_solicitud_pago_saldo",
    {
      p_solicitud_id: solicitudId,
      p_motivo: motivo,
      p_responsable: responsable,
    },
  );

  if (rpcError) {
    console.error("[revertirSolicitudPagoSaldoAction] Error ejecutando RPC de reversión.");
    return {
      ok: false,
      error: "No se pudo revertir la solicitud aprobada. No se aplicaron cambios parciales.",
    };
  }

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (!row || row.ok !== true) {
    if (row?.error_code === "ALREADY_REVERSED") {
      return { ok: false, error: "Esta solicitud ya fue revertida anteriormente." };
    }
    if (row?.error_code === "INSCRIPTO_DADO_DE_BAJA") {
      return {
        ok: false,
        error:
          "No se puede revertir esta solicitud porque el participante ya fue dado de baja (la compensación corresponde al circuito de devoluciones).",
      };
    }
    if (row?.error_code === "DEVOLUCION_EXISTENTE") {
      return {
        ok: false,
        error:
          "No se puede revertir esta solicitud porque ya existe una devolución registrada para este participante (se bloquea para evitar doble devolución).",
      };
    }
    if (row?.error_code === "PAGOS_STATE_INCONSISTENT") {
      return {
        ok: false,
        error:
          "Los pagos vinculados a esta solicitud no se encuentran en estado APROBADO y no pueden revertirse automáticamente.",
      };
    }
    if (row?.error_code === "INVALID_STATE") {
      return { ok: false, error: "Solo pueden revertirse solicitudes en estado APROBADA." };
    }
    if (row?.error_code === "SOLICITUD_NOT_FOUND") {
      return { ok: false, error: "No se encontró la solicitud indicada." };
    }
    return { ok: false, error: "No se pudo completar la reversión." };
  }

  revalidatePath("/campamento/admin-general");
  revalidatePath("/campamento/pagos");

  return {
    ok: true,
    reversionMovimientoId: row.reversion_movimiento_id,
    nuevoSaldo: Number(row.nuevo_saldo) || 0,
  };
}
