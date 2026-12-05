import { createHmac, timingSafeEqual } from "node:crypto";
import { getRaviolesEffectiveNowMs } from "@/config/ravioles";
import { normalizarDniRavioles } from "@/lib/ravioles/domain";
import {
  AUTHORIZED_RAVIOLES_STORAGE_PATH_REGEX,
  MAX_COMPROBANTE_RAVIOLES_BYTES,
  MIN_COMPROBANTE_RAVIOLES_BYTES,
  type FormatoComprobanteRavioles,
} from "@/lib/ravioles/comprobante-storage";

const IDENTITY_TOKEN_DOMAIN = "ravioles_identity_token";
const IDENTITY_TOKEN_VERSION = "v1";
export const RAVIOLES_IDENTITY_TOKEN_TTL_SECONDS = 60 * 30; // 30 minutos
const TOKEN_FUTURE_SKEW_MS = 60_000;

const UPLOAD_AUTH_DOMAIN = "ravioles_upload_auth";
const UPLOAD_AUTH_VERSION = "v1";
export const RAVIOLES_UPLOAD_AUTH_TTL_SECONDS = 60 * 15; // 15 minutos

const RATE_LIMIT_HASH_DOMAIN = "ravioles_rate_limit_subject.v1";
const ENVIO_KEY_DOMAIN = "ravioles_envio_key.v1";
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const HEX_64_REGEX = /^[0-9a-f]{64}$/;

export type RaviolesRateLimitScope =
  | "ravioles_buscar_dni_ip"
  | "ravioles_buscar_dni_dni"
  | "ravioles_enviar_ip"
  | "ravioles_enviar_dni"
  | "ravioles_admin_login_ip"
  | "ravioles_admin_login_global";

/**
 * Determina si las acciones de Ravioles deben operar en modo fail-closed
 * cuando no existe una IP confiable de cliente (Vercel Edge Network).
 * En producción (NODE_ENV=production, VERCEL_ENV=production o VERCEL=1)
 * o si CAMPAMENTO_REQUIRE_TRUSTED_IP=true se exige SIEMPRE IP confiable.
 */
export function debeExigirIpConfiableRavioles(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.CAMPAMENTO_REQUIRE_TRUSTED_IP === "true") return true;
  if (env.VERCEL_ENV === "production" || env.VERCEL === "1") return true;
  if (env.NODE_ENV === "production") return true;
  return false;
}

export interface RaviolesIdentityTokenPayload {
  dni: string;
  encontrado: boolean;
  iat: number;
  exp: number;
}

export interface RaviolesUploadAuthPayload {
  envioKey: string;
  campania: string;
  dni: string;
  encontradoEnPadron: boolean;
  apellido: string;
  nombre: string;
  etapa: string | null;
  cajasPollo: number;
  cajasVerdura: number;
  filePath: string;
  fileSha256: string;
  sizeBytes: number;
  contentType: FormatoComprobanteRavioles["contentType"];
  ext: FormatoComprobanteRavioles["ext"];
  iat: number;
  exp: number;
}

export function getRaviolesSecret(): string | null {
  const dedicatedSecret = process.env.CAMPAMENTO_SESSION_SECRET?.trim();
  if (dedicatedSecret && dedicatedSecret.length >= 32) {
    return dedicatedSecret;
  }
  return null;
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

function verifyDomainSignature(
  rawToken: unknown,
  domain: string,
  version: string,
  secret: string,
  maxLength: number,
): string | null {
  if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > maxLength) {
    return null;
  }
  const parts = rawToken.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64 || !BASE64URL_REGEX.test(payloadB64) || !BASE64URL_REGEX.test(sigB64)) {
    return null;
  }
  const expectedSig = computeDomainHmacB64Url(domain, version, payloadB64, secret);
  const sigBuf = Buffer.from(sigB64, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  return payloadB64;
}

export function signRaviolesIdentityToken(
  dniInput: string,
  encontrado: boolean,
  nowMs: number = getRaviolesEffectiveNowMs(),
): string | null {
  const secret = getRaviolesSecret();
  if (!secret) return null;
  const dni = normalizarDniRavioles(dniInput);
  if (!dni) return null;

  const payload: RaviolesIdentityTokenPayload = {
    dni,
    encontrado: Boolean(encontrado),
    iat: nowMs,
    exp: nowMs + RAVIOLES_IDENTITY_TOKEN_TTL_SECONDS * 1000,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sigB64 = computeDomainHmacB64Url(
    IDENTITY_TOKEN_DOMAIN,
    IDENTITY_TOKEN_VERSION,
    payloadB64,
    secret,
  );
  return `${payloadB64}.${sigB64}`;
}

export function verifyRaviolesIdentityToken(
  rawToken: unknown,
  expectedDniInput: unknown,
  nowMs: number = getRaviolesEffectiveNowMs(),
): RaviolesIdentityTokenPayload | null {
  const secret = getRaviolesSecret();
  if (!secret) return null;
  const expectedDni = normalizarDniRavioles(expectedDniInput);
  if (!expectedDni) return null;

  const payloadB64 = verifyDomainSignature(
    rawToken,
    IDENTITY_TOKEN_DOMAIN,
    IDENTITY_TOKEN_VERSION,
    secret,
    2048,
  );
  if (!payloadB64) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    if (
      typeof parsed.dni !== "string" ||
      parsed.dni !== expectedDni ||
      typeof parsed.encontrado !== "boolean" ||
      typeof parsed.iat !== "number" ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.iat) ||
      !Number.isFinite(parsed.exp)
    ) {
      return null;
    }
    if (parsed.iat > nowMs + TOKEN_FUTURE_SKEW_MS || nowMs > parsed.exp) {
      return null;
    }
    return {
      dni: parsed.dni,
      encontrado: parsed.encontrado,
      iat: parsed.iat,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export function signRaviolesUploadAuthToken(
  payload: RaviolesUploadAuthPayload,
  secret: string,
): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sigB64 = computeDomainHmacB64Url(
    UPLOAD_AUTH_DOMAIN,
    UPLOAD_AUTH_VERSION,
    payloadB64,
    secret,
  );
  return `${payloadB64}.${sigB64}`;
}

export function verifyRaviolesUploadAuthToken(
  rawToken: unknown,
  options?: { allowExpired?: boolean; nowMs?: number },
): { valid: true; payload: RaviolesUploadAuthPayload } | { valid: false } {
  const secret = getRaviolesSecret();
  if (!secret) return { valid: false };
  const nowMs = options?.nowMs ?? getRaviolesEffectiveNowMs();

  const payloadB64 = verifyDomainSignature(
    rawToken,
    UPLOAD_AUTH_DOMAIN,
    UPLOAD_AUTH_VERSION,
    secret,
    4096,
  );
  if (!payloadB64) return { valid: false };

  try {
    const r = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    if (
      typeof r.envioKey !== "string" ||
      !HEX_64_REGEX.test(r.envioKey) ||
      typeof r.campania !== "string" ||
      !/^[a-z0-9][a-z0-9-]{2,39}$/.test(r.campania) ||
      typeof r.dni !== "string" ||
      !normalizarDniRavioles(r.dni) ||
      typeof r.encontradoEnPadron !== "boolean" ||
      typeof r.apellido !== "string" ||
      typeof r.nombre !== "string" ||
      (r.etapa !== null && typeof r.etapa !== "string") ||
      typeof r.cajasPollo !== "number" ||
      !Number.isInteger(r.cajasPollo) ||
      r.cajasPollo < 0 ||
      r.cajasPollo > 200 ||
      typeof r.cajasVerdura !== "number" ||
      !Number.isInteger(r.cajasVerdura) ||
      r.cajasVerdura < 0 ||
      r.cajasVerdura > 200 ||
      r.cajasPollo + r.cajasVerdura < 1 ||
      typeof r.filePath !== "string" ||
      !AUTHORIZED_RAVIOLES_STORAGE_PATH_REGEX.test(r.filePath) ||
      typeof r.fileSha256 !== "string" ||
      !HEX_64_REGEX.test(r.fileSha256) ||
      typeof r.sizeBytes !== "number" ||
      !Number.isInteger(r.sizeBytes) ||
      r.sizeBytes < MIN_COMPROBANTE_RAVIOLES_BYTES ||
      r.sizeBytes > MAX_COMPROBANTE_RAVIOLES_BYTES ||
      (r.contentType !== "image/jpeg" &&
        r.contentType !== "image/png" &&
        r.contentType !== "image/webp" &&
        r.contentType !== "application/pdf") ||
      (r.ext !== "jpg" && r.ext !== "png" && r.ext !== "webp" && r.ext !== "pdf") ||
      typeof r.iat !== "number" ||
      typeof r.exp !== "number" ||
      !Number.isFinite(r.iat) ||
      !Number.isFinite(r.exp)
    ) {
      return { valid: false };
    }

    if (r.iat > nowMs + TOKEN_FUTURE_SKEW_MS) {
      return { valid: false };
    }
    if (!options?.allowExpired && nowMs > r.exp) {
      return { valid: false };
    }

    return {
      valid: true,
      payload: {
        envioKey: r.envioKey,
        campania: r.campania,
        dni: r.dni,
        encontradoEnPadron: r.encontradoEnPadron,
        apellido: r.apellido,
        nombre: r.nombre,
        etapa: r.etapa,
        cajasPollo: r.cajasPollo,
        cajasVerdura: r.cajasVerdura,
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

export function deriveRaviolesRateLimitHash(
  scope: RaviolesRateLimitScope,
  subjectKey: string,
  secret: string,
): string {
  return createHmac("sha256", secret)
    .update(`${RATE_LIMIT_HASH_DOMAIN}:${scope}:${subjectKey}`, "utf8")
    .digest("hex");
}

export function computeRaviolesEnvioKey(
  params: {
    campania: string;
    dni: string;
    cajasPollo: number;
    cajasVerdura: number;
    fileSha256: string;
  },
  secret: string,
): string {
  const canonical = `${ENVIO_KEY_DOMAIN}|${params.campania}|${params.dni}|${params.cajasPollo}|${params.cajasVerdura}|${params.fileSha256}`;
  return createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
}

export function generarRutaSeguraComprobanteRavioles(
  envioKey: string,
  nonce: string,
  extension: FormatoComprobanteRavioles["ext"],
  secret: string,
  issuedAtMs: number = getRaviolesEffectiveNowMs(),
): string {
  const digest = createHmac("sha256", secret)
    .update(`ravioles_storage_path.v1:${envioKey}:${nonce}:${issuedAtMs}`, "utf8")
    .digest("hex")
    .slice(0, 24);
  return `ravioles/${issuedAtMs}-${digest}.${extension}`;
}
