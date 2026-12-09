"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { createCampamentoClient } from "@/lib/supabase/campamento";
import { verificarAdminGeneralSession } from "@/app/campamento/actions/admin-general-auth";
import { esEtapaRaviolesValida } from "@/config/ravioles";
import { analizarCsvRavioles, normalizarEtapaHistorica } from "@/lib/campamento/saldos";
import type {
  DecisionFilaImportacionRavioles,
  PersonaCampamento,
  PreviewImportacionRavioles,
} from "@/types/campamento";

const MAX_CSV_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_IMPORT_ITEMS = 500;
const PAGE_SIZE = 500;
const MAX_PAGES = 40; // Tope defensivo: 20.000 filas

interface PostgrestErrorLike {
  code?: string;
  message?: string;
}

function esErrorFuncionInexistente(error: PostgrestErrorLike | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "42883" || error.code === "PGRST202") return true;
  const msg = (error.message || "").toLowerCase();
  return (
    msg.includes("could not find the function") ||
    msg.includes("campa_importar_ravioles_historico_atomico")
  );
}

async function fetchAllPaginated<T>(
  fetchPage: (
    from: number,
    to: number,
  ) => PromiseLike<{ data: T[] | null; error: PostgrestErrorLike | null }>,
): Promise<{ ok: true; rows: T[] } | { ok: false; error: PostgrestErrorLike }> {
  const all: T[] = [];
  let reachedEnd = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;
    const { data, error } = await fetchPage(from, to);
    if (error) return { ok: false, error };
    const batch = Array.isArray(data) ? data : [];
    all.push(...batch);
    if (batch.length < PAGE_SIZE) {
      reachedEnd = true;
      break;
    }
  }
  if (!reachedEnd) {
    return {
      ok: false,
      error: {
        code: "PAGINATION_LIMIT_EXCEEDED",
        message: `Se alcanzó el límite máximo de paginación (${MAX_PAGES * PAGE_SIZE} registros) sin confirmar el final de los datos.`,
      },
    };
  }
  return { ok: true, rows: all };
}

function parsearEnteroNoNegativoEstricto(val: unknown): number | null {
  if (typeof val === "number") {
    return Number.isSafeInteger(val) && val >= 0 ? val : null;
  }
  if (typeof val === "string" && /^\d+$/.test(val.trim())) {
    const num = Number(val.trim());
    return Number.isSafeInteger(num) && num >= 0 ? num : null;
  }
  return null;
}

function parsearRespuestaRpcImportacionHistorica(rpcData: unknown): {
  ok: true;
  data: {
    procesados: number;
    personasCreadas: number;
    personasReutilizadas: number;
    acreditados: number;
    omitidosDuplicados: number;
    totalAcreditado: number;
  };
} | { ok: false } {
  let rawRow: unknown;
  if (Array.isArray(rpcData)) {
    if (rpcData.length !== 1) return { ok: false };
    rawRow = rpcData[0];
  } else {
    rawRow = rpcData;
  }

  if (typeof rawRow !== "object" || rawRow === null || Array.isArray(rawRow)) {
    return { ok: false };
  }

  const record = rawRow as Record<string, unknown>;
  const requiredKeys = [
    "procesados",
    "personas_creadas",
    "personas_reutilizadas",
    "acreditados",
    "omitidos_duplicados",
    "total_acreditado",
  ] as const;

  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      return { ok: false };
    }
  }

  const procesados = parsearEnteroNoNegativoEstricto(record.procesados);
  const personasCreadas = parsearEnteroNoNegativoEstricto(record.personas_creadas);
  const personasReutilizadas = parsearEnteroNoNegativoEstricto(record.personas_reutilizadas);
  const acreditados = parsearEnteroNoNegativoEstricto(record.acreditados);
  const omitidosDuplicados = parsearEnteroNoNegativoEstricto(record.omitidos_duplicados);
  const totalAcreditado = parsearEnteroNoNegativoEstricto(record.total_acreditado);

  if (
    procesados === null ||
    personasCreadas === null ||
    personasReutilizadas === null ||
    acreditados === null ||
    omitidosDuplicados === null ||
    totalAcreditado === null
  ) {
    return { ok: false };
  }

  if (acreditados + omitidosDuplicados !== procesados) {
    return { ok: false };
  }

  return {
    ok: true,
    data: {
      procesados,
      personasCreadas,
      personasReutilizadas,
      acreditados,
      omitidosDuplicados,
      totalAcreditado,
    },
  };
}

async function cargarPersonasEIdempotenciasHistoricas(
  supabase: ReturnType<typeof createCampamentoClient>,
): Promise<
  | {
      ok: true;
      personas: PersonaCampamento[];
      idempotencyKeysExistentes: Set<string>;
    }
  | { ok: false; error: string }
> {
  const [personasRes, movsRes] = await Promise.all([
    fetchAllPaginated<PersonaCampamento>((from, to) =>
      supabase
        .from("personas")
        .select("id, created_at, updated_at, dni, apellido, nombre, etapa_referencia")
        .order("id", { ascending: true })
        .range(from, to),
    ),
    fetchAllPaginated<{ idempotency_key: string }>((from, to) =>
      supabase
        .from("saldos_movimientos")
        .select("idempotency_key")
        .eq("categoria", "VENTA_RAVIOLES")
        .order("id", { ascending: true })
        .range(from, to),
    ),
  ]);

  if (!personasRes.ok) {
    console.error("[cargarPersonasEIdempotenciasHistoricas] Error consultando personas.");
    if (personasRes.error.code === "PAGINATION_LIMIT_EXCEEDED") {
      return {
        ok: false,
        error:
          "El padrón de personas superó el límite máximo de paginación sin confirmar el final de los resultados. Operación abortada para evitar datos incompletos.",
      };
    }
    return {
      ok: false,
      error: "No se pudo consultar el padrón de personas en camrevoc-campa.",
    };
  }

  if (!movsRes.ok) {
    console.error("[cargarPersonasEIdempotenciasHistoricas] Error consultando movimientos.");
    if (movsRes.error.code === "PAGINATION_LIMIT_EXCEEDED") {
      return {
        ok: false,
        error:
          "Los movimientos existentes superaron el límite máximo de paginación sin confirmar el final de los resultados. Operación abortada para evitar datos incompletos.",
      };
    }
    return {
      ok: false,
      error: "No se pudieron consultar los movimientos existentes de Ravioles.",
    };
  }

  const idempotencyKeysExistentes = new Set<string>();
  for (const row of movsRes.rows) {
    if (typeof row.idempotency_key === "string" && row.idempotency_key.length > 0) {
      idempotencyKeysExistentes.add(row.idempotency_key);
    }
  }

  return {
    ok: true,
    personas: personasRes.rows,
    idempotencyKeysExistentes,
  };
}

export async function previsualizarImportacionHistoricaRaviolesAction(
  csvText: string,
  periodoExplicito?: string | null,
): Promise<{
  ok: boolean;
  error?: string;
  preview?: PreviewImportacionRavioles;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en Administración de Ravioles." };
  }

  if (typeof csvText !== "string" || csvText.trim().length === 0) {
    return { ok: false, error: "El contenido CSV está vacío." };
  }
  if (Buffer.byteLength(csvText, "utf8") > MAX_CSV_BYTES) {
    return { ok: false, error: "El archivo CSV supera el tamaño máximo permitido (2 MB)." };
  }

  const supabase = createCampamentoClient();
  const baseData = await cargarPersonasEIdempotenciasHistoricas(supabase);
  if (!baseData.ok) {
    return { ok: false, error: baseData.error };
  }

  const analisis = analizarCsvRavioles({
    csvText,
    personas: baseData.personas,
    idempotencyKeysExistentes: baseData.idempotencyKeysExistentes,
    periodoExplicito,
  });

  if (!analisis.ok) {
    return { ok: false, error: analisis.error };
  }

  return { ok: true, preview: analisis.preview };
}

export interface ConfirmarImportacionHistoricaInput {
  csvText: string;
  decisiones: DecisionFilaImportacionRavioles[];
  responsable: string;
  confirmacionExplicita: boolean;
  confirmacionCreacionIdentidades?: boolean;
  periodoExplicito?: string | null;
}

export interface ResumenImportacionHistorica {
  batchId: string;
  periodo: string;
  procesados: number;
  personasCreadas: number;
  personasReutilizadas: number;
  acreditados: number;
  omitidosDuplicados: number;
  excluidosExplicitos: number;
  totalAcreditado: number;
}

export async function confirmarImportacionHistoricaRaviolesAction(
  input: ConfirmarImportacionHistoricaInput,
): Promise<{
  ok: boolean;
  error?: string;
  resumen?: ResumenImportacionHistorica;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en Administración de Ravioles." };
  }

  if (input?.confirmacionExplicita !== true) {
    return {
      ok: false,
      error: "Se requiere confirmación administrativa explícita antes de acreditar los saldos.",
    };
  }

  const responsable =
    typeof input?.responsable === "string" ? input.responsable.trim().slice(0, 120) : "";
  if (responsable.length < 2) {
    return {
      ok: false,
      error: "Ingresá el nombre del responsable (mínimo 2 caracteres).",
    };
  }

  if (!Array.isArray(input?.decisiones) || input.decisiones.length === 0) {
    return {
      ok: false,
      error: "Seleccioná al menos un registro válido para importar.",
    };
  }

  // Re-analizar el CSV 100% en servidor (jamás confiar en importes, DNIs ni personaId del cliente)
  const previewRes = await previsualizarImportacionHistoricaRaviolesAction(
    input.csvText,
    input.periodoExplicito,
  );
  if (!previewRes.ok || !previewRes.preview) {
    return { ok: false, error: previewRes.error || "No se pudo validar el CSV en servidor." };
  }

  const decisionById = new Map<string, DecisionFilaImportacionRavioles>();
  for (const dec of input.decisiones) {
    if (!dec || typeof dec.registroId !== "string" || !dec.registroId.trim()) {
      return { ok: false, error: "Una de las decisiones enviadas no tiene registroId válido." };
    }
    const id = dec.registroId.trim();
    if (decisionById.has(id)) {
      return { ok: false, error: "Se recibieron decisiones duplicadas para el mismo registro." };
    }
    if (dec.accion !== "IMPORTAR" && dec.accion !== "EXCLUIR") {
      return { ok: false, error: "Acción de conciliación inválida." };
    }
    decisionById.set(id, dec);
  }

  const itemsRpc: Array<{
    modo: "EXISTENTE" | "CREAR_PERSONA";
    persona_id: string | null;
    dni: string;
    apellido: string | null;
    nombre: string | null;
    etapa_referencia: string | null;
    importe: number;
    concepto: string;
    categoria: "VENTA_RAVIOLES";
    referencia_origen: string;
    idempotency_key: string;
    metadata: Record<string, unknown>;
  }> = [];

  let excluidosExplicitos = 0;
  const dnisNuevosEnLote = new Set<string>();

  for (const fila of previewRes.preview.filas) {
    const decision = decisionById.get(fila.registroId);
    if (!decision || decision.accion === "EXCLUIR") {
      excluidosExplicitos++;
      continue;
    }

    if (
      !fila.habilitadoParaImportar ||
      !fila.modoIdentidad ||
      !fila.dniNormalizado ||
      !fila.gananciaIndividual ||
      fila.gananciaIndividual <= 0 ||
      !fila.idempotencyKey ||
      !fila.referenciaOrigen
    ) {
      return {
        ok: false,
        error: `La fila #${fila.filaNumero} (${fila.registroId}) no es elegible para importación (${fila.estado}).`,
      };
    }

    let apellidoAlta: string | null = null;
    let nombreAlta: string | null = null;
    let etapaAlta: string | null = null;

    if (fila.modoIdentidad === "CREAR_PERSONA") {
      const rawApellido =
        typeof decision.apellido === "string" && decision.apellido.trim().length > 0
          ? decision.apellido.trim()
          : fila.apellidoPropuesto;
      const rawNombre =
        typeof decision.nombre === "string" && decision.nombre.trim().length > 0
          ? decision.nombre.trim()
          : fila.nombrePropuesto;

      apellidoAlta = rawApellido.trim().slice(0, 120);
      nombreAlta = rawNombre.trim().slice(0, 120);

      if (apellidoAlta.length < 1 || nombreAlta.length < 1) {
        return {
          ok: false,
          error: `Completá apellido y nombre válidos para el alta de identidad en la fila #${fila.filaNumero}.`,
        };
      }

      const rawEtapa =
        decision.etapaReferencia !== undefined ? decision.etapaReferencia : fila.etapaPropuesta;
      if (rawEtapa !== null && rawEtapa !== "") {
        const etapaNorm = normalizarEtapaHistorica(rawEtapa);
        if (!etapaNorm || !esEtapaRaviolesValida(etapaNorm)) {
          return {
            ok: false,
            error: `Etapa inválida en fila #${fila.filaNumero}. Solo se admiten 1ra Etapa a 7ma Etapa (o vacía).`,
          };
        }
        etapaAlta = etapaNorm;
      }

      dnisNuevosEnLote.add(fila.dniNormalizado);
    } else if (!fila.personaId) {
      return {
        ok: false,
        error: `Falta persona_id válido para la fila #${fila.filaNumero}.`,
      };
    }

    const motivoDecision =
      typeof decision.motivo === "string" && decision.motivo.trim().length > 0
        ? decision.motivo.trim().slice(0, 200)
        : null;

    itemsRpc.push({
      modo: fila.modoIdentidad,
      persona_id: fila.modoIdentidad === "EXISTENTE" ? fila.personaId : null,
      dni: fila.dniNormalizado,
      apellido: apellidoAlta,
      nombre: nombreAlta,
      etapa_referencia: etapaAlta,
      importe: fila.gananciaIndividual,
      concepto: `Ganancia histórica venta de ravioles (${previewRes.preview.periodoDetectado})`,
      categoria: "VENTA_RAVIOLES",
      referencia_origen: fila.referenciaOrigen,
      idempotency_key: fila.idempotencyKey,
      metadata: {
        origen: previewRes.preview.origenDescripcion,
        periodo: previewRes.preview.periodoDetectado,
        registro_id: fila.registroId,
        ocurrencia_canonica: fila.ocurrenciaCanonica,
        fila_csv_informativa: fila.filaNumero,
        etapa_referencia: etapaAlta ?? fila.etapaPropuesta ?? (fila.etapaReferencia || null),
        cajas_verdura: fila.cajasVerdura,
        cajas_pollo: fila.cajasPollo,
        total_cajas: fila.totalCajas,
        monto_total_venta: fila.montoTotalVenta,
        fecha_registro_csv: fila.fechaRegistro,
        tipo_clasificacion: fila.estado,
        motivo_decision: motivoDecision,
      },
    });
  }

  if (itemsRpc.length === 0) {
    return {
      ok: false,
      error: "No quedó ninguna fila aprobada para acreditar.",
    };
  }

  if (itemsRpc.length > MAX_IMPORT_ITEMS) {
    return {
      ok: false,
      error: `El lote supera el máximo de ${MAX_IMPORT_ITEMS} ítems por transacción.`,
    };
  }

  if (dnisNuevosEnLote.size > 0 && input.confirmacionCreacionIdentidades !== true) {
    return {
      ok: false,
      error: `El lote incluye ${dnisNuevosEnLote.size} identidad(es) nueva(s) en public.personas. Marcá la confirmación explícita de alta de identidades antes de continuar.`,
    };
  }

  const batchId = `ravioles-hist-${previewRes.preview.periodoDetectado}-${randomUUID().slice(0, 8)}`;
  const supabase = createCampamentoClient();

  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "campa_importar_ravioles_historico_atomico",
    {
      p_items: itemsRpc,
      p_responsable: responsable,
      p_batch_id: batchId,
    },
  );

  if (rpcError) {
    console.error("[confirmarImportacionHistoricaRaviolesAction] Error ejecutando RPC atómica.");
    if (esErrorFuncionInexistente(rpcError)) {
      return {
        ok: false,
        error:
          "Falta aplicar la Migración 8 (docs/sql/2026-campamento-identidad-importador.sql) en camrevoc-campa. No se acreditó ningún registro.",
      };
    }
    return {
      ok: false,
      error:
        "No se pudo completar la importación histórica. Se revirtió la transacción completa (0 personas creadas y 0 créditos acreditados).",
    };
  }

  const parsedRpc = parsearRespuestaRpcImportacionHistorica(rpcData);
  if (!parsedRpc.ok) {
    console.error(
      "[confirmarImportacionHistoricaRaviolesAction] Respuesta vacía o malformada de la RPC atómica.",
    );
    return {
      ok: false,
      error:
        "La base de datos devolvió una respuesta vacía o malformada al confirmar la importación. Verificá el historial antes de reintentar.",
    };
  }

  revalidatePath("/ravioles/admin");
  revalidatePath("/campamento/admin-general");

  return {
    ok: true,
    resumen: {
      batchId,
      periodo: previewRes.preview.periodoDetectado,
      procesados: parsedRpc.data.procesados,
      personasCreadas: parsedRpc.data.personasCreadas,
      personasReutilizadas: parsedRpc.data.personasReutilizadas,
      acreditados: parsedRpc.data.acreditados,
      omitidosDuplicados: parsedRpc.data.omitidosDuplicados,
      excluidosExplicitos,
      totalAcreditado: parsedRpc.data.totalAcreditado,
    },
  };
}
