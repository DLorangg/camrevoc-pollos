"use server";

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { revalidatePath } from "next/cache";
import { createCampamentoClient } from "@/lib/supabase/campamento";
import { verificarAdminGeneralSession } from "./admin-general-auth";
import {
  CATEGORIAS_SALDO_VALIDAS,
  analizarCsvRavioles,
  calcularTotalesSaldo,
  extraerIdempotencyKeysCandidatasRavioles,
  normalizarDniCsv,
} from "@/lib/campamento/saldos";
import type {
  CategoriaMovimientoSaldo,
  MovimientoSaldo,
  PersonaCampamento,
  PreviewImportacionRavioles,
  ResumenSaldoPersona,
  TipoErrorCargaSaldos,
  TipoMovimientoSaldo,
} from "@/types/campamento";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_RAVIOLES_CSV_RELATIVE =
  "private-data/Pedido de Ravioles mayo (respuestas) - Respuestas de formulario 1 (1).csv";
const MAX_CSV_BYTES = 2 * 1024 * 1024; // 2 MB
const POSTGREST_PAGE_SIZE = 1000;
const IDEMPOTENCY_IN_CHUNK_SIZE = 200;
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
    if (row?.error_code === "IDEMPOTENCY_KEY_CONFLICT") {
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

// ─── Importador de CSV de Ganancias de Ravioles (Vista Previa + Confirmación) ─

async function cargarPersonasEIdempotenciasParaPreview(
  supabase: ReturnType<typeof createCampamentoClient>,
  candidateKeys: string[],
): Promise<{
  ok: true;
  personas: PersonaCampamento[];
  idempotencyKeysExistentes: Set<string>;
} | { ok: false; error: string }> {
  const personasRes = await fetchAllRowsPaginated<PersonaCampamento>((from, to) =>
    supabase
      .from("personas")
      .select("id, created_at, dni, apellido, nombre, etapa_referencia")
      .order("id", { ascending: true })
      .range(from, to),
  );

  if (!personasRes.ok) {
    const clasificado = clasificarErrorSupabase(personasRes.error);
    return { ok: false, error: clasificado.mensaje };
  }

  // Consultar únicamente las claves de idempotencia candidatas del CSV actual en chunks (H-04)
  const idempotencyKeysExistentes = new Set<string>();
  for (let i = 0; i < candidateKeys.length; i += IDEMPOTENCY_IN_CHUNK_SIZE) {
    const chunk = candidateKeys.slice(i, i + IDEMPOTENCY_IN_CHUNK_SIZE);
    const { data, error } = await supabase
      .from("saldos_movimientos")
      .select("idempotency_key")
      .in("idempotency_key", chunk);

    if (error) {
      const clasificado = clasificarErrorSupabase(error);
      return { ok: false, error: clasificado.mensaje };
    }

    for (const row of data || []) {
      if (typeof row.idempotency_key === "string") {
        idempotencyKeysExistentes.add(row.idempotency_key);
      }
    }
  }

  return {
    ok: true,
    personas: personasRes.data,
    idempotencyKeysExistentes,
  };
}

export async function previsualizarCsvRaviolesAction(csvText: string): Promise<{
  ok: boolean;
  error?: string;
  preview?: PreviewImportacionRavioles;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  if (typeof csvText !== "string" || csvText.trim().length === 0) {
    return { ok: false, error: "El contenido CSV está vacío." };
  }
  if (Buffer.byteLength(csvText, "utf8") > MAX_CSV_BYTES) {
    return { ok: false, error: "El archivo CSV supera el tamaño máximo permitido (2 MB)." };
  }

  const candidateKeys = extraerIdempotencyKeysCandidatasRavioles(csvText);
  const supabase = createCampamentoClient();
  const baseData = await cargarPersonasEIdempotenciasParaPreview(supabase, candidateKeys);
  if (!baseData.ok) {
    return { ok: false, error: baseData.error };
  }

  const analisis = analizarCsvRavioles({
    csvText,
    personas: baseData.personas,
    idempotencyKeysExistentes: baseData.idempotencyKeysExistentes,
  });

  if (!analisis.ok) {
    return { ok: false, error: analisis.error };
  }

  return { ok: true, preview: analisis.preview };
}

/**
 * Permite previsualizar el CSV local ubicado en `private-data/` exclusivamente
 * desde una sesión autenticada de Admin General en entorno de desarrollo (H-05).
 * Deshabilitada explícitamente en producción.
 */
export async function previsualizarCsvRaviolesLocalAction(): Promise<{
  ok: boolean;
  error?: string;
  csvText?: string;
  preview?: PreviewImportacionRavioles;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado." };
  }

  if (process.env.NODE_ENV === "production") {
    return {
      ok: false,
      error:
        "La lectura directa de archivos locales está deshabilitada en producción. Seleccioná el archivo CSV manualmente.",
    };
  }

  const fullPath = path.resolve(process.cwd(), LOCAL_RAVIOLES_CSV_RELATIVE);
  if (!fs.existsSync(fullPath)) {
    return {
      ok: false,
      error:
        "No se encontró el archivo CSV local en private-data/. Podés cargarlo manualmente con el selector de archivo.",
    };
  }

  const csvText = fs.readFileSync(fullPath, "utf8");
  const res = await previsualizarCsvRaviolesAction(csvText);
  if (!res.ok || !res.preview) {
    return { ok: false, error: res.error };
  }
  return { ok: true, csvText, preview: res.preview };
}

export interface ConfirmarImportacionRaviolesInput {
  csvText: string;
  filasAprobadas: number[];
  responsable?: string;
  confirmacionExplicita: boolean;
}

export async function confirmarImportacionRaviolesAction(
  input: ConfirmarImportacionRaviolesInput,
): Promise<{
  ok: boolean;
  error?: string;
  resumen?: {
    procesados: number;
    acreditados: number;
    omitidosDuplicados: number;
    omitidosNoSeleccionados: number;
    errores: number;
    totalAcreditado: number;
  };
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  if (input?.confirmacionExplicita !== true) {
    return {
      ok: false,
      error: "Se requiere confirmación administrativa explícita antes de acreditar los saldos.",
    };
  }

  if (!Array.isArray(input?.filasAprobadas) || input.filasAprobadas.length === 0) {
    return {
      ok: false,
      error: "Seleccioná al menos un registro válido para acreditar.",
    };
  }

  // Re-analizar el CSV completamente en servidor (nunca confiar en importes ni personaId enviados por cliente)
  const previewRes = await previsualizarCsvRaviolesAction(input.csvText);
  if (!previewRes.ok || !previewRes.preview) {
    return { ok: false, error: previewRes.error || "No se pudo validar el CSV." };
  }

  const aprobadasSet = new Set(input.filasAprobadas.filter((n) => Number.isInteger(n)));
  const itemsParaImportar: Array<{
    persona_id: string;
    importe: number;
    concepto: string;
    categoria: "VENTA_RAVIOLES";
    referencia_origen: string;
    idempotency_key: string;
    metadata: Record<string, unknown>;
  }> = [];

  let omitidosNoSeleccionados = 0;
  let errores = 0;

  for (const fila of previewRes.preview.filas) {
    const fueSeleccionada = aprobadasSet.has(fila.filaNumero);
    if (!fueSeleccionada) {
      omitidosNoSeleccionados++;
      continue;
    }

    const puedeAcreditarse =
      (fila.estado === "COINCIDENCIA_EXACTA" ||
        fila.estado === "COINCIDENCIA_DUDOSA" ||
        fila.estado === "DNI_DUPLICADO") &&
      fila.personaId &&
      fila.gananciaIndividual &&
      fila.gananciaIndividual > 0 &&
      fila.referenciaOrigen &&
      fila.idempotencyKey;

    if (!puedeAcreditarse) {
      errores++;
      continue;
    }

    itemsParaImportar.push({
      persona_id: fila.personaId!,
      importe: fila.gananciaIndividual!,
      concepto: "Ganancia por venta de ravioles",
      categoria: "VENTA_RAVIOLES",
      referencia_origen: fila.referenciaOrigen!,
      idempotency_key: fila.idempotencyKey!,
      metadata: {
        origen: previewRes.preview.origenDescripcion,
        periodo: previewRes.preview.periodoDetectado,
        fila_csv: fila.filaNumero,
        etapa_referencia: fila.etapaReferencia || null,
        cajas_verdura: fila.cajasVerdura,
        cajas_pollo: fila.cajasPollo,
        total_cajas: fila.totalCajas,
        monto_total_venta: fila.montoTotalVenta,
        fecha_registro_csv: fila.fechaRegistro,
        tipo_coincidencia: fila.estado,
      },
    });
  }

  if (itemsParaImportar.length === 0) {
    return {
      ok: false,
      error: "Ninguna de las filas seleccionadas es válida para acreditar.",
    };
  }

  const responsable =
    typeof input.responsable === "string" && input.responsable.trim().length >= 2
      ? input.responsable.trim().slice(0, 120)
      : "Admin General";

  const batchId = `ravioles-${previewRes.preview.periodoDetectado}-${randomUUID().slice(0, 8)}`;
  const supabase = createCampamentoClient();

  const { data: rpcData, error: rpcError } = await supabase.rpc("campa_importar_lote_saldos", {
    p_items: itemsParaImportar,
    p_responsable: responsable,
    p_batch_id: batchId,
  });

  if (rpcError) {
    console.error("[confirmarImportacionRaviolesAction] Error ejecutando RPC de importación.");
    if (String(rpcError.message || "").includes("IDEMPOTENCY_KEY_CONFLICT")) {
      return {
        ok: false,
        error:
          "Conflicto de idempotencia entre personas detectado durante el lote. No se acreditó ningún registro.",
      };
    }
    return {
      ok: false,
      error: "No se pudo completar la importación de saldos. No se acreditó ningún registro.",
    };
  }

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  revalidatePath("/campamento/admin-general");

  return {
    ok: true,
    resumen: {
      procesados: Number(row?.procesados) || itemsParaImportar.length,
      acreditados: Number(row?.acreditados) || 0,
      omitidosDuplicados: Number(row?.omitidos_duplicados) || 0,
      omitidosNoSeleccionados,
      errores,
      totalAcreditado: Number(row?.total_acreditado) || 0,
    },
  };
}
