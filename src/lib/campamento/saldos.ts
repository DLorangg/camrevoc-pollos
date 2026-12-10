/**
 * Lógica pura de saldos a favor por persona e importación de CSV de Ravioles.
 *
 * Principios:
 * - Saldo disponible = SUM(CREDITO) - SUM(DEBITO) (enteros en ARS).
 * - Identificación prioritaria por DNI normalizado (7 a 9 dígitos), contrastando
 *   el nombre sin crear personas automáticamente ni elegir arbitrariamente ante
 *   coincidencias múltiples.
 * - Importe de Ravioles tomado exclusivamente de la columna `Ganacia para c/u`.
 * - Cero logging de datos personales (DNI o nombres).
 */

import { createHash } from "node:crypto";
import type {
  EstadoCoincidenciaRavioles,
  FilaPreviewRavioles,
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
  // Eliminar parte decimal entera .0 / .00 / ,0
  const sinDecimalCero = str.replace(/[.,]0+$/, "");
  // Si aún queda un decimal distinto de cero, es inválido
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

  // Formato argentino con separador de miles "." y opcional ",00"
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
 * Devuelve true si hay coincidencia clara (al menos apellido o >=50% de tokens compartidos).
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

export interface ParametrosHuellaRavioles {
  periodo: string;
  dniNormalizado: string;
  importe: number;
  fechaRegistro?: string | null;
  cajasVerdura?: number | null;
  cajasPollo?: number | null;
  totalCajas?: number | null;
  montoTotalVenta?: number | null;
  occurrenceIndex?: number;
}

/**
 * Construye una huella de contenido canónica independiente de la posición física
 * de la fila (`filaNumero`) en el CSV.
 * - Reordenar filas o quitar líneas vacías/resumen NO altera la huella.
 * - Dos ventas distintas de la misma persona (distinta fecha, cajas o importe)
 *   producen huellas distintas y pueden acreditarse ambas legítimamente.
 */
export function construirHuellaContenidoRavioles(params: ParametrosHuellaRavioles): string {
  const fechaNorm = (params.fechaRegistro || "").trim().replace(/\s+/g, " ");
  const v = params.cajasVerdura ?? "";
  const p = params.cajasPollo ?? "";
  const t = params.totalCajas ?? "";
  const m = params.montoTotalVenta ?? "";
  return `saldos_ravioles.v2|${params.periodo}|dni:${params.dniNormalizado}|fecha:${fechaNorm}|v:${v}|p:${p}|t:${t}|m:${m}|g:${params.importe}`;
}

export function generarReferenciaOrigenRavioles(params: ParametrosHuellaRavioles): string {
  const occ = params.occurrenceIndex && params.occurrenceIndex > 0 ? params.occurrenceIndex : 1;
  const shortHash = createHash("sha256")
    .update(`${construirHuellaContenidoRavioles(params)}|occ:${occ}`, "utf8")
    .digest("hex")
    .slice(0, 12);
  return `ravioles:${params.periodo}:${shortHash}`;
}

export function generarIdempotencyKeyRavioles(params: ParametrosHuellaRavioles): string {
  const occ = params.occurrenceIndex && params.occurrenceIndex > 0 ? params.occurrenceIndex : 1;
  const hash = createHash("sha256")
    .update(`${construirHuellaContenidoRavioles(params)}|occ:${occ}`, "utf8")
    .digest("hex")
    .slice(0, 40);
  return `ravioles:${params.periodo}:${hash}`;
}

function detectarPeriodoDesdeFechas(fechas: string[]): string {
  for (const f of fechas) {
    // Formato DD/MM/YYYY ...
    const match = f.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (match) {
      const mm = match[2].padStart(2, "0");
      const yyyy = match[3];
      return `${yyyy}-${mm}`;
    }
  }
  return "2026-05";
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

/**
 * Analiza un CSV de venta de ravioles contra el padrón de `personas` existente,
 * clasificando cada fila sin modificar ningún dato ni crear personas automáticamente.
 */
export function analizarCsvRavioles(params: {
  csvText: string;
  personas: PersonaCampamento[];
  idempotencyKeysExistentes?: Set<string>;
}): { ok: true; preview: PreviewImportacionRavioles } | { ok: false; error: string } {
  const rows = parseCsvRfc4180(params.csvText);
  if (rows.length < 2) {
    return { ok: false, error: "El archivo CSV no contiene encabezados o filas de datos." };
  }

  const headers = rows[0].map((h) => h.trim());
  const idxDni = headers.findIndex((h) => /^dni$/i.test(h));
  const idxFecha = headers.findIndex((h) => /marca temporal|fecha/i.test(h));
  const idxNombre = headers.findIndex((h) => /nombre y apellido/i.test(h));
  const idxEtapa = headers.findIndex((h) => /^etapa$/i.test(h));
  const idxVerdura = headers.findIndex((h) => /verdura/i.test(h));
  const idxPollo = headers.findIndex((h) => /pollo/i.test(h));
  const idxTotal = headers.findIndex((h) => /^total$/i.test(h));
  const idxMonto = headers.findIndex((h) => /^monto$/i.test(h));
  // Columna obligatoria: `Ganacia para c/u` (admite también `Ganancia para c/u`)
  const idxGanancia = headers.findIndex((h) => /ganan?cia\s+para\s+c\/u/i.test(h));

  if (idxDni < 0 || idxNombre < 0 || idxGanancia < 0) {
    return {
      ok: false,
      error:
        "Faltan columnas obligatorias en el CSV (se requieren: DNI, Nombre y apellido y Ganacia para c/u).",
    };
  }

  const dataRows = rows.slice(1);
  const fechasValidas = dataRows
    .map((r) => (idxFecha >= 0 ? (r[idxFecha] || "").trim() : ""))
    .filter(Boolean);
  const periodoDetectado = detectarPeriodoDesdeFechas(fechasValidas);

  // Indexar personas por DNI normalizado (detectando si por anomalía hubiera múltiples)
  const personasPorDni = new Map<string, PersonaCampamento[]>();
  for (const p of params.personas) {
    const norm = normalizarDniCsv(p.dni);
    if (!norm.ok || !norm.dni) continue;
    const arr = personasPorDni.get(norm.dni) || [];
    arr.push(p);
    personasPorDni.set(norm.dni, arr);
  }

  // Detectar DNIs repetidos y filas con contenido idéntico dentro del propio CSV
  const conteoDniCsv = new Map<string, number>();
  const conteoHuellaCsv = new Map<string, number>();
  for (const r of dataRows) {
    if (idxTotal >= 0 && esFilaResumenPie(r, idxTotal)) continue;
    const norm = normalizarDniCsv(r[idxDni]);
    const gan = parsearImporteEnteroArs(r[idxGanancia]);
    if (norm.ok && norm.dni) {
      conteoDniCsv.set(norm.dni, (conteoDniCsv.get(norm.dni) || 0) + 1);
      if (gan && gan > 0) {
        const huella = construirHuellaContenidoRavioles({
          periodo: periodoDetectado,
          dniNormalizado: norm.dni,
          importe: gan,
          fechaRegistro: idxFecha >= 0 ? (r[idxFecha] || "").trim() || null : null,
          cajasVerdura: idxVerdura >= 0 ? parsearEnteroOpcional(r[idxVerdura]) : null,
          cajasPollo: idxPollo >= 0 ? parsearEnteroOpcional(r[idxPollo]) : null,
          totalCajas: idxTotal >= 0 ? parsearEnteroOpcional(r[idxTotal]) : null,
          montoTotalVenta: idxMonto >= 0 ? parsearImporteEnteroArs(r[idxMonto]) : null,
        });
        conteoHuellaCsv.set(huella, (conteoHuellaCsv.get(huella) || 0) + 1);
      }
    }
  }

  const ocurrenciaHuellaVista = new Map<string, number>();
  const existentesSet = params.idempotencyKeysExistentes || new Set<string>();
  const filas: FilaPreviewRavioles[] = [];

  const conteos = {
    coincidenciaExacta: 0,
    coincidenciaDudosa: 0,
    personaNoEncontrada: 0,
    dniDuplicado: 0,
    incompletoOInvalido: 0,
    yaAcreditados: 0,
  };
  let totalImporteExactas = 0;
  let totalImporteDudosas = 0;

  for (let i = 0; i < dataRows.length; i++) {
    const r = dataRows[i];
    const filaNumero = i + 2; // 1-indexed incluyendo cabecera

    const dniOriginal = (r[idxDni] || "").trim();
    const nombreCsv = (r[idxNombre] || "").trim();
    const etapaReferencia = idxEtapa >= 0 ? (r[idxEtapa] || "").trim() : "";
    const fechaRegistro = idxFecha >= 0 ? (r[idxFecha] || "").trim() || null : null;
    const cajasVerdura = idxVerdura >= 0 ? parsearEnteroOpcional(r[idxVerdura]) : null;
    const cajasPollo = idxPollo >= 0 ? parsearEnteroOpcional(r[idxPollo]) : null;
    const totalCajas = idxTotal >= 0 ? parsearEnteroOpcional(r[idxTotal]) : null;
    const montoTotalVenta = idxMonto >= 0 ? parsearImporteEnteroArs(r[idxMonto]) : null;
    const gananciaIndividual = parsearImporteEnteroArs(r[idxGanancia]);

    const dniNormRes = normalizarDniCsv(dniOriginal);

    let estado: EstadoCoincidenciaRavioles;
    let motivo = "";
    let personaId: string | null = null;
    let personaNombreSistema: string | null = null;
    let referenciaOrigen: string | null = null;
    let idempotencyKey: string | null = null;
    let yaAcreditado = false;
    let esFilaIdenticaDuplicada = false;

    if (idxTotal >= 0 && esFilaResumenPie(r, idxTotal)) {
      estado = "REGISTRO_INCOMPLETO_O_INVALIDO";
      motivo = "Fila de resumen/pie de planilla (no corresponde a una persona).";
      conteos.incompletoOInvalido++;
    } else if (!dniNormRes.ok || !dniNormRes.dni) {
      estado = "REGISTRO_INCOMPLETO_O_INVALIDO";
      motivo = `${dniNormRes.motivo || "DNI inválido"} (no se identifica por nombre ni se crea persona automáticamente).`;
      conteos.incompletoOInvalido++;
    } else if (!gananciaIndividual || gananciaIndividual <= 0) {
      estado = "REGISTRO_INCOMPLETO_O_INVALIDO";
      motivo = "Importe inválido o vacío en columna «Ganacia para c/u».";
      conteos.incompletoOInvalido++;
    } else {
      const huellaParams: ParametrosHuellaRavioles = {
        periodo: periodoDetectado,
        dniNormalizado: dniNormRes.dni,
        importe: gananciaIndividual,
        fechaRegistro,
        cajasVerdura,
        cajasPollo,
        totalCajas,
        montoTotalVenta,
      };
      const huella = construirHuellaContenidoRavioles(huellaParams);
      const occ = (ocurrenciaHuellaVista.get(huella) || 0) + 1;
      ocurrenciaHuellaVista.set(huella, occ);
      huellaParams.occurrenceIndex = occ;

      const totalMismaHuella = conteoHuellaCsv.get(huella) || 1;
      esFilaIdenticaDuplicada = totalMismaHuella > 1;
      const esDniRepetidoEnCsv = (conteoDniCsv.get(dniNormRes.dni) || 0) > 1;

      const candidatas = personasPorDni.get(dniNormRes.dni) || [];
      if (candidatas.length === 0) {
        if (esDniRepetidoEnCsv) {
          estado = "DNI_DUPLICADO";
          motivo =
            "DNI repetido en el CSV y sin registro en el padrón de personas (no se crea automáticamente).";
          conteos.dniDuplicado++;
        } else {
          estado = "PERSONA_NO_ENCONTRADA";
          motivo = "No existe una persona registrada con este DNI (no se crea automáticamente).";
          conteos.personaNoEncontrada++;
        }
      } else if (candidatas.length > 1) {
        estado = "COINCIDENCIA_DUDOSA";
        motivo =
          "Múltiples personas coinciden con el DNI en el sistema (requiere resolución manual).";
        conteos.coincidenciaDudosa++;
      } else {
        const persona = candidatas[0];
        personaId = persona.id;
        personaNombreSistema = `${persona.apellido}, ${persona.nombre}`;
        referenciaOrigen = generarReferenciaOrigenRavioles(huellaParams);
        idempotencyKey = generarIdempotencyKeyRavioles(huellaParams);
        yaAcreditado = existentesSet.has(idempotencyKey);
        if (yaAcreditado) conteos.yaAcreditados++;

        if (esDniRepetidoEnCsv) {
          estado = "DNI_DUPLICADO";
          if (yaAcreditado) {
            motivo = "Múltiple registro para este DNI; esta venta ya fue acreditada previamente.";
          } else if (esFilaIdenticaDuplicada) {
            motivo =
              "Fila con contenido idéntico a otra fila del archivo: verificá si son dos ventas legítimas o un duplicado antes de seleccionar.";
          } else {
            motivo =
              "DNI repetido con datos distintos (posibles ventas legítimas separadas): requiere selección y confirmación explícita.";
          }
          conteos.dniDuplicado++;
          if (!yaAcreditado) totalImporteDudosas += gananciaIndividual;
        } else {
          const matchNombre = evaluarCoincidenciaNombre(nombreCsv, persona);
          if (matchNombre === "EXACTA") {
            estado = "COINCIDENCIA_EXACTA";
            motivo = yaAcreditado
              ? "Ya acreditado previamente (se omitirá por idempotencia)."
              : "DNI y nombre verificados.";
            conteos.coincidenciaExacta++;
            if (!yaAcreditado) totalImporteExactas += gananciaIndividual;
          } else {
            estado = "COINCIDENCIA_DUDOSA";
            motivo = yaAcreditado
              ? "DNI coincide pero el nombre difiere; ya acreditado previamente."
              : "DNI coincide pero el nombre del CSV difiere del padrón (requiere revisión explícita).";
            conteos.coincidenciaDudosa++;
            if (!yaAcreditado) totalImporteDudosas += gananciaIndividual;
          }
        }
      }
    }

    filas.push({
      filaNumero,
      dniOriginal,
      dniNormalizado: dniNormRes.dni,
      nombreCsv,
      etapaReferencia,
      fechaRegistro,
      cajasVerdura,
      cajasPollo,
      totalCajas,
      montoTotalVenta,
      gananciaIndividual,
      estado,
      motivo,
      personaId,
      personaNombreSistema,
      referenciaOrigen,
      idempotencyKey,
      yaAcreditado,
      seleccionablePorDefecto: estado === "COINCIDENCIA_EXACTA" && !yaAcreditado,
      esFilaIdenticaDuplicada,
    });
  }

  return {
    ok: true,
    preview: {
      periodoDetectado,
      origenDescripcion: `Venta de ravioles (${periodoDetectado})`,
      totalFilasLeidas: dataRows.length,
      conteos,
      totalImporteExactas,
      totalImporteDudosas,
      totalImporteAcreditable: totalImporteExactas,
      filas,
    },
  };
}

/**
 * Extrae las `idempotency_key` candidatas de un CSV de ravioles sin necesidad de
 * consultar la tabla completa de movimientos en base de datos (H-04).
 */
export function extraerIdempotencyKeysCandidatasRavioles(csvText: string): string[] {
  const rows = parseCsvRfc4180(csvText);
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => h.trim());
  const idxDni = headers.findIndex((h) => /^dni$/i.test(h));
  const idxFecha = headers.findIndex((h) => /marca temporal|fecha/i.test(h));
  const idxVerdura = headers.findIndex((h) => /verdura/i.test(h));
  const idxPollo = headers.findIndex((h) => /pollo/i.test(h));
  const idxTotal = headers.findIndex((h) => /^total$/i.test(h));
  const idxMonto = headers.findIndex((h) => /^monto$/i.test(h));
  const idxGanancia = headers.findIndex((h) => /ganan?cia\s+para\s+c\/u/i.test(h));

  if (idxDni < 0 || idxGanancia < 0) return [];

  const dataRows = rows.slice(1);
  const fechasValidas = dataRows
    .map((r) => (idxFecha >= 0 ? (r[idxFecha] || "").trim() : ""))
    .filter(Boolean);
  const periodoDetectado = detectarPeriodoDesdeFechas(fechasValidas);

  const ocurrenciaHuellaVista = new Map<string, number>();
  const keys = new Set<string>();

  for (const r of dataRows) {
    if (idxTotal >= 0 && esFilaResumenPie(r, idxTotal)) continue;
    const norm = normalizarDniCsv(r[idxDni]);
    const gan = parsearImporteEnteroArs(r[idxGanancia]);
    if (!norm.ok || !norm.dni || !gan || gan <= 0) continue;

    const huellaParams: ParametrosHuellaRavioles = {
      periodo: periodoDetectado,
      dniNormalizado: norm.dni,
      importe: gan,
      fechaRegistro: idxFecha >= 0 ? (r[idxFecha] || "").trim() || null : null,
      cajasVerdura: idxVerdura >= 0 ? parsearEnteroOpcional(r[idxVerdura]) : null,
      cajasPollo: idxPollo >= 0 ? parsearEnteroOpcional(r[idxPollo]) : null,
      totalCajas: idxTotal >= 0 ? parsearEnteroOpcional(r[idxTotal]) : null,
      montoTotalVenta: idxMonto >= 0 ? parsearImporteEnteroArs(r[idxMonto]) : null,
    };
    const huella = construirHuellaContenidoRavioles(huellaParams);
    const occ = (ocurrenciaHuellaVista.get(huella) || 0) + 1;
    ocurrenciaHuellaVista.set(huella, occ);
    huellaParams.occurrenceIndex = occ;

    keys.add(generarIdempotencyKeyRavioles(huellaParams));
  }

  return Array.from(keys);
}
