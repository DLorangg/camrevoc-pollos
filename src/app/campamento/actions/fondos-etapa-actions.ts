"use server";

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { revalidatePath } from "next/cache";
import { createCampamentoClient } from "@/lib/supabase/campamento";
import { verificarAdminGeneralSession } from "./admin-general-auth";
import { normalizarEtapa, COORDINADORES_POR_ETAPA } from "@/config/campamento-coordinadores";
import {
  COMPROBANTES_CAMPA_BUCKET,
  extraerPathComprobanteFondoEtapa,
} from "@/lib/campamento/comprobante-storage";
import type {
  EstadoInscripcion,
  FondoEtapaCatalogo,
  MovimientoFondoEtapa,
  PagoPendienteConExcedenteAdmin,
  ResumenFondoEtapa,
  TipoErrorCargaSaldos,
} from "@/types/campamento";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ETAPA_NUM_REGEX = /^[1-7]$/;
const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/;
const HEX_HEADER_REGEX = /^[0-9a-f]{24,64}$/;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const AUTHORIZED_FONDO_STORAGE_PATH_REGEX =
  /^fondos-etapa\/[1-7]\/[0-9]{13}-[0-9a-f]{24}\.(jpg|png|webp|pdf)$/;

const POSTGREST_PAGE_SIZE = 1000;
const MAX_PAGINATION_PAGES = 200;
const MIN_COMPROBANTE_BYTES = 12;
const MAX_COMPROBANTE_BYTES = 10 * 1024 * 1024; // 10 MB

const FONDO_UPLOAD_AUTH_DOMAIN = "campa_fondo_etapa_upload_auth";
const FONDO_UPLOAD_AUTH_VERSION = "v1";
const FONDO_UPLOAD_AUTH_MAX_AGE_SECONDS = 60 * 30; // 30 minutos

interface SupabaseErrorLike {
  code?: string;
  message?: string;
  details?: string;
  hint?: string;
}

type FormatoComprobantePermitido = {
  ext: "jpg" | "png" | "webp" | "pdf";
  contentType: "image/jpeg" | "image/png" | "image/webp" | "application/pdf";
};

interface FondoUploadAuthPayload {
  etapa: string;
  filePath: string;
  fileSha256: string;
  sizeBytes: number;
  contentType: FormatoComprobantePermitido["contentType"];
  ext: FormatoComprobantePermitido["ext"];
  iat: number;
  exp: number;
}

function getCampaSecret(): string | null {
  const s = process.env.CAMPAMENTO_SESSION_SECRET?.trim();
  return s && s.length >= 32 ? s : null;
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
        "Las tablas del Fondo de Donaciones / Becas por Etapa aún no fueron creadas en Supabase (Migración 10 pendiente).",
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
        "Error de permisos al consultar los fondos de etapa. Verificá los privilegios de service_role y RLS.",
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
        "No se pudo conectar con la base de datos para cargar los fondos de etapa. Reintentá en unos instantes.",
    };
  }

  return {
    tipo: "INESPERADO",
    mensaje: "Ocurrió un error inesperado al consultar los fondos de etapa.",
  };
}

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
      message: "Se excedió el máximo de páginas permitidas al leer fondos de etapa.",
    },
  };
}

function detectarFormatoPorMagicBytes(bytes: Uint8Array): FormatoComprobantePermitido | null {
  if (bytes.length < MIN_COMPROBANTE_BYTES) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", contentType: "image/jpeg" };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { ext: "png", contentType: "image/png" };
  }

  // WEBP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ext: "webp", contentType: "image/webp" };
  }

  // PDF: %PDF-
  if (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return { ext: "pdf", contentType: "application/pdf" };
  }

  return null;
}

function computeFondoUploadHmac(payloadB64: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(`${FONDO_UPLOAD_AUTH_DOMAIN}.${FONDO_UPLOAD_AUTH_VERSION}.${payloadB64}`, "utf8")
    .digest("base64url");
}

function signFondoUploadAuthToken(payload: FondoUploadAuthPayload, secret: string): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sigB64 = computeFondoUploadHmac(payloadB64, secret);
  return `${payloadB64}.${sigB64}`;
}

function verifyFondoUploadAuthToken(
  rawToken: unknown,
): { valid: true; payload: FondoUploadAuthPayload } | { valid: false } {
  if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > 4096) {
    return { valid: false };
  }
  const secret = getCampaSecret();
  if (!secret) return { valid: false };

  const parts = rawToken.split(".");
  if (parts.length !== 2) return { valid: false };
  const [payloadB64, sigB64] = parts;
  if (
    !payloadB64 ||
    !sigB64 ||
    !BASE64URL_REGEX.test(payloadB64) ||
    !BASE64URL_REGEX.test(sigB64)
  ) {
    return { valid: false };
  }

  const expectedSig = computeFondoUploadHmac(payloadB64, secret);
  const a = Buffer.from(sigB64, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false };
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { valid: false };
    }
    const nowMs = Date.now();
    if (
      typeof parsed.etapa !== "string" ||
      !ETAPA_NUM_REGEX.test(parsed.etapa) ||
      typeof parsed.filePath !== "string" ||
      !AUTHORIZED_FONDO_STORAGE_PATH_REGEX.test(parsed.filePath) ||
      typeof parsed.fileSha256 !== "string" ||
      !HEX_SHA256_REGEX.test(parsed.fileSha256) ||
      typeof parsed.sizeBytes !== "number" ||
      !Number.isInteger(parsed.sizeBytes) ||
      parsed.sizeBytes < MIN_COMPROBANTE_BYTES ||
      parsed.sizeBytes > MAX_COMPROBANTE_BYTES ||
      (parsed.ext !== "jpg" &&
        parsed.ext !== "png" &&
        parsed.ext !== "webp" &&
        parsed.ext !== "pdf") ||
      (parsed.contentType !== "image/jpeg" &&
        parsed.contentType !== "image/png" &&
        parsed.contentType !== "image/webp" &&
        parsed.contentType !== "application/pdf") ||
      typeof parsed.iat !== "number" ||
      typeof parsed.exp !== "number" ||
      nowMs >= parsed.exp ||
      parsed.exp - parsed.iat > FONDO_UPLOAD_AUTH_MAX_AGE_SECONDS * 1000
    ) {
      return { valid: false };
    }

    return {
      valid: true,
      payload: {
        etapa: parsed.etapa,
        filePath: parsed.filePath,
        fileSha256: parsed.fileSha256,
        sizeBytes: parsed.sizeBytes,
        contentType: parsed.contentType,
        ext: parsed.ext,
        iat: parsed.iat,
        exp: parsed.exp,
      },
    };
  } catch {
    return { valid: false };
  }
}

// ─── 1. Consulta consolidada de Fondos de Etapa (Admin General) ─────────────

export interface FondosEtapaAdminGeneralResult {
  ok: boolean;
  error?: string;
  errorTipo?: TipoErrorCargaSaldos;
  migracionPendiente?: boolean;
  resumenesPorEtapa: ResumenFondoEtapa[];
  movimientos: MovimientoFondoEtapa[];
  pagosPendientesConExcedente: PagoPendienteConExcedenteAdmin[];
  saldoDisponibleTotalGlobal: number;
}

export async function obtenerFondosEtapaAdminGeneralAction(): Promise<FondosEtapaAdminGeneralResult> {
  const emptyRes: FondosEtapaAdminGeneralResult = {
    ok: false,
    resumenesPorEtapa: [],
    movimientos: [],
    pagosPendientesConExcedente: [],
    saldoDisponibleTotalGlobal: 0,
  };

  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return {
      ...emptyRes,
      error: "No autorizado. Iniciá sesión en el panel general.",
      errorTipo: "PERMISOS",
    };
  }

  try {
    const supabase = createCampamentoClient();

    const [catalogoRes, movsRes, inscriptosRes, pagosRes] = await Promise.all([
      fetchAllRowsPaginated<FondoEtapaCatalogo>((from, to) =>
        supabase
          .from("fondos_etapa")
          .select("etapa, nombre_etapa, destino, created_at")
          .order("etapa", { ascending: true })
          .range(from, to),
      ),
      fetchAllRowsPaginated<MovimientoFondoEtapa>((from, to) =>
        supabase
          .from("fondos_etapa_movimientos")
          .select(
            "id, created_at, etapa, tipo, categoria, monto, concepto, responsable, donante_privado, nota_interna, comprobante_url, comprobante_sha256, inscripto_id, pago_origen_id, etapa_contraparte, transferencia_grupo_id, reversion_de_id, idempotency_key, metadata",
          )
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to),
      ),
      fetchAllRowsPaginated<{
        id: string;
        apellido: string;
        nombre: string;
        dni: string;
        etapa: string;
        destino: string;
        tarifa: number;
        estado_inscripcion: EstadoInscripcion | null;
      }>((from, to) =>
        supabase
          .from("inscriptos")
          .select("id, apellido, nombre, dni, etapa, destino, tarifa, estado_inscripcion")
          .order("id", { ascending: true })
          .range(from, to),
      ),
      fetchAllRowsPaginated<{
        id: string;
        created_at: string;
        inscripto_id: string;
        monto: number;
        estado: string | null;
        comprobante_url: string | null;
        es_efectivo: boolean | null;
        recibido_por: string | null;
        observaciones: string | null;
      }>((from, to) =>
        supabase
          .from("pagos")
          .select(
            "id, created_at, inscripto_id, monto, estado, comprobante_url, es_efectivo, recibido_por, observaciones",
          )
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to),
      ),
    ]);

    if (!catalogoRes.ok || !movsRes.ok) {
      const primaryErr = !catalogoRes.ok
        ? catalogoRes.error
        : !movsRes.ok
          ? movsRes.error
          : null;
      const clasificado = clasificarErrorSupabase(primaryErr);

      if (clasificado.tipo === "MIGRACION_PENDIENTE") {
        return {
          ...emptyRes,
          ok: true,
          migracionPendiente: true,
          errorTipo: "MIGRACION_PENDIENTE",
        };
      }

      console.error("[obtenerFondosEtapaAdminGeneralAction] Error:", clasificado.tipo);
      return {
        ...emptyRes,
        error: clasificado.mensaje,
        errorTipo: clasificado.tipo,
      };
    }

    if (!inscriptosRes.ok || !pagosRes.ok) {
      const errObj = !inscriptosRes.ok
        ? inscriptosRes.error
        : !pagosRes.ok
          ? pagosRes.error
          : null;
      const clasificado = clasificarErrorSupabase(errObj);
      return {
        ...emptyRes,
        error: clasificado.mensaje,
        errorTipo: clasificado.tipo,
      };
    }

    const inscriptoById = new Map(inscriptosRes.data.map((i) => [i.id, i]));
    const pagoTieneComp = new Set<string>();
    const aprobadoPorInscripto = new Map<string, number>();

    for (const pg of pagosRes.data) {
      if (pg.comprobante_url && pg.comprobante_url.trim().length > 0) {
        pagoTieneComp.add(pg.id);
      }
      if (pg.estado === "APROBADO" || !pg.estado) {
        aprobadoPorInscripto.set(
          pg.inscripto_id,
          (aprobadoPorInscripto.get(pg.inscripto_id) || 0) + (Number(pg.monto) || 0),
        );
      }
    }

    const revertidosSet = new Set<string>();
    const pagosOrigenYaProcesados = new Set<string>();
    for (const m of movsRes.data) {
      if (m.reversion_de_id) revertidosSet.add(m.reversion_de_id);
      if (m.pago_origen_id && m.categoria === "EXCEDENTE_PAGO") {
        pagosOrigenYaProcesados.add(m.pago_origen_id);
      }
    }

    const acumPorEtapa = new Map<
      string,
      { ingresos: number; egresos: number; cantidad: number }
    >();
    for (let e = 1; e <= 7; e++) {
      acumPorEtapa.set(String(e), { ingresos: 0, egresos: 0, cantidad: 0 });
    }

    const movimientosEnriquecidos: MovimientoFondoEtapa[] = movsRes.data.map((m) => {
      const monto = Math.trunc(Number(m.monto) || 0);
      const acum = acumPorEtapa.get(m.etapa);
      if (acum) {
        acum.cantidad += 1;
        if (m.tipo === "INGRESO") acum.ingresos += monto;
        else acum.egresos += monto;
      }

      const ins = m.inscripto_id ? inscriptoById.get(m.inscripto_id) : null;
      const tieneComprobanteConsultable = Boolean(
        (m.comprobante_url && m.comprobante_url.trim().length > 0) ||
          (m.pago_origen_id && pagoTieneComp.has(m.pago_origen_id)),
      );

      return {
        ...m,
        monto,
        inscriptoNombreCompleto: ins ? `${ins.apellido}, ${ins.nombre}` : null,
        inscriptoDni: ins ? ins.dni : null,
        inscriptoEstado: ins ? (ins.estado_inscripcion === "BAJA" ? "BAJA" : "ACTIVO") : null,
        yaRevertido: revertidosSet.has(m.id),
        tieneComprobanteConsultable,
      };
    });

    const resumenesPorEtapa: ResumenFondoEtapa[] = catalogoRes.data.map((cat) => {
      const acum = acumPorEtapa.get(cat.etapa) || { ingresos: 0, egresos: 0, cantidad: 0 };
      return {
        etapa: cat.etapa,
        nombreEtapa: cat.nombre_etapa,
        destino: cat.destino,
        totalIngresos: acum.ingresos,
        totalEgresos: acum.egresos,
        saldoDisponible: acum.ingresos - acum.egresos,
        cantidadMovimientos: acum.cantidad,
      };
    });

    const saldoDisponibleTotalGlobal = resumenesPorEtapa.reduce(
      (sum, r) => sum + r.saldoDisponible,
      0,
    );

    // Detectar pagos PENDIENTE de inscriptos activos cuyo monto supera la deuda actual
    const pagosPendientesConExcedente: PagoPendienteConExcedenteAdmin[] = [];
    for (const pg of pagosRes.data) {
      if (pg.estado !== "PENDIENTE") continue;
      if (pagosOrigenYaProcesados.has(pg.id)) continue;

      const ins = inscriptoById.get(pg.inscripto_id);
      if (!ins || ins.estado_inscripcion === "BAJA") continue;

      const etapaNum = normalizarEtapa(ins.etapa);
      if (!etapaNum) continue;

      const tarifa = Number(ins.tarifa) || COORDINADORES_POR_ETAPA[etapaNum]?.tarifa || 0;
      if (tarifa <= 0) continue;

      const totalAprobado = aprobadoPorInscripto.get(ins.id) || 0;
      const deudaActual = Math.max(0, tarifa - totalAprobado);
      const montoPago = Math.trunc(Number(pg.monto) || 0);

      if (montoPago > deudaActual) {
        pagosPendientesConExcedente.push({
          pagoId: pg.id,
          created_at: pg.created_at,
          inscriptoId: ins.id,
          inscriptoApellido: ins.apellido,
          inscriptoNombre: ins.nombre,
          inscriptoDni: ins.dni,
          etapa: ins.etapa,
          etapaNum,
          destino: ins.destino,
          tarifa,
          totalAprobadoActual: totalAprobado,
          deudaActual,
          montoPago,
          montoAplicableCampamento: deudaActual,
          montoExcedenteFondo: montoPago - deudaActual,
          esEfectivo: Boolean(pg.es_efectivo),
          recibidoPor: pg.recibido_por || null,
          tieneComprobante: Boolean(pg.comprobante_url && pg.comprobante_url.trim().length > 0),
          observaciones: pg.observaciones || null,
        });
      }
    }

    return {
      ok: true,
      resumenesPorEtapa,
      movimientos: movimientosEnriquecidos,
      pagosPendientesConExcedente,
      saldoDisponibleTotalGlobal,
    };
  } catch (err) {
    console.error(
      "[obtenerFondosEtapaAdminGeneralAction] Error inesperado:",
      err instanceof Error ? err.message : "unknown",
    );
    return {
      ...emptyRes,
      error: "Ocurrió un error inesperado al consultar los fondos de etapa.",
      errorTipo: "INESPERADO",
    };
  }
}

// ─── 2. Subida autorizada de comprobante privado opcional (`fondos-etapa/`) ──

export async function prepararSubidaComprobanteFondoEtapaAction(input: {
  etapa: string;
  archivo: {
    nombre: string;
    tamanoBytes: number;
    sha256: string;
    cabeceraHex: string;
  };
}): Promise<{
  ok: boolean;
  error?: string;
  signedUploadUrl?: string;
  uploadAuthToken?: string;
  contentType?: FormatoComprobantePermitido["contentType"];
  extension?: FormatoComprobantePermitido["ext"];
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  const secret = getCampaSecret();
  if (!secret) {
    return { ok: false, error: "Servicio de subida temporalmente no disponible." };
  }

  const etapaNum = normalizarEtapa(String(input?.etapa || ""));
  if (!etapaNum || !ETAPA_NUM_REGEX.test(etapaNum)) {
    return { ok: false, error: "Seleccioná una etapa válida (1 a 7)." };
  }

  const arch = input?.archivo;
  if (!arch || typeof arch !== "object") {
    return { ok: false, error: "Metadatos de archivo inválidos." };
  }

  const sizeBytes = Number(arch.tamanoBytes);
  if (
    !Number.isInteger(sizeBytes) ||
    sizeBytes < MIN_COMPROBANTE_BYTES ||
    sizeBytes > MAX_COMPROBANTE_BYTES
  ) {
    return {
      ok: false,
      error: "El archivo debe pesar entre 12 bytes y 10 MB.",
    };
  }

  const fileSha256 = String(arch.sha256 || "").trim().toLowerCase();
  if (!HEX_SHA256_REGEX.test(fileSha256)) {
    return { ok: false, error: "Huella SHA-256 inválida." };
  }

  const headerHex = String(arch.cabeceraHex || "").trim().toLowerCase();
  if (!HEX_HEADER_REGEX.test(headerHex) || headerHex.length % 2 !== 0) {
    return { ok: false, error: "Cabecera de archivo inválida." };
  }

  const headerBytes = Uint8Array.from(Buffer.from(headerHex, "hex"));
  const formato = detectarFormatoPorMagicBytes(headerBytes);
  if (!formato) {
    return {
      ok: false,
      error: "Formato de archivo no permitido. Solo se admiten JPG, PNG, WEBP o PDF.",
    };
  }

  const nowMs = Date.now();
  const nonce = randomBytes(12).toString("hex");
  const filePath = `fondos-etapa/${etapaNum}/${nowMs}-${nonce}.${formato.ext}`;

  const supabase = createCampamentoClient();
  const { data: uploadData, error: uploadErr } = await supabase.storage
    .from(COMPROBANTES_CAMPA_BUCKET)
    .createSignedUploadUrl(filePath, { upsert: false });

  if (uploadErr || !uploadData?.signedUrl) {
    console.error("[prepararSubidaComprobanteFondoEtapaAction] Error emitiendo URL firmada.");
    return { ok: false, error: "No se pudo autorizar la subida del comprobante." };
  }

  const token = signFondoUploadAuthToken(
    {
      etapa: etapaNum,
      filePath,
      fileSha256,
      sizeBytes,
      contentType: formato.contentType,
      ext: formato.ext,
      iat: nowMs,
      exp: nowMs + FONDO_UPLOAD_AUTH_MAX_AGE_SECONDS * 1000,
    },
    secret,
  );

  return {
    ok: true,
    signedUploadUrl: uploadData.signedUrl,
    uploadAuthToken: token,
    contentType: formato.contentType,
    extension: formato.ext,
  };
}

// ─── 3. Registrar donación manual en fondo de etapa ─────────────────────────

export async function registrarIngresoFondoEtapaAction(input: {
  etapa: string;
  monto: number;
  concepto: string;
  responsable?: string;
  donantePrivado?: string | null;
  notaInterna?: string | null;
  uploadAuthToken?: string | null;
  idempotencyKey?: string;
}): Promise<{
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

  const etapaNum = normalizarEtapa(String(input?.etapa || ""));
  if (!etapaNum || !ETAPA_NUM_REGEX.test(etapaNum)) {
    return { ok: false, error: "Etapa inválida." };
  }

  const monto = Number(input?.monto);
  if (!Number.isSafeInteger(monto) || monto <= 0 || monto > 100_000_000) {
    return { ok: false, error: "El monto debe ser un número entero positivo válido." };
  }

  const concepto = typeof input?.concepto === "string" ? input.concepto.trim() : "";
  if (concepto.length < 2 || concepto.length > 240) {
    return { ok: false, error: "El concepto debe tener entre 2 y 240 caracteres." };
  }

  const responsable =
    typeof input?.responsable === "string" && input.responsable.trim().length >= 2
      ? input.responsable.trim().slice(0, 120)
      : "Admin General";

  const donantePrivado =
    typeof input?.donantePrivado === "string" && input.donantePrivado.trim().length > 0
      ? input.donantePrivado.trim().slice(0, 160)
      : null;

  const notaInterna =
    typeof input?.notaInterna === "string" && input.notaInterna.trim().length > 0
      ? input.notaInterna.trim().slice(0, 500)
      : null;

  const idempotencyKey =
    typeof input?.idempotencyKey === "string" && input.idempotencyKey.trim().length >= 8
      ? input.idempotencyKey.trim().slice(0, 160)
      : `fondo-manual:${randomUUID()}`;

  const supabase = createCampamentoClient();

  let verifiedFilePath: string | null = null;
  let verifiedSha256: string | null = null;

  if (input?.uploadAuthToken) {
    const tokenRes = verifyFondoUploadAuthToken(input.uploadAuthToken);
    if (!tokenRes.valid) {
      return { ok: false, error: "El token de subida del comprobante expiró o es inválido." };
    }
    if (tokenRes.payload.etapa !== etapaNum) {
      return { ok: false, error: "El comprobante subido corresponde a otra etapa." };
    }

    const safePath = extraerPathComprobanteFondoEtapa(
      tokenRes.payload.filePath,
      process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL,
    );
    if (!safePath || !AUTHORIZED_FONDO_STORAGE_PATH_REGEX.test(safePath)) {
      return { ok: false, error: "Ruta de comprobante inválida." };
    }

    const { data: blob, error: dlError } = await supabase.storage
      .from(COMPROBANTES_CAMPA_BUCKET)
      .download(safePath);

    if (dlError || !blob) {
      return {
        ok: false,
        error: "No se pudo verificar el comprobante subido en Storage. Reintentá la carga.",
      };
    }

    const buf = Buffer.from(await blob.arrayBuffer());
    const realFormat = detectarFormatoPorMagicBytes(new Uint8Array(buf));
    const realSha = createHash("sha256").update(buf).digest("hex");

    if (
      buf.byteLength < MIN_COMPROBANTE_BYTES ||
      buf.byteLength > MAX_COMPROBANTE_BYTES ||
      buf.byteLength !== tokenRes.payload.sizeBytes ||
      !realFormat ||
      realFormat.ext !== tokenRes.payload.ext ||
      realSha !== tokenRes.payload.fileSha256
    ) {
      await supabase.storage
        .from(COMPROBANTES_CAMPA_BUCKET)
        .remove([safePath])
        .catch(() => undefined);
      return {
        ok: false,
        error: "El comprobante subido no superó la verificación de integridad (formato o SHA-256).",
      };
    }

    verifiedFilePath = safePath;
    verifiedSha256 = realSha;
  }

  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "campa_registrar_ingreso_fondo_etapa",
    {
      p_etapa: etapaNum,
      p_monto: monto,
      p_concepto: concepto,
      p_responsable: responsable,
      p_idempotency_key: idempotencyKey,
      p_donante_privado: donantePrivado,
      p_nota_interna: notaInterna,
      p_comprobante_url: verifiedFilePath,
      p_comprobante_sha256: verifiedSha256,
      p_metadata: {},
    },
  );

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (rpcError || !row || !row.ok) {
    if (verifiedFilePath) {
      await supabase.storage
        .from(COMPROBANTES_CAMPA_BUCKET)
        .remove([verifiedFilePath])
        .catch(() => undefined);
    }
    if (row?.error_code === "IDEMPOTENCY_KEY_CONFLICT") {
      return {
        ok: false,
        error: "Conflicto de idempotencia: la clave de operación ya fue usada con otros datos.",
      };
    }
    return {
      ok: false,
      error: "No se pudo registrar la donación en el fondo de etapa.",
    };
  }

  revalidatePath("/campamento/admin-general");
  revalidatePath(`/campamento/etapa/${etapaNum}`);

  return {
    ok: true,
    alreadyExisted: Boolean(row.already_existed),
    movimientoId: row.movimiento_id,
    nuevoSaldo: Number(row.nuevo_saldo) || 0,
  };
}

// ─── 4. Aprobar pago tradicional con desglose de excedente al fondo ─────────

export async function aprobarPagoConExcedenteFondoAction(input: {
  pagoId: string;
  responsable?: string;
  donantePrivado?: string | null;
  notaInterna?: string | null;
  esEfectivo?: boolean | null;
  recibidoPor?: string | null;
  observacionesPago?: string | null;
}): Promise<{
  ok: boolean;
  error?: string;
  pagoId?: string;
  movimientoFondoId?: string;
  montoAplicadoCampamento?: number;
  montoExcedenteFondo?: number;
  nuevoSaldoFondo?: number;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  const pagoId = typeof input?.pagoId === "string" ? input.pagoId.trim() : "";
  if (!UUID_REGEX.test(pagoId)) {
    return { ok: false, error: "Identificador de pago inválido." };
  }

  const responsable =
    typeof input?.responsable === "string" && input.responsable.trim().length >= 2
      ? input.responsable.trim().slice(0, 120)
      : "Admin General";

  const supabase = createCampamentoClient();
  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "campa_aprobar_pago_con_excedente_fondo",
    {
      p_pago_id: pagoId,
      p_responsable: responsable,
      p_donante_privado: input?.donantePrivado?.trim() || null,
      p_nota_interna: input?.notaInterna?.trim() || null,
      p_es_efectivo: input?.esEfectivo ?? null,
      p_recibido_por: input?.recibidoPor?.trim() || null,
      p_observaciones_pago: input?.observacionesPago?.trim() || null,
    },
  );

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (rpcError || !row || !row.ok) {
    switch (row?.error_code) {
      case "NO_EXCEDENTE":
        return {
          ok: false,
          error:
            "Este pago no supera la deuda pendiente del participante. Debe aprobarse desde el flujo normal de coordinación.",
        };
      case "ALREADY_APPROVED":
        return { ok: false, error: "Este pago ya fue aprobado anteriormente." };
      case "INSCRIPTO_BAJA":
        return { ok: false, error: "No se pueden aprobar pagos de un participante dado de baja." };
      case "EXCEDENTE_ALREADY_PROCESSED":
        return { ok: false, error: "El excedente de este pago ya fue procesado anteriormente." };
      case "PAGO_LINKED_TO_SALDO_SOLICITUD":
      case "PAGO_LINKED_TO_BECA_FONDO":
        return { ok: false, error: "Este pago pertenece a un circuito especial y no admite desglose." };
      case "MISSING_RECIBIDO_POR":
        return { ok: false, error: "Para pagos en efectivo, debés indicar quién recibió el dinero." };
      default:
        return { ok: false, error: "No se pudo aprobar y desglosar el pago con excedente." };
    }
  }

  revalidatePath("/campamento/admin-general");
  for (let e = 1; e <= 7; e++) {
    revalidatePath(`/campamento/etapa/${e}`);
  }

  return {
    ok: true,
    pagoId: row.pago_id,
    movimientoFondoId: row.movimiento_fondo_id,
    montoAplicadoCampamento: Number(row.monto_aplicado_campamento) || 0,
    montoExcedenteFondo: Number(row.monto_excedente_fondo) || 0,
    nuevoSaldoFondo: Number(row.nuevo_saldo_fondo) || 0,
  };
}

// ─── 5. Asignar becas desde el fondo de etapa (uno o varios destinatarios) ──

export async function asignarBecasEtapaAction(input: {
  etapa: string;
  asignaciones: Array<{ inscriptoId: string; monto: number }>;
  responsable?: string;
  notaInterna?: string | null;
  idempotencyKey?: string;
}): Promise<{
  ok: boolean;
  error?: string;
  alreadyExisted?: boolean;
  asignadosCount?: number;
  totalAsignado?: number;
  nuevoSaldoFondo?: number;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  const etapaNum = normalizarEtapa(String(input?.etapa || ""));
  if (!etapaNum || !ETAPA_NUM_REGEX.test(etapaNum)) {
    return { ok: false, error: "Seleccioná una etapa válida (1 a 7)." };
  }

  if (!Array.isArray(input?.asignaciones) || input.asignaciones.length === 0) {
    return { ok: false, error: "Seleccioná al menos un participante para asignar beca." };
  }
  if (input.asignaciones.length > 50) {
    return { ok: false, error: "Se admite un máximo de 50 destinatarios por operación." };
  }

  const seen = new Set<string>();
  const itemsPayload: Array<{ inscripto_id: string; monto: number }> = [];
  for (const item of input.asignaciones) {
    const insId = typeof item?.inscriptoId === "string" ? item.inscriptoId.trim() : "";
    const monto = Number(item?.monto);
    if (!UUID_REGEX.test(insId)) {
      return { ok: false, error: "Uno de los participantes seleccionados tiene un ID inválido." };
    }
    if (seen.has(insId)) {
      return { ok: false, error: "No podés repetir el mismo participante en la misma asignación." };
    }
    if (!Number.isSafeInteger(monto) || monto <= 0 || monto > 5_000_000) {
      return { ok: false, error: "Todos los montos deben ser números enteros positivos válidos." };
    }
    seen.add(insId);
    itemsPayload.push({ inscripto_id: insId, monto });
  }

  const responsable =
    typeof input?.responsable === "string" && input.responsable.trim().length >= 2
      ? input.responsable.trim().slice(0, 120)
      : "Admin General";

  const idempotencyKey =
    typeof input?.idempotencyKey === "string" && input.idempotencyKey.trim().length >= 8
      ? input.idempotencyKey.trim().slice(0, 110)
      : `beca-lote:${randomUUID()}`;

  const supabase = createCampamentoClient();
  const { data: rpcData, error: rpcError } = await supabase.rpc("campa_asignar_becas_etapa", {
    p_etapa: etapaNum,
    p_asignaciones: itemsPayload,
    p_responsable: responsable,
    p_idempotency_key: idempotencyKey,
    p_nota_interna: input?.notaInterna?.trim() || null,
  });

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (rpcError || !row || !row.ok) {
    switch (row?.error_code) {
      case "INSUFFICIENT_FUND_BALANCE":
        return {
          ok: false,
          error: `El total a asignar supera el saldo disponible del fondo de la etapa ($${Number(row.nuevo_saldo_fondo || 0).toLocaleString("es-AR")}).`,
        };
      case "DESTINATARIO_NO_CRVQUISTA":
        return {
          ok: false,
          error: "Solo se pueden asignar becas del fondo de etapa a participantes con rol CRVQUISTA.",
        };
      case "WRONG_ETAPA":
        return {
          ok: false,
          error: "Todos los destinatarios deben pertenecer a la misma etapa del fondo seleccionado.",
        };
      case "INSCRIPTO_DADO_DE_BAJA":
        return { ok: false, error: "No se pueden asignar becas a un participante dado de baja." };
      case "CAMPAMENTO_YA_PAGADO":
        return { ok: false, error: "Uno de los participantes seleccionados ya tiene el campamento cubierto al 100%." };
      case "EXCEEDS_CAMPAMENTO_DEBT":
        return { ok: false, error: "Uno de los montos supera la deuda pendiente actual del participante." };
      case "IDEMPOTENCY_KEY_CONFLICT":
        return { ok: false, error: "Conflicto de idempotencia en la asignación de becas." };
      default:
        return { ok: false, error: "No se pudo completar la asignación de becas." };
    }
  }

  revalidatePath("/campamento/admin-general");
  revalidatePath(`/campamento/etapa/${etapaNum}`);

  return {
    ok: true,
    alreadyExisted: Boolean(row.already_existed),
    asignadosCount: Number(row.asignados_count) || 0,
    totalAsignado: Number(row.total_asignado) || 0,
    nuevoSaldoFondo: Number(row.nuevo_saldo_fondo) || 0,
  };
}

// ─── 6. Revertir asignación errónea de beca ─────────────────────────────────

export async function revertirBecaEtapaAction(input: {
  movimientoId: string;
  motivo: string;
  responsable?: string;
}): Promise<{
  ok: boolean;
  error?: string;
  reversionMovimientoId?: string;
  pagoId?: string;
  nuevoSaldoFondo?: number;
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
  const { data: rpcData, error: rpcError } = await supabase.rpc("campa_revertir_beca_etapa", {
    p_movimiento_id: movimientoId,
    p_motivo: motivo,
    p_responsable: responsable,
  });

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (rpcError || !row || !row.ok) {
    switch (row?.error_code) {
      case "ALREADY_REVERSED":
        return { ok: false, error: "Esta asignación de beca ya fue revertida o reintegrada." };
      case "INSCRIPTO_DADO_DE_BAJA":
        return {
          ok: false,
          error: "El participante ya fue dado de baja (su beca fue reintegrada automáticamente al fondo).",
        };
      case "NOT_A_BECA_ASSIGNMENT":
        return { ok: false, error: "Solo se pueden revertir movimientos de asignación de beca." };
      case "MOVIMIENTO_NOT_FOUND":
        return { ok: false, error: "No se encontró el movimiento indicado." };
      default:
        return { ok: false, error: "No se pudo revertir la asignación de beca." };
    }
  }

  revalidatePath("/campamento/admin-general");
  for (let e = 1; e <= 7; e++) {
    revalidatePath(`/campamento/etapa/${e}`);
  }

  return {
    ok: true,
    reversionMovimientoId: row.reversion_movimiento_id,
    pagoId: row.pago_id,
    nuevoSaldoFondo: Number(row.nuevo_saldo_fondo) || 0,
  };
}

// ─── 7. Transferir sobrantes entre etapas ───────────────────────────────────

export async function transferirFondoEtapaAction(input: {
  etapaOrigen: string;
  etapaDestino: string;
  monto: number;
  concepto: string;
  responsable?: string;
  notaInterna?: string | null;
  idempotencyKey?: string;
}): Promise<{
  ok: boolean;
  error?: string;
  alreadyExisted?: boolean;
  transferenciaGrupoId?: string;
  nuevoSaldoOrigen?: number;
  nuevoSaldoDestino?: number;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  const origen = normalizarEtapa(String(input?.etapaOrigen || ""));
  const destino = normalizarEtapa(String(input?.etapaDestino || ""));
  if (!origen || !destino || !ETAPA_NUM_REGEX.test(origen) || !ETAPA_NUM_REGEX.test(destino)) {
    return { ok: false, error: "Seleccioná etapas de origen y destino válidas (1 a 7)." };
  }
  if (origen === destino) {
    return { ok: false, error: "La etapa de origen y destino deben ser distintas." };
  }

  const monto = Number(input?.monto);
  if (!Number.isSafeInteger(monto) || monto <= 0 || monto > 100_000_000) {
    return { ok: false, error: "El monto a transferir debe ser un número entero positivo válido." };
  }

  const concepto = typeof input?.concepto === "string" ? input.concepto.trim() : "";
  if (concepto.length < 2 || concepto.length > 240) {
    return { ok: false, error: "El concepto debe tener entre 2 y 240 caracteres." };
  }

  const responsable =
    typeof input?.responsable === "string" && input.responsable.trim().length >= 2
      ? input.responsable.trim().slice(0, 120)
      : "Admin General";

  const idempotencyKey =
    typeof input?.idempotencyKey === "string" && input.idempotencyKey.trim().length >= 8
      ? input.idempotencyKey.trim().slice(0, 140)
      : `fondo-transf:${randomUUID()}`;

  const supabase = createCampamentoClient();
  const { data: rpcData, error: rpcError } = await supabase.rpc("campa_transferir_fondo_etapa", {
    p_etapa_origen: origen,
    p_etapa_destino: destino,
    p_monto: monto,
    p_concepto: concepto,
    p_responsable: responsable,
    p_idempotency_key: idempotencyKey,
    p_nota_interna: input?.notaInterna?.trim() || null,
  });

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (rpcError || !row || !row.ok) {
    switch (row?.error_code) {
      case "INSUFFICIENT_FUND_BALANCE":
        return {
          ok: false,
          error: `El monto supera el saldo disponible de la etapa origen ($${Number(row.nuevo_saldo_origen || 0).toLocaleString("es-AR")}).`,
        };
      case "SAME_ETAPA":
        return { ok: false, error: "La etapa de origen y destino deben ser distintas." };
      case "IDEMPOTENCY_KEY_CONFLICT":
        return { ok: false, error: "Conflicto de idempotencia en la transferencia." };
      default:
        return { ok: false, error: "No se pudo completar la transferencia entre etapas." };
    }
  }

  revalidatePath("/campamento/admin-general");
  revalidatePath(`/campamento/etapa/${origen}`);
  revalidatePath(`/campamento/etapa/${destino}`);

  return {
    ok: true,
    alreadyExisted: Boolean(row.already_existed),
    transferenciaGrupoId: row.transferencia_grupo_id,
    nuevoSaldoOrigen: Number(row.nuevo_saldo_origen) || 0,
    nuevoSaldoDestino: Number(row.nuevo_saldo_destino) || 0,
  };
}
