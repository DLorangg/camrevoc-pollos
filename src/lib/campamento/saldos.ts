/**
 * Lógica pura de saldos a favor por persona e importación histórica de CSV de Ravioles.
 *
 * Principios:
 * - Saldo disponible = SUM(CREDITO) - SUM(DEBITO) (enteros en ARS).
 * - Identidad canónica en `public.personas` (desacoplada de `public.inscriptos`):
 *   la planilla histórica conciliada es fuente de verdad para los vendedores de Ravioles;
 *   si el DNI verificado aún no existe en `public.personas`, se habilita el alta explícita
 *   de su identidad canónica sin crear inscripciones ficticias al campamento.
 * - Claves de idempotencia `v2` 100% deterministas e independientes del orden físico
 *   o número de fila del CSV, incluso ante registros completamente idénticos.
 * - Cada operación económica legítima conserva su propia trazabilidad (`idempotency_key`
 *   y `referencia_origen` propios), incluso cuando varias filas corresponden al mismo DNI.
 * - Importe de Ravioles tomado exclusivamente de la columna `Ganacia para c/u`.
 * - Cero logging ni hardcodeo de datos personales (DNI o nombres reales).
 */

import { createHash } from "node:crypto";
import type {
  EstadoCoincidenciaRavioles,
  FilaPreviewRavioles,
  ModoIdentidadImportacionRavioles,
  MovimientoSaldo,
  PersonaCampamento,
  PreviewImportacionRavioles,
} from "@/types/campamento";

export const CATEGORIAS_SALDO_VALIDAS = [
  "VENTA_RAVIOLES",
  "CAMPAMENTO",
  "DEVOLUCION",
  "BUZOS",
  "OTRO",
] as const;

const ETAPAS_HISTORICAS_VALIDAS: Readonly<Record<string, string>> = {
  "1": "1ra Etapa",
  "1ra": "1ra Etapa",
  "1ra etapa": "1ra Etapa",
  "primera": "1ra Etapa",
  "primera etapa": "1ra Etapa",
  "2": "2da Etapa",
  "2da": "2da Etapa",
  "2da etapa": "2da Etapa",
  "segunda": "2da Etapa",
  "segunda etapa": "2da Etapa",
  "3": "3ra Etapa",
  "3ra": "3ra Etapa",
  "3ra etapa": "3ra Etapa",
  "tercera": "3ra Etapa",
  "tercera etapa": "3ra Etapa",
  "4": "4ta Etapa",
  "4ta": "4ta Etapa",
  "4ta etapa": "4ta Etapa",
  "cuarta": "4ta Etapa",
  "cuarta etapa": "4ta Etapa",
  "5": "5ta Etapa",
  "5ta": "5ta Etapa",
  "5ta etapa": "5ta Etapa",
  "quinta": "5ta Etapa",
  "quinta etapa": "5ta Etapa",
  "6": "6ta Etapa",
  "6ta": "6ta Etapa",
  "6ta etapa": "6ta Etapa",
  "sexta": "6ta Etapa",
  "sexta etapa": "6ta Etapa",
  "7": "7ma Etapa",
  "7ma": "7ma Etapa",
  "7ma etapa": "7ma Etapa",
  "septima": "7ma Etapa",
  "septima etapa": "7ma Etapa",
};

const MARCADORES_EXCLUSION_CSV = [
  "excluido",
  "excluida",
  "excluir",
  "omitir",
  "omitido",
  "no importar",
  "no_importar",
  "pendiente",
  "pendiente identificacion",
  "pendiente_identificacion",
  "anonimo",
  "fallecido",
  "fallecida",
  "fallecimiento",
  "baja",
] as const;

export function calcularTotalesSaldo(movimientos: Pick<MovimientoSaldo, "tipo" | "importe">[]): {
  totalCreditos: number;
  totalDebitos: number;
  saldoDisponible: number;
} {
  let totalCreditos = 0;
  let totalDebitos = 0;

  for (const m of movimientos) {
    const imp = Math.trunc(Number(m.importe) || 0);
    if (imp <= 0) continue;
    if (m.tipo === "CREDITO") totalCreditos += imp;
    else if (m.tipo === "DEBITO") totalDebitos += imp;
  }

  return {
    totalCreditos,
    totalDebitos,
    saldoDisponible: totalCreditos - totalDebitos,
  };
}

/**
 * Normaliza un DNI proveniente de CSV/planillas:
 * - Elimina decimales `.0` / `,0` exportados por Excel/Google Sheets.
 * - Rechaza notación científica (ej: `4.5E+07`) para evitar pérdida silenciosa de dígitos.
 * - Remueve puntos, espacios y guiones; exige exactamente entre 7 y 9 dígitos numéricos.
 */
export function normalizarDniCsv(raw: unknown): {
  ok: boolean;
  dni: string | null;
  motivo?: string;
} {
  if (typeof raw !== "string" && typeof raw !== "number") {
    return { ok: false, dni: null, motivo: "DNI vacío" };
  }
  const str = String(raw).trim();
  if (!str) {
    return { ok: false, dni: null, motivo: "DNI vacío" };
  }
  if (/[eE][+-]?\d+/.test(str)) {
    return {
      ok: false,
      dni: null,
      motivo: "DNI en notación científica (riesgo de pérdida de dígitos)",
    };
  }
  const sinDecimalCero = str.replace(/[.,]0+$/, "");
  if (/^\d+[.,]\d+$/.test(sinDecimalCero) && !/^\d{1,3}(\.\d{3})+$/.test(sinDecimalCero)) {
    return { ok: false, dni: null, motivo: "DNI con decimales no nulos" };
  }
  const soloDigitos = sinDecimalCero.replace(/[\s.\-]/g, "");
  if (!/^[0-9]{7,9}$/.test(soloDigitos)) {
    return { ok: false, dni: null, motivo: "Formato de DNI inválido (debe tener 7 a 9 dígitos)" };
  }
  return { ok: true, dni: soloDigitos };
}

/**
 * Normaliza una etapa del CSV a `1ra Etapa`..`7ma Etapa` o `null`.
 * Cualquier valor de rol ("Animadores", "Coordinación") o vacío retorna `null`.
 */
export function normalizarEtapaHistorica(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return null;
  return ETAPAS_HISTORICAS_VALIDAS[clean] || null;
}

/**
 * Propone separación inicial editable de `apellido` y `nombre` a partir de columnas
 * dedicadas o de un campo único `Nombre y apellido`.
 */
export function proponerApellidoYNombreCsv(params: {
  nombreCsv: string;
  apellidoCol?: string;
  nombreCol?: string;
}): { apellido: string; nombre: string } {
  const apCol = (params.apellidoCol || "").replace(/\s+/g, " ").trim();
  const nomCol = (params.nombreCol || "").replace(/\s+/g, " ").trim();
  if (apCol && nomCol) {
    return { apellido: apCol.slice(0, 120), nombre: nomCol.slice(0, 120) };
  }

  const raw = (params.nombreCsv || "").replace(/\s+/g, " ").trim();
  if (!raw) return { apellido: "", nombre: "" };

  // Formato "Apellido, Nombre"
  if (raw.includes(",")) {
    const [ap, ...rest] = raw.split(",").map((s) => s.trim());
    return {
      apellido: (ap || "").slice(0, 120),
      nombre: rest.join(" ").trim().slice(0, 120),
    };
  }

  const tokens = raw.split(" ").filter(Boolean);
  if (tokens.length === 1) {
    return { apellido: "", nombre: tokens[0].slice(0, 120) };
  }
  if (tokens.length === 2) {
    return {
      nombre: tokens[0].slice(0, 120),
      apellido: tokens[1].slice(0, 120),
    };
  }
  // 3+ tokens: primer token como nombre y el resto como apellido (editable por el operador)
  return {
    nombre: tokens[0].slice(0, 120),
    apellido: tokens.slice(1).join(" ").slice(0, 120),
  };
}

/**
 * Parsea un importe monetario entero en ARS (ej: "$54.900", "$9.150", "24400", "24400,00").
 * Rechaza valores negativos, cero, no numéricos o con centavos distintos de cero.
 */
export function parsearImporteEnteroArs(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) return null;
    return raw;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let clean = trimmed.replace(/[$\s]/g, "");
  if (clean.startsWith("-") || /[eE]/.test(clean)) return null;

  if (/^\d{1,3}(\.\d{3})+(,0+)?$/.test(clean)) {
    clean = clean.replace(/\./g, "").replace(/,0+$/, "");
  } else if (/^\d+(,0+|\.0+)?$/.test(clean)) {
    clean = clean.replace(/(,0+|\.0+)$/, "");
  } else {
    return null;
  }

  const num = Number(clean);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num;
}

export function parsearEnteroOpcional(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const clean = s.replace(/[.,]0+$/, "");
  if (!/^\d+$/.test(clean)) return null;
  const n = Number(clean);
  return Number.isSafeInteger(n) ? n : null;
}

function normalizarTextoClave(str: string): string {
  return str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function normalizarTextoTokens(str: string): string[] {
  return str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

/**
 * Contrasta el nombre del CSV contra el nombre + apellido de la persona encontrada por DNI.
 */
export function evaluarCoincidenciaNombre(
  nombreCsv: string,
  persona: Pick<PersonaCampamento, "apellido" | "nombre">,
): "EXACTA" | "DUDOSA" {
  const csvTokens = normalizarTextoTokens(nombreCsv);
  if (csvTokens.length === 0) return "DUDOSA";

  const apellidoTokens = normalizarTextoTokens(persona.apellido);
  const nombreTokens = normalizarTextoTokens(persona.nombre);
  const sysSet = new Set([...apellidoTokens, ...nombreTokens]);

  const matches = csvTokens.filter((t) => sysSet.has(t));
  const tieneApellido = apellidoTokens.some((t) => csvTokens.includes(t));

  if (tieneApellido && matches.length >= Math.min(2, csvTokens.length)) {
    return "EXACTA";
  }
  if (matches.length >= 2 && matches.length / csvTokens.length >= 0.6) {
    return "EXACTA";
  }
  return "DUDOSA";
}

/**
 * Parser CSV compatible con RFC 4180 (soporta saltos de línea y comillas dentro de celdas).
 */
export function parseCsvRfc4180(text: string): string[][] {
  const cleanText = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    if (inQuotes) {
      if (ch === '"' && cleanText[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (cleanText[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

/**
 * Construye la huella canónica base de una operación histórica (independiente de fila).
 */
export function construirHuellaBaseOperacionRavioles(params: {
  periodo: string;
  dniNormalizado: string;
  importe: number;
  fechaRegistro?: string | null;
  cajasPollo?: number | null;
  cajasVerdura?: number | null;
  totalCajas?: number | null;
}): string {
  const fechaNorm = normalizarTextoClave(params.fechaRegistro || "");
  const cajasNorm = `p:${params.cajasPollo ?? ""}|v:${params.cajasVerdura ?? ""}|t:${params.totalCajas ?? ""}`;
  return `saldos_ravioles.v2|${params.periodo}|dni:${params.dniNormalizado}|importe:${params.importe}|fecha:${fechaNorm}|cajas:${cajasNorm}`;
}

/**
 * Clave de idempotencia v2: 100% determinista e independiente del número de fila físico.
 * Para registros con misma huella base, `ocurrenciaCanonica` se asigna sobre un orden
 * puramente dependiente del contenido canónico (jamás de `filaNumero`), de modo que
 * cualquier permutación del CSV produce exactamente el mismo conjunto de claves.
 */
export function generarIdempotencyKeyRaviolesHistorico(params: {
  periodo: string;
  dniNormalizado: string;
  importe: number;
  fechaRegistro?: string | null;
  cajasPollo?: number | null;
  cajasVerdura?: number | null;
  totalCajas?: number | null;
  ocurrenciaCanonica?: number;
}): {
  idempotencyKey: string;
  referenciaOrigen: string;
  registroId: string;
  keyHash: string;
} {
  const occ =
    typeof params.ocurrenciaCanonica === "number" &&
    Number.isInteger(params.ocurrenciaCanonica) &&
    params.ocurrenciaCanonica >= 1
      ? params.ocurrenciaCanonica
      : 1;
  const base = construirHuellaBaseOperacionRavioles(params);
  const fullSig = occ > 1 ? `${base}|occ:${occ}` : base;
  const keyHash = createHash("sha256").update(fullSig, "utf8").digest("hex").slice(0, 40);

  return {
    keyHash,
    idempotencyKey: `ravioles-hist:${params.periodo}:${keyHash}`,
    referenciaOrigen: `ravioles-hist:${params.periodo}:dni:${params.dniNormalizado}:${keyHash.slice(0, 8)}`,
    registroId: `reg:${keyHash.slice(0, 20)}`,
  };
}

/**
 * Extrae el período canónico `YYYY-MM` desde una fecha `DD/MM/YYYY` (con hora opcional)
 * o ISO `YYYY-MM-DD`, validando que corresponda a una fecha de calendario real.
 */
export function extraerPeriodoDesdeFecha(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let year: number;
  let month: number;
  let day: number;

  const isoMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]);
    day = Number(isoMatch[3]);
  } else {
    const arMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+.*)?$/);
    if (!arMatch) return null;
    day = Number(arMatch[1]);
    month = Number(arMatch[2]);
    year = Number(arMatch[3]);
  }

  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

export function normalizarPeriodoExplicito(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(\d{4})-(0[1-9]|1[0-2])$/);
  if (!match) return null;
  const year = Number(match[1]);
  if (year < 2000 || year > 2100) return null;
  return `${match[1]}-${match[2]}`;
}

function detectarPeriodoUnicoImportable(
  fechasImportables: Array<{ filaNumero: number; fecha: string | null }>,
  periodoExplicito?: string | null,
): { ok: true; periodo: string } | { ok: false; error: string } {
  const tienePeriodoExplicito =
    typeof periodoExplicito === "string" && periodoExplicito.trim().length > 0;
  const periodoExplicitoNorm = tienePeriodoExplicito
    ? normalizarPeriodoExplicito(periodoExplicito)
    : null;

  if (tienePeriodoExplicito && !periodoExplicitoNorm) {
    return {
      ok: false,
      error: "El período explícito indicado no es válido. Usá el formato YYYY-MM (por ejemplo, 2026-05).",
    };
  }

  const periodos = new Set<string>();
  const filasFechaInvalida: number[] = [];

  for (const entry of fechasImportables) {
    if (!entry.fecha || !entry.fecha.trim()) continue;
    const periodo = extraerPeriodoDesdeFecha(entry.fecha);
    if (!periodo) {
      filasFechaInvalida.push(entry.filaNumero);
    } else {
      periodos.add(periodo);
    }
  }

  if (filasFechaInvalida.length > 0) {
    const detalleFilas = filasFechaInvalida.map((n) => `#${n}`).join(", ");
    return {
      ok: false,
      error: `Se detectaron fechas inválidas en fila(s) importable(s): ${detalleFilas}. Corregilas (formato DD/MM/YYYY o YYYY-MM-DD) antes de importar.`,
    };
  }

  if (periodos.size > 1) {
    const lista = Array.from(periodos).sort();
    return {
      ok: false,
      error: `El CSV contiene filas importables de más de un período (${lista.join(", ")}). Separalo en un archivo por período antes de importar.`,
    };
  }

  if (periodos.size === 1) {
    const periodoCsv = Array.from(periodos)[0];
    if (periodoExplicitoNorm && periodoExplicitoNorm !== periodoCsv) {
      return {
        ok: false,
        error: `El período explícito (${periodoExplicitoNorm}) no coincide con el período detectado en el CSV (${periodoCsv}).`,
      };
    }
    return { ok: true, periodo: periodoCsv };
  }

  if (periodoExplicitoNorm) {
    return { ok: true, periodo: periodoExplicitoNorm };
  }

  return {
    ok: false,
    error:
      "No se encontraron fechas válidas en las filas importables. Cargá fechas válidas en el CSV o indicá un período explícito (YYYY-MM) antes de importar.",
  };
}

function esFilaResumenPie(row: string[], idxTotal: number): boolean {
  const totalCell = (row[idxTotal] || "").trim().toLowerCase();
  if (!totalCell) return false;
  return (
    totalCell.includes("pagar a la fabrica") ||
    totalCell.includes("ganancia total") ||
    totalCell.includes("usado en el bingo") ||
    totalCell === "saldo"
  );
}

function esMarcadorExclusionCsv(estadoCsv: string): boolean {
  const norm = normalizarTextoClave(estadoCsv);
  if (!norm) return false;
  return MARCADORES_EXCLUSION_CSV.some((m) => norm === m || norm.includes(m));
}

interface ParsedCsvRowInternal {
  filaNumero: number;
  dniOriginal: string;
  dniNormRes: { ok: boolean; dni: string | null; motivo?: string };
  nombreCsv: string;
  apellidoCol: string;
  nombreCol: string;
  etapaReferencia: string;
  etapaPropuesta: string | null;
  fechaRegistro: string | null;
  cajasVerdura: number | null;
  cajasPollo: number | null;
  totalCajas: number | null;
  montoTotalVenta: number | null;
  gananciaIndividual: number | null;
  estadoCsv: string;
  motivoCsv: string;
  esResumenPie: boolean;
  excluidaEnCsv: boolean;
  canonicalTieBreaker: string;
  baseSignature: string | null;
  ocurrenciaCanonica: number;
}

/**
 * Analiza un CSV histórico conciliado de venta de ravioles contra `public.personas`:
 * - La planilla histórica es fuente de verdad para los vendedores de Ravioles.
 * - Si el DNI verificado no existe en `public.personas`, se clasifica como
 *   `ALTA_NUEVA_IDENTIDAD` (habilitado para crear identidad sin inscripción).
 * - Claves `idempotencyKey`, `referenciaOrigen` y `registroId` son 100% independientes
 *   del orden físico y número de fila del CSV.
 */
export function analizarCsvRavioles(params: {
  csvText: string;
  personas: PersonaCampamento[];
  idempotencyKeysExistentes?: Set<string>;
  periodoExplicito?: string | null;
}): { ok: true; preview: PreviewImportacionRavioles } | { ok: false; error: string } {
  const rows = parseCsvRfc4180(params.csvText);
  if (rows.length < 2) {
    return { ok: false, error: "El archivo CSV no contiene encabezados o filas de datos." };
  }

  const headers = rows[0].map((h) => h.trim());
  const idxDni = headers.findIndex((h) => /^dni$/i.test(h));
  const idxFecha = headers.findIndex((h) => /marca temporal|fecha/i.test(h));
  const idxNombreCompleto = headers.findIndex((h) => /nombre y apellido/i.test(h));
  const idxApellidoCol = headers.findIndex((h) => /^apellido$/i.test(h));
  const idxNombreCol = headers.findIndex((h) => /^nombre$/i.test(h));
  const idxEtapa = headers.findIndex((h) => /^etapa$/i.test(h));
  const idxVerdura = headers.findIndex((h) => /verdura/i.test(h));
  const idxPollo = headers.findIndex((h) => /pollo/i.test(h));
  const idxTotal = headers.findIndex((h) => /^total$/i.test(h));
  const idxMonto = headers.findIndex((h) => /^monto$/i.test(h));
  const idxGanancia = headers.findIndex((h) => /ganan?cia\s+para\s+c\/u/i.test(h));
  const idxEstadoCsv = headers.findIndex((h) =>
    /^(estado(\s+conciliaci[oó]n)?|decisi[oó]n|exclusi[oó]n|conciliaci[oó]n)$/i.test(h),
  );
  const idxMotivoCsv = headers.findIndex((h) =>
    /^(motivo(\s+decisi[oó]n)?|observaciones|nota)$/i.test(h),
  );

  const tieneIdentificacionNombre =
    idxNombreCompleto >= 0 || (idxApellidoCol >= 0 && idxNombreCol >= 0);

  if (idxDni < 0 || !tieneIdentificacionNombre || idxGanancia < 0) {
    return {
      ok: false,
      error:
        "Faltan columnas obligatorias en el CSV (se requieren: DNI, Nombre y apellido [o Apellido + Nombre] y Ganacia para c/u).",
    };
  }

  const dataRows = rows.slice(1);

  // Indexar personas existentes por DNI normalizado
  const personasPorDni = new Map<string, PersonaCampamento[]>();
  for (const p of params.personas) {
    const norm = normalizarDniCsv(p.dni);
    if (!norm.ok || !norm.dni) continue;
    const arr = personasPorDni.get(norm.dni) || [];
    arr.push(p);
    personasPorDni.set(norm.dni, arr);
  }

  // 1ra pasada: parsear todas las filas y construir tie-breakers puramente de contenido
  const parsed: ParsedCsvRowInternal[] = dataRows.map((r, i) => {
    const filaNumero = i + 2;
    const dniOriginal = (r[idxDni] || "").trim();
    const apellidoCol = idxApellidoCol >= 0 ? (r[idxApellidoCol] || "").trim() : "";
    const nombreCol = idxNombreCol >= 0 ? (r[idxNombreCol] || "").trim() : "";
    const nombreCsv =
      idxNombreCompleto >= 0 && (r[idxNombreCompleto] || "").trim()
        ? (r[idxNombreCompleto] || "").trim()
        : [nombreCol, apellidoCol].filter(Boolean).join(" ").trim();
    const etapaReferencia = idxEtapa >= 0 ? (r[idxEtapa] || "").trim() : "";
    const etapaPropuesta = normalizarEtapaHistorica(etapaReferencia);
    const fechaRegistro = idxFecha >= 0 ? (r[idxFecha] || "").trim() || null : null;
    const cajasVerdura = idxVerdura >= 0 ? parsearEnteroOpcional(r[idxVerdura]) : null;
    const cajasPollo = idxPollo >= 0 ? parsearEnteroOpcional(r[idxPollo]) : null;
    const totalCajas = idxTotal >= 0 ? parsearEnteroOpcional(r[idxTotal]) : null;
    const montoTotalVenta = idxMonto >= 0 ? parsearImporteEnteroArs(r[idxMonto]) : null;
    const gananciaIndividual = parsearImporteEnteroArs(r[idxGanancia]);
    const estadoCsv = idxEstadoCsv >= 0 ? (r[idxEstadoCsv] || "").trim() : "";
    const motivoCsv = idxMotivoCsv >= 0 ? (r[idxMotivoCsv] || "").trim() : "";
    const esResumenPie = idxTotal >= 0 && esFilaResumenPie(r, idxTotal);
    const excluidaEnCsv = esMarcadorExclusionCsv(estadoCsv);
    const dniNormRes = normalizarDniCsv(dniOriginal);

    const canonicalTieBreaker = [
      normalizarTextoClave(nombreCsv),
      normalizarTextoClave(apellidoCol),
      normalizarTextoClave(nombreCol),
      normalizarTextoClave(etapaReferencia),
      String(montoTotalVenta ?? ""),
      normalizarTextoClave(estadoCsv),
      normalizarTextoClave(motivoCsv),
    ].join("|");

    return {
      filaNumero,
      dniOriginal,
      dniNormRes,
      nombreCsv,
      apellidoCol,
      nombreCol,
      etapaReferencia,
      etapaPropuesta,
      fechaRegistro,
      cajasVerdura,
      cajasPollo,
      totalCajas,
      montoTotalVenta,
      gananciaIndividual,
      estadoCsv,
      motivoCsv,
      esResumenPie,
      excluidaEnCsv,
      canonicalTieBreaker,
      baseSignature: null,
      ocurrenciaCanonica: 1,
    };
  });

  // Detectar período único únicamente sobre filas importables:
  // rechaza cualquier fecha no vacía inválida, múltiples períodos y ausencia total
  // de fechas sin período explícito confirmado.
  const fechasImportables: Array<{ filaNumero: number; fecha: string | null }> = [];
  for (const item of parsed) {
    const esOperacionValida =
      !item.esResumenPie &&
      !item.excluidaEnCsv &&
      item.dniNormRes.ok &&
      Boolean(item.dniNormRes.dni) &&
      Boolean(item.gananciaIndividual && item.gananciaIndividual > 0);
    if (esOperacionValida) {
      fechasImportables.push({ filaNumero: item.filaNumero, fecha: item.fechaRegistro });
    }
  }

  const periodoRes = detectarPeriodoUnicoImportable(fechasImportables, params.periodoExplicito);
  if (!periodoRes.ok) {
    return { ok: false, error: periodoRes.error };
  }
  const periodoDetectado = periodoRes.periodo;

  // Asignar baseSignature ahora con el período único verificado
  for (const item of parsed) {
    const esOperacionValida =
      !item.esResumenPie &&
      !item.excluidaEnCsv &&
      item.dniNormRes.ok &&
      Boolean(item.dniNormRes.dni) &&
      Boolean(item.gananciaIndividual && item.gananciaIndividual > 0);

    item.baseSignature = esOperacionValida
      ? construirHuellaBaseOperacionRavioles({
          periodo: periodoDetectado,
          dniNormalizado: item.dniNormRes.dni!,
          importe: item.gananciaIndividual!,
          fechaRegistro: item.fechaRegistro,
          cajasPollo: item.cajasPollo,
          cajasVerdura: item.cajasVerdura,
          totalCajas: item.totalCajas,
        })
      : null;
  }

  // 2da pasada: asignar ocurrenciaCanonica de forma 100% independiente del orden físico del CSV.
  // Se ordenan los ítems de cada grupo con igual baseSignature estrictamente por canonicalTieBreaker.
  // Si dos filas son 100% idénticas en todo su contenido, el multiconjunto de claves {occ=1..N}
  // es matemáticamente invariante ante cualquier permutación del CSV.
  const gruposPorBase = new Map<string, ParsedCsvRowInternal[]>();
  const gruposInvalidos = new Map<string, ParsedCsvRowInternal[]>();

  for (const item of parsed) {
    if (item.baseSignature) {
      const grp = gruposPorBase.get(item.baseSignature) || [];
      grp.push(item);
      gruposPorBase.set(item.baseSignature, grp);
    } else {
      const invKey = [
        normalizarTextoClave(item.dniOriginal),
        normalizarTextoClave(item.nombreCsv),
        String(item.gananciaIndividual ?? ""),
        normalizarTextoClave(item.fechaRegistro || ""),
        item.canonicalTieBreaker,
      ].join("|");
      const grp = gruposInvalidos.get(invKey) || [];
      grp.push(item);
      gruposInvalidos.set(invKey, grp);
    }
  }

  for (const grp of gruposPorBase.values()) {
    grp.sort((a, b) => a.canonicalTieBreaker.localeCompare(b.canonicalTieBreaker));
    for (let idx = 0; idx < grp.length; idx++) {
      grp[idx].ocurrenciaCanonica = idx + 1;
    }
  }

  for (const grp of gruposInvalidos.values()) {
    grp.sort((a, b) => a.canonicalTieBreaker.localeCompare(b.canonicalTieBreaker));
    for (let idx = 0; idx < grp.length; idx++) {
      grp[idx].ocurrenciaCanonica = idx + 1;
    }
  }

  // Contar cuántas filas válidas (no excluidas) tiene cada DNI dentro del CSV
  const conteoDniValidosCsv = new Map<string, number>();
  for (const item of parsed) {
    if (item.baseSignature && item.dniNormRes.dni) {
      conteoDniValidosCsv.set(
        item.dniNormRes.dni,
        (conteoDniValidosCsv.get(item.dniNormRes.dni) || 0) + 1,
      );
    }
  }

  const existentesSet = params.idempotencyKeysExistentes || new Set<string>();
  const filas: FilaPreviewRavioles[] = [];

  const conteos = {
    coincidenciaExacta: 0,
    coincidenciaDudosa: 0,
    altaNuevaIdentidad: 0,
    multipleRegistroMismoDni: 0,
    excluidoOInvalido: 0,
    yaAcreditados: 0,
  };
  let totalImporteExactas = 0;
  let totalImporteAltasNuevas = 0;
  let totalImporteDudosas = 0;
  let totalImporteMultiplesDni = 0;

  for (const item of parsed) {
    const propuesta = proponerApellidoYNombreCsv({
      nombreCsv: item.nombreCsv,
      apellidoCol: item.apellidoCol,
      nombreCol: item.nombreCol,
    });

    let estado: EstadoCoincidenciaRavioles;
    let modoIdentidad: ModoIdentidadImportacionRavioles | null = null;
    let motivo = "";
    let personaId: string | null = null;
    let personaNombreSistema: string | null = null;
    let referenciaOrigen: string | null = null;
    let idempotencyKey: string | null = null;
    let registroId = "";
    let yaAcreditado = false;
    let habilitadoParaImportar = false;
    let seleccionablePorDefecto = false;

    if (item.esResumenPie) {
      estado = "EXCLUIDO_O_INVALIDO";
      motivo = "Fila de resumen/pie de planilla (excluida automáticamente).";
      conteos.excluidoOInvalido++;
    } else if (item.excluidaEnCsv) {
      estado = "EXCLUIDO_O_INVALIDO";
      motivo = item.motivoCsv
        ? `Excluida en planilla conciliada (${item.estadoCsv}): ${item.motivoCsv}`
        : `Excluida explícitamente en planilla conciliada (${item.estadoCsv}).`;
      conteos.excluidoOInvalido++;
    } else if (!item.dniNormRes.ok || !item.dniNormRes.dni) {
      estado = "EXCLUIDO_O_INVALIDO";
      motivo = `${item.dniNormRes.motivo || "DNI inválido"} (excluida: no se infiere identidad sin DNI verificado).`;
      conteos.excluidoOInvalido++;
    } else if (!item.gananciaIndividual || item.gananciaIndividual <= 0) {
      estado = "EXCLUIDO_O_INVALIDO";
      motivo = "Importe inválido o vacío en columna «Ganacia para c/u».";
      conteos.excluidoOInvalido++;
    } else {
      const dni = item.dniNormRes.dni;
      const keys = generarIdempotencyKeyRaviolesHistorico({
        periodo: periodoDetectado,
        dniNormalizado: dni,
        importe: item.gananciaIndividual,
        fechaRegistro: item.fechaRegistro,
        cajasPollo: item.cajasPollo,
        cajasVerdura: item.cajasVerdura,
        totalCajas: item.totalCajas,
        ocurrenciaCanonica: item.ocurrenciaCanonica,
      });

      idempotencyKey = keys.idempotencyKey;
      referenciaOrigen = keys.referenciaOrigen;
      registroId = keys.registroId;
      yaAcreditado = existentesSet.has(idempotencyKey);
      if (yaAcreditado) conteos.yaAcreditados++;

      const candidatas = personasPorDni.get(dni) || [];
      const esMultiFilaMismoDni = (conteoDniValidosCsv.get(dni) || 0) > 1;

      if (candidatas.length > 1) {
        estado = "EXCLUIDO_O_INVALIDO";
        motivo = "Anomalía: múltiples registros en public.personas comparten el mismo DNI.";
        conteos.excluidoOInvalido++;
      } else if (candidatas.length === 1) {
        const persona = candidatas[0];
        personaId = persona.id;
        personaNombreSistema = `${persona.apellido}, ${persona.nombre}`;
        modoIdentidad = "EXISTENTE";
        habilitadoParaImportar = true;

        const matchNombre = evaluarCoincidenciaNombre(item.nombreCsv, persona);
        if (esMultiFilaMismoDni) {
          estado = "MULTIPLE_REGISTRO_MISMO_DNI";
          motivo = yaAcreditado
            ? "Múltiple operación para este DNI ya acreditada (se omitirá por idempotencia)."
            : "Múltiple registro para el mismo DNI en el CSV; reutiliza persona existente con trazabilidad independiente.";
          conteos.multipleRegistroMismoDni++;
          if (!yaAcreditado) totalImporteMultiplesDni += item.gananciaIndividual;
          seleccionablePorDefecto = false;
        } else if (matchNombre === "EXACTA") {
          estado = "COINCIDENCIA_EXACTA";
          motivo = yaAcreditado
            ? "Ya acreditado previamente (se omitirá por idempotencia)."
            : "DNI existente en padrón y nombre verificado.";
          conteos.coincidenciaExacta++;
          if (!yaAcreditado) totalImporteExactas += item.gananciaIndividual;
          seleccionablePorDefecto = !yaAcreditado;
        } else {
          estado = "COINCIDENCIA_DUDOSA";
          motivo = yaAcreditado
            ? "DNI existente con diferencia de nombre; ya acreditado previamente."
            : "DNI coincide en public.personas pero el nombre difiere del CSV (confirmar explícitamente).";
          conteos.coincidenciaDudosa++;
          if (!yaAcreditado) totalImporteDudosas += item.gananciaIndividual;
          seleccionablePorDefecto = false;
        }
      } else {
        // DNI verificado en la planilla histórica pero aún ausente en `public.personas`:
        // se habilita alta canónica en `public.personas` SIN crear inscripción en `inscriptos`.
        modoIdentidad = "CREAR_PERSONA";
        habilitadoParaImportar = true;

        if (esMultiFilaMismoDni) {
          estado = "MULTIPLE_REGISTRO_MISMO_DNI";
          motivo = yaAcreditado
            ? "Múltiple operación ya acreditada (se omitirá por idempotencia)."
            : "DNI ausente en padrón con múltiples filas en el CSV: creará 1 única identidad en public.personas (sin inscripción) y acreditará cada fila aprobada.";
          conteos.multipleRegistroMismoDni++;
          if (!yaAcreditado) totalImporteMultiplesDni += item.gananciaIndividual;
          seleccionablePorDefecto = false;
        } else {
          estado = "ALTA_NUEVA_IDENTIDAD";
          motivo = yaAcreditado
            ? "Ya acreditado previamente (se omitirá por idempotencia)."
            : "Vendedor con DNI verificado aún ausente en public.personas: se creará su identidad canónica sin crear inscripción al campamento.";
          conteos.altaNuevaIdentidad++;
          if (!yaAcreditado) totalImporteAltasNuevas += item.gananciaIndividual;
          seleccionablePorDefecto = !yaAcreditado && Boolean(propuesta.apellido && propuesta.nombre);
        }
      }
    }

    if (!registroId) {
      const invHash = createHash("sha256")
        .update(
          `saldos_ravioles.inv.v2|${periodoDetectado}|${item.dniOriginal}|${item.canonicalTieBreaker}|occ:${item.ocurrenciaCanonica}`,
          "utf8",
        )
        .digest("hex")
        .slice(0, 20);
      registroId = `inv:${invHash}`;
    }

    filas.push({
      registroId,
      filaNumero: item.filaNumero,
      ocurrenciaCanonica: item.ocurrenciaCanonica,
      dniOriginal: item.dniOriginal,
      dniNormalizado: item.dniNormRes.dni,
      nombreCsv: item.nombreCsv,
      apellidoPropuesto: propuesta.apellido,
      nombrePropuesto: propuesta.nombre,
      etapaReferencia: item.etapaReferencia,
      etapaPropuesta: item.etapaPropuesta,
      fechaRegistro: item.fechaRegistro,
      cajasVerdura: item.cajasVerdura,
      cajasPollo: item.cajasPollo,
      totalCajas: item.totalCajas,
      montoTotalVenta: item.montoTotalVenta,
      gananciaIndividual: item.gananciaIndividual,
      estado,
      modoIdentidad,
      motivo,
      personaId,
      personaNombreSistema,
      referenciaOrigen,
      idempotencyKey,
      yaAcreditado,
      habilitadoParaImportar,
      seleccionablePorDefecto,
    });
  }

  return {
    ok: true,
    preview: {
      periodoDetectado,
      origenDescripcion: `Venta histórica de ravioles (${periodoDetectado})`,
      totalFilasLeidas: dataRows.length,
      conteos,
      totalImporteExactas,
      totalImporteAltasNuevas,
      totalImporteDudosas,
      totalImporteMultiplesDni,
      totalImporteAcreditable: totalImporteExactas + totalImporteAltasNuevas,
      filas,
    },
  };
}
