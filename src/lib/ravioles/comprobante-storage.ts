/**
 * Utilidades puras de validación y almacenamiento privado de comprobantes
 * para el módulo Ravioles dentro del bucket privado `comprobantes-campa`
 * (prefijo exclusivo `ravioles/`, aislado de `familias/` y `[1-7]/` de Campamentos).
 */

export const COMPROBANTES_RAVIOLES_BUCKET = "comprobantes-campa";
export const COMPROBANTE_RAVIOLES_SIGNED_URL_TTL_SECONDS = 120;
export const MIN_COMPROBANTE_RAVIOLES_BYTES = 12;
export const MAX_COMPROBANTE_RAVIOLES_BYTES = 10 * 1024 * 1024; // 10 MB

export type FormatoComprobanteRavioles =
  | { ext: "jpg"; contentType: "image/jpeg" }
  | { ext: "png"; contentType: "image/png" }
  | { ext: "webp"; contentType: "image/webp" }
  | { ext: "pdf"; contentType: "application/pdf" };

export const AUTHORIZED_RAVIOLES_STORAGE_PATH_REGEX =
  /^ravioles\/[0-9]{13}-[0-9a-f]{24}\.(jpg|png|webp|pdf)$/;

const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/;
const HEX_HEADER_REGEX = /^[0-9a-f]{24,64}$/;

const EXTENSION_TO_FORMAT: Record<string, FormatoComprobanteRavioles> = {
  ".jpg": { ext: "jpg", contentType: "image/jpeg" },
  ".jpeg": { ext: "jpg", contentType: "image/jpeg" },
  ".png": { ext: "png", contentType: "image/png" },
  ".webp": { ext: "webp", contentType: "image/webp" },
  ".pdf": { ext: "pdf", contentType: "application/pdf" },
};

export function validarPathComprobanteRavioles(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!AUTHORIZED_RAVIOLES_STORAGE_PATH_REGEX.test(trimmed)) return null;
  return trimmed;
}

export function resolverFormatoComprobantePorExtension(
  nombreArchivo: unknown,
): FormatoComprobanteRavioles | null {
  if (typeof nombreArchivo !== "string") return null;
  const rawName = nombreArchivo.trim().toLowerCase();
  const dotIdx = rawName.lastIndexOf(".");
  if (dotIdx < 0) return null;
  return EXTENSION_TO_FORMAT[rawName.slice(dotIdx)] ?? null;
}

export function esMimeComprobanteCompatible(
  declaredMimeRaw: unknown,
  expectedContentType: FormatoComprobanteRavioles["contentType"],
): boolean {
  if (declaredMimeRaw === null || declaredMimeRaw === undefined) return true;
  if (typeof declaredMimeRaw !== "string") return false;
  const declared = declaredMimeRaw.trim().toLowerCase();
  if (declared === "" || declared === "application/octet-stream") {
    return true;
  }
  const normalized = declared === "image/jpg" ? "image/jpeg" : declared;
  return normalized === expectedContentType;
}

export function detectarFormatoComprobantePorMagicBytes(
  buffer: Buffer,
): FormatoComprobanteRavioles | null {
  if (buffer.length < MIN_COMPROBANTE_RAVIOLES_BYTES) return null;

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

export interface ArchivoComprobanteRaviolesMetadata {
  nombre: string;
  tipoDeclarado?: string | null;
  tamanoBytes: number;
  sha256: string;
  cabeceraHex: string;
}

export function validarMetadataComprobanteRavioles(
  archivoRaw: unknown,
):
  | {
      ok: true;
      tamanoBytes: number;
      sha256: string;
      formato: FormatoComprobanteRavioles;
    }
  | { ok: false; error: string } {
  if (typeof archivoRaw !== "object" || archivoRaw === null || Array.isArray(archivoRaw)) {
    return { ok: false, error: "El comprobante de transferencia es obligatorio." };
  }

  const rec = archivoRaw as Record<string, unknown>;
  const tamanoBytes = rec.tamanoBytes;
  if (typeof tamanoBytes !== "number" || !Number.isInteger(tamanoBytes) || tamanoBytes <= 0) {
    return { ok: false, error: "El comprobante de transferencia es obligatorio." };
  }
  if (tamanoBytes > MAX_COMPROBANTE_RAVIOLES_BYTES) {
    return { ok: false, error: "El comprobante supera el tamaño máximo permitido de 10 MB." };
  }
  if (tamanoBytes < MIN_COMPROBANTE_RAVIOLES_BYTES) {
    return { ok: false, error: "El archivo adjunto está vacío o dañado." };
  }

  const expectedByExt = resolverFormatoComprobantePorExtension(rec.nombre);
  if (!expectedByExt) {
    return {
      ok: false,
      error: "Formato de archivo no permitido. Adjuntá una imagen (JPG, PNG, WEBP) o un archivo PDF.",
    };
  }

  if (!esMimeComprobanteCompatible(rec.tipoDeclarado, expectedByExt.contentType)) {
    return {
      ok: false,
      error: "El tipo de archivo declarado no coincide con un comprobante válido (JPG, PNG, WEBP o PDF).",
    };
  }

  const rawSha256 = typeof rec.sha256 === "string" ? rec.sha256.trim().toLowerCase() : "";
  if (!HEX_SHA256_REGEX.test(rawSha256)) {
    return {
      ok: false,
      error: "No se pudo verificar la integridad del archivo. Volvé a seleccionarlo.",
    };
  }

  const rawHeaderHex =
    typeof rec.cabeceraHex === "string" ? rec.cabeceraHex.trim().toLowerCase() : "";
  if (!HEX_HEADER_REGEX.test(rawHeaderHex) || rawHeaderHex.length % 2 !== 0) {
    return {
      ok: false,
      error:
        "El contenido real del archivo no corresponde a una imagen (JPG, PNG, WEBP) ni a un PDF válido.",
    };
  }

  const headerBuf = Buffer.from(rawHeaderHex, "hex");
  const detectedByMagic = detectarFormatoComprobantePorMagicBytes(headerBuf);
  if (!detectedByMagic || detectedByMagic.contentType !== expectedByExt.contentType) {
    return {
      ok: false,
      error:
        "El contenido real del archivo no corresponde a una imagen (JPG, PNG, WEBP) ni a un PDF válido.",
    };
  }

  return {
    ok: true,
    tamanoBytes,
    sha256: rawSha256,
    formato: detectedByMagic,
  };
}

export function validarOrigenSignedUploadUrlRavioles(
  signedUrl: unknown,
  expectedSupabaseUrl?: string | null,
  expectedFilePath?: string | null,
): signedUrl is string {
  if (typeof signedUrl !== "string" || signedUrl.length === 0 || signedUrl.length > 4096) {
    return false;
  }
  const configuredBase = expectedSupabaseUrl?.trim();
  if (!configuredBase) return false;
  try {
    const parsed = new URL(signedUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const expectedOrigin = new URL(configuredBase).origin;
    if (parsed.origin !== expectedOrigin) return false;
    if (!parsed.pathname.includes(`/object/upload/sign/${COMPROBANTES_RAVIOLES_BUCKET}/`)) {
      return false;
    }
    if (expectedFilePath) {
      const normalizedPath = validarPathComprobanteRavioles(expectedFilePath);
      if (!normalizedPath) return false;
      return parsed.pathname.endsWith(`/${COMPROBANTES_RAVIOLES_BUCKET}/${normalizedPath}`);
    }
    return true;
  } catch {
    return false;
  }
}

export function validarOrigenSignedDownloadUrlRavioles(
  signedUrl: unknown,
  expectedSupabaseUrl?: string | null,
  expectedFilePath?: string | null,
): signedUrl is string {
  if (typeof signedUrl !== "string" || signedUrl.length === 0 || signedUrl.length > 4096) {
    return false;
  }
  const configuredBase = expectedSupabaseUrl?.trim();
  if (!configuredBase) return false;
  try {
    const parsed = new URL(signedUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const expectedOrigin = new URL(configuredBase).origin;
    if (parsed.origin !== expectedOrigin) return false;
    if (!parsed.pathname.includes(`/object/sign/${COMPROBANTES_RAVIOLES_BUCKET}/`)) {
      return false;
    }
    if (expectedFilePath) {
      const normalizedPath = validarPathComprobanteRavioles(expectedFilePath);
      if (!normalizedPath) return false;
      return parsed.pathname.endsWith(`/${COMPROBANTES_RAVIOLES_BUCKET}/${normalizedPath}`);
    }
    return true;
  } catch {
    return false;
  }
}

export async function leerBlobConLimiteEstrictoRavioles(
  data: unknown,
  maxBytes: number = MAX_COMPROBANTE_RAVIOLES_BYTES,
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
