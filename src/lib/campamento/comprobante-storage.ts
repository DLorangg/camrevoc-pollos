/**
 * Utilidades puras de validación y extracción segura de paths de comprobantes
 * en el bucket privado `comprobantes-campa` (proyecto Supabase `camrevoc-campa`).
 *
 * No importa clientes ni credenciales de Supabase: solo normaliza y valida
 * referencias almacenadas en `public.pagos.comprobante_url` (tanto URLs públicas
 * históricas como paths relativos) antes de emitir una URL firmada de lectura.
 */

export const COMPROBANTES_CAMPA_BUCKET = "comprobantes-campa";
export const COMPROBANTE_SIGNED_URL_TTL_SECONDS = 120;

const MAX_COMPROBANTE_PATH_LENGTH = 512;
const ALLOWED_URL_PATH_PREFIXES = [
  `/storage/v1/object/public/${COMPROBANTES_CAMPA_BUCKET}/`,
  `/storage/v1/object/authenticated/${COMPROBANTES_CAMPA_BUCKET}/`,
  `/storage/v1/object/${COMPROBANTES_CAMPA_BUCKET}/`,
] as const;

const VALID_ROOT_SEGMENT_REGEX = /^(?:familias|[1-7])$/;
const VALID_FONDO_ETAPA_ROOT_SEGMENT_REGEX = /^(?:fondos-etapa|familias|[1-7])$/;
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const ENCODED_FORBIDDEN_REGEX = /%(?:00|2f|5c)/i;
const RAW_TRAVERSAL_REGEX = /(?:^|[/\\])(?:\.\.|%2e%2e|\.%2e|%2e\.)(?:$|[/\\])/i;

function normalizarOrigenEsperado(expectedSupabaseUrl: unknown): string | null {
  if (typeof expectedSupabaseUrl !== "string") return null;
  const trimmed = expectedSupabaseUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function validarYNormalizarSegmentos(
  rawRelativePath: string,
  decodeUri: boolean,
  allowedRootRegex: RegExp = VALID_ROOT_SEGMENT_REGEX,
): string | null {
  if (!rawRelativePath || rawRelativePath.length > MAX_COMPROBANTE_PATH_LENGTH) {
    return null;
  }

  if (
    rawRelativePath.startsWith("/") ||
    rawRelativePath.endsWith("/") ||
    rawRelativePath.includes("\\") ||
    rawRelativePath.includes("?") ||
    rawRelativePath.includes("#") ||
    CONTROL_CHAR_REGEX.test(rawRelativePath)
  ) {
    return null;
  }

  if (decodeUri && ENCODED_FORBIDDEN_REGEX.test(rawRelativePath)) {
    return null;
  }

  const rawSegments = rawRelativePath.split("/");
  if (rawSegments.length < 2 || rawSegments.length > 5) {
    return null;
  }

  const normalizedSegments: string[] = [];

  for (const rawSeg of rawSegments) {
    if (!rawSeg) return null;

    let decoded = rawSeg;
    if (decodeUri) {
      try {
        decoded = decodeURIComponent(rawSeg);
      } catch {
        return null;
      }
    }

    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      CONTROL_CHAR_REGEX.test(decoded)
    ) {
      return null;
    }

    normalizedSegments.push(decoded);
  }

  const rootSegment = normalizedSegments[0];
  if (!allowedRootRegex.test(rootSegment)) {
    return null;
  }

  const fileName = normalizedSegments[normalizedSegments.length - 1];
  if (!fileName || fileName.startsWith(".") || !fileName.trim()) {
    return null;
  }

  const normalizedPath = normalizedSegments.join("/");
  if (normalizedPath.length > MAX_COMPROBANTE_PATH_LENGTH) {
    return null;
  }

  return normalizedPath;
}

/**
 * Extrae y valida el path interno dentro del bucket `comprobantes-campa` a partir
 * del valor almacenado en `public.pagos.comprobante_url`.
 *
 * Soporta:
 * - URLs públicas/autenticadas históricas del mismo proyecto Supabase:
 *   `https://<proyecto>.supabase.co/storage/v1/object/public/comprobantes-campa/...`
 *   `https://<proyecto>.supabase.co/storage/v1/object/authenticated/comprobantes-campa/...`
 * - Paths relativos ya limpios dentro del bucket:
 *   `familias/<ts>-<hmac>.<ext>` o `<etapa>/<inscriptoId>/<archivo>`
 *
 * Rechaza:
 * - URLs de otros dominios, protocolos inválidos o buckets distintos.
 * - Query strings, fragmentos, traversal (`..`), caracteres de control, null bytes
 *   o prefijos fuera de `familias/` o `[1-7]/`.
 */
function extraerPathConRootRegex(
  rawRef: unknown,
  expectedSupabaseUrl: string | null | undefined,
  allowedRootRegex: RegExp,
): string | null {
  if (typeof rawRef !== "string") return null;
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.length > MAX_COMPROBANTE_PATH_LENGTH * 2) {
    return null;
  }
  if (CONTROL_CHAR_REGEX.test(trimmed) || RAW_TRAVERSAL_REGEX.test(trimmed)) {
    return null;
  }

  // Caso 1: URL completa (formato histórico almacenado en pagos.comprobante_url)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    const expectedOrigin = normalizarOrigenEsperado(expectedSupabaseUrl);
    if (!expectedOrigin) {
      return null;
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }

    if (parsed.origin !== expectedOrigin) {
      return null;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return null;
    }

    const matchedPrefix = ALLOWED_URL_PATH_PREFIXES.find((prefix) =>
      parsed.pathname.startsWith(prefix),
    );
    if (!matchedPrefix) {
      return null;
    }

    const encodedRelativePath = parsed.pathname.slice(matchedPrefix.length);
    return validarYNormalizarSegmentos(encodedRelativePath, true, allowedRootRegex);
  }

  // Caso 2: Path relativo almacenado sin origen
  if (trimmed.includes(":")) {
    return null;
  }

  return validarYNormalizarSegmentos(trimmed, false, allowedRootRegex);
}

export function extraerPathComprobanteCampamento(
  rawRef: unknown,
  expectedSupabaseUrl?: string | null,
): string | null {
  return extraerPathConRootRegex(rawRef, expectedSupabaseUrl, VALID_ROOT_SEGMENT_REGEX);
}

/**
 * Validador exclusivo para Admin General / Tesorería al consultar comprobantes de
 * movimientos del Fondo de Donaciones / Becas por Etapa.
 *
 * Habilita el prefijo aislado `fondos-etapa/` (donaciones manuales privadas) además
 * de `familias/` y `[1-7]/` (para resolver comprobantes heredados de `pago_origen_id`),
 * manteniendo `extraerPathComprobanteCampamento` estrictamente cerrado para coordinación
 * y galerías privadas.
 */
export function extraerPathComprobanteFondoEtapa(
  rawRef: unknown,
  expectedSupabaseUrl?: string | null,
): string | null {
  return extraerPathConRootRegex(rawRef, expectedSupabaseUrl, VALID_FONDO_ETAPA_ROOT_SEGMENT_REGEX);
}

/**
 * Extrae todas las referencias de comprobantes válidas de un registro de pago.
 * Soporta tanto `comprobante_url` (string simple o JSON array serializado) como
 * un eventual arreglo `comprobantes_urls`, devolviendo paths internos únicos y
 * validados dentro del bucket `comprobantes-campa`.
 */
export function extraerPathsComprobantesDePago(
  pago: { comprobante_url?: unknown; comprobantes_urls?: unknown },
  expectedSupabaseUrl?: string | null,
): string[] {
  const rawCandidates: unknown[] = [];

  if (Array.isArray(pago.comprobantes_urls)) {
    rawCandidates.push(...pago.comprobantes_urls);
  }

  if (Array.isArray(pago.comprobante_url)) {
    rawCandidates.push(...pago.comprobante_url);
  } else if (typeof pago.comprobante_url === "string") {
    const trimmed = pago.comprobante_url.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          rawCandidates.push(...parsed);
        } else {
          rawCandidates.push(trimmed);
        }
      } catch {
        rawCandidates.push(trimmed);
      }
    } else if (trimmed.length > 0) {
      rawCandidates.push(trimmed);
    }
  }

  const seen = new Set<string>();
  const paths: string[] = [];

  for (const candidate of rawCandidates) {
    const normalized = extraerPathComprobanteCampamento(candidate, expectedSupabaseUrl);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      paths.push(normalized);
    }
  }

  return paths;
}
