import { NextRequest, NextResponse } from "next/server";
import { createCampamentoClient } from "@/lib/supabase/campamento";
import {
  COMPROBANTES_CAMPA_BUCKET,
  extraerPathComprobanteCampamento,
} from "@/lib/campamento/comprobante-storage";
import {
  GALERIA_SESSION_COOKIE_NAME,
  esSlugGaleriaValido,
  verifyGaleriaSessionToken,
} from "@/lib/campamento/galerias-crypto";

export const dynamic = "force-dynamic";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type DetectedSafeFormat = {
  contentType: "image/jpeg" | "image/png" | "image/webp" | "application/pdf";
  ext: "jpg" | "png" | "webp" | "pdf";
};

/**
 * Inspecciona los magic bytes reales del binario descargado para verificar el tipo
 * de contenido sin confiar únicamente en la extensión del nombre de archivo.
 */
function detectSafeFormatFromMagicBytes(bytes: Uint8Array): DetectedSafeFormat | null {
  if (bytes.length < 5) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { contentType: "image/jpeg", ext: "jpg" };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { contentType: "image/png", ext: "png" };
  }

  // WEBP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { contentType: "image/webp", ext: "webp" };
  }

  // PDF: %PDF-
  if (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return { contentType: "application/pdf", ext: "pdf" };
  }

  return null;
}

/**
 * Endpoint autenticado de solo lectura para entregar archivos de una galería privada.
 *
 * Seguridad:
 * - Valida la cookie HttpOnly firmada y vinculada exclusivamente al `slug` solicitado.
 * - Verifica en PostgreSQL que la galería siga `ACTIVA` y que `session_version` coincida
 *   (la revocación bloquea inmediatamente el acceso a archivos).
 * - Verifica estrictamente que `itemId` pertenezca a esa `galeria_id` (impide IDOR o
 *   acceso a documentos ajenos a la galería).
 * - Nunca confía en rutas enviadas por el cliente ni hace público el bucket de Storage.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string; itemId: string }> },
) {
  const { slug: slugRaw, itemId: itemIdRaw } = await context.params;
  const slug = typeof slugRaw === "string" ? slugRaw.trim() : "";
  const itemId = typeof itemIdRaw === "string" ? itemIdRaw.trim() : "";

  if (!esSlugGaleriaValido(slug) || !UUID_REGEX.test(itemId)) {
    return NextResponse.json({ error: "No autorizado." }, { status: 401 });
  }

  const rawCookie = request.cookies.get(GALERIA_SESSION_COOKIE_NAME)?.value;
  const session = verifyGaleriaSessionToken(rawCookie, slug);
  if (!session) {
    return NextResponse.json({ error: "No autorizado." }, { status: 401 });
  }

  const supabase = createCampamentoClient();

  const { data: galeria, error: galErr } = await supabase
    .from("galerias_comprobantes")
    .select("id, slug, estado, session_version")
    .eq("id", session.galeriaId)
    .eq("slug", slug)
    .maybeSingle();

  if (
    galErr ||
    !galeria ||
    galeria.estado !== "ACTIVA" ||
    Number(galeria.session_version) !== session.sv
  ) {
    return NextResponse.json({ error: "Acceso denegado o revocado." }, { status: 403 });
  }

  // Verificar que el archivo solicitado pertenece estrictamente a esta galería
  const { data: item, error: itemErr } = await supabase
    .from("galeria_comprobantes_items")
    .select("id, storage_path")
    .eq("id", itemId)
    .eq("galeria_id", galeria.id)
    .maybeSingle();

  if (itemErr || !item?.storage_path) {
    return NextResponse.json({ error: "Comprobante no encontrado en esta galería." }, { status: 404 });
  }

  const safePath = extraerPathComprobanteCampamento(
    item.storage_path,
    process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL,
  );
  if (!safePath) {
    return NextResponse.json({ error: "Referencia de archivo inválida." }, { status: 400 });
  }

  const { data: fileBlob, error: downloadErr } = await supabase.storage
    .from(COMPROBANTES_CAMPA_BUCKET)
    .download(safePath);

  if (downloadErr || !fileBlob) {
    const errText = `${downloadErr?.message || ""}`.toLowerCase();
    const isNotFound = errText.includes("not found") || errText.includes("no such");
    return NextResponse.json(
      { error: isNotFound ? "El archivo del comprobante no existe en almacenamiento." : "No se pudo recuperar el comprobante." },
      { status: isNotFound ? 404 : 502 },
    );
  }

  const arrayBuffer = await fileBlob.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  const detected = detectSafeFormatFromMagicBytes(bytes);

  const isDownloadRequested = request.nextUrl.searchParams.get("download") === "1";
  // Si el binario no coincide con ningún magic byte permitido (JPEG/PNG/WEBP/PDF),
  // jamás se entrega inline: se fuerza descarga como application/octet-stream.
  const forceAttachment = isDownloadRequested || !detected;
  const contentType = detected ? detected.contentType : "application/octet-stream";
  const filename = `comprobante.${detected ? detected.ext : "bin"}`;
  const cspHeader =
    !forceAttachment && detected?.contentType === "application/pdf"
      ? "default-src 'none'; script-src 'none'; object-src 'none'; frame-ancestors 'self'"
      : "default-src 'none'; sandbox";

  return new NextResponse(arrayBuffer, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": `${forceAttachment ? "attachment" : "inline"}; filename="${filename}"`,
      "Content-Security-Policy": cspHeader,
      "Cache-Control": "private, no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}
