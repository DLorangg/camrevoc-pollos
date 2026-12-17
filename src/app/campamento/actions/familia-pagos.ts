"use server";

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { headers } from "next/headers";
import { createCampamentoClient } from "@/lib/supabase/campamento";
import {
  resolveTrustedClientIpFromHeaders,
  type TrustedClientIpResolution,
  type TrustedIpResolutionReason,
} from "@/lib/campamento/trusted-ip";
import {
  calcularSaldoAplicableMaximo,
  validarMontosSolicitudPagoSaldo,
} from "@/lib/campamento/pagos-saldo";
import { extraerPathComprobanteCampamento } from "@/lib/campamento/comprobante-storage";
import type { DisponibilidadSaldoCampamentoDTO } from "@/types/campamento";

// ─── Constantes de Seguridad, Tokens, Rate Limiting e Idempotencia ──────────

const FAMILIA_PAGO_TOKEN_DOMAIN = "campa_familia_pago_token";
const FAMILIA_PAGO_TOKEN_VERSION = "v1";
const FAMILIA_PAGO_TOKEN_MAX_AGE_SECONDS = 60 * 30; // 30 minutos
const FAMILIA_PAGO_TOKEN_FUTURE_SKEW_MS = 60_000; // 60 segundos de tolerancia de reloj

const FAMILIA_UPLOAD_AUTH_DOMAIN = "campa_familia_upload_auth";
const FAMILIA_UPLOAD_AUTH_VERSION = "v1";
const FAMILIA_UPLOAD_AUTH_MAX_TOTAL_AGE_SECONDS = 60 * 30; // tope absoluto 30 minutos (con renovaciones)

const RATE_LIMIT_HASH_DOMAIN = "campa_rate_limit_subject.v1";
const RATE_LIMIT_RPC_NAME = "campa_check_and_increment_rate_limit";

const IDEMPOTENCY_HASH_DOMAIN = "campa_pago_idempotency.v1";
const IDEMPOTENCY_CLAIM_RPC_NAME = "campa_claim_pago_idempotency";
const IDEMPOTENCY_RENEW_LEASE_RPC_NAME = "campa_renew_pago_idempotency_lease";
const IDEMPOTENCY_ATOMIC_REGISTER_RPC_NAME = "campa_registrar_pagos_familia_atomico";
const IDEMPOTENCY_COMPLETE_RPC_NAME = "campa_complete_pago_idempotency";
const IDEMPOTENCY_RECONCILE_RPC_NAME = "campa_reconciliar_pago_idempotency";

const STORAGE_BUCKET_COMPROBANTES = "comprobantes-campa";
const AUTHORIZED_STORAGE_PATH_REGEX = /^familias\/[0-9]{13}-[0-9a-f]{24}\.(jpg|png|webp|pdf)$/;

/**
 * Lease inicial conservador de 10 minutos (600s), complementado con renovación
 * periódica automática (`campa_renew_pago_idempotency_lease` / `renovarSubidaPagoFamilia`)
 * cada 2 minutos mientras la subida a Storage continúa activa.
 */
const IDEMPOTENCY_LEASE_SECONDS = 60 * 10; // 10 minutos
const IDEMPOTENCY_TTL_SECONDS = 60 * 30; // 30 minutos
const DEFAULT_IDEMPOTENCY_HEARTBEAT_MS = 2 * 60 * 1000; // 2 minutos

type RateLimitScope =
  | "familia_buscar_dni_ip"
  | "familia_buscar_dni_dni"
  | "familia_subir_pago_ip"
  | "familia_subir_pago_dni"
  | "familia_consultar_saldo_ip"
  | "familia_consultar_saldo_dni";

interface RateLimitConfig {
  scope: RateLimitScope;
  maxAttempts: number;
  windowSeconds: number;
  blockSeconds: number;
}

const RATE_LIMIT_BUSCAR_DNI_IP: RateLimitConfig = {
  scope: "familia_buscar_dni_ip",
  maxAttempts: 10,
  windowSeconds: 600, // 10 minutos
  blockSeconds: 900, // 15 minutos
};

const RATE_LIMIT_BUSCAR_DNI_DNI: RateLimitConfig = {
  scope: "familia_buscar_dni_dni",
  maxAttempts: 6,
  windowSeconds: 600, // 10 minutos
  blockSeconds: 900, // 15 minutos
};

/**
 * Política explícita endurecida cuando no existe fuente confiable de IP:
 * NO utiliza un bucket global compartido (que permitiría DoS cruzado entre familias),
 * sino que reduce el umbral individual por DNI y duplica el tiempo de bloqueo.
 */
const RATE_LIMIT_BUSCAR_DNI_DNI_DEGRADED: RateLimitConfig = {
  scope: "familia_buscar_dni_dni",
  maxAttempts: 3,
  windowSeconds: 600, // 10 minutos
  blockSeconds: 1800, // 30 minutos
};

const RATE_LIMIT_SUBIR_PAGO_IP: RateLimitConfig = {
  scope: "familia_subir_pago_ip",
  maxAttempts: 5,
  windowSeconds: 900, // 15 minutos
  blockSeconds: 1800, // 30 minutos
};

const RATE_LIMIT_SUBIR_PAGO_DNI: RateLimitConfig = {
  scope: "familia_subir_pago_dni",
  maxAttempts: 4,
  windowSeconds: 900, // 15 minutos
  blockSeconds: 1800, // 30 minutos
};

const RATE_LIMIT_SUBIR_PAGO_DNI_DEGRADED: RateLimitConfig = {
  scope: "familia_subir_pago_dni",
  maxAttempts: 2,
  windowSeconds: 900, // 15 minutos
  blockSeconds: 1800, // 30 minutos
};

const RATE_LIMIT_CONSULTAR_SALDO_IP: RateLimitConfig = {
  scope: "familia_consultar_saldo_ip",
  maxAttempts: 15,
  windowSeconds: 600, // 10 minutos
  blockSeconds: 900, // 15 minutos
};

const RATE_LIMIT_CONSULTAR_SALDO_DNI: RateLimitConfig = {
  scope: "familia_consultar_saldo_dni",
  maxAttempts: 10,
  windowSeconds: 600, // 10 minutos
  blockSeconds: 900, // 15 minutos
};

const RATE_LIMIT_CONSULTAR_SALDO_DNI_DEGRADED: RateLimitConfig = {
  scope: "familia_consultar_saldo_dni",
  maxAttempts: 5,
  windowSeconds: 600, // 10 minutos
  blockSeconds: 1800, // 30 minutos
};

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/;
const HEX_HEADER_REGEX = /^[0-9a-f]{24,64}$/;
const DNI_REGEX = /^[0-9]{7,9}$/;
const UUID_V4_LIKE_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_PARTICIPANTES_POR_PAGO = 6;
const MAX_MONTO_POR_PARTICIPANTE = 5_000_000;
const MIN_COMPROBANTE_BYTES = 12;
const MAX_COMPROBANTE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_TELEFONO_LENGTH = 80;
const MAX_OBSERVACIONES_LENGTH = 500;
const MAX_RECIBIDO_POR_LENGTH = 120;

const PUBLIC_REJECTION_REASON_FALLBACK =
  "El comprobante fue observado por coordinación. Por favor verificá los datos o adjuntá un nuevo comprobante.";

const INTERNAL_NOTE_MARKER_REGEX =
  /(?:\[(?:nota\s*interna|interno|privado|coord(?:inaci[oó]n)?)\]|^(?:nota\s*interna|uso\s*interno|interno)\s*:|\b(?:sospecha|duda\s+interna|no\s+mostrar|hablar\s+con\s+tesorer[ií]a)\b)/i;

// ─── DTOs Públicos (Principio de Mínimo Privilegio) ─────────────────────────

export interface PagoPendienteInfo {
  monto: number;
  created_at: string;
}

export interface PagoRechazadoPublicoDTO {
  motivo: string;
  fecha?: string | null;
}

/**
 * DTO público estrictamente acotado para el portal familiar (/campamento/pagos).
 * No expone UUIDs internos (id de inscriptos ni de pagos), observaciones internas,
 * datos médicos/alimentarios (regimen_alimentario, detalle_alimentario),
 * situación socioeconómica (dificultad_pago), ni datos de donación
 * (quiere_aportar, contacto_donacion).
 */
export interface InscriptoFamiliaPublicoDTO {
  dni: string;
  nombre: string;
  apellido: string;
  etapa: string;
  destino: string;
  tarifa: number;
  totalAbonado: number;
  saldoPendiente: number;
  pagosPendientes: PagoPendienteInfo[];
  montoPendienteTotal: number;
  pagoRechazado: PagoRechazadoPublicoDTO | null;
  /**
   * Capability temporal firmada con HMAC-SHA256 (expiración máx. 30 min) que
   * autoriza asociar un comprobante a este DNI sin exponer UUIDs.
   * No constituye una prueba de identidad del familiar.
   */
  pagoToken: string;
}

export interface BuscarInscriptoPagoResult {
  ok: boolean;
  error?: string;
  inscripto?: InscriptoFamiliaPublicoDTO;
}

export interface SubirPagoItem {
  dni: string;
  pagoToken: string;
  monto: number;
}

export interface ArchivoComprobanteMetadataInput {
  nombre: string;
  tamanoBytes: number;
  tipoDeclarado?: string | null;
  sha256: string;
  cabeceraHex: string;
}

export interface PrepararSubidaPagoInput {
  items: SubirPagoItem[];
  esEfectivo: boolean;
  recibidoPor?: string | null;
  telefono?: string | null;
  observaciones?: string | null;
  archivo: ArchivoComprobanteMetadataInput;
  previousUploadAuthToken?: string | null;
}

export interface PrepararSubidaPagoResult {
  ok: boolean;
  error?: string;
  yaRegistrado?: boolean;
  signedUploadUrl?: string;
  uploadAuthToken?: string;
  contentType?: "image/jpeg" | "image/png" | "image/webp" | "application/pdf";
  extension?: "jpg" | "png" | "webp" | "pdf";
}

export interface RenovarSubidaPagoResult {
  ok: boolean;
  error?: string;
  uploadAuthToken?: string;
}

export interface ConfirmarSubidaPagoResult {
  ok: boolean;
  error?: string;
}

interface FamiliaPagoTokenPayload {
  dni: string;
  iat: number;
  exp: number;
}

type FormatoComprobantePermitido = {
  ext: "jpg" | "png" | "webp" | "pdf";
  contentType: "image/jpeg" | "image/png" | "image/webp" | "application/pdf";
};

interface FamiliaUploadAuthPayload {
  idempotencyKey: string;
  claimToken: string;
  filePath: string;
  fileSha256: string;
  sizeBytes: number;
  contentType: FormatoComprobantePermitido["contentType"];
  ext: FormatoComprobantePermitido["ext"];
  items: Array<{ dni: string; monto: number }>;
  esEfectivo: boolean;
  recibidoPor: string | null;
  telefono: string | null;
  observaciones: string | null;
  iat: number;
  exp: number;
}

// ─── Reloj Efectivo y Primitivas Criptográficas HMAC-SHA256 ─────────────────

function getEffectiveNowMs(): number {
  const testOffset = (globalThis as Record<string, unknown>).__CAMPA_TEST_CLOCK_OFFSET_MS__;
  if (typeof testOffset === "number" && Number.isFinite(testOffset)) {
    return Date.now() + testOffset;
  }
  return Date.now();
}

function getCampaSecret(): string | null {
  const dedicatedSecret = process.env.CAMPAMENTO_SESSION_SECRET?.trim();
  if (dedicatedSecret && dedicatedSecret.length >= 32) {
    return dedicatedSecret;
  }
  return null;
}

function normalizarDniEstricto(dniInput: unknown): string | null {
  if (typeof dniInput !== "string") return null;
  const trimmed = dniInput.trim();
  if (UUID_V4_LIKE_REGEX.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, "");
  if (!DNI_REGEX.test(digits)) return null;
  return digits;
}

function computeDomainHmacB64Url(
  domain: string,
  version: string,
  payloadB64: string,
  secret: string,
): string {
  return createHmac("sha256", secret)
    .update(`${domain}.${version}.${payloadB64}`, "utf8")
    .digest("base64url");
}

function signFamiliaPagoToken(dniInput: string, nowMs: number = getEffectiveNowMs()): string | null {
  const secret = getCampaSecret();
  if (!secret) return null;

  const dni = normalizarDniEstricto(dniInput);
  if (!dni) return null;

  const payload: FamiliaPagoTokenPayload = {
    dni,
    iat: nowMs,
    exp: nowMs + FAMILIA_PAGO_TOKEN_MAX_AGE_SECONDS * 1000,
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signatureB64 = computeDomainHmacB64Url(
    FAMILIA_PAGO_TOKEN_DOMAIN,
    FAMILIA_PAGO_TOKEN_VERSION,
    payloadB64,
    secret,
  );
  return `${payloadB64}.${signatureB64}`;
}

function verifyFamiliaPagoToken(
  rawToken: unknown,
  expectedDniInput: unknown,
  nowMs: number = getEffectiveNowMs(),
): FamiliaPagoTokenPayload | null {
  if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > 2048) {
    return null;
  }

  const expectedDni = normalizarDniEstricto(expectedDniInput);
  if (!expectedDni) {
    return null;
  }

  const secret = getCampaSecret();
  if (!secret) {
    return null;
  }

  const parts = rawToken.split(".");
  if (parts.length !== 2) {
    return null;
  }

  const [payloadB64, signatureB64] = parts;
  if (
    !payloadB64 ||
    !signatureB64 ||
    !BASE64URL_REGEX.test(payloadB64) ||
    !BASE64URL_REGEX.test(signatureB64)
  ) {
    return null;
  }

  const expectedSigB64 = computeDomainHmacB64Url(
    FAMILIA_PAGO_TOKEN_DOMAIN,
    FAMILIA_PAGO_TOKEN_VERSION,
    payloadB64,
    secret,
  );
  const providedSigBuf = Buffer.from(signatureB64, "utf8");
  const expectedSigBuf = Buffer.from(expectedSigB64, "utf8");

  if (
    providedSigBuf.length !== expectedSigBuf.length ||
    !timingSafeEqual(providedSigBuf, expectedSigBuf)
  ) {
    return null;
  }

  try {
    const jsonStr = Buffer.from(payloadB64, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(jsonStr);

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }

    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      keys.length !== 3 ||
      typeof record.dni !== "string" ||
      typeof record.iat !== "number" ||
      typeof record.exp !== "number"
    ) {
      return null;
    }

    const tokenDni = normalizarDniEstricto(record.dni);
    if (!tokenDni || tokenDni !== expectedDni) {
      return null;
    }

    if (
      !Number.isFinite(record.iat) ||
      !Number.isFinite(record.exp) ||
      record.iat <= 0 ||
      record.exp <= record.iat
    ) {
      return null;
    }

    if (
      nowMs >= record.exp ||
      record.iat > nowMs + FAMILIA_PAGO_TOKEN_FUTURE_SKEW_MS ||
      record.exp - record.iat > FAMILIA_PAGO_TOKEN_MAX_AGE_SECONDS * 1000
    ) {
      return null;
    }

    return {
      dni: tokenDni,
      iat: record.iat,
      exp: record.exp,
    };
  } catch {
    return null;
  }
}

function signFamiliaUploadAuthToken(
  payload: FamiliaUploadAuthPayload,
  secret: string,
): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signatureB64 = computeDomainHmacB64Url(
    FAMILIA_UPLOAD_AUTH_DOMAIN,
    FAMILIA_UPLOAD_AUTH_VERSION,
    payloadB64,
    secret,
  );
  return `${payloadB64}.${signatureB64}`;
}

function verifyFamiliaUploadAuthToken(
  rawToken: unknown,
  options?: { allowExpired?: boolean; nowMs?: number },
): { valid: true; expired: boolean; payload: FamiliaUploadAuthPayload } | { valid: false } {
  if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > 8192) {
    return { valid: false };
  }

  const secret = getCampaSecret();
  if (!secret) {
    return { valid: false };
  }

  const parts = rawToken.split(".");
  if (parts.length !== 2) {
    return { valid: false };
  }

  const [payloadB64, signatureB64] = parts;
  if (
    !payloadB64 ||
    !signatureB64 ||
    !BASE64URL_REGEX.test(payloadB64) ||
    !BASE64URL_REGEX.test(signatureB64)
  ) {
    return { valid: false };
  }

  const expectedSigB64 = computeDomainHmacB64Url(
    FAMILIA_UPLOAD_AUTH_DOMAIN,
    FAMILIA_UPLOAD_AUTH_VERSION,
    payloadB64,
    secret,
  );
  const providedSigBuf = Buffer.from(signatureB64, "utf8");
  const expectedSigBuf = Buffer.from(expectedSigB64, "utf8");

  if (
    providedSigBuf.length !== expectedSigBuf.length ||
    !timingSafeEqual(providedSigBuf, expectedSigBuf)
  ) {
    return { valid: false };
  }

  try {
    const jsonStr = Buffer.from(payloadB64, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(jsonStr);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { valid: false };
    }

    const r = parsed as Record<string, unknown>;
    if (
      typeof r.idempotencyKey !== "string" ||
      !HEX_SHA256_REGEX.test(r.idempotencyKey) ||
      typeof r.claimToken !== "string" ||
      !HEX_SHA256_REGEX.test(r.claimToken) ||
      typeof r.filePath !== "string" ||
      !AUTHORIZED_STORAGE_PATH_REGEX.test(r.filePath) ||
      typeof r.fileSha256 !== "string" ||
      !HEX_SHA256_REGEX.test(r.fileSha256) ||
      typeof r.sizeBytes !== "number" ||
      !Number.isInteger(r.sizeBytes) ||
      r.sizeBytes < MIN_COMPROBANTE_BYTES ||
      r.sizeBytes > MAX_COMPROBANTE_BYTES ||
      (r.contentType !== "image/jpeg" &&
        r.contentType !== "image/png" &&
        r.contentType !== "image/webp" &&
        r.contentType !== "application/pdf") ||
      (r.ext !== "jpg" && r.ext !== "png" && r.ext !== "webp" && r.ext !== "pdf") ||
      !Array.isArray(r.items) ||
      r.items.length < 1 ||
      r.items.length > MAX_PARTICIPANTES_POR_PAGO ||
      typeof r.esEfectivo !== "boolean" ||
      (r.recibidoPor !== null && typeof r.recibidoPor !== "string") ||
      (r.telefono !== null && typeof r.telefono !== "string") ||
      (r.observaciones !== null && typeof r.observaciones !== "string") ||
      typeof r.iat !== "number" ||
      typeof r.exp !== "number" ||
      !Number.isFinite(r.iat) ||
      !Number.isFinite(r.exp) ||
      r.iat <= 0 ||
      r.exp <= r.iat ||
      r.exp - r.iat > FAMILIA_UPLOAD_AUTH_MAX_TOTAL_AGE_SECONDS * 1000
    ) {
      return { valid: false };
    }

    const normalizedItems: Array<{ dni: string; monto: number }> = [];
    for (const rawIt of r.items) {
      if (typeof rawIt !== "object" || rawIt === null || Array.isArray(rawIt)) {
        return { valid: false };
      }
      const itRec = rawIt as Record<string, unknown>;
      const dni = normalizarDniEstricto(itRec.dni);
      const monto = itRec.monto;
      if (
        !dni ||
        typeof monto !== "number" ||
        !Number.isInteger(monto) ||
        monto <= 0 ||
        monto > MAX_MONTO_POR_PARTICIPANTE
      ) {
        return { valid: false };
      }
      normalizedItems.push({ dni, monto });
    }

    const nowMs = options?.nowMs ?? getEffectiveNowMs();
    if (r.iat > nowMs + FAMILIA_PAGO_TOKEN_FUTURE_SKEW_MS) {
      return { valid: false };
    }

    const expired = nowMs >= r.exp;
    if (expired && !options?.allowExpired) {
      return { valid: false };
    }

    return {
      valid: true,
      expired,
      payload: {
        idempotencyKey: r.idempotencyKey,
        claimToken: r.claimToken,
        filePath: r.filePath,
        fileSha256: r.fileSha256,
        sizeBytes: r.sizeBytes,
        contentType: r.contentType,
        ext: r.ext,
        items: normalizedItems,
        esEfectivo: r.esEfectivo,
        recibidoPor: r.recibidoPor,
        telefono: r.telefono,
        observaciones: r.observaciones,
        iat: r.iat,
        exp: r.exp,
      },
    };
  } catch {
    return { valid: false };
  }
}

// ─── Obtención, Canonicalización IPv6 y Validación de IP Confiable ──────────

async function resolveTrustedClientIp(): Promise<TrustedClientIpResolution> {
  try {
    const hdrs = await headers();
    return resolveTrustedClientIpFromHeaders(hdrs);
  } catch {
    return { ip: null, reason: "HEADERS_UNAVAILABLE" };
  }
}

function registrarEventoSinIpConfiable(
  actionName: "buscar_dni" | "preparar_pago" | "subir_pago",
  reason: TrustedIpResolutionReason,
  failClosed: boolean,
): void {
  // Registro estructurado seguro: NO incluye IPs crudas, encabezados ni DNIs (cero PII).
  console.warn(
    `[familia-pagos][ip-control] ip_confiable=false action=${actionName} reason=${reason} modo=${
      failClosed ? "FAIL_CLOSED" : "DEGRADED_STRICT_PER_DNI"
    }`,
  );
}

// ─── Rate Limiting Persistente e Independiente (PostgreSQL + RPC) ───────────

function deriveRateLimitSubjectHash(
  scope: RateLimitScope,
  subjectKey: string,
  secret: string,
): string {
  return createHmac("sha256", secret)
    .update(`${RATE_LIMIT_HASH_DOMAIN}:${scope}:${subjectKey}`, "utf8")
    .digest("hex");
}

async function verificarRateLimitCampamento(
  supabase: ReturnType<typeof createCampamentoClient>,
  config: RateLimitConfig,
  subjectKey: string,
): Promise<{ allowed: boolean; error?: string; invalidScope?: boolean }> {
  const secret = getCampaSecret();
  if (!secret) {
    console.error("[familia-pagos] Secreto de servidor no disponible para rate limiting.");
    return {
      allowed: false,
      error: "El servicio no está disponible temporalmente. Intentá nuevamente más tarde.",
    };
  }

  const subjectHash = deriveRateLimitSubjectHash(config.scope, subjectKey, secret);

  try {
    const { data, error } = await supabase.rpc(RATE_LIMIT_RPC_NAME, {
      p_scope: config.scope,
      p_subject_hash: subjectHash,
      p_max_attempts: config.maxAttempts,
      p_window_seconds: config.windowSeconds,
      p_block_seconds: config.blockSeconds,
    });

    if (error) {
      const errCode = String((error as { code?: string }).code || "").toUpperCase();
      const errMsg = String((error as { message?: string }).message || "");
      const isInvalidScope =
        errMsg.includes("INVALID_RATE_LIMIT_SCOPE") ||
        (errCode === "22023" && errMsg.toLowerCase().includes("scope"));
      if (isInvalidScope) {
        return {
          allowed: false,
          invalidScope: true,
          error: "Migración de saldos pendiente.",
        };
      }
      console.error(`[familia-pagos] Error al evaluar rate limit (${config.scope}).`);
      return {
        allowed: false,
        error: "No se pudo procesar la solicitud en este momento. Intentá nuevamente en unos minutos.",
      };
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row.allowed !== "boolean") {
      console.error(`[familia-pagos] Respuesta inválida de RPC de rate limit (${config.scope}).`);
      return {
        allowed: false,
        error: "No se pudo procesar la solicitud en este momento. Intentá nuevamente en unos minutos.",
      };
    }

    if (!row.allowed) {
      return {
        allowed: false,
        error: "Realizaste demasiados intentos seguidos. Por favor aguardá unos minutos antes de volver a intentar.",
      };
    }

    return { allowed: true };
  } catch {
    console.error(`[familia-pagos] Excepción al evaluar rate limit (${config.scope}).`);
    return {
      allowed: false,
      error: "No se pudo procesar la solicitud en este momento. Intentá nuevamente en unos minutos.",
    };
  }
}

// ─── Idempotencia con Lease Renovable, Registro Transaccional y Reconciliación ─

function computeServerPagoIdempotencyKey(
  params: {
    items: Array<{ dni: string; monto: number }>;
    fileSha256: string;
    esEfectivo: boolean;
    recibidoPor: string | null;
  },
  secret: string,
): string {
  const canonicalItems = [...params.items]
    .sort((a, b) => a.dni.localeCompare(b.dni))
    .map((it) => `${it.dni}:${it.monto}`)
    .join("|");

  const canonicalPaymentMode = params.esEfectivo
    ? `efectivo:${(params.recibidoPor || "").toLowerCase()}`
    : "transferencia";

  return createHmac("sha256", secret)
    .update(
      `${IDEMPOTENCY_HASH_DOMAIN}:${canonicalItems}:${canonicalPaymentMode}:${params.fileSha256.toLowerCase()}`,
      "utf8",
    )
    .digest("hex");
}

function generateIdempotencyClaimToken(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Consulta de solo lectura (post-verificación criptográfica de `pagoToken`) para
 * detectar reenvíos idénticos sobre claves ya activas (`PROCESSING` con lease vigente
 * o `COMPLETED` con TTL vigente) sin consumir cupos adicionales de rate limit.
 * Si la consulta falla o la clave expiró, continúa al flujo normal fail-closed.
 */
async function verificarDuplicadoIdempotenteActivo(
  supabase: ReturnType<typeof createCampamentoClient>,
  idempotencyKey: string,
): Promise<{ isDuplicateActive: true; error: string } | { isDuplicateActive: false }> {
  try {
    const { data, error } = await supabase
      .from("campa_pago_idempotency")
      .select("status, lease_expires_at, expires_at")
      .eq("idempotency_key", idempotencyKey)
      .maybeSingle();

    if (error || !data || typeof data.status !== "string") {
      return { isDuplicateActive: false };
    }

    const nowMs = getEffectiveNowMs();
    const expiresAtMs = Date.parse(String(data.expires_at || ""));
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      return { isDuplicateActive: false };
    }

    if (data.status === "COMPLETED") {
      return {
        isDuplicateActive: true,
        error: "Este comprobante ya fue registrado recientemente para los mismos participantes e importes.",
      };
    }

    if (data.status === "PROCESSING") {
      const leaseExpiresAtMs = Date.parse(String(data.lease_expires_at || ""));
      if (Number.isFinite(leaseExpiresAtMs) && leaseExpiresAtMs > nowMs) {
        return {
          isDuplicateActive: true,
          error: "Este comprobante ya se está procesando en este momento. Por favor aguardá unos segundos.",
        };
      }
    }

    return { isDuplicateActive: false };
  } catch {
    return { isDuplicateActive: false };
  }
}

async function reclamarIdempotenciaPago(
  supabase: ReturnType<typeof createCampamentoClient>,
  idempotencyKey: string,
  claimToken: string,
): Promise<{ acquired: boolean; error?: string }> {
  try {
    const { data, error } = await supabase.rpc(IDEMPOTENCY_CLAIM_RPC_NAME, {
      p_idempotency_key: idempotencyKey,
      p_claim_token: claimToken,
      p_lease_seconds: IDEMPOTENCY_LEASE_SECONDS,
      p_ttl_seconds: IDEMPOTENCY_TTL_SECONDS,
    });

    if (error) {
      console.error("[familia-pagos] Error al reclamar clave de idempotencia.");
      return {
        acquired: false,
        error: "No se pudo procesar el envío en este momento. Intentá nuevamente en unos instantes.",
      };
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row.acquired !== "boolean") {
      console.error("[familia-pagos] Respuesta inválida de RPC de idempotencia.");
      return {
        acquired: false,
        error: "No se pudo procesar el envío en este momento. Intentá nuevamente en unos instantes.",
      };
    }

    if (!row.acquired) {
      const status = typeof row.current_status === "string" ? row.current_status : "COMPLETED";
      if (status === "PROCESSING") {
        return {
          acquired: false,
          error: "Este comprobante ya se está procesando en este momento. Por favor aguardá unos segundos.",
        };
      }
      return {
        acquired: false,
        error: "Este comprobante ya fue registrado recientemente para los mismos participantes e importes.",
      };
    }

    return { acquired: true };
  } catch {
    console.error("[familia-pagos] Excepción al reclamar clave de idempotencia.");
    return {
      acquired: false,
      error: "No se pudo procesar el envío en este momento. Intentá nuevamente en unos instantes.",
    };
  }
}

async function renovarLeaseIdempotenciaPago(
  supabase: ReturnType<typeof createCampamentoClient>,
  idempotencyKey: string,
  claimToken: string,
): Promise<{ ok: boolean; errorCode?: string }> {
  try {
    const { data, error } = await supabase.rpc(IDEMPOTENCY_RENEW_LEASE_RPC_NAME, {
      p_idempotency_key: idempotencyKey,
      p_claim_token: claimToken,
      p_lease_seconds: IDEMPOTENCY_LEASE_SECONDS,
    });

    if (error) {
      console.error("[familia-pagos] Error al renovar lease de idempotencia.");
      return { ok: false, errorCode: "RPC_ERROR" };
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row.renewed !== "boolean" || !row.renewed) {
      const errorCode =
        row && typeof row.error_code === "string" ? row.error_code : "RENEWAL_REJECTED";
      console.error("[familia-pagos] No se pudo renovar el lease de idempotencia.");
      return { ok: false, errorCode };
    }

    return { ok: true };
  } catch {
    console.error("[familia-pagos] Excepción al renovar lease de idempotencia.");
    return { ok: false, errorCode: "RPC_EXCEPTION" };
  }
}

async function ejecutarConRenovacionDeLease<T>(
  supabase: ReturnType<typeof createCampamentoClient>,
  idempotencyKey: string,
  claimToken: string,
  operation: () => Promise<T>,
): Promise<{ result: T; leaseLost: boolean }> {
  const customInterval = (globalThis as Record<string, unknown>).__CAMPA_TEST_LEASE_HEARTBEAT_MS__;
  const intervalMs =
    typeof customInterval === "number" && customInterval >= 10
      ? customInterval
      : DEFAULT_IDEMPOTENCY_HEARTBEAT_MS;

  let leaseLost = false;
  let renewalInFlight: Promise<void> | null = null;

  const timer = setInterval(() => {
    if (leaseLost || renewalInFlight) return;
    renewalInFlight = (async () => {
      const res = await renovarLeaseIdempotenciaPago(supabase, idempotencyKey, claimToken);
      if (!res.ok) {
        leaseLost = true;
      }
    })().finally(() => {
      renewalInFlight = null;
    });
  }, intervalMs);

  if (typeof timer.unref === "function") {
    timer.unref();
  }

  try {
    const result = await operation();
    if (renewalInFlight) {
      await renewalInFlight;
    }
    return { result, leaseLost };
  } finally {
    clearInterval(timer);
  }
}

async function finalizarIdempotenciaPago(
  supabase: ReturnType<typeof createCampamentoClient>,
  idempotencyKey: string,
  claimToken: string,
  success: boolean,
): Promise<{ ok: boolean; errorCode?: string }> {
  try {
    const { data, error } = await supabase.rpc(IDEMPOTENCY_COMPLETE_RPC_NAME, {
      p_idempotency_key: idempotencyKey,
      p_claim_token: claimToken,
      p_success: success,
    });

    if (error) {
      console.error("[familia-pagos] Error al finalizar estado de idempotencia.");
      return { ok: false, errorCode: "RPC_ERROR" };
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row.completed !== "boolean" || row.completed !== true) {
      const errorCode =
        row && typeof row.error_code === "string" ? row.error_code : "COMPLETE_NOT_CONFIRMED";
      console.error(`[familia-pagos] Finalización de idempotencia rechazada (${errorCode}).`);
      return { ok: false, errorCode };
    }

    return { ok: true };
  } catch {
    console.error("[familia-pagos] Excepción al finalizar estado de idempotencia.");
    return { ok: false, errorCode: "RPC_EXCEPTION" };
  }
}

async function registrarPagosFamiliaAtomico(
  supabase: ReturnType<typeof createCampamentoClient>,
  params: {
    idempotencyKey: string;
    claimToken: string;
    items: Array<{ inscripto_id: string; monto: number }>;
    comprobanteUrl: string;
    observaciones: string | null;
    telefono: string | null;
    esEfectivo: boolean;
    recibidoPor: string | null;
  },
): Promise<{ ok: boolean; errorCode?: string }> {
  try {
    const { data, error } = await supabase.rpc(IDEMPOTENCY_ATOMIC_REGISTER_RPC_NAME, {
      p_idempotency_key: params.idempotencyKey,
      p_claim_token: params.claimToken,
      p_items: params.items,
      p_comprobante_url: params.comprobanteUrl,
      p_observaciones: params.observaciones,
      p_contacto_telefono: params.telefono,
      p_es_efectivo: params.esEfectivo,
      p_recibido_por: params.recibidoPor,
    });

    if (error) {
      console.error("[familia-pagos] Error en RPC transaccional de registro de pagos.");
      return { ok: false, errorCode: "RPC_ERROR" };
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (
      !row ||
      typeof row.committed !== "boolean" ||
      row.committed !== true ||
      typeof row.inserted_count !== "number" ||
      row.inserted_count !== params.items.length
    ) {
      const errorCode =
        row && typeof row.error_code === "string" ? row.error_code : "ATOMIC_COMMIT_REJECTED";
      console.error(`[familia-pagos] Transacción de pagos no confirmada (${errorCode}).`);
      return { ok: false, errorCode };
    }

    return { ok: true };
  } catch {
    console.error("[familia-pagos] Excepción en RPC transaccional de registro de pagos.");
    return { ok: false, errorCode: "RPC_EXCEPTION" };
  }
}

type ReconciliacionIdempotenciaResult =
  | { estado: "CONFIRMADO_COMPLETED"; puedeCompensarStorage: false }
  | { estado: "SUPERADO_YA_COMPLETADO"; puedeCompensarStorage: boolean }
  | { estado: "CONFIRMADO_ABORTADO"; puedeCompensarStorage: boolean }
  | { estado: "TRANSACCION_ACTIVA"; puedeCompensarStorage: false }
  | { estado: "SUPERADO_POR_OTRO_CLAIM"; puedeCompensarStorage: boolean }
  | { estado: "NO_ENCONTRADO"; puedeCompensarStorage: boolean }
  | { estado: "AMBIGUO_ERROR_CONEXION"; puedeCompensarStorage: false };

/**
 * Reconciliación serializada en PostgreSQL post-fallo (`campa_reconciliar_pago_idempotency`):
 * Adquiere el mismo advisory lock transaccional y verifica `claim_token`, `comprobante_url`
 * del intento ganador y la tabla `public.pagos` antes de autorizar cualquier compensación
 * en Storage. Si un intento A perdió su lease y un intento B completó la operación con otro
 * comprobante, devuelve `SUPERADO_YA_COMPLETADO` con `puedeCompensarStorage = true` únicamente
 * para el archivo huérfano de A, sin tocar jamás un archivo asociado a un pago confirmado.
 */
async function reconciliarEstadoPostFallo(
  supabase: ReturnType<typeof createCampamentoClient>,
  idempotencyKey: string,
  claimToken: string,
  waitForLock = true,
  comprobanteUrl: string | null = null,
): Promise<ReconciliacionIdempotenciaResult> {
  try {
    const { data, error } = await supabase.rpc(IDEMPOTENCY_RECONCILE_RPC_NAME, {
      p_idempotency_key: idempotencyKey,
      p_claim_token: claimToken,
      p_wait_for_lock: waitForLock,
      p_comprobante_url: comprobanteUrl,
    });

    if (error) {
      console.error("[familia-pagos] Error de transporte/RPC al reconciliar serializadamente post-fallo.");
      return { estado: "AMBIGUO_ERROR_CONEXION", puedeCompensarStorage: false };
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row.reconciliation_status !== "string") {
      console.error("[familia-pagos] Respuesta malformada en RPC de reconciliación.");
      return { estado: "AMBIGUO_ERROR_CONEXION", puedeCompensarStorage: false };
    }

    const status = row.reconciliation_status;
    const canCompensate = row.can_compensate_storage === true;

    if (status === "CONFIRMED_COMPLETED") {
      return { estado: "CONFIRMADO_COMPLETED", puedeCompensarStorage: false };
    }

    if (status === "SUPERSEDED_COMPLETED") {
      return { estado: "SUPERADO_YA_COMPLETADO", puedeCompensarStorage: canCompensate };
    }

    if (status === "TRANSACTION_STILL_ACTIVE") {
      return { estado: "TRANSACCION_ACTIVA", puedeCompensarStorage: false };
    }

    if (status === "CONFIRMED_ABORTED") {
      return { estado: "CONFIRMADO_ABORTADO", puedeCompensarStorage: canCompensate };
    }

    if (status === "SUPERSEDED_BY_ANOTHER_CLAIM") {
      return { estado: "SUPERADO_POR_OTRO_CLAIM", puedeCompensarStorage: canCompensate };
    }

    if (status === "NOT_FOUND") {
      return { estado: "NO_ENCONTRADO", puedeCompensarStorage: canCompensate };
    }

    return { estado: "AMBIGUO_ERROR_CONEXION", puedeCompensarStorage: false };
  } catch {
    console.error("[familia-pagos] Excepción al ejecutar RPC de reconciliación serializada post-fallo.");
    return { estado: "AMBIGUO_ERROR_CONEXION", puedeCompensarStorage: false };
  }
}

// ─── Validación de Archivos (Extensión, MIME, Magic Bytes y SHA-256) ────────

const EXTENSION_TO_FORMAT: Record<string, FormatoComprobantePermitido> = {
  ".jpg": { ext: "jpg", contentType: "image/jpeg" },
  ".jpeg": { ext: "jpg", contentType: "image/jpeg" },
  ".png": { ext: "png", contentType: "image/png" },
  ".webp": { ext: "webp", contentType: "image/webp" },
  ".pdf": { ext: "pdf", contentType: "application/pdf" },
};

function resolverFormatoPorExtension(nombreArchivo: unknown): FormatoComprobantePermitido | null {
  if (typeof nombreArchivo !== "string") return null;
  const rawName = nombreArchivo.trim().toLowerCase();
  const dotIdx = rawName.lastIndexOf(".");
  if (dotIdx < 0) return null;
  return EXTENSION_TO_FORMAT[rawName.slice(dotIdx)] ?? null;
}

function esMimeDeclaradoCompatible(
  declaredMimeRaw: unknown,
  expectedContentType: FormatoComprobantePermitido["contentType"],
): boolean {
  if (declaredMimeRaw === null || declaredMimeRaw === undefined) return true;
  if (typeof declaredMimeRaw !== "string") return false;
  const declared = declaredMimeRaw.trim().toLowerCase();
  // Algunos navegadores móviles/Linux envían cadena vacía o application/octet-stream;
  // nunca se confía en este valor por sí solo (siempre se exigen extensión + magic bytes reales).
  if (declared === "" || declared === "application/octet-stream") {
    return true;
  }
  const normalized = declared === "image/jpg" ? "image/jpeg" : declared;
  return normalized === expectedContentType;
}

function detectarFormatoPorMagicBytes(buffer: Buffer): FormatoComprobantePermitido | null {
  if (buffer.length < MIN_COMPROBANTE_BYTES) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: "jpg", contentType: "image/jpeg" };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { ext: "png", contentType: "image/png" };
  }

  // WEBP: "RIFF" .... "WEBP"
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return { ext: "webp", contentType: "image/webp" };
  }

  // PDF: "%PDF-" (25 50 44 46 2D)
  if (
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d
  ) {
    return { ext: "pdf", contentType: "application/pdf" };
  }

  return null;
}

async function validarComprobanteAdjunto(
  file: unknown,
  esEfectivo: boolean,
): Promise<
  | { ok: true; buffer: Buffer; sha256: string; contentType: FormatoComprobantePermitido["contentType"]; extension: FormatoComprobantePermitido["ext"] }
  | { ok: false; error: string }
> {
  if (!file || typeof file !== "object" || typeof (file as File).arrayBuffer !== "function") {
    return {
      ok: false,
      error: esEfectivo
        ? "El comprobante o recibo del pago en efectivo es obligatorio."
        : "El archivo de comprobante de transferencia es obligatorio.",
    };
  }

  const typedFile = file as File;
  if (!Number.isFinite(typedFile.size) || typedFile.size <= 0) {
    return {
      ok: false,
      error: esEfectivo
        ? "El comprobante o recibo del pago en efectivo es obligatorio."
        : "El archivo de comprobante de transferencia es obligatorio.",
    };
  }

  if (typedFile.size > MAX_COMPROBANTE_BYTES) {
    return {
      ok: false,
      error: "El archivo adjunto supera el tamaño máximo permitido de 10 MB.",
    };
  }

  const expectedByExt = resolverFormatoPorExtension(typedFile.name);
  if (!expectedByExt) {
    return {
      ok: false,
      error: "Formato de archivo no permitido. Adjuntá una imagen (JPG, PNG, WEBP) o un archivo PDF.",
    };
  }

  if (!esMimeDeclaradoCompatible(typedFile.type, expectedByExt.contentType)) {
    return {
      ok: false,
      error: "El tipo de archivo declarado no coincide con un comprobante válido (JPG, PNG, WEBP o PDF).",
    };
  }

  let buffer: Buffer;
  try {
    const ab = await typedFile.arrayBuffer();
    buffer = Buffer.from(ab);
  } catch {
    return {
      ok: false,
      error: "No se pudo leer el archivo adjunto. Intentá nuevamente.",
    };
  }

  if (buffer.length < MIN_COMPROBANTE_BYTES || buffer.length > MAX_COMPROBANTE_BYTES) {
    return {
      ok: false,
      error: "El archivo adjunto no es válido o supera el límite de 10 MB.",
    };
  }

  const detectedByMagic = detectarFormatoPorMagicBytes(buffer);
  if (!detectedByMagic || detectedByMagic.contentType !== expectedByExt.contentType) {
    return {
      ok: false,
      error: "El contenido real del archivo no corresponde a una imagen (JPG, PNG, WEBP) ni a un documento PDF válido.",
    };
  }

  const sha256 = createHash("sha256").update(buffer).digest("hex");

  return {
    ok: true,
    buffer,
    sha256,
    contentType: detectedByMagic.contentType,
    extension: detectedByMagic.ext,
  };
}

function validarMetadataArchivoParaSubidaDirecta(
  archivoRaw: unknown,
  esEfectivo: boolean,
):
  | {
      ok: true;
      tamanoBytes: number;
      sha256: string;
      formato: FormatoComprobantePermitido;
    }
  | { ok: false; error: string } {
  if (typeof archivoRaw !== "object" || archivoRaw === null || Array.isArray(archivoRaw)) {
    return {
      ok: false,
      error: esEfectivo
        ? "El comprobante o recibo del pago en efectivo es obligatorio."
        : "El archivo de comprobante de transferencia es obligatorio.",
    };
  }

  const rec = archivoRaw as Record<string, unknown>;
  const tamanoBytes = rec.tamanoBytes;
  if (typeof tamanoBytes !== "number" || !Number.isInteger(tamanoBytes) || tamanoBytes <= 0) {
    return {
      ok: false,
      error: esEfectivo
        ? "El comprobante o recibo del pago en efectivo es obligatorio."
        : "El archivo de comprobante de transferencia es obligatorio.",
    };
  }

  if (tamanoBytes > MAX_COMPROBANTE_BYTES) {
    return {
      ok: false,
      error: "El archivo adjunto supera el tamaño máximo permitido de 10 MB.",
    };
  }

  if (tamanoBytes < MIN_COMPROBANTE_BYTES) {
    return {
      ok: false,
      error: "El archivo adjunto está vacío o dañado.",
    };
  }

  const expectedByExt = resolverFormatoPorExtension(rec.nombre);
  if (!expectedByExt) {
    return {
      ok: false,
      error: "Formato de archivo no permitido. Adjuntá una imagen (JPG, PNG, WEBP) o un archivo PDF.",
    };
  }

  if (!esMimeDeclaradoCompatible(rec.tipoDeclarado, expectedByExt.contentType)) {
    return {
      ok: false,
      error: "El tipo de archivo declarado no coincide con un comprobante válido (JPG, PNG, WEBP o PDF).",
    };
  }

  const rawSha256 = typeof rec.sha256 === "string" ? rec.sha256.trim().toLowerCase() : "";
  if (!HEX_SHA256_REGEX.test(rawSha256)) {
    return {
      ok: false,
      error: "No se pudo verificar la integridad del archivo seleccionado. Volvé a seleccionarlo.",
    };
  }

  const rawHeaderHex = typeof rec.cabeceraHex === "string" ? rec.cabeceraHex.trim().toLowerCase() : "";
  if (!HEX_HEADER_REGEX.test(rawHeaderHex) || rawHeaderHex.length % 2 !== 0) {
    return {
      ok: false,
      error: "El contenido real del archivo no corresponde a una imagen (JPG, PNG, WEBP) ni a un documento PDF válido.",
    };
  }

  const headerBuf = Buffer.from(rawHeaderHex, "hex");
  const detectedByMagic = detectarFormatoPorMagicBytes(headerBuf);
  if (!detectedByMagic || detectedByMagic.contentType !== expectedByExt.contentType) {
    return {
      ok: false,
      error: "El contenido real del archivo no corresponde a una imagen (JPG, PNG, WEBP) ni a un documento PDF válido.",
    };
  }

  return {
    ok: true,
    tamanoBytes,
    sha256: rawSha256,
    formato: detectedByMagic,
  };
}

/**
 * Validación determinística sin acceso a red ni base de datos:
 * Valida participantes (1..6), ausencia de UUIDs crudos, DNIs únicos, montos enteros
 * positivos y la firma HMAC-SHA256 de `pagoToken` de cada participante antes de consumir
 * cualquier intento de rate limit.
 */
function validarParticipantesYTokensEnMemoria(
  parsedItems: unknown,
):
  | {
      ok: true;
      items: Array<{ dni: string; monto: number; tokenIat: number; tokenExp: number }>;
      minTokenExp: number;
    }
  | { ok: false; error: string } {
  if (!Array.isArray(parsedItems) || parsedItems.length === 0) {
    return { ok: false, error: "No se especificaron participantes para este pago." };
  }

  if (parsedItems.length > MAX_PARTICIPANTES_POR_PAGO) {
    return {
      ok: false,
      error: `No se pueden incluir más de ${MAX_PARTICIPANTES_POR_PAGO} participantes en un mismo envío.`,
    };
  }

  const validatedItems: Array<{ dni: string; monto: number; tokenIat: number; tokenExp: number }> = [];
  const seenDnis = new Set<string>();
  let minTokenExp = Number.POSITIVE_INFINITY;

  for (const rawItem of parsedItems) {
    if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
      return { ok: false, error: "Información de participantes no válida." };
    }

    const itemRecord = rawItem as Record<string, unknown>;

    if ("inscriptoId" in itemRecord || "inscripto_id" in itemRecord || "id" in itemRecord) {
      return {
        ok: false,
        error: "Identificador de participante no permitido. Volvé a buscar el DNI antes de enviar.",
      };
    }

    const dniNormalizado = normalizarDniEstricto(itemRecord.dni);
    if (!dniNormalizado) {
      return {
        ok: false,
        error: "El DNI de uno de los participantes no es válido.",
      };
    }

    if (seenDnis.has(dniNormalizado)) {
      return {
        ok: false,
        error: "No se puede incluir al mismo participante más de una vez en la misma transferencia.",
      };
    }
    seenDnis.add(dniNormalizado);

    const verifiedToken = verifyFamiliaPagoToken(itemRecord.pagoToken, dniNormalizado);
    if (!verifiedToken) {
      return {
        ok: false,
        error: "La autorización de consulta expiró o no es válida. Por favor buscá nuevamente el DNI del participante.",
      };
    }

    const montoNum = Number(itemRecord.monto);
    if (
      typeof itemRecord.monto === "boolean" ||
      !Number.isFinite(montoNum) ||
      !Number.isInteger(montoNum) ||
      montoNum <= 0 ||
      montoNum > MAX_MONTO_POR_PARTICIPANTE
    ) {
      return {
        ok: false,
        error: "El monto correspondiente a cada participante debe ser un número entero positivo válido.",
      };
    }

    if (verifiedToken.exp < minTokenExp) {
      minTokenExp = verifiedToken.exp;
    }

    validatedItems.push({
      dni: verifiedToken.dni,
      monto: montoNum,
      tokenIat: verifiedToken.iat,
      tokenExp: verifiedToken.exp,
    });
  }

  return { ok: true, items: validatedItems, minTokenExp };
}

function generarRutaSeguraComprobante(
  idempotencyKey: string,
  claimToken: string,
  extension: FormatoComprobantePermitido["ext"],
  secret: string,
  issuedAtMs: number = getEffectiveNowMs(),
): string {
  const randomDigest = createHmac("sha256", secret)
    .update(`storage_path.v1:${idempotencyKey}:${claimToken}:${issuedAtMs}`, "utf8")
    .digest("hex")
    .slice(0, 24);
  return `familias/${issuedAtMs}-${randomDigest}.${extension}`;
}

function validarOrigenSignedUploadUrl(signedUrl: unknown): signedUrl is string {
  if (typeof signedUrl !== "string" || signedUrl.length === 0 || signedUrl.length > 4096) {
    return false;
  }
  try {
    const parsed = new URL(signedUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    const configuredBase = process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL?.trim();
    if (configuredBase) {
      const expectedOrigin = new URL(configuredBase).origin;
      if (parsed.origin !== expectedOrigin) {
        return false;
      }
    }
    return parsed.pathname.includes(`/object/upload/sign/${STORAGE_BUCKET_COMPROBANTES}/`);
  } catch {
    return false;
  }
}

async function leerBlobConLimiteEstricto(
  data: unknown,
  maxBytes: number,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; reason: "TOO_LARGE" | "READ_ERROR" }> {
  try {
    if (Buffer.isBuffer(data)) {
      if (data.length > maxBytes) return { ok: false, reason: "TOO_LARGE" };
      return { ok: true, buffer: data };
    }

    if (data instanceof Uint8Array) {
      if (data.byteLength > maxBytes) return { ok: false, reason: "TOO_LARGE" };
      return { ok: true, buffer: Buffer.from(data) };
    }

    if (data && typeof data === "object" && typeof (data as Blob).stream === "function") {
      const blob = data as Blob;
      if (typeof blob.size === "number" && blob.size > maxBytes) {
        return { ok: false, reason: "TOO_LARGE" };
      }
      const reader = blob.stream().getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > maxBytes) {
              await reader.cancel().catch(() => undefined);
              return { ok: false, reason: "TOO_LARGE" };
            }
            chunks.push(Buffer.from(value));
          }
        }
      } finally {
        reader.releaseLock();
      }
      return { ok: true, buffer: Buffer.concat(chunks, total) };
    }

    if (data && typeof data === "object" && typeof (data as Blob).arrayBuffer === "function") {
      const ab = await (data as Blob).arrayBuffer();
      if (ab.byteLength > maxBytes) return { ok: false, reason: "TOO_LARGE" };
      return { ok: true, buffer: Buffer.from(ab) };
    }

    return { ok: false, reason: "READ_ERROR" };
  } catch {
    return { ok: false, reason: "READ_ERROR" };
  }
}

async function verificarArchivoSubidoEnStorage(
  supabase: ReturnType<typeof createCampamentoClient>,
  payload: FamiliaUploadAuthPayload,
): Promise<{ ok: true } | { ok: false; kind: "NOT_FOUND" | "INVALID_FILE" | "STORAGE_ERROR"; error: string }> {
  if (!AUTHORIZED_STORAGE_PATH_REGEX.test(payload.filePath)) {
    return {
      ok: false,
      kind: "INVALID_FILE",
      error: "Ruta de comprobante no autorizada.",
    };
  }

  const bucket = supabase.storage.from(STORAGE_BUCKET_COMPROBANTES) as {
    info?: (path: string) => Promise<{ data: Record<string, unknown> | null; error: { message?: string; statusCode?: string | number; status?: number } | null }>;
    download?: (path: string) => PromiseLike<{ data: unknown; error: { message?: string; statusCode?: string | number; status?: number } | null }>;
  };

  // 1. Guardia previa por metadatos (`info`) para rechazar archivos excesivos sin descargarlos a memoria
  if (typeof bucket.info === "function") {
    try {
      const { data: infoData, error: infoError } = await bucket.info(payload.filePath);
      if (infoError) {
        const status = Number(infoError.status ?? infoError.statusCode ?? 0);
        if (status === 404 || status === 400) {
          return {
            ok: false,
            kind: "NOT_FOUND",
            error: "No se encontró el archivo subido en el almacenamiento. Por favor intentá enviarlo nuevamente.",
          };
        }
        return {
          ok: false,
          kind: "STORAGE_ERROR",
          error: "No se pudo verificar el comprobante subido en este momento. Por favor aguardá unos instantes.",
        };
      }

      if (infoData) {
        const metaObj =
          typeof infoData.metadata === "object" && infoData.metadata !== null
            ? (infoData.metadata as Record<string, unknown>)
            : null;
        const reportedSize =
          typeof infoData.size === "number"
            ? infoData.size
            : typeof metaObj?.size === "number"
              ? metaObj.size
              : null;

        if (
          reportedSize !== null &&
          (reportedSize < MIN_COMPROBANTE_BYTES ||
            reportedSize > MAX_COMPROBANTE_BYTES ||
            reportedSize !== payload.sizeBytes)
        ) {
          return {
            ok: false,
            kind: "INVALID_FILE",
            error: "El tamaño del archivo recibido no coincide con el comprobante autorizado o supera los 10 MB.",
          };
        }
      }
    } catch {
      return {
        ok: false,
        kind: "STORAGE_ERROR",
        error: "No se pudo verificar el comprobante subido en este momento. Por favor aguardá unos instantes.",
      };
    }
  }

  // 2. Descarga acotada en servidor y verificación real de tamaño, magic bytes y hash SHA-256
  if (typeof bucket.download !== "function") {
    return {
      ok: false,
      kind: "STORAGE_ERROR",
      error: "El servicio de verificación de archivos no está disponible temporalmente.",
    };
  }

  let downloadedData: unknown;
  try {
    const { data, error } = await bucket.download(payload.filePath);
    if (error || !data) {
      const status = Number(error?.status ?? error?.statusCode ?? 0);
      if (status === 404 || status === 400) {
        return {
          ok: false,
          kind: "NOT_FOUND",
          error: "No se encontró el archivo subido en el almacenamiento. Por favor intentá enviarlo nuevamente.",
        };
      }
      return {
        ok: false,
        kind: "STORAGE_ERROR",
        error: "No se pudo leer el comprobante subido para su validación. Intentá nuevamente en unos instantes.",
      };
    }
    downloadedData = data;
  } catch {
    return {
      ok: false,
      kind: "STORAGE_ERROR",
      error: "No se pudo leer el comprobante subido para su validación. Intentá nuevamente en unos instantes.",
    };
  }

  const readRes = await leerBlobConLimiteEstricto(downloadedData, MAX_COMPROBANTE_BYTES);
  if (!readRes.ok) {
    return {
      ok: false,
      kind: readRes.reason === "TOO_LARGE" ? "INVALID_FILE" : "STORAGE_ERROR",
      error:
        readRes.reason === "TOO_LARGE"
          ? "El archivo subido supera el tamaño máximo permitido de 10 MB."
          : "No se pudo verificar el contenido del comprobante subido.",
    };
  }

  const actualBuffer = readRes.buffer;
  if (actualBuffer.length !== payload.sizeBytes || actualBuffer.length < MIN_COMPROBANTE_BYTES) {
    return {
      ok: false,
      kind: "INVALID_FILE",
      error: "El tamaño del archivo recibido no coincide con la autorización emitida.",
    };
  }

  const detectedByMagic = detectarFormatoPorMagicBytes(actualBuffer);
  if (
    !detectedByMagic ||
    detectedByMagic.contentType !== payload.contentType ||
    detectedByMagic.ext !== payload.ext
  ) {
    return {
      ok: false,
      kind: "INVALID_FILE",
      error: "El contenido real del archivo subido no corresponde a una imagen (JPG, PNG, WEBP) ni a un PDF válido.",
    };
  }

  const actualSha256 = createHash("sha256").update(actualBuffer).digest("hex");
  const actualHashBuf = Buffer.from(actualSha256, "utf8");
  const expectedHashBuf = Buffer.from(payload.fileSha256, "utf8");
  if (
    actualHashBuf.length !== expectedHashBuf.length ||
    !timingSafeEqual(actualHashBuf, expectedHashBuf)
  ) {
    return {
      ok: false,
      kind: "INVALID_FILE",
      error: "La huella criptográfica del archivo subido no coincide con el comprobante autorizado.",
    };
  }

  return { ok: true };
}

function obtenerMotivoRechazoPublicoSeguro(motivoRaw: unknown): string {
  if (typeof motivoRaw !== "string") {
    return PUBLIC_REJECTION_REASON_FALLBACK;
  }

  const [segmentoPublico] = motivoRaw.split(/\s*(?:\|\||\/\/|--)\s*(?=\[?(?:nota\s*interna|interno|privado|coord))/i);
  const limpio = (segmentoPublico || "").replace(/[\r\n\t]+/g, " ").trim();

  if (!limpio || INTERNAL_NOTE_MARKER_REGEX.test(limpio)) {
    return PUBLIC_REJECTION_REASON_FALLBACK;
  }

  return limpio.slice(0, 240);
}

async function aplicarRateLimitsSubidaPago(
  supabase: ReturnType<typeof createCampamentoClient>,
  dnisParticipantes: string[],
  actionName: "preparar_pago" | "subir_pago",
): Promise<{ allowed: true } | { allowed: false; error: string }> {
  const ipResolution = await resolveTrustedClientIp();
  const requireTrustedIp = process.env.CAMPAMENTO_REQUIRE_TRUSTED_IP === "true";

  if (ipResolution.ip) {
    const ipRateCheck = await verificarRateLimitCampamento(
      supabase,
      RATE_LIMIT_SUBIR_PAGO_IP,
      `ip:${ipResolution.ip}`,
    );
    if (!ipRateCheck.allowed) {
      return { allowed: false, error: ipRateCheck.error || "Demasiados intentos." };
    }
  } else {
    registrarEventoSinIpConfiable(actionName, ipResolution.reason, requireTrustedIp);
    if (requireTrustedIp) {
      return {
        allowed: false,
        error: "No se pudo validar el origen de red de la solicitud. Intentá nuevamente.",
      };
    }
  }

  const dniConfig = ipResolution.ip ? RATE_LIMIT_SUBIR_PAGO_DNI : RATE_LIMIT_SUBIR_PAGO_DNI_DEGRADED;
  const dnisOrdenados = [...dnisParticipantes].sort();
  for (const dniParticipante of dnisOrdenados) {
    const dniRateCheck = await verificarRateLimitCampamento(
      supabase,
      dniConfig,
      `dni:${dniParticipante}`,
    );
    if (!dniRateCheck.allowed) {
      return { allowed: false, error: dniRateCheck.error || "Demasiados intentos." };
    }
  }

  return { allowed: true };
}

async function resolverParticipantesEnPadron(
  supabase: ReturnType<typeof createCampamentoClient>,
  dnisSolicitados: string[],
): Promise<{ ok: true; dniToUuidMap: Map<string, string> } | { ok: false; error: string }> {
  const { data: inscriptosEnDb, error: lookupError } = await supabase
    .from("inscriptos")
    .select("id, dni, estado_inscripcion")
    .in("dni", dnisSolicitados);

  if (lookupError || !Array.isArray(inscriptosEnDb)) {
    console.error("[familia-pagos] Error al verificar participantes en la base de datos.");
    return {
      ok: false,
      error: "No se pudo verificar la inscripción de los participantes. Intentá nuevamente.",
    };
  }

  const dniToUuidMap = new Map<string, string>();
  for (const row of inscriptosEnDb) {
    if (row?.estado_inscripcion === "BAJA") {
      return {
        ok: false,
        error: "Uno o más participantes seleccionados fueron dados de baja y no admiten nuevos pagos.",
      };
    }
    const rowDni = normalizarDniEstricto(row?.dni);
    if (rowDni && typeof row?.id === "string" && row.id.trim().length > 0) {
      dniToUuidMap.set(rowDni, row.id.trim());
    }
  }

  if (dniToUuidMap.size !== dnisSolicitados.length) {
    return {
      ok: false,
      error: "Uno o más participantes seleccionados no existen en el padrón de inscriptos.",
    };
  }

  return { ok: true, dniToUuidMap };
}

async function ejecutarRegistroYReconciliacionPostSubida(
  supabase: ReturnType<typeof createCampamentoClient>,
  params: {
    idempotencyKey: string;
    claimToken: string;
    atomicItems: Array<{ inscripto_id: string; monto: number }>;
    uploadedFilePath: string;
    comprobanteUrl: string;
    observaciones: string | null;
    telefono: string | null;
    esEfectivo: boolean;
    recibidoPor: string | null;
    logPrefix: "[confirmarSubidaPagoFamilia]" | "[subirPagoFamilia]";
  },
): Promise<{ ok: boolean; error?: string }> {
  const atomicCommit = await registrarPagosFamiliaAtomico(supabase, {
    idempotencyKey: params.idempotencyKey,
    claimToken: params.claimToken,
    items: params.atomicItems,
    comprobanteUrl: params.comprobanteUrl,
    observaciones: params.observaciones,
    telefono: params.telefono,
    esEfectivo: params.esEfectivo,
    recibidoPor: params.recibidoPor,
  });

  if (!atomicCommit.ok) {
    console.error(
      `${params.logPrefix} Error reportado por RPC transaccional. Iniciando reconciliación serializada en PostgreSQL.`,
    );

    const reconciliacion = await reconciliarEstadoPostFallo(
      supabase,
      params.idempotencyKey,
      params.claimToken,
      true,
      params.comprobanteUrl,
    );

    if (reconciliacion.estado === "CONFIRMADO_COMPLETED") {
      console.log(
        `${params.logPrefix} Reconciliación serializada exitosa: la transacción fue confirmada en PostgreSQL. Comprobante conservado.`,
      );
      return { ok: true };
    }

    if (reconciliacion.estado === "TRANSACCION_ACTIVA") {
      console.warn(
        `${params.logPrefix} RECONCILIACION_ACTIVA: La transacción sigue en ejecución en PostgreSQL. Comprobante conservado.`,
      );
      return {
        ok: false,
        error:
          "Tu pago está siendo procesado en el servidor. Tu comprobante fue guardado de forma segura. Por favor aguardá unos instantes y verificá el estado antes de volver a enviar.",
      };
    }

    if (reconciliacion.puedeCompensarStorage && params.uploadedFilePath) {
      console.error(
        `${params.logPrefix} Reconciliación autorizó compensar archivo temporal no referenciado (${reconciliacion.estado}).`,
      );
      await compensarArchivoHuerfanoStorage(supabase, params.uploadedFilePath, params.logPrefix);
    }

    if (reconciliacion.estado === "SUPERADO_YA_COMPLETADO") {
      return {
        ok: false,
        error:
          "Este comprobante ya fue registrado exitosamente por un envío posterior. Verificá tu estado de cuenta antes de volver a enviar.",
      };
    }

    if (reconciliacion.estado === "CONFIRMADO_ABORTADO" || reconciliacion.estado === "NO_ENCONTRADO") {
      return {
        ok: false,
        error: "No se pudo registrar el pago en el sistema. Por favor intentá nuevamente.",
      };
    }

    if (reconciliacion.estado === "SUPERADO_POR_OTRO_CLAIM") {
      return {
        ok: false,
        error:
          "La operación demoró demasiado y fue superada por un nuevo intento. Por favor verificá el estado antes de reintentar.",
      };
    }

    console.error(
      `${params.logPrefix} RECONCILIACION_AMBIGUA: No se pudo verificar el estado tras fallo de RPC. Se conserva el comprobante en Storage (${params.uploadedFilePath}) para revisión manual. Clave: ${params.idempotencyKey}`,
    );
    return {
      ok: false,
      error:
        "Ocurrió un problema de conexión al confirmar tu pago. Tu comprobante fue guardado de forma segura. Por favor aguardá unos minutos o contactá a coordinación antes de volver a enviar.",
    };
  }

  return { ok: true };
}

// ─── Server Action 1: Búsqueda Familiar por DNI (DTO Público Minimizado) ────

export async function buscarInscriptoPorDni(
  dniInput: string,
): Promise<BuscarInscriptoPagoResult> {
  if (typeof dniInput === "string" && UUID_V4_LIKE_REGEX.test(dniInput.trim())) {
    return { ok: false, error: "Ingresá un DNI válido (entre 7 y 9 dígitos, sin puntos)." };
  }

  const dni = normalizarDniEstricto(dniInput);
  if (!dni) {
    return { ok: false, error: "Ingresá un DNI válido (entre 7 y 9 dígitos, sin puntos)." };
  }

  const secret = getCampaSecret();
  if (!secret) {
    console.error("[buscarInscriptoPorDni] Secreto de sesión no configurado en variables de entorno.");
    return { ok: false, error: "El servicio de consulta no está disponible en este momento." };
  }

  const supabase = createCampamentoClient();
  const ipResolution = await resolveTrustedClientIp();
  const requireTrustedIp = process.env.CAMPAMENTO_REQUIRE_TRUSTED_IP === "true";

  // 1. Rate limiting independiente por IP confiable (o degradación explícita auditada)
  if (ipResolution.ip) {
    const ipRateCheck = await verificarRateLimitCampamento(
      supabase,
      RATE_LIMIT_BUSCAR_DNI_IP,
      `ip:${ipResolution.ip}`,
    );
    if (!ipRateCheck.allowed) {
      return { ok: false, error: ipRateCheck.error };
    }
  } else {
    registrarEventoSinIpConfiable("buscar_dni", ipResolution.reason, requireTrustedIp);
    if (requireTrustedIp) {
      return {
        ok: false,
        error: "No se pudo validar el origen de red de la solicitud. Intentá nuevamente.",
      };
    }
  }

  // 2. Rate limiting independiente por DNI consultado (más estricto si no hubo IP confiable)
  const dniRateConfig = ipResolution.ip
    ? RATE_LIMIT_BUSCAR_DNI_DNI
    : RATE_LIMIT_BUSCAR_DNI_DNI_DEGRADED;
  const dniRateCheck = await verificarRateLimitCampamento(
    supabase,
    dniRateConfig,
    `dni:${dni}`,
  );
  if (!dniRateCheck.allowed) {
    return { ok: false, error: dniRateCheck.error };
  }

  // 3. Selección explícita de columnas necesarias (NUNCA select("*"))
  const { data: inscripto, error: insError } = await supabase
    .from("inscriptos")
    .select("id, dni, nombre, apellido, etapa, destino, tarifa, estado_inscripcion")
    .eq("dni", dni)
    .maybeSingle();

  if (insError) {
    console.error("[buscarInscriptoPorDni] Error consultando inscriptos en la base de datos.");
    return { ok: false, error: "Ocurrió un error al consultar el sistema. Intentá nuevamente." };
  }

  if (!inscripto || typeof inscripto.id !== "string") {
    return {
      ok: false,
      error: "No encontramos ninguna inscripción con este DNI. Verificá el número o completá la inscripción primero.",
    };
  }

  if (inscripto.estado_inscripcion === "BAJA") {
    return {
      ok: false,
      error: "Esta inscripción fue dada de baja. Ante cualquier consulta, comunicate con la coordinación de la etapa.",
    };
  }

  // 4. Consultar únicamente las columnas contables de pagos (sin `id`, `observaciones` ni `verificado_por`)
  const { data: pagos, error: pagosError } = await supabase
    .from("pagos")
    .select("monto, estado, motivo_rechazo, created_at, verificado_at")
    .eq("inscripto_id", inscripto.id)
    .order("created_at", { ascending: false });

  if (pagosError) {
    console.error("[buscarInscriptoPorDni] Error consultando pagos del inscripto.");
    return { ok: false, error: "Ocurrió un error al consultar el estado de cuenta. Intentá nuevamente." };
  }

  const listaPagos = Array.isArray(pagos) ? pagos : [];
  const totalAbonado = listaPagos
    .filter((p) => p.estado === "APROBADO" || !p.estado)
    .reduce((acc, p) => acc + (Number(p.monto) || 0), 0);

  const tarifa = Number(inscripto.tarifa) || 0;
  const saldoPendiente = Math.max(0, tarifa - totalAbonado);

  const pagosPendientes: PagoPendienteInfo[] = listaPagos
    .filter((p) => p.estado === "PENDIENTE")
    .map((p) => ({
      monto: Number(p.monto) || 0,
      created_at: String(p.created_at || ""),
    }));

  const montoPendienteTotal = pagosPendientes.reduce((acc, p) => acc + p.monto, 0);

  const pagoRechazadoRaw = listaPagos.find((p) => p.estado === "RECHAZADO");
  const pagoRechazado: PagoRechazadoPublicoDTO | null = pagoRechazadoRaw
    ? {
        motivo: obtenerMotivoRechazoPublicoSeguro(pagoRechazadoRaw.motivo_rechazo),
        fecha: pagoRechazadoRaw.verificado_at || pagoRechazadoRaw.created_at || null,
      }
    : null;

  const dniNormalizado = normalizarDniEstricto(String(inscripto.dni || dni)) || dni;
  const pagoToken = signFamiliaPagoToken(dniNormalizado);
  if (!pagoToken) {
    return { ok: false, error: "El servicio de consulta no está disponible en este momento." };
  }

  const dtoPublico: InscriptoFamiliaPublicoDTO = {
    dni: dniNormalizado,
    nombre: String(inscripto.nombre || "").trim(),
    apellido: String(inscripto.apellido || "").trim(),
    etapa: String(inscripto.etapa || "").trim(),
    destino: String(inscripto.destino || "").trim(),
    tarifa,
    totalAbonado,
    saldoPendiente,
    pagosPendientes,
    montoPendienteTotal,
    pagoRechazado,
    pagoToken,
  };

  return {
    ok: true,
    inscripto: dtoPublico,
  };
}

// ─── Server Actions de Subida Directa Autorizada a Storage (Hasta 10 MB) ────

/**
 * Paso 1 de subida directa (sin enviar el archivo binario por Next.js / Vercel):
 *  1. Valida en memoria estructura, montos enteros, modalidad efectivo, extensión,
 *     magic bytes iniciales, SHA-256 y `pagoToken` de cada DNI (0 consumo de rate limit ante errores obvios).
 *  2. Si el cliente presenta un `previousUploadAuthToken` válido de una subida de red fallida
 *     sobre la misma clave, reconcilia y limpia de forma segura esa reserva previa.
 *  3. Verifica duplicados idempotentes activos antes de consumir cupos adicionales de rate limit.
 *  4. Evalúa rate limit por IP confiable (con canonicalización IPv6) y por cada DNI.
 *  5. Verifica participantes en `inscriptos` y reclama idempotencia atómica con lease (`claim_token`).
 *  6. Genera en el servidor un path impredecible con `upsert: false`, solicita `createSignedUploadUrl`
 *     a Supabase Storage y devuelve `signedUploadUrl` + `uploadAuthToken` firmado con HMAC-SHA256.
 */
export async function prepararSubidaPagoFamilia(
  input: PrepararSubidaPagoInput,
): Promise<PrepararSubidaPagoResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Solicitud de pago inválida." };
  }

  const secret = getCampaSecret();
  if (!secret) {
    console.error("[prepararSubidaPagoFamilia] Secreto de sesión no configurado.");
    return { ok: false, error: "El servicio de recepción de pagos no está disponible en este momento." };
  }

  const esEfectivo = input.esEfectivo === true;
  const recibidoPor =
    esEfectivo && typeof input.recibidoPor === "string"
      ? input.recibidoPor.trim().slice(0, MAX_RECIBIDO_POR_LENGTH) || null
      : null;

  if (esEfectivo && !recibidoPor) {
    return { ok: false, error: "Para pagos en efectivo, debés indicar quién recibió el dinero." };
  }

  const telefono =
    typeof input.telefono === "string"
      ? input.telefono.trim().slice(0, MAX_TELEFONO_LENGTH) || null
      : null;

  const observaciones =
    typeof input.observaciones === "string"
      ? input.observaciones.trim().slice(0, MAX_OBSERVACIONES_LENGTH) || null
      : null;

  // 1. Validación en memoria de participantes, montos enteros, `pagoToken` y archivo (0 consumo de rate limit)
  const validacionItems = validarParticipantesYTokensEnMemoria(input.items);
  if (!validacionItems.ok) {
    return { ok: false, error: validacionItems.error };
  }

  const validacionArchivo = validarMetadataArchivoParaSubidaDirecta(input.archivo, esEfectivo);
  if (!validacionArchivo.ok) {
    return { ok: false, error: validacionArchivo.error };
  }

  const canonicalItems = validacionItems.items.map((it) => ({ dni: it.dni, monto: it.monto }));
  const idempotencyKey = computeServerPagoIdempotencyKey(
    {
      items: canonicalItems,
      fileSha256: validacionArchivo.sha256,
      esEfectivo,
      recibidoPor,
    },
    secret,
  );

  const supabase = createCampamentoClient();
  let skipRateLimitForAuthorizedRetry = false;

  // 2. Recuperación segura si el cliente reintenta tras una caída de red durante la subida directa previa
  if (typeof input.previousUploadAuthToken === "string" && input.previousUploadAuthToken.length > 0) {
    const prevAuth = verifyFamiliaUploadAuthToken(input.previousUploadAuthToken, { allowExpired: true });
    if (prevAuth.valid && prevAuth.payload.idempotencyKey === idempotencyKey) {
      const { data: prevUrlData } = supabase.storage
        .from(STORAGE_BUCKET_COMPROBANTES)
        .getPublicUrl(prevAuth.payload.filePath);
      const prevPublicUrl = prevUrlData?.publicUrl ?? null;

      const prevReconcile = await reconciliarEstadoPostFallo(
        supabase,
        idempotencyKey,
        prevAuth.payload.claimToken,
        true,
        prevPublicUrl,
      );

      if (prevReconcile.estado === "CONFIRMADO_COMPLETED") {
        return { ok: true, yaRegistrado: true };
      }

      if (prevReconcile.puedeCompensarStorage) {
        await compensarArchivoHuerfanoStorage(
          supabase,
          prevAuth.payload.filePath,
          "[prepararSubidaPagoFamilia]",
        );
      }

      if (prevReconcile.estado === "CONFIRMADO_ABORTADO") {
        skipRateLimitForAuthorizedRetry = true;
      }
    }
  }

  // 3. Resolver duplicados idempotentes activos antes de consumir intentos adicionales de rate limit
  const duplicateCheck = await verificarDuplicadoIdempotenteActivo(supabase, idempotencyKey);
  if (duplicateCheck.isDuplicateActive) {
    return { ok: false, error: duplicateCheck.error };
  }

  // 4. Rate limit independiente por IP confiable y por cada DNI participante
  if (!skipRateLimitForAuthorizedRetry) {
    const rateCheck = await aplicarRateLimitsSubidaPago(
      supabase,
      canonicalItems.map((it) => it.dni),
      "preparar_pago",
    );
    if (!rateCheck.allowed) {
      return { ok: false, error: rateCheck.error };
    }
  }

  // 5. Verificar existencia real de todos los participantes en `inscriptos`
  const padronCheck = await resolverParticipantesEnPadron(
    supabase,
    canonicalItems.map((it) => it.dni),
  );
  if (!padronCheck.ok) {
    return { ok: false, error: padronCheck.error };
  }

  // 6. Reclamar clave de idempotencia con lease en PostgreSQL
  const claimToken = generateIdempotencyClaimToken();
  const idempClaim = await reclamarIdempotenciaPago(supabase, idempotencyKey, claimToken);
  if (!idempClaim.acquired) {
    return { ok: false, error: idempClaim.error };
  }

  // 7. Generar ruta de Storage controlada por el servidor y URL firmada sin permiso de sobrescritura
  const nowMs = getEffectiveNowMs();
  const filePath = generarRutaSeguraComprobante(
    idempotencyKey,
    claimToken,
    validacionArchivo.formato.ext,
    secret,
    nowMs,
  );

  const storageBucket = supabase.storage.from(STORAGE_BUCKET_COMPROBANTES) as {
    createSignedUploadUrl?: (
      path: string,
      options?: { upsert: boolean },
    ) => Promise<{
      data: { signedUrl: string; token: string; path: string } | null;
      error: unknown;
    }>;
  };

  if (typeof storageBucket.createSignedUploadUrl !== "function") {
    await finalizarIdempotenciaPago(supabase, idempotencyKey, claimToken, false);
    console.error("[prepararSubidaPagoFamilia] El cliente de Storage no soporta createSignedUploadUrl.");
    return {
      ok: false,
      error: "El servicio de subida de comprobantes no está disponible en este momento.",
    };
  }

  try {
    const { data: signedData, error: signedError } = await storageBucket.createSignedUploadUrl(
      filePath,
      { upsert: false },
    );

    if (signedError || !signedData || !validarOrigenSignedUploadUrl(signedData.signedUrl)) {
      console.error("[prepararSubidaPagoFamilia] Falló la emisión o validación de URL firmada de subida.");
      await finalizarIdempotenciaPago(supabase, idempotencyKey, claimToken, false);
      return {
        ok: false,
        error: "No se pudo autorizar la subida del comprobante. Intentá nuevamente en unos instantes.",
      };
    }

    const expMs = Math.min(
      nowMs + IDEMPOTENCY_LEASE_SECONDS * 1000,
      validacionItems.minTokenExp,
    );

    if (expMs <= nowMs) {
      await finalizarIdempotenciaPago(supabase, idempotencyKey, claimToken, false);
      return {
        ok: false,
        error: "La autorización de consulta expiró. Por favor buscá nuevamente el DNI del participante.",
      };
    }

    const uploadAuthToken = signFamiliaUploadAuthToken(
      {
        idempotencyKey,
        claimToken,
        filePath,
        fileSha256: validacionArchivo.sha256,
        sizeBytes: validacionArchivo.tamanoBytes,
        contentType: validacionArchivo.formato.contentType,
        ext: validacionArchivo.formato.ext,
        items: canonicalItems,
        esEfectivo,
        recibidoPor,
        telefono,
        observaciones,
        iat: nowMs,
        exp: expMs,
      },
      secret,
    );

    return {
      ok: true,
      signedUploadUrl: signedData.signedUrl,
      uploadAuthToken,
      contentType: validacionArchivo.formato.contentType,
      extension: validacionArchivo.formato.ext,
    };
  } catch {
    console.error("[prepararSubidaPagoFamilia] Excepción al generar URL firmada de subida.");
    await finalizarIdempotenciaPago(supabase, idempotencyKey, claimToken, false);
    return {
      ok: false,
      error: "No se pudo autorizar la subida del comprobante. Intentá nuevamente en unos instantes.",
    };
  }
}

/**
 * Renueva periódicamente el lease en PostgreSQL y la vigencia de `uploadAuthToken`
 * durante subidas directas prolongadas desde conexiones móviles lentas.
 */
export async function renovarSubidaPagoFamilia(
  uploadAuthToken: string,
): Promise<RenovarSubidaPagoResult> {
  const secret = getCampaSecret();
  if (!secret) {
    return { ok: false, error: "Servicio no disponible." };
  }

  const verified = verifyFamiliaUploadAuthToken(uploadAuthToken);
  if (!verified.valid) {
    return { ok: false, error: "Autorización de subida expirada o no válida." };
  }

  const supabase = createCampamentoClient();
  const renewRes = await renovarLeaseIdempotenciaPago(
    supabase,
    verified.payload.idempotencyKey,
    verified.payload.claimToken,
  );

  if (!renewRes.ok) {
    return { ok: false, error: "No se pudo renovar el tiempo de reserva de la operación." };
  }

  const nowMs = getEffectiveNowMs();
  const maxTotalExp = verified.payload.iat + FAMILIA_UPLOAD_AUTH_MAX_TOTAL_AGE_SECONDS * 1000;
  const newExp = Math.min(nowMs + IDEMPOTENCY_LEASE_SECONDS * 1000, maxTotalExp);
  if (newExp <= nowMs) {
    return { ok: false, error: "Se alcanzó el tiempo máximo permitido para la subida." };
  }

  const renewedToken = signFamiliaUploadAuthToken(
    {
      ...verified.payload,
      exp: newExp,
    },
    secret,
  );

  return { ok: true, uploadAuthToken: renewedToken };
}

/**
 * Libera de forma segura una reserva de subida directa cuando falla la transferencia
 * HTTP desde el navegador hacia Storage, compensando únicamente si la reconciliación
 * serializada confirma que no existe ningún pago confirmado asociado.
 */
export async function cancelarSubidaPagoFamilia(
  uploadAuthToken: string,
): Promise<{ ok: boolean }> {
  const verified = verifyFamiliaUploadAuthToken(uploadAuthToken, { allowExpired: true });
  if (!verified.valid) {
    return { ok: false };
  }

  const supabase = createCampamentoClient();
  const { data: publicUrlData } = supabase.storage
    .from(STORAGE_BUCKET_COMPROBANTES)
    .getPublicUrl(verified.payload.filePath);
  const publicUrl = publicUrlData?.publicUrl ?? null;

  const reconciliacion = await reconciliarEstadoPostFallo(
    supabase,
    verified.payload.idempotencyKey,
    verified.payload.claimToken,
    true,
    publicUrl,
  );

  if (reconciliacion.puedeCompensarStorage) {
    await compensarArchivoHuerfanoStorage(
      supabase,
      verified.payload.filePath,
      "[cancelarSubidaPagoFamilia]",
    );
  }

  return { ok: reconciliacion.estado === "CONFIRMADO_ABORTADO" || reconciliacion.estado === "NO_ENCONTRADO" };
}

/**
 * Paso 2 de subida directa:
 *  1. Verifica la firma HMAC-SHA256 de `uploadAuthToken` y su vigencia.
 *     (Si expiró durante la subida, reconcilia serializadamente y limpia el archivo
 *      temporal solo si no está asociado a ningún pago confirmado).
 *  2. Verifica en el servidor el objeto realmente almacenado en Storage (`info` + descarga
 *     acotada <= 10 MB): longitud exacta, magic bytes reales y SHA-256 idéntico al autorizado.
 *  3. Nunca inserta pagos si el archivo no supera la validación íntegra; en ese caso,
 *     reconcilia y elimina el archivo inválido de Storage.
 *  4. Ejecuta la RPC transaccional `campa_registrar_pagos_familia_atomico` y reconcilia
 *     serializadamente ante cualquier fallo o pérdida de conexión.
 */
export async function confirmarSubidaPagoFamilia(
  uploadAuthToken: string,
): Promise<ConfirmarSubidaPagoResult> {
  const verified = verifyFamiliaUploadAuthToken(uploadAuthToken, { allowExpired: true });
  if (!verified.valid) {
    return {
      ok: false,
      error: "La autorización de subida no es válida. Por favor intentá nuevamente.",
    };
  }

  const { payload, expired } = verified;
  const supabase = createCampamentoClient();

  const { data: publicUrlData } = supabase.storage
    .from(STORAGE_BUCKET_COMPROBANTES)
    .getPublicUrl(payload.filePath);
  const comprobanteUrl = publicUrlData?.publicUrl ?? null;

  if (expired) {
    const reconciliacionExp = await reconciliarEstadoPostFallo(
      supabase,
      payload.idempotencyKey,
      payload.claimToken,
      true,
      comprobanteUrl,
    );
    if (reconciliacionExp.estado === "CONFIRMADO_COMPLETED") {
      return { ok: true };
    }
    if (reconciliacionExp.puedeCompensarStorage) {
      await compensarArchivoHuerfanoStorage(
        supabase,
        payload.filePath,
        "[confirmarSubidaPagoFamilia]",
      );
    }
    return {
      ok: false,
      error: "La autorización de subida expiró por demora en la conexión. Por favor intentá enviar el comprobante nuevamente.",
    };
  }

  if (!comprobanteUrl) {
    const recNoUrl = await reconciliarEstadoPostFallo(
      supabase,
      payload.idempotencyKey,
      payload.claimToken,
      true,
      null,
    );
    if (recNoUrl.puedeCompensarStorage) {
      await compensarArchivoHuerfanoStorage(
        supabase,
        payload.filePath,
        "[confirmarSubidaPagoFamilia]",
      );
    }
    return {
      ok: false,
      error: "No se pudo procesar la referencia del comprobante. El pago no fue registrado.",
    };
  }

  // Verificar en servidor que el archivo real en Storage coincida en tamaño, magic bytes y SHA-256
  const fileCheck = await verificarArchivoSubidoEnStorage(supabase, payload);
  if (!fileCheck.ok) {
    if (fileCheck.kind === "NOT_FOUND") {
      await reconciliarEstadoPostFallo(
        supabase,
        payload.idempotencyKey,
        payload.claimToken,
        true,
        comprobanteUrl,
      );
      return { ok: false, error: fileCheck.error };
    }

    if (fileCheck.kind === "INVALID_FILE") {
      const recInvalid = await reconciliarEstadoPostFallo(
        supabase,
        payload.idempotencyKey,
        payload.claimToken,
        true,
        comprobanteUrl,
      );
      if (recInvalid.estado === "CONFIRMADO_COMPLETED") {
        return { ok: true };
      }
      if (recInvalid.puedeCompensarStorage) {
        await compensarArchivoHuerfanoStorage(
          supabase,
          payload.filePath,
          "[confirmarSubidaPagoFamilia]",
        );
      }
      return { ok: false, error: fileCheck.error };
    }

    // STORAGE_ERROR: ante fallo transitorio de lectura de Storage, NO borrar el archivo a ciegas
    console.error(
      `[confirmarSubidaPagoFamilia] Error transitorio al verificar objeto en Storage (${payload.filePath}). Archivo conservado.`,
    );
    return { ok: false, error: fileCheck.error };
  }

  // Resolver UUIDs actuales de inscriptos antes de ejecutar la RPC transaccional
  const padronCheck = await resolverParticipantesEnPadron(
    supabase,
    payload.items.map((it) => it.dni),
  );
  if (!padronCheck.ok) {
    const recPadron = await reconciliarEstadoPostFallo(
      supabase,
      payload.idempotencyKey,
      payload.claimToken,
      true,
      comprobanteUrl,
    );
    if (recPadron.puedeCompensarStorage) {
      await compensarArchivoHuerfanoStorage(
        supabase,
        payload.filePath,
        "[confirmarSubidaPagoFamilia]",
      );
    }
    return { ok: false, error: padronCheck.error };
  }

  const atomicItems = payload.items.map((it) => ({
    inscripto_id: padronCheck.dniToUuidMap.get(it.dni)!,
    monto: it.monto,
  }));

  return ejecutarRegistroYReconciliacionPostSubida(supabase, {
    idempotencyKey: payload.idempotencyKey,
    claimToken: payload.claimToken,
    atomicItems,
    uploadedFilePath: payload.filePath,
    comprobanteUrl,
    observaciones: payload.observaciones,
    telefono: payload.telefono,
    esEfectivo: payload.esEfectivo,
    recibidoPor: payload.recibidoPor,
    logPrefix: "[confirmarSubidaPagoFamilia]",
  });
}

// ─── Server Action Unificada por FormData (Compatibilidad + Mismas Garantías) ─

export async function subirPagoFamilia(
  formData: FormData,
): Promise<{ ok: boolean; error?: string }> {
  if (!formData || typeof formData.get !== "function") {
    return { ok: false, error: "Solicitud de pago inválida." };
  }

  const secret = getCampaSecret();
  if (!secret) {
    console.error("[subirPagoFamilia] Secreto de sesión no configurado en variables de entorno.");
    return { ok: false, error: "El servicio de recepción de pagos no está disponible en este momento." };
  }

  const rawTelefono = formData.get("telefono");
  const telefono =
    typeof rawTelefono === "string" ? rawTelefono.trim().slice(0, MAX_TELEFONO_LENGTH) || null : null;

  const rawObservaciones = formData.get("observaciones");
  const observaciones =
    typeof rawObservaciones === "string"
      ? rawObservaciones.trim().slice(0, MAX_OBSERVACIONES_LENGTH) || null
      : null;

  const esEfectivo = formData.get("esEfectivo") === "true";
  const rawRecibidoPor = formData.get("recibidoPor");
  const recibidoPor =
    esEfectivo && typeof rawRecibidoPor === "string"
      ? rawRecibidoPor.trim().slice(0, MAX_RECIBIDO_POR_LENGTH) || null
      : null;

  if (esEfectivo && !recibidoPor) {
    return { ok: false, error: "Para pagos en efectivo, debés indicar quién recibió el dinero." };
  }

  const itemsJson = formData.get("items");
  if (typeof itemsJson !== "string" || !itemsJson.trim() || itemsJson.length > 16_384) {
    return { ok: false, error: "Información de montos o participantes no válida." };
  }

  let parsedItems: unknown;
  try {
    parsedItems = JSON.parse(itemsJson);
  } catch {
    return { ok: false, error: "Información de montos o participantes no válida." };
  }

  // 1. Validar participantes, montos enteros, `pagoToken` y archivo (magic bytes) ANTES de consumir rate limit
  const validacionItems = validarParticipantesYTokensEnMemoria(parsedItems);
  if (!validacionItems.ok) {
    return { ok: false, error: validacionItems.error };
  }

  const comprobanteFile = formData.get("comprobante");
  const validacionArchivo = await validarComprobanteAdjunto(comprobanteFile, esEfectivo);
  if (!validacionArchivo.ok) {
    return { ok: false, error: validacionArchivo.error };
  }

  const canonicalItems = validacionItems.items.map((it) => ({ dni: it.dni, monto: it.monto }));
  const idempotencyKey = computeServerPagoIdempotencyKey(
    {
      items: canonicalItems,
      fileSha256: validacionArchivo.sha256,
      esEfectivo,
      recibidoPor,
    },
    secret,
  );

  const supabase = createCampamentoClient();

  // 2. Evitar consumo innecesario de cupos de rate limit ante doble clic sobre clave idempotente activa
  const duplicateCheck = await verificarDuplicadoIdempotenteActivo(supabase, idempotencyKey);
  if (duplicateCheck.isDuplicateActive) {
    return { ok: false, error: duplicateCheck.error };
  }

  // 3. Rate limiting independiente por IP confiable y por cada DNI participante
  const rateCheck = await aplicarRateLimitsSubidaPago(
    supabase,
    canonicalItems.map((it) => it.dni),
    "subir_pago",
  );
  if (!rateCheck.allowed) {
    return { ok: false, error: rateCheck.error };
  }

  // 4. Resolver participantes en el padrón y reclamar idempotencia atómica con lease
  const padronCheck = await resolverParticipantesEnPadron(
    supabase,
    canonicalItems.map((it) => it.dni),
  );
  if (!padronCheck.ok) {
    return { ok: false, error: padronCheck.error };
  }

  const claimToken = generateIdempotencyClaimToken();
  const idempClaim = await reclamarIdempotenciaPago(supabase, idempotencyKey, claimToken);
  if (!idempClaim.acquired) {
    return { ok: false, error: idempClaim.error };
  }

  // 5. Subir archivo a Storage manteniendo el lease mediante renovación periódica
  let uploadedFilePath: string | null = null;
  let comprobanteUrl: string | null = null;

  try {
    const filePath = generarRutaSeguraComprobante(
      idempotencyKey,
      claimToken,
      validacionArchivo.extension,
      secret,
    );

    const { result: uploadResult, leaseLost } = await ejecutarConRenovacionDeLease(
      supabase,
      idempotencyKey,
      claimToken,
      () =>
        supabase.storage
          .from(STORAGE_BUCKET_COMPROBANTES)
          .upload(filePath, validacionArchivo.buffer, {
            contentType: validacionArchivo.contentType,
            upsert: false,
          }),
    );

    const { data: uploadData, error: uploadError } = uploadResult;

    if (leaseLost) {
      console.error("[subirPagoFamilia] El lease de idempotencia expiró o no pudo renovarse durante la subida a Storage.");
      if (uploadData?.path) {
        const { data: lostUrlData } = supabase.storage
          .from(STORAGE_BUCKET_COMPROBANTES)
          .getPublicUrl(uploadData.path);
        const recLost = await reconciliarEstadoPostFallo(
          supabase,
          idempotencyKey,
          claimToken,
          true,
          lostUrlData?.publicUrl ?? null,
        );
        if (recLost.puedeCompensarStorage) {
          await compensarArchivoHuerfanoStorage(supabase, uploadData.path, "[subirPagoFamilia]");
        }
      } else {
        await finalizarIdempotenciaPago(supabase, idempotencyKey, claimToken, false);
      }
      return {
        ok: false,
        error: "La operación demoró demasiado y expiró el tiempo de reserva. Por favor intentá nuevamente.",
      };
    }

    if (uploadError || !uploadData?.path) {
      console.error("[subirPagoFamilia] Falló la subida del comprobante al almacenamiento.");
      await finalizarIdempotenciaPago(supabase, idempotencyKey, claimToken, false);
      return {
        ok: false,
        error: "No se pudo subir el archivo de comprobante. El pago no fue registrado.",
      };
    }

    uploadedFilePath = uploadData.path;

    const { data: publicUrlData } = supabase.storage
      .from(STORAGE_BUCKET_COMPROBANTES)
      .getPublicUrl(uploadData.path);

    if (!publicUrlData?.publicUrl) {
      console.error("[subirPagoFamilia] No se pudo obtener URL pública del comprobante.");
      await compensarArchivoHuerfanoStorage(supabase, uploadedFilePath, "[subirPagoFamilia]");
      await finalizarIdempotenciaPago(supabase, idempotencyKey, claimToken, false);
      return {
        ok: false,
        error: "No se pudo procesar el archivo de comprobante. El pago no fue registrado.",
      };
    }

    comprobanteUrl = publicUrlData.publicUrl;
  } catch {
    console.error("[subirPagoFamilia] Excepción al subir el archivo de comprobante.");
    if (uploadedFilePath) {
      await compensarArchivoHuerfanoStorage(supabase, uploadedFilePath, "[subirPagoFamilia]");
    }
    await finalizarIdempotenciaPago(supabase, idempotencyKey, claimToken, false);
    return { ok: false, error: "Error al procesar el archivo adjunto. El pago no fue registrado." };
  }

  const atomicItems = canonicalItems.map((it) => ({
    inscripto_id: padronCheck.dniToUuidMap.get(it.dni)!,
    monto: it.monto,
  }));

  return ejecutarRegistroYReconciliacionPostSubida(supabase, {
    idempotencyKey,
    claimToken,
    atomicItems,
    uploadedFilePath,
    comprobanteUrl,
    observaciones,
    telefono,
    esEfectivo,
    recibidoPor,
    logPrefix: "[subirPagoFamilia]",
  });
}

async function compensarArchivoHuerfanoStorage(
  supabase: ReturnType<typeof createCampamentoClient>,
  filePath: string,
  logPrefix = "[subirPagoFamilia]",
): Promise<{ ok: boolean; error?: string }> {
  try {
    const storageBucket = supabase.storage.from(STORAGE_BUCKET_COMPROBANTES) as {
      remove?: (paths: string[]) => Promise<{ error?: unknown }>;
    };
    if (typeof storageBucket.remove !== "function") {
      console.error(
        `${logPrefix} CRÍTICO: Falló la eliminación del archivo huérfano en Storage (${filePath}). El cliente no soporta remove.`,
      );
      return { ok: false, error: "STORAGE_REMOVE_NOT_SUPPORTED" };
    }
    const { error } = await storageBucket.remove([filePath]);
    if (error) {
      console.error(
        `${logPrefix} CRÍTICO: Falló la eliminación del archivo huérfano en Storage (${filePath}). Requiere revisión manual.`,
      );
      return { ok: false, error: "STORAGE_REMOVE_FAILED" };
    }
    return { ok: true };
  } catch {
    console.error(
      `${logPrefix} CRÍTICO: Falló la eliminación del archivo huérfano en Storage (${filePath}). Excepción inesperada.`,
    );
    return { ok: false, error: "STORAGE_REMOVE_EXCEPTION" };
  }
}

// ─── Solicitudes Familiares de Pago con Saldo a Favor (Migración 9) ─────────

const FAMILIA_SALDO_UPLOAD_AUTH_DOMAIN = "campa_familia_saldo_upload_auth";
const FAMILIA_SALDO_UPLOAD_AUTH_VERSION = "v1";
const FAMILIA_SALDO_UPLOAD_AUTH_TTL_MS = 15 * 60 * 1000; // 15 minutos
const SALDOS_PAGE_SIZE = 1000;
const SALDOS_MAX_PAGES = 100;

export interface ConsultarDisponibilidadSaldoResult {
  ok: boolean;
  error?: string;
  migracionPendiente?: boolean;
  disponibilidad?: DisponibilidadSaldoCampamentoDTO;
}

export interface SolicitarPagoSoloSaldoInput {
  dni: string;
  pagoToken: string;
  montoSaldo: number;
  telefono?: string | null;
  observaciones?: string | null;
  idempotencyKey?: string | null;
}

export interface SolicitarPagoSoloSaldoResult {
  ok: boolean;
  error?: string;
  yaRegistrado?: boolean;
}

export interface PrepararSolicitudPagoSaldoComplementoInput {
  dni: string;
  pagoToken: string;
  montoSaldo: number;
  montoComplemento: number;
  esEfectivo: boolean;
  recibidoPor?: string | null;
  telefono?: string | null;
  observaciones?: string | null;
  archivo: ArchivoComprobanteMetadataInput;
  idempotencyKey?: string | null;
}

export interface PrepararSolicitudPagoSaldoComplementoResult {
  ok: boolean;
  error?: string;
  yaRegistrado?: boolean;
  signedUploadUrl?: string;
  uploadAuthToken?: string;
  contentType?: FormatoComprobantePermitido["contentType"];
  extension?: FormatoComprobantePermitido["ext"];
}

export interface ConfirmarSolicitudPagoSaldoComplementoResult {
  ok: boolean;
  error?: string;
  yaRegistrado?: boolean;
}

interface FamiliaSaldoUploadAuthPayload {
  idempotencyKey: string;
  dni: string;
  montoSaldo: number;
  montoComplemento: number;
  esEfectivo: boolean;
  recibidoPor: string | null;
  telefono: string | null;
  observaciones: string | null;
  filePath: string;
  fileSha256: string;
  sizeBytes: number;
  contentType: FormatoComprobantePermitido["contentType"];
  ext: FormatoComprobantePermitido["ext"];
  iat: number;
  exp: number;
}

function esErrorTablaMigracionPendiente(error: { code?: string; message?: string } | null | undefined): boolean {
  const code = String(error?.code || "").toUpperCase();
  const msg = String(error?.message || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    code === "42883" ||
    code === "PGRST202" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the table") ||
    msg.includes("could not find the function")
  );
}

function signFamiliaSaldoUploadAuthToken(
  payload: FamiliaSaldoUploadAuthPayload,
  secret: string,
): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signatureB64 = computeDomainHmacB64Url(
    FAMILIA_SALDO_UPLOAD_AUTH_DOMAIN,
    FAMILIA_SALDO_UPLOAD_AUTH_VERSION,
    payloadB64,
    secret,
  );
  return `${payloadB64}.${signatureB64}`;
}

function verifyFamiliaSaldoUploadAuthToken(
  rawToken: unknown,
  nowMs: number = getEffectiveNowMs(),
): { valid: true; payload: FamiliaSaldoUploadAuthPayload } | { valid: false } {
  if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > 8192) {
    return { valid: false };
  }
  const secret = getCampaSecret();
  if (!secret) return { valid: false };

  const parts = rawToken.split(".");
  if (parts.length !== 2) return { valid: false };
  const [payloadB64, signatureB64] = parts;
  if (
    !payloadB64 ||
    !signatureB64 ||
    !BASE64URL_REGEX.test(payloadB64) ||
    !BASE64URL_REGEX.test(signatureB64)
  ) {
    return { valid: false };
  }

  const expectedSigB64 = computeDomainHmacB64Url(
    FAMILIA_SALDO_UPLOAD_AUTH_DOMAIN,
    FAMILIA_SALDO_UPLOAD_AUTH_VERSION,
    payloadB64,
    secret,
  );
  const a = Buffer.from(signatureB64, "utf8");
  const b = Buffer.from(expectedSigB64, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false };
  }

  try {
    const parsed: unknown = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { valid: false };
    }
    const r = parsed as Record<string, unknown>;
    const dni = normalizarDniEstricto(r.dni);
    if (
      !dni ||
      typeof r.idempotencyKey !== "string" ||
      r.idempotencyKey.length < 8 ||
      r.idempotencyKey.length > 160 ||
      typeof r.montoSaldo !== "number" ||
      !Number.isInteger(r.montoSaldo) ||
      r.montoSaldo <= 0 ||
      r.montoSaldo > MAX_MONTO_POR_PARTICIPANTE ||
      typeof r.montoComplemento !== "number" ||
      !Number.isInteger(r.montoComplemento) ||
      r.montoComplemento <= 0 ||
      r.montoComplemento > MAX_MONTO_POR_PARTICIPANTE ||
      typeof r.esEfectivo !== "boolean" ||
      (r.recibidoPor !== null && typeof r.recibidoPor !== "string") ||
      (r.telefono !== null && typeof r.telefono !== "string") ||
      (r.observaciones !== null && typeof r.observaciones !== "string") ||
      typeof r.filePath !== "string" ||
      !AUTHORIZED_STORAGE_PATH_REGEX.test(r.filePath) ||
      typeof r.fileSha256 !== "string" ||
      !HEX_SHA256_REGEX.test(r.fileSha256) ||
      typeof r.sizeBytes !== "number" ||
      !Number.isInteger(r.sizeBytes) ||
      r.sizeBytes < MIN_COMPROBANTE_BYTES ||
      r.sizeBytes > MAX_COMPROBANTE_BYTES ||
      (r.contentType !== "image/jpeg" &&
        r.contentType !== "image/png" &&
        r.contentType !== "image/webp" &&
        r.contentType !== "application/pdf") ||
      (r.ext !== "jpg" && r.ext !== "png" && r.ext !== "webp" && r.ext !== "pdf") ||
      typeof r.iat !== "number" ||
      typeof r.exp !== "number" ||
      !Number.isFinite(r.iat) ||
      !Number.isFinite(r.exp) ||
      r.iat > nowMs + FAMILIA_PAGO_TOKEN_FUTURE_SKEW_MS ||
      nowMs >= r.exp ||
      r.exp - r.iat > FAMILIA_SALDO_UPLOAD_AUTH_TTL_MS
    ) {
      return { valid: false };
    }

    return {
      valid: true,
      payload: {
        idempotencyKey: r.idempotencyKey,
        dni,
        montoSaldo: r.montoSaldo,
        montoComplemento: r.montoComplemento,
        esEfectivo: r.esEfectivo,
        recibidoPor: r.recibidoPor,
        telefono: r.telefono,
        observaciones: r.observaciones,
        filePath: r.filePath,
        fileSha256: r.fileSha256,
        sizeBytes: r.sizeBytes,
        contentType: r.contentType,
        ext: r.ext,
        iat: r.iat,
        exp: r.exp,
      },
    };
  } catch {
    return { valid: false };
  }
}

function mapearErrorCrearSolicitudSaldoRpc(
  errorCode: string | null | undefined,
  saldoDisponible?: number,
  deudaActual?: number,
): string {
  switch (errorCode) {
    case "INSCRIPTO_NOT_FOUND":
      return "No encontramos una inscripción activa para el DNI indicado.";
    case "INSCRIPTO_DADO_DE_BAJA":
      return "Esta inscripción fue dada de baja y no admite nuevos pagos.";
    case "PERSONA_NOT_LINKED":
      return "No se encontró saldo a favor vinculado a este DNI.";
    case "NO_SALDO_DISPONIBLE":
      return "No tenés saldo a favor disponible para aplicar en este momento.";
    case "INSUFFICIENT_BALANCE":
      return typeof saldoDisponible === "number"
        ? `El importe solicitado supera el saldo disponible para aplicar ($${saldoDisponible.toLocaleString("es-AR")}).`
        : "El importe solicitado supera tu saldo a favor disponible.";
    case "CAMPAMENTO_YA_PAGADO":
      return "La cuota del campamento ya se encuentra cubierta en su totalidad.";
    case "EXCEEDS_CAMPAMENTO_DEBT":
      return typeof deudaActual === "number"
        ? `El importe total supera la deuda pendiente del campamento ($${deudaActual.toLocaleString("es-AR")}).`
        : "El importe total supera la deuda pendiente del campamento.";
    case "COMPROBANTE_REQUIRED":
      return "Cuando existe un remanente a abonar debés adjuntar el comprobante correspondiente.";
    case "RECIBIDO_POR_REQUIRED":
      return "Para pagos en efectivo debés indicar quién recibió el dinero.";
    case "IDEMPOTENCY_KEY_CONFLICT":
      return "Esta solicitud ya fue registrada previamente. Recargá la página para verificar el estado.";
    case "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH":
      return "Esta solicitud ya fue registrada con otros importes. Recargá la página para verificar el estado.";
    default:
      return "No se pudo registrar la solicitud de pago con saldo a favor. Intentá nuevamente.";
  }
}

/**
 * A-04: Deriva siempre la `idempotency_key` persistida en servidor mediante HMAC-SHA256
 * ligada al `dni` y la `modalidad`. Impide colisiones u oráculos entre participantes distintos
 * aunque un cliente envíe una clave arbitraria o repetida.
 */
function derivarIdempotencyKeySolicitudSaldoServidor(params: {
  secret: string;
  modalidad: "solo-saldo" | "saldo-comp";
  dni: string;
  clientKey?: string | null;
  fallbackSeed: string;
}): string {
  const cleanedClient =
    typeof params.clientKey === "string" && params.clientKey.trim().length >= 8
      ? params.clientKey.trim().slice(0, 160)
      : params.fallbackSeed;
  const digest = createHmac("sha256", params.secret)
    .update(`campa_sol_saldo_idem:v2:${params.modalidad}:${params.dni}:${cleanedClient}`, "utf8")
    .digest("hex")
    .slice(0, 48);
  return `fam-sol-v2:${params.modalidad}:${digest}`;
}

async function aplicarRateLimitsConsultarSaldo(
  supabase: ReturnType<typeof createCampamentoClient>,
  dni: string,
): Promise<
  | { allowed: true }
  | { allowed: false; migracionPendiente?: boolean; error: string }
> {
  const ipResolution = await resolveTrustedClientIp();
  const requireTrustedIp = process.env.CAMPAMENTO_REQUIRE_TRUSTED_IP === "true";

  if (ipResolution.ip) {
    const ipRateCheck = await verificarRateLimitCampamento(
      supabase,
      RATE_LIMIT_CONSULTAR_SALDO_IP,
      `ip:${ipResolution.ip}`,
    );
    if (!ipRateCheck.allowed) {
      if (ipRateCheck.invalidScope) {
        return { allowed: false, migracionPendiente: true, error: ipRateCheck.error || "Migración pendiente." };
      }
      return { allowed: false, error: ipRateCheck.error || "Demasiados intentos." };
    }
  } else {
    registrarEventoSinIpConfiable("buscar_dni", ipResolution.reason, requireTrustedIp);
    if (requireTrustedIp) {
      return {
        allowed: false,
        error: "No se pudo validar el origen de red de la solicitud. Intentá nuevamente.",
      };
    }
  }

  const dniConfig = ipResolution.ip
    ? RATE_LIMIT_CONSULTAR_SALDO_DNI
    : RATE_LIMIT_CONSULTAR_SALDO_DNI_DEGRADED;
  const dniRateCheck = await verificarRateLimitCampamento(supabase, dniConfig, `dni:${dni}`);
  if (!dniRateCheck.allowed) {
    if (dniRateCheck.invalidScope) {
      return { allowed: false, migracionPendiente: true, error: dniRateCheck.error || "Migración pendiente." };
    }
    return { allowed: false, error: dniRateCheck.error || "Demasiados intentos." };
  }

  return { allowed: true };
}

/**
 * A-01: Reconcilia de forma estrictamente conservadora el comprobante en Storage
 * contra `public.solicitudes_pago_saldo` antes de autorizar cualquier borrado.
 * - Ante error de lectura/red: NUNCA elimina el archivo (`AMBIGUO`).
 * - Si la solicitud registrada referencia `filePath`: CONSERVA el archivo (`CONFIRMADO_MISMO_ARCHIVO`).
 * - Si la solicitud registrada referencia OTRO archivo distinto: autoriza borrar solo este huérfano (`SUPERADO_OTRO_ARCHIVO`).
 * - Si se confirma inexistencia (`data === null` y `error === null`): `NO_REGISTRADO`.
 */
async function reconciliarComprobanteSolicitudSaldo(
  supabase: ReturnType<typeof createCampamentoClient>,
  params: {
    idempotencyKey: string;
    filePath: string;
  },
): Promise<
  | { estado: "CONFIRMADO_MISMO_ARCHIVO" }
  | { estado: "SUPERADO_OTRO_ARCHIVO" }
  | { estado: "NO_REGISTRADO" }
  | { estado: "AMBIGUO" }
> {
  try {
    const { data, error } = await supabase
      .from("solicitudes_pago_saldo")
      .select("id, comprobante_url, metadata")
      .eq("idempotency_key", params.idempotencyKey)
      .maybeSingle();

    if (error) {
      return { estado: "AMBIGUO" };
    }

    if (!data || !data.id) {
      return { estado: "NO_REGISTRADO" };
    }

    const meta =
      data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)
        ? (data.metadata as Record<string, unknown>)
        : null;
    const storedMetaPath = typeof meta?.storage_path === "string" ? meta.storage_path.trim() : null;
    const extractedPath = extraerPathComprobanteCampamento(
      data.comprobante_url,
      process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL,
    );
    const rawUrl = typeof data.comprobante_url === "string" ? data.comprobante_url.trim() : "";

    const esMismoArchivo =
      storedMetaPath === params.filePath ||
      extractedPath === params.filePath ||
      rawUrl === params.filePath ||
      rawUrl.endsWith(`/${params.filePath}`);

    if (esMismoArchivo) {
      return { estado: "CONFIRMADO_MISMO_ARCHIVO" };
    }

    if (storedMetaPath || extractedPath || rawUrl) {
      return { estado: "SUPERADO_OTRO_ARCHIVO" };
    }

    return { estado: "AMBIGUO" };
  } catch {
    return { estado: "AMBIGUO" };
  }
}

async function calcularSaldoPersonaDesdeDb(
  supabase: ReturnType<typeof createCampamentoClient>,
  personaId: string,
): Promise<{ ok: true; saldoReal: number } | { ok: false; migracionPendiente: boolean }> {
  let saldoReal = 0;
  for (let page = 0; page < SALDOS_MAX_PAGES; page++) {
    const from = page * SALDOS_PAGE_SIZE;
    const to = from + SALDOS_PAGE_SIZE - 1;
    const { data, error } = await supabase
      .from("saldos_movimientos")
      .select("tipo, importe")
      .eq("persona_id", personaId)
      .order("id", { ascending: true })
      .range(from, to);

    if (error) {
      return { ok: false, migracionPendiente: esErrorTablaMigracionPendiente(error) };
    }

    const rows = Array.isArray(data) ? data : [];
    for (const row of rows) {
      const imp = Number(row.importe) || 0;
      if (row.tipo === "CREDITO") saldoReal += imp;
      else if (row.tipo === "DEBITO") saldoReal -= imp;
    }

    if (rows.length < SALDOS_PAGE_SIZE) {
      return { ok: true, saldoReal };
    }
  }
  return { ok: true, saldoReal };
}

async function obtenerContextoSaldoInscriptoServidor(
  supabase: ReturnType<typeof createCampamentoClient>,
  dni: string,
): Promise<
  | {
      ok: true;
      inscriptoId: string;
      personaId: string | null;
      deudaActual: number;
      saldoReal: number;
      saldoComprometidoPendiente: number;
      solicitudesPendientes: Array<{
        montoSaldo: number;
        montoComplemento: number;
        created_at: string;
      }>;
    }
  | { ok: false; error: string; migracionPendiente?: boolean }
> {
  const { data: inscripto, error: insError } = await supabase
    .from("inscriptos")
    .select("id, dni, tarifa, estado_inscripcion, persona_id")
    .eq("dni", dni)
    .maybeSingle();

  if (insError) {
    return { ok: false, error: "No se pudo consultar la inscripción en este momento." };
  }
  if (!inscripto || typeof inscripto.id !== "string") {
    return { ok: false, error: "No encontramos una inscripción para el DNI indicado." };
  }
  if (inscripto.estado_inscripcion === "BAJA") {
    return {
      ok: false,
      error: "Esta inscripción fue dada de baja y no admite nuevos pagos.",
    };
  }

  const { data: pagos, error: pagosError } = await supabase
    .from("pagos")
    .select("monto, estado")
    .eq("inscripto_id", inscripto.id);

  if (pagosError) {
    return { ok: false, error: "No se pudo consultar la deuda actual del campamento." };
  }

  const totalAbonado = (Array.isArray(pagos) ? pagos : [])
    .filter((p) => p.estado === "APROBADO" || !p.estado)
    .reduce((acc, p) => acc + (Number(p.monto) || 0), 0);
  const tarifa = Number(inscripto.tarifa) || 0;
  const deudaActual = Math.max(0, tarifa - totalAbonado);

  let personaId: string | null =
    typeof inscripto.persona_id === "string" && inscripto.persona_id.length > 0
      ? inscripto.persona_id
      : null;

  if (!personaId) {
    const { data: personaRow, error: perError } = await supabase
      .from("personas")
      .select("id")
      .eq("dni", dni)
      .maybeSingle();

    if (perError) {
      if (esErrorTablaMigracionPendiente(perError)) {
        return { ok: false, error: "Funcionalidad de saldos en preparación.", migracionPendiente: true };
      }
      return { ok: false, error: "No se pudo consultar la disponibilidad de saldo." };
    }
    personaId = typeof personaRow?.id === "string" ? personaRow.id : null;
  }

  if (!personaId) {
    return {
      ok: true,
      inscriptoId: inscripto.id,
      personaId: null,
      deudaActual,
      saldoReal: 0,
      saldoComprometidoPendiente: 0,
      solicitudesPendientes: [],
    };
  }

  const saldoRes = await calcularSaldoPersonaDesdeDb(supabase, personaId);
  if (!saldoRes.ok) {
    return {
      ok: false,
      error: saldoRes.migracionPendiente
        ? "Funcionalidad de saldos en preparación."
        : "No se pudo consultar el saldo disponible.",
      migracionPendiente: saldoRes.migracionPendiente,
    };
  }

  const { data: solPendientesRaw, error: solError } = await supabase
    .from("solicitudes_pago_saldo")
    .select("monto_saldo, monto_complemento, created_at")
    .eq("persona_id", personaId)
    .eq("estado", "PENDIENTE")
    .order("created_at", { ascending: false });

  if (solError) {
    if (esErrorTablaMigracionPendiente(solError)) {
      return {
        ok: false,
        error: "Migración de solicitudes de pago con saldo pendiente.",
        migracionPendiente: true,
      };
    }
    return { ok: false, error: "No se pudieron consultar las solicitudes en curso." };
  }

  const solicitudesPendientes = (Array.isArray(solPendientesRaw) ? solPendientesRaw : []).map(
    (s) => ({
      montoSaldo: Number(s.monto_saldo) || 0,
      montoComplemento: Number(s.monto_complemento) || 0,
      created_at: String(s.created_at || ""),
    }),
  );

  const saldoComprometidoPendiente = solicitudesPendientes.reduce(
    (acc, s) => acc + s.montoSaldo,
    0,
  );

  return {
    ok: true,
    inscriptoId: inscripto.id,
    personaId,
    deudaActual,
    saldoReal: saldoRes.saldoReal,
    saldoComprometidoPendiente,
    solicitudesPendientes,
  };
}

/**
 * Consulta la disponibilidad de saldo a favor aplicable a la cuota del campamento
 * ÚNICAMENTE tras haber confirmado al participante con su `pagoToken` HMAC válido.
 *
 * Privacidad:
 * - No modifica `buscarInscriptoPorDni` ni expone saldos en la consulta inicial por DNI.
 * - No expone UUIDs (`persona_id`/`inscripto_id`), historial de movimientos, origen ni
 *   saldos excedentes por encima de la deuda actual del campamento (`saldoAplicableMaximo`
 *   está topeado en `min(saldoDisponibleNeto, deudaActual)`).
 */
export async function consultarDisponibilidadSaldoCampamento(input: {
  dni: string;
  pagoToken: string;
}): Promise<ConsultarDisponibilidadSaldoResult> {
  const dni = normalizarDniEstricto(input?.dni);
  if (!dni) {
    return { ok: false, error: "DNI inválido." };
  }

  const tokenPayload = verifyFamiliaPagoToken(input?.pagoToken, dni);
  if (!tokenPayload) {
    return {
      ok: false,
      error: "La sesión de consulta expiró o no es válida. Buscá el DNI nuevamente.",
    };
  }

  const supabase = createCampamentoClient();

  // M-01: rate limiting independiente por IP y por DNI (con degradación segura pre-M9)
  const rateCheck = await aplicarRateLimitsConsultarSaldo(supabase, dni);
  if (!rateCheck.allowed) {
    if (rateCheck.migracionPendiente) {
      return {
        ok: true,
        migracionPendiente: true,
        disponibilidad: {
          tieneSaldoDisponible: false,
          saldoAplicableMaximo: 0,
          cubreTotalidadDeuda: false,
          remanenteMinimo: 0,
          deudaActual: 0,
          solicitudesPendientes: [],
          montoSaldoPendienteTotal: 0,
        },
      };
    }
    return { ok: false, error: rateCheck.error };
  }

  const ctx = await obtenerContextoSaldoInscriptoServidor(supabase, dni);
  if (!ctx.ok) {
    if (ctx.migracionPendiente) {
      return {
        ok: true,
        migracionPendiente: true,
        disponibilidad: {
          tieneSaldoDisponible: false,
          saldoAplicableMaximo: 0,
          cubreTotalidadDeuda: false,
          remanenteMinimo: 0,
          deudaActual: 0,
          solicitudesPendientes: [],
          montoSaldoPendienteTotal: 0,
        },
      };
    }
    return { ok: false, error: ctx.error };
  }

  const calc = calcularSaldoAplicableMaximo({
    saldoDisponibleReal: ctx.saldoReal,
    saldoComprometidoPendiente: ctx.saldoComprometidoPendiente,
    deudaActualCampamento: ctx.deudaActual,
  });

  return {
    ok: true,
    disponibilidad: {
      tieneSaldoDisponible: calc.saldoAplicableMaximo > 0,
      saldoAplicableMaximo: calc.saldoAplicableMaximo,
      cubreTotalidadDeuda: calc.cubreTotalidadDeuda,
      remanenteMinimo: calc.remanenteMinimo,
      deudaActual: ctx.deudaActual,
      solicitudesPendientes: ctx.solicitudesPendientes,
      montoSaldoPendienteTotal: ctx.saldoComprometidoPendiente,
    },
  };
}

/**
 * Consulta únicamente el total agregado cubierto por `Beca / Fondo de etapa`
 * tras confirmar al participante con su `pagoToken` HMAC válido.
 *
 * Privacidad:
 * - Preserva intacta la allowlist de 12 claves de `buscarInscriptoPorDni` (ADR-20).
 * - Nunca consulta `fondos_etapa_movimientos` ni expone donantes, notas internas,
 *   observaciones ni UUIDs internos.
 */
export async function consultarResumenBecaCampamento(input: {
  dni: string;
  pagoToken: string;
}): Promise<{
  ok: boolean;
  error?: string;
  montoBecaFondoEtapa?: number;
  etiqueta?: "Beca / Fondo de etapa";
}> {
  const dni = normalizarDniEstricto(input?.dni);
  if (!dni) {
    return { ok: false, error: "DNI inválido." };
  }

  const tokenPayload = verifyFamiliaPagoToken(input?.pagoToken, dni);
  if (!tokenPayload) {
    return {
      ok: false,
      error: "La sesión de consulta expiró o no es válida. Buscá el DNI nuevamente.",
    };
  }

  const supabase = createCampamentoClient();

  const { data: inscripto, error: insError } = await supabase
    .from("inscriptos")
    .select("id, estado_inscripcion")
    .eq("dni", dni)
    .maybeSingle();

  if (insError || !inscripto || typeof inscripto.id !== "string") {
    return { ok: false, error: "No encontramos una inscripción para el DNI indicado." };
  }

  if (inscripto.estado_inscripcion === "BAJA") {
    return { ok: true, montoBecaFondoEtapa: 0, etiqueta: "Beca / Fondo de etapa" };
  }

  const { data: pagosBeca, error: pagosError } = await supabase
    .from("pagos")
    .select("monto, estado, origen_tipo")
    .eq("inscripto_id", inscripto.id)
    .eq("estado", "APROBADO")
    .eq("origen_tipo", "BECA_FONDO_ETAPA");

  if (pagosError) {
    const code = String((pagosError as { code?: string }).code || "").toUpperCase();
    // Degradación segura pre-M10 (columna origen_tipo aún no creada)
    if (code === "42703" || code === "PGRST204") {
      return { ok: true, montoBecaFondoEtapa: 0, etiqueta: "Beca / Fondo de etapa" };
    }
    return { ok: false, error: "No se pudo consultar el resumen de becas." };
  }

  const montoBecaFondoEtapa = (Array.isArray(pagosBeca) ? pagosBeca : []).reduce(
    (acc, p) => acc + (Number(p.monto) || 0),
    0,
  );

  return {
    ok: true,
    montoBecaFondoEtapa,
    etiqueta: "Beca / Fondo de etapa",
  };
}

/**
 * Crea una solicitud PENDIENTE de aplicación de saldo a favor SIN complemento
 * (cubre total o parcialmente usando únicamente saldo, sin exigir comprobante).
 * NUNCA debita el saldo: queda en estado PENDIENTE hasta aprobación administrativa.
 */
export async function solicitarPagoSoloSaldoFamilia(
  input: SolicitarPagoSoloSaldoInput,
): Promise<SolicitarPagoSoloSaldoResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Solicitud inválida." };
  }

  const secret = getCampaSecret();
  if (!secret) {
    return { ok: false, error: "El servicio de pagos no está disponible en este momento." };
  }

  const dni = normalizarDniEstricto(input.dni);
  if (!dni) {
    return { ok: false, error: "DNI inválido." };
  }

  const tokenPayload = verifyFamiliaPagoToken(input.pagoToken, dni);
  if (!tokenPayload) {
    return {
      ok: false,
      error: "La sesión del participante expiró. Volvé a buscar el DNI para continuar.",
    };
  }

  const validacionMontos = validarMontosSolicitudPagoSaldo({
    montoSaldo: input.montoSaldo,
    montoComplemento: 0,
  });
  if (!validacionMontos.ok) {
    return { ok: false, error: validacionMontos.error };
  }

  const telefono =
    typeof input.telefono === "string"
      ? input.telefono.trim().slice(0, MAX_TELEFONO_LENGTH) || null
      : null;
  const observaciones =
    typeof input.observaciones === "string"
      ? input.observaciones.trim().slice(0, MAX_OBSERVACIONES_LENGTH) || null
      : null;

  const idempotencyKey = derivarIdempotencyKeySolicitudSaldoServidor({
    secret,
    modalidad: "solo-saldo",
    dni,
    clientKey: input.idempotencyKey,
    fallbackSeed: `solo-saldo:${dni}:${validacionMontos.montoSaldo}:${tokenPayload.iat}`,
  });

  const supabase = createCampamentoClient();
  const rateCheck = await aplicarRateLimitsSubidaPago(supabase, [dni], "subir_pago");
  if (!rateCheck.allowed) {
    return { ok: false, error: rateCheck.error };
  }

  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "campa_crear_solicitud_pago_saldo",
    {
      p_dni: dni,
      p_monto_saldo: validacionMontos.montoSaldo,
      p_monto_complemento: 0,
      p_es_efectivo: false,
      p_recibido_por: null,
      p_comprobante_url: null,
      p_comprobante_sha256: null,
      p_contacto_telefono: telefono,
      p_observaciones: observaciones,
      p_idempotency_key: idempotencyKey,
      p_metadata: { canal: "portal_familia", modalidad: "SOLO_SALDO" },
    },
  );

  if (rpcError) {
    console.error("[solicitarPagoSoloSaldoFamilia] Error ejecutando RPC de solicitud de saldo.");
    return {
      ok: false,
      error: esErrorTablaMigracionPendiente(rpcError)
        ? "Esta funcionalidad aún no está habilitada en la base de datos."
        : "No se pudo registrar la solicitud de uso de saldo. Intentá nuevamente.",
    };
  }

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (!row || row.ok !== true) {
    return {
      ok: false,
      error: mapearErrorCrearSolicitudSaldoRpc(
        row?.error_code,
        typeof row?.saldo_disponible === "number" ? Number(row.saldo_disponible) : undefined,
        typeof row?.deuda_actual === "number" ? Number(row.deuda_actual) : undefined,
      ),
    };
  }

  return {
    ok: true,
    yaRegistrado: Boolean(row.already_existed),
  };
}

/**
 * Paso 1 para pago combinado (saldo a favor + transferencia/efectivo complementaria):
 * valida token, montos, saldo disponible, deuda y metadatos del comprobante, y emite
 * una URL firmada de subida directa a `comprobantes-campa` + token HMAC-SHA256.
 */
export async function prepararSolicitudPagoSaldoConComplemento(
  input: PrepararSolicitudPagoSaldoComplementoInput,
): Promise<PrepararSolicitudPagoSaldoComplementoResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Solicitud inválida." };
  }

  const secret = getCampaSecret();
  if (!secret) {
    return { ok: false, error: "El servicio de pagos no está disponible en este momento." };
  }

  const dni = normalizarDniEstricto(input.dni);
  if (!dni) {
    return { ok: false, error: "DNI inválido." };
  }

  const tokenPayload = verifyFamiliaPagoToken(input.pagoToken, dni);
  if (!tokenPayload) {
    return {
      ok: false,
      error: "La sesión del participante expiró. Volvé a buscar el DNI para continuar.",
    };
  }

  const esEfectivo = input.esEfectivo === true;
  const recibidoPor =
    esEfectivo && typeof input.recibidoPor === "string"
      ? input.recibidoPor.trim().slice(0, MAX_RECIBIDO_POR_LENGTH) || null
      : null;

  if (esEfectivo && !recibidoPor) {
    return { ok: false, error: "Para pagos en efectivo, debés indicar quién recibió el dinero." };
  }

  const validacionMontos = validarMontosSolicitudPagoSaldo({
    montoSaldo: input.montoSaldo,
    montoComplemento: input.montoComplemento,
  });
  if (!validacionMontos.ok) {
    return { ok: false, error: validacionMontos.error };
  }
  if (validacionMontos.montoComplemento <= 0) {
    return {
      ok: false,
      error: "Si no hay remanente a transferir, enviá la solicitud de pago solo con saldo a favor.",
    };
  }

  const validacionArchivo = validarMetadataArchivoParaSubidaDirecta(input.archivo, esEfectivo);
  if (!validacionArchivo.ok) {
    return { ok: false, error: validacionArchivo.error };
  }

  const telefono =
    typeof input.telefono === "string"
      ? input.telefono.trim().slice(0, MAX_TELEFONO_LENGTH) || null
      : null;
  const observaciones =
    typeof input.observaciones === "string"
      ? input.observaciones.trim().slice(0, MAX_OBSERVACIONES_LENGTH) || null
      : null;

  // A-04: clave de idempotencia siempre aislada por HMAC+DNI en servidor
  const idempotencyKey = derivarIdempotencyKeySolicitudSaldoServidor({
    secret,
    modalidad: "saldo-comp",
    dni,
    clientKey: input.idempotencyKey,
    fallbackSeed: `comp:${dni}:${validacionMontos.montoSaldo}:${validacionMontos.montoComplemento}:${validacionArchivo.sha256}`,
  });

  const supabase = createCampamentoClient();
  const rateCheck = await aplicarRateLimitsSubidaPago(supabase, [dni], "preparar_pago");
  if (!rateCheck.allowed) {
    return { ok: false, error: rateCheck.error };
  }

  // Prevalidación en vivo de identidad, saldo y deuda antes de autorizar subida
  const ctx = await obtenerContextoSaldoInscriptoServidor(supabase, dni);
  if (!ctx.ok) {
    return { ok: false, error: ctx.error };
  }

  // A-04: verificar duplicado idempotente acotado estrictamente al `inscripto_id` y fail-closed
  const { data: existingSol, error: existingSolError } = await supabase
    .from("solicitudes_pago_saldo")
    .select("id, monto_saldo, monto_complemento")
    .eq("idempotency_key", idempotencyKey)
    .eq("inscripto_id", ctx.inscriptoId)
    .maybeSingle();

  if (existingSolError) {
    return {
      ok: false,
      error: esErrorTablaMigracionPendiente(existingSolError)
        ? "Esta funcionalidad aún no está habilitada en la base de datos."
        : "No se pudo verificar el estado previo de la solicitud. Intentá nuevamente.",
    };
  }

  if (existingSol?.id) {
    const mismoSaldo = Number(existingSol.monto_saldo) === validacionMontos.montoSaldo;
    const mismoComp = Number(existingSol.monto_complemento) === validacionMontos.montoComplemento;
    if (!mismoSaldo || !mismoComp) {
      return {
        ok: false,
        error: mapearErrorCrearSolicitudSaldoRpc("IDEMPOTENCY_KEY_PAYLOAD_MISMATCH"),
      };
    }
    return { ok: true, yaRegistrado: true };
  }

  const calc = calcularSaldoAplicableMaximo({
    saldoDisponibleReal: ctx.saldoReal,
    saldoComprometidoPendiente: ctx.saldoComprometidoPendiente,
    deudaActualCampamento: ctx.deudaActual,
  });
  const checkEnVivo = validarMontosSolicitudPagoSaldo({
    montoSaldo: validacionMontos.montoSaldo,
    montoComplemento: validacionMontos.montoComplemento,
    saldoAplicableMaximo: calc.saldoAplicableMaximo,
    deudaActual: ctx.deudaActual,
  });
  if (!checkEnVivo.ok) {
    return { ok: false, error: checkEnVivo.error };
  }

  const nowMs = getEffectiveNowMs();
  const claimToken = generateIdempotencyClaimToken();
  const filePath = generarRutaSeguraComprobante(
    idempotencyKey,
    claimToken,
    validacionArchivo.formato.ext,
    secret,
    nowMs,
  );

  const storageBucket = supabase.storage.from(STORAGE_BUCKET_COMPROBANTES);
  const { data: signedData, error: signedError } = await storageBucket.createSignedUploadUrl(
    filePath,
    { upsert: false },
  );

  if (signedError || !signedData?.signedUrl || !validarOrigenSignedUploadUrl(signedData.signedUrl)) {
    console.error("[prepararSolicitudPagoSaldoConComplemento] Error generando URL firmada de subida.");
    return {
      ok: false,
      error: "No se pudo autorizar la subida del comprobante en este momento. Intentá nuevamente.",
    };
  }

  const authPayload: FamiliaSaldoUploadAuthPayload = {
    idempotencyKey,
    dni,
    montoSaldo: validacionMontos.montoSaldo,
    montoComplemento: validacionMontos.montoComplemento,
    esEfectivo,
    recibidoPor,
    telefono,
    observaciones,
    filePath,
    fileSha256: validacionArchivo.sha256,
    sizeBytes: validacionArchivo.tamanoBytes,
    contentType: validacionArchivo.formato.contentType,
    ext: validacionArchivo.formato.ext,
    iat: nowMs,
    exp: nowMs + FAMILIA_SALDO_UPLOAD_AUTH_TTL_MS,
  };

  const uploadAuthToken = signFamiliaSaldoUploadAuthToken(authPayload, secret);

  return {
    ok: true,
    signedUploadUrl: signedData.signedUrl,
    uploadAuthToken,
    contentType: validacionArchivo.formato.contentType,
    extension: validacionArchivo.formato.ext,
  };
}

/**
 * Paso 2 para pago combinado: verifica tamaño, magic bytes y SHA-256 reales del
 * comprobante en Storage y registra la solicitud PENDIENTE mediante la RPC atómica.
 * A-01: reconciliación conservadora antes de borrar cualquier archivo en Storage.
 */
export async function confirmarSolicitudPagoSaldoConComplemento(
  uploadAuthToken: string,
): Promise<ConfirmarSolicitudPagoSaldoComplementoResult> {
  const verified = verifyFamiliaSaldoUploadAuthToken(uploadAuthToken);
  if (!verified.valid) {
    return {
      ok: false,
      error: "La autorización de subida expiró o no es válida. Intentá enviar nuevamente.",
    };
  }

  const p = verified.payload;
  const supabase = createCampamentoClient();

  // Reutilizar verificación estricta de Storage (tamaño real, magic bytes, SHA-256)
  const fakeUploadPayload: FamiliaUploadAuthPayload = {
    idempotencyKey: p.fileSha256,
    claimToken: p.fileSha256,
    filePath: p.filePath,
    fileSha256: p.fileSha256,
    sizeBytes: p.sizeBytes,
    contentType: p.contentType,
    ext: p.ext,
    items: [{ dni: p.dni, monto: p.montoComplemento }],
    esEfectivo: p.esEfectivo,
    recibidoPor: p.recibidoPor,
    telefono: p.telefono,
    observaciones: p.observaciones,
    iat: p.iat,
    exp: p.exp,
  };

  const fileCheck = await verificarArchivoSubidoEnStorage(supabase, fakeUploadPayload);
  if (!fileCheck.ok) {
    if (fileCheck.kind === "INVALID_FILE") {
      // Nunca borrar un archivo que ya estuviera asociado a una solicitud confirmada
      const reconc = await reconciliarComprobanteSolicitudSaldo(supabase, {
        idempotencyKey: p.idempotencyKey,
        filePath: p.filePath,
      });
      if (reconc.estado === "NO_REGISTRADO" || reconc.estado === "SUPERADO_OTRO_ARCHIVO") {
        await compensarArchivoHuerfanoStorage(
          supabase,
          p.filePath,
          "[confirmarSolicitudPagoSaldoConComplemento]",
        );
      }
    }
    return { ok: false, error: fileCheck.error };
  }

  const { data: urlData } = supabase.storage
    .from(STORAGE_BUCKET_COMPROBANTES)
    .getPublicUrl(p.filePath);
  const comprobanteUrl = urlData?.publicUrl || p.filePath;

  let rpcData: unknown = null;
  let rpcError: unknown = null;
  try {
    const res = await supabase.rpc("campa_crear_solicitud_pago_saldo", {
      p_dni: p.dni,
      p_monto_saldo: p.montoSaldo,
      p_monto_complemento: p.montoComplemento,
      p_es_efectivo: p.esEfectivo,
      p_recibido_por: p.recibidoPor,
      p_comprobante_url: comprobanteUrl,
      p_comprobante_sha256: p.fileSha256,
      p_contacto_telefono: p.telefono,
      p_observaciones: p.observaciones,
      p_idempotency_key: p.idempotencyKey,
      p_metadata: {
        canal: "portal_familia",
        modalidad: p.esEfectivo ? "SALDO_MAS_EFECTIVO" : "SALDO_MAS_TRANSFERENCIA",
        storage_path: p.filePath,
      },
    });
    rpcData = res.data;
    rpcError = res.error;
  } catch (err) {
    rpcError = err;
  }

  // A-01: ante error ambiguo de transporte/RPC (ej. timeout post-COMMIT),
  // reconciliar contra DB antes de decidir. NUNCA eliminar el archivo en ambigüedad.
  if (rpcError) {
    console.error("[confirmarSolicitudPagoSaldoConComplemento] Error en RPC de solicitud. Iniciando reconciliación.");
    const reconc = await reconciliarComprobanteSolicitudSaldo(supabase, {
      idempotencyKey: p.idempotencyKey,
      filePath: p.filePath,
    });

    if (reconc.estado === "CONFIRMADO_MISMO_ARCHIVO") {
      return { ok: true, yaRegistrado: true };
    }

    if (reconc.estado === "SUPERADO_OTRO_ARCHIVO") {
      await compensarArchivoHuerfanoStorage(
        supabase,
        p.filePath,
        "[confirmarSolicitudPagoSaldoConComplemento]",
      );
      return { ok: true, yaRegistrado: true };
    }

    // AMBIGUO o NO_REGISTRADO tras error de transporte: conservar archivo por seguridad
    return {
      ok: false,
      error:
        "Ocurrió un problema de conexión al confirmar la solicitud. Tu comprobante fue resguardado; verificá el estado de cuenta antes de reintentar.",
    };
  }

  const row = (Array.isArray(rpcData) ? rpcData[0] : rpcData) as
    | { ok?: boolean; error_code?: string; already_existed?: boolean; saldo_disponible?: number; deuda_actual?: number }
    | null;

  if (!row || row.ok !== true) {
    // Rechazo determinista de negocio: verificar antes de borrar para no tocar nunca un archivo referenciado
    const reconc = await reconciliarComprobanteSolicitudSaldo(supabase, {
      idempotencyKey: p.idempotencyKey,
      filePath: p.filePath,
    });
    if (reconc.estado === "NO_REGISTRADO" || reconc.estado === "SUPERADO_OTRO_ARCHIVO") {
      await compensarArchivoHuerfanoStorage(
        supabase,
        p.filePath,
        "[confirmarSolicitudPagoSaldoConComplemento]",
      );
    }
    return {
      ok: false,
      error: mapearErrorCrearSolicitudSaldoRpc(
        row?.error_code,
        typeof row?.saldo_disponible === "number" ? Number(row.saldo_disponible) : undefined,
        typeof row?.deuda_actual === "number" ? Number(row.deuda_actual) : undefined,
      ),
    };
  }

  if (row.already_existed) {
    // A-01: si el reintento vino con el MISMO uploadAuthToken, `p.filePath` ES el archivo
    // guardado en la solicitud ganadora -> CONSERVARLO. Solo borrar si pertenece a otro archivo.
    const reconc = await reconciliarComprobanteSolicitudSaldo(supabase, {
      idempotencyKey: p.idempotencyKey,
      filePath: p.filePath,
    });
    if (reconc.estado === "SUPERADO_OTRO_ARCHIVO") {
      await compensarArchivoHuerfanoStorage(
        supabase,
        p.filePath,
        "[confirmarSolicitudPagoSaldoConComplemento]",
      );
    }
    return { ok: true, yaRegistrado: true };
  }

  return { ok: true, yaRegistrado: false };
}
