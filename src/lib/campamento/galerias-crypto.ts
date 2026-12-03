/**
 * Primitivas criptográficas puras para Galerías Privadas de Comprobantes.
 *
 * - Slug aleatorio sin PII (192 bits de entropía, base64url).
 * - Contraseña independiente por galería (alfabeto legible sin caracteres ambiguos).
 * - Hashing de contraseña con `crypto.scryptSync` + salt aleatorio de 16 bytes +
 *   comparación en tiempo constante (`timingSafeEqual`).
 * - Cookie de sesión firmada con HMAC-SHA256 vinculada a `slug`, `galeriaId` y
 *   `session_version`, permitiendo invalidación inmediata al revocar la galería.
 */

import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export const GALERIA_SESSION_COOKIE_NAME = "campa_galeria_session";
export const GALERIA_SESSION_MAX_AGE_SECONDS = 60 * 60 * 72; // 72 horas (3 días)
const GALERIA_SESSION_DOMAIN = "campa_galeria_session.v1";

const SLUG_REGEX = /^[A-Za-z0-9_-]{24,64}$/;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

// Alfabeto sin 0/O/1/I/L para evitar errores al tipear la contraseña manualmente
const PASSWORD_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

// Hash dummy precalculado para ejecutar el mismo trabajo scrypt cuando la galería no existe
const DUMMY_SALT_HEX = "00112233445566778899aabbccddeeff";
const DUMMY_HASH_HEX = "0".repeat(SCRYPT_KEYLEN * 2);

export function esSlugGaleriaValido(slug: unknown): slug is string {
  return typeof slug === "string" && SLUG_REGEX.test(slug.trim());
}

/**
 * Genera un identificador aleatorio URL-safe de 32 caracteres (192 bits de entropía).
 * No contiene DNI, nombres ni UUIDs internos.
 */
export function generarSlugGaleria(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * Genera una contraseña aleatoria independiente con formato XXXX-XXXX-XXXX
 * (~60 bits de entropía, sin caracteres visualmente ambiguos).
 */
export function generarPasswordGaleria(): string {
  const bytes = randomBytes(12);
  let chars = "";
  for (let i = 0; i < 12; i++) {
    chars += PASSWORD_ALPHABET[bytes[i] % PASSWORD_ALPHABET.length];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

/**
 * Normaliza la contraseña ingresada eliminando espacios en extremos.
 */
export function normalizarPasswordInput(password: unknown): string {
  if (typeof password !== "string") return "";
  return password.trim();
}

/**
 * Hashea la contraseña usando scrypt con salt aleatorio de 16 bytes.
 * Formato: `scrypt$<N>$<r>$<p>$<saltHex>$<hashHex>`
 */
export function hashPasswordGaleria(password: string): string {
  const clean = normalizarPasswordInput(password);
  if (!clean) {
    throw new Error("La contraseña de la galería no puede estar vacía.");
  }
  const salt = randomBytes(16);
  const derived = scryptSync(clean, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

/**
 * Verifica una contraseña contra su hash `scrypt` en tiempo constante.
 * Si `storedHash` es nulo o inválido, ejecuta un cálculo dummy equivalente para
 * no filtrar por temporización si la galería existe o fue revocada.
 */
export function verifyPasswordGaleria(password: string, storedHash: string | null | undefined): boolean {
  const clean = normalizarPasswordInput(password);
  if (!clean || clean.length > 256) {
    return false;
  }

  if (typeof storedHash !== "string" || !storedHash.startsWith("scrypt$")) {
    // Trabajo equivalente en tiempo constante para evitar oráculo de existencia
    const dummyDerived = scryptSync(clean, Buffer.from(DUMMY_SALT_HEX, "hex"), SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    });
    timingSafeEqual(dummyDerived, Buffer.from(DUMMY_HASH_HEX, "hex"));
    return false;
  }

  const parts = storedHash.split("$");
  if (parts.length !== 6) {
    return false;
  }

  const [, nStr, rStr, pStr, saltHex, hashHex] = parts;
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);

  if (
    !Number.isInteger(N) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    N < 1024 ||
    r < 1 ||
    p < 1 ||
    !/^[0-9a-f]{32}$/i.test(saltHex) ||
    !/^[0-9a-f]{128}$/i.test(hashHex)
  ) {
    return false;
  }

  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(hashHex, "hex");
    const derived = scryptSync(clean, salt, expected.length, { N, r, p });
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export interface GaleriaSessionPayload {
  slug: string;
  galeriaId: string;
  sv: number;
  iat: number;
  exp: number;
}

function getGaleriaSessionSecret(): string | null {
  const dedicated = process.env.CAMPAMENTO_SESSION_SECRET?.trim();
  if (dedicated && dedicated.length >= 32) {
    return dedicated;
  }
  return null;
}

function computeSignature(payloadB64: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(`${GALERIA_SESSION_DOMAIN}.${payloadB64}`, "utf8")
    .digest("base64url");
}

export function signGaleriaSessionToken(
  input: { slug: string; galeriaId: string; sessionVersion: number },
  nowMs: number = Date.now(),
): string | null {
  const secret = getGaleriaSessionSecret();
  if (!secret) return null;

  if (
    !esSlugGaleriaValido(input.slug) ||
    !UUID_REGEX.test(input.galeriaId) ||
    !Number.isInteger(input.sessionVersion) ||
    input.sessionVersion < 1
  ) {
    return null;
  }

  const payload: GaleriaSessionPayload = {
    slug: input.slug,
    galeriaId: input.galeriaId,
    sv: input.sessionVersion,
    iat: nowMs,
    exp: nowMs + GALERIA_SESSION_MAX_AGE_SECONDS * 1000,
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = computeSignature(payloadB64, secret);
  return `${payloadB64}.${sig}`;
}

export function verifyGaleriaSessionToken(
  rawToken: unknown,
  expectedSlug: string,
  nowMs: number = Date.now(),
): GaleriaSessionPayload | null {
  if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > 4096) {
    return null;
  }
  if (!esSlugGaleriaValido(expectedSlug)) {
    return null;
  }

  const secret = getGaleriaSessionSecret();
  if (!secret) return null;

  const parts = rawToken.split(".");
  if (parts.length !== 2) return null;

  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64 || !BASE64URL_REGEX.test(payloadB64) || !BASE64URL_REGEX.test(sigB64)) {
    return null;
  }

  const expectedSig = computeSignature(payloadB64, secret);
  const providedBuf = Buffer.from(sigB64, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");

  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

    const { slug, galeriaId, sv, iat, exp } = parsed;
    if (
      typeof slug !== "string" ||
      typeof galeriaId !== "string" ||
      typeof sv !== "number" ||
      typeof iat !== "number" ||
      typeof exp !== "number"
    ) {
      return null;
    }

    if (
      slug !== expectedSlug ||
      !UUID_REGEX.test(galeriaId) ||
      !Number.isInteger(sv) ||
      sv < 1 ||
      !Number.isFinite(iat) ||
      !Number.isFinite(exp) ||
      iat <= 0 ||
      exp <= iat ||
      nowMs >= exp ||
      iat > nowMs + 60_000 ||
      exp - iat > GALERIA_SESSION_MAX_AGE_SECONDS * 1000
    ) {
      return null;
    }

    return { slug, galeriaId, sv, iat, exp };
  } catch {
    return null;
  }
}

/**
 * Construye la ruta relativa canónica de una galería privada.
 * No contiene DNI, nombres ni UUIDs internos.
 */
export function buildGaleriaPath(slug: string): string {
  return `/campamento/galeria/${encodeURIComponent(slug)}`;
}
