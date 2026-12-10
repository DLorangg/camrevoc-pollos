"use server";

import { createHmac } from "node:crypto";
import { cookies, headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { createCampamentoClient } from "@/lib/supabase/campamento";
import { verificarAdminGeneralSession } from "./admin-general-auth";
import { extraerPathsComprobantesDePago } from "@/lib/campamento/comprobante-storage";
import { resolveTrustedClientIpFromHeaders } from "@/lib/campamento/trusted-ip";
import {
  GALERIA_SESSION_COOKIE_NAME,
  GALERIA_SESSION_MAX_AGE_SECONDS,
  buildGaleriaPath,
  esSlugGaleriaValido,
  generarPasswordGaleria,
  generarSlugGaleria,
  hashPasswordGaleria,
  normalizarPasswordInput,
  signGaleriaSessionToken,
  verifyGaleriaSessionToken,
  verifyPasswordGaleria,
} from "@/lib/campamento/galerias-crypto";
import type {
  GaleriaAdminResumen,
  GaleriaParticipanteResumen,
  GaleriaPublicaAutorizadaDTO,
  GaleriaPublicaComprobanteItem,
  GaleriaPublicaGrupoParticipante,
  InscriptoCampamento,
  PagoCampamento,
} from "@/types/campamento";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RATE_LIMIT_HASH_DOMAIN = "campa_rate_limit_subject.v1";
const GENERIC_AUTH_ERROR = "Enlace o contraseña inválidos.";

function getSessionSecret(): string | null {
  const s = process.env.CAMPAMENTO_SESSION_SECRET?.trim();
  return s && s.length >= 32 ? s : null;
}

function hashRateLimitSubject(scope: string, subject: string): string | null {
  const secret = getSessionSecret();
  if (!secret) return null;
  return createHmac("sha256", secret)
    .update(`${RATE_LIMIT_HASH_DOMAIN}:${scope}:${subject}`, "utf8")
    .digest("hex");
}

async function verificarRateLimitGaleria(
  supabase: ReturnType<typeof createCampamentoClient>,
  scope: "galeria_auth_ip" | "galeria_auth_slug",
  subject: string,
  maxAttempts: number,
  windowSeconds: number,
  blockSeconds: number,
): Promise<{ allowed: boolean; error?: string }> {
  const subjectHash = hashRateLimitSubject(scope, subject);
  if (!subjectHash) {
    return {
      allowed: false,
      error: "Servicio de validación temporalmente no disponible.",
    };
  }

  const { data, error } = await supabase.rpc("campa_check_and_increment_rate_limit", {
    p_scope: scope,
    p_subject_hash: subjectHash,
    p_max_attempts: maxAttempts,
    p_window_seconds: windowSeconds,
    p_block_seconds: blockSeconds,
  });

  if (error) {
    console.error(`[galerias-privadas] Error en rate limit (${scope}).`);
    return {
      allowed: false,
      error: "No se pudo validar el acceso en este momento. Intentá nuevamente en unos minutos.",
    };
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row || row.allowed !== true) {
    return {
      allowed: false,
      error: "Demasiados intentos. Por favor esperá unos minutos antes de volver a intentar.",
    };
  }

  return { allowed: true };
}

function obtenerNombreArchivoSeguro(storagePath: string, index: number): string {
  const parts = storagePath.split("/");
  const last = parts[parts.length - 1] || "";
  const extMatch = last.match(/\.(jpg|jpeg|png|webp|pdf)$/i);
  const ext = extMatch ? extMatch[1].toLowerCase() : "archivo";
  return `comprobante-${index + 1}.${ext}`;
}

// ─── Acciones de Admin General (Crear, Listar, Revocar) ──────────────────────

export interface CrearGaleriaInput {
  inscriptoIds: string[];
  titulo?: string;
}

export interface CrearGaleriaResult {
  ok: boolean;
  error?: string;
  galeria?: {
    id: string;
    slug: string;
    path: string;
    titulo: string;
    password: string;
    totalParticipantes: number;
    totalComprobantes: number;
  };
}

/**
 * Crea una nueva galería privada independiente de comprobantes desde Admin General.
 *
 * - Genera slug aleatorio sin PII y contraseña independiente (mostrada una sola vez).
 * - Almacena únicamente hash `scrypt` de la contraseña y paths relativos validados.
 * - Soporta múltiples comprobantes por persona (incluyendo distintos pagos) sin duplicarlos.
 * - No falla si una persona seleccionada no tiene comprobantes.
 */
export async function crearGaleriaComprobantesAction(
  input: CrearGaleriaInput,
): Promise<CrearGaleriaResult> {
  const isAdmin = await verificarAdminGeneralSession();
  if (!isAdmin) {
    return { ok: false, error: "No autorizado. Iniciá sesión en el panel general." };
  }

  if (!Array.isArray(input?.inscriptoIds) || input.inscriptoIds.length === 0) {
    return { ok: false, error: "Seleccioná al menos un participante para generar la galería." };
  }

  const idsUnicos: string[] = [];
  const seenIds = new Set<string>();
  for (const rawId of input.inscriptoIds) {
    if (typeof rawId !== "string") continue;
    const trimmed = rawId.trim();
    if (!UUID_REGEX.test(trimmed)) continue;
    if (!seenIds.has(trimmed)) {
      seenIds.add(trimmed);
      idsUnicos.push(trimmed);
    }
  }

  if (idsUnicos.length === 0) {
    return { ok: false, error: "Los participantes seleccionados no son válidos." };
  }

  if (idsUnicos.length > 500) {
    return { ok: false, error: "Se admite un máximo de 500 participantes por galería." };
  }

  const fechaHoy = new Intl.DateTimeFormat("es-AR", {
    dateStyle: "short",
    timeZone: "America/Argentina/Buenos_Aires",
  }).format(new Date());

  const tituloLimpio =
    typeof input.titulo === "string" && input.titulo.trim().length > 0
      ? input.titulo.trim().slice(0, 160)
      : `Rendición de comprobantes — ${fechaHoy}`;

  try {
    const supabase = createCampamentoClient();

    // 1. Obtener participantes seleccionados y todos sus pagos
    const [inscriptosRes, pagosRes] = await Promise.all([
      supabase
        .from("inscriptos")
        .select("id, apellido, nombre, etapa, destino, estado_inscripcion")
        .in("id", idsUnicos),
      supabase
        .from("pagos")
        .select("id, inscripto_id, monto, comprobante_url, estado, es_efectivo, created_at")
        .in("inscripto_id", idsUnicos)
        .order("created_at", { ascending: true }),
    ]);

    if (inscriptosRes.error) {
      console.error("[crearGaleriaComprobantesAction] Error consultando inscriptos.");
      return { ok: false, error: "Error al consultar los participantes seleccionados." };
    }
    if (pagosRes.error) {
      console.error("[crearGaleriaComprobantesAction] Error consultando pagos.");
      return { ok: false, error: "Error al consultar los comprobantes de los participantes." };
    }

    const inscriptosRaw = (inscriptosRes.data || []) as Pick<
      InscriptoCampamento,
      "id" | "apellido" | "nombre" | "etapa" | "destino" | "estado_inscripcion"
    >[];

    // Rechazar explícitamente si algún ID no existe o corresponde a una persona dada de baja
    if (inscriptosRaw.length !== idsUnicos.length) {
      return {
        ok: false,
        error: "Uno o más participantes seleccionados no existen en el padrón.",
      };
    }

    if (inscriptosRaw.some((ins) => ins.estado_inscripcion === "BAJA")) {
      return {
        ok: false,
        error: "No se pueden incluir participantes dados de baja en una galería nueva.",
      };
    }

    const inscriptos = inscriptosRaw.sort((a, b) => {
      const compApe = a.apellido.localeCompare(b.apellido, "es", { sensitivity: "base" });
      if (compApe !== 0) return compApe;
      return a.nombre.localeCompare(b.nombre, "es", { sensitivity: "base" });
    });

    const pagosPorInscripto = new Map<string, PagoCampamento[]>();
    for (const pago of (pagosRes.data || []) as PagoCampamento[]) {
      // Regla funcional para la Casa:
      // - APROBADO (o legado sin estado): incluir.
      // - PENDIENTE: incluir claramente identificado como pendiente.
      // - RECHAZADO: excluir de la galería (conservando el archivo intacto para uso interno).
      if (pago.estado === "RECHAZADO" || pago.estado === "REVERTIDO") {
        continue;
      }
      const arr = pagosPorInscripto.get(pago.inscripto_id) || [];
      arr.push(pago);
      pagosPorInscripto.set(pago.inscripto_id, arr);
    }

    // 2. Recolectar TODOS los comprobantes válidos (APROBADO y PENDIENTE) por participante sin duplicar
    const expectedSupabaseUrl = process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL;
    const itemsParaRpc: Array<{
      inscripto_id: string;
      pago_id: string;
      storage_path: string;
      orden: number;
    }> = [];

    for (const ins of inscriptos) {
      const pagos = pagosPorInscripto.get(ins.id) || [];
      const pathsVistosPorPersona = new Set<string>();
      let ordenDoc = 0;

      for (const pago of pagos) {
        const paths = extraerPathsComprobantesDePago(pago, expectedSupabaseUrl);
        for (const storagePath of paths) {
          if (pathsVistosPorPersona.has(storagePath)) {
            continue;
          }
          pathsVistosPorPersona.add(storagePath);
          itemsParaRpc.push({
            inscripto_id: ins.id,
            pago_id: pago.id,
            storage_path: storagePath,
            orden: ordenDoc++,
          });
        }
      }
    }

    // 3. Generar slug y contraseña independiente + hash scrypt y persistir atómicamente en PostgreSQL
    const slug = generarSlugGaleria();
    const password = generarPasswordGaleria();
    const passwordHash = hashPasswordGaleria(password);

    const { data: rpcData, error: rpcError } = await supabase.rpc(
      "campa_crear_galeria_comprobantes",
      {
        p_slug: slug,
        p_titulo: tituloLimpio,
        p_password_hash: passwordHash,
        p_creada_por: "Admin General",
        p_inscripto_ids: inscriptos.map((i) => i.id),
        p_items: itemsParaRpc,
      },
    );

    const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
    if (rpcError || !row?.galeria_id) {
      console.error("[crearGaleriaComprobantesAction] Error en RPC atómica de creación de galería.");
      return {
        ok: false,
        error:
          "No se pudo crear la galería. Verificá que la migración SQL de galerías privadas esté aplicada.",
      };
    }

    revalidatePath("/campamento/admin-general");

    return {
      ok: true,
      galeria: {
        id: row.galeria_id,
        slug,
        path: buildGaleriaPath(slug),
        titulo: tituloLimpio,
        password, // Se devuelve UNA ÚNICA VEZ al generarla
        totalParticipantes: Number(row.total_participantes) || inscriptos.length,
        totalComprobantes: Number(row.total_comprobantes) || 0,
      },
    };
  } catch (err) {
    console.error(
      "[crearGaleriaComprobantesAction] Error inesperado:",
      err instanceof Error ? err.message : "unknown",
    );
    return { ok: false, error: "Ocurrió un error inesperado al generar la galería privada." };
  }
}

/**
 * Lista todas las galerías privadas creadas para la sección administrativa de consulta y revocación.
 * Nunca devuelve hashes ni contraseñas.
 */
export async function listarGaleriasComprobantesAction(): Promise<{
  ok: boolean;
  error?: string;
  galerias: GaleriaAdminResumen[];
}> {
  const isAdmin = await verificarAdminGeneralSession();
  if (!isAdmin) {
    return { ok: false, error: "No autorizado.", galerias: [] };
  }

  try {
    const supabase = createCampamentoClient();

    const { data: galeriasRaw, error: galErr } = await supabase
      .from("galerias_comprobantes")
      .select("id, slug, titulo, estado, created_at, creada_por, revocada_at, revocada_por")
      .order("created_at", { ascending: false });

    if (galErr) {
      // Si la migración aún no se ejecutó, no romper Admin General
      return { ok: true, galerias: [] };
    }

    const galerias = galeriasRaw || [];
    if (galerias.length === 0) {
      return { ok: true, galerias: [] };
    }

    const galeriaIds = galerias.map((g) => g.id);

    const [insLinksRes, itemsRes] = await Promise.all([
      supabase
        .from("galeria_inscriptos")
        .select("galeria_id, inscripto_id, orden")
        .in("galeria_id", galeriaIds)
        .order("orden", { ascending: true }),
      supabase
        .from("galeria_comprobantes_items")
        .select("galeria_id, inscripto_id")
        .in("galeria_id", galeriaIds),
    ]);

    const insLinks = insLinksRes.data || [];
    const items = itemsRes.data || [];

    const uniqueInscriptoIds = Array.from(new Set(insLinks.map((l) => l.inscripto_id)));
    const inscriptosMap = new Map<
      string,
      Pick<InscriptoCampamento, "id" | "apellido" | "nombre" | "etapa" | "destino">
    >();

    if (uniqueInscriptoIds.length > 0) {
      const { data: insRows } = await supabase
        .from("inscriptos")
        .select("id, apellido, nombre, etapa, destino")
        .in("id", uniqueInscriptoIds);

      for (const row of insRows || []) {
        inscriptosMap.set(row.id, row as Pick<
          InscriptoCampamento,
          "id" | "apellido" | "nombre" | "etapa" | "destino"
        >);
      }
    }

    const itemCountByGaleriaInscripto = new Map<string, number>();
    const totalItemsByGaleria = new Map<string, number>();
    for (const item of items) {
      const key = `${item.galeria_id}:${item.inscripto_id}`;
      itemCountByGaleriaInscripto.set(key, (itemCountByGaleriaInscripto.get(key) || 0) + 1);
      totalItemsByGaleria.set(item.galeria_id, (totalItemsByGaleria.get(item.galeria_id) || 0) + 1);
    }

    const linksByGaleria = new Map<string, Array<{ inscripto_id: string; orden: number }>>();
    for (const link of insLinks) {
      const arr = linksByGaleria.get(link.galeria_id) || [];
      arr.push(link);
      linksByGaleria.set(link.galeria_id, arr);
    }

    const resumenes: GaleriaAdminResumen[] = galerias.map((g) => {
      const links = linksByGaleria.get(g.id) || [];
      const participantes: GaleriaParticipanteResumen[] = links.map((l) => {
        const ins = inscriptosMap.get(l.inscripto_id);
        return {
          inscriptoId: l.inscripto_id,
          apellido: ins?.apellido || "Sin dato",
          nombre: ins?.nombre || "",
          etapa: ins?.etapa || "-",
          destino: ins?.destino || "-",
          cantidadComprobantes: itemCountByGaleriaInscripto.get(`${g.id}:${l.inscripto_id}`) || 0,
        };
      });

      return {
        id: g.id,
        slug: g.slug,
        titulo: g.titulo,
        estado: g.estado as GaleriaAdminResumen["estado"],
        created_at: g.created_at,
        creada_por: g.creada_por,
        revocada_at: g.revocada_at,
        revocada_por: g.revocada_por,
        totalParticipantes: participantes.length,
        totalComprobantes: totalItemsByGaleria.get(g.id) || 0,
        participantes,
      };
    });

    return { ok: true, galerias: resumenes };
  } catch (err) {
    console.error(
      "[listarGaleriasComprobantesAction] Error:",
      err instanceof Error ? err.message : "unknown",
    );
    return { ok: false, error: "Error al listar las galerías privadas.", galerias: [] };
  }
}

/**
 * Revoca manualmente una galería privada.
 * Incrementa `session_version` para invalidar de inmediato todas las sesiones activas
 * sin eliminar ningún comprobante ni pago original.
 */
export async function revocarGaleriaComprobantesAction(
  galeriaIdRaw: string,
): Promise<{ ok: boolean; error?: string }> {
  const isAdmin = await verificarAdminGeneralSession();
  if (!isAdmin) {
    return { ok: false, error: "No autorizado." };
  }

  const galeriaId = typeof galeriaIdRaw === "string" ? galeriaIdRaw.trim() : "";
  if (!UUID_REGEX.test(galeriaId)) {
    return { ok: false, error: "Identificador de galería inválido." };
  }

  const supabase = createCampamentoClient();

  const { data: actual, error: fetchErr } = await supabase
    .from("galerias_comprobantes")
    .select("id, slug, estado, session_version")
    .eq("id", galeriaId)
    .maybeSingle();

  if (fetchErr || !actual) {
    return { ok: false, error: "No se encontró la galería solicitada." };
  }

  if (actual.estado === "REVOCADA") {
    return { ok: false, error: "Esta galería ya se encuentra revocada." };
  }

  const { error: updateErr } = await supabase
    .from("galerias_comprobantes")
    .update({
      estado: "REVOCADA",
      revocada_at: new Date().toISOString(),
      revocada_por: "Admin General",
      session_version: (Number(actual.session_version) || 1) + 1,
    })
    .eq("id", galeriaId)
    .eq("estado", "ACTIVA");

  if (updateErr) {
    console.error("[revocarGaleriaComprobantesAction] Error revocando galería.");
    return { ok: false, error: "No se pudo revocar la galería. Intentá nuevamente." };
  }

  revalidatePath("/campamento/admin-general");
  revalidatePath(buildGaleriaPath(actual.slug));

  return { ok: true };
}

// ─── Acciones Públicas de Galería (Login, Logout y Lectura Autorizada) ───────

/**
 * Valida la contraseña de una galería privada con rate limiting y comparación en tiempo constante.
 * No revela si una galería existe o fue revocada ante contraseña incorrecta.
 */
export async function autenticarGaleriaPrivadaAction(
  slugRaw: string,
  passwordRaw: string,
): Promise<{ ok: boolean; error?: string }> {
  const slug = typeof slugRaw === "string" ? slugRaw.trim() : "";
  const password = normalizarPasswordInput(passwordRaw);

  if (!esSlugGaleriaValido(slug) || !password || password.length > 256) {
    return { ok: false, error: GENERIC_AUTH_ERROR };
  }

  const supabase = createCampamentoClient();
  let ipResolution;
  try {
    const headerStore = await headers();
    ipResolution = resolveTrustedClientIpFromHeaders(headerStore);
  } catch {
    ipResolution = { ip: null, reason: "HEADERS_UNAVAILABLE" as const };
  }

  const requireTrustedIp = process.env.CAMPAMENTO_REQUIRE_TRUSTED_IP === "true";

  // Rate limiting por IP confiable (Vercel Edge) y por slug (degradado más estricto sin IP confiable)
  if (ipResolution.ip) {
    const ipCheck = await verificarRateLimitGaleria(
      supabase,
      "galeria_auth_ip",
      `ip:${ipResolution.ip}`,
      15,
      900, // 15 min
      1800, // bloqueo 30 min
    );
    if (!ipCheck.allowed) {
      return { ok: false, error: ipCheck.error };
    }
  } else {
    console.warn(
      `[galerias-privadas][ip-control] ip_confiable=false reason=${ipResolution.reason} modo=${
        requireTrustedIp ? "FAIL_CLOSED" : "DEGRADED_STRICT_PER_SLUG"
      }`,
    );
    if (requireTrustedIp) {
      return {
        ok: false,
        error: "No se pudo verificar el origen de la solicitud. Intentá nuevamente.",
      };
    }
  }

  const slugCheck = await verificarRateLimitGaleria(
    supabase,
    "galeria_auth_slug",
    `slug:${slug}`,
    ipResolution.ip ? 10 : 5,
    900,
    1800,
  );
  if (!slugCheck.allowed) {
    return { ok: false, error: slugCheck.error };
  }

  const { data: galeria, error: galErr } = await supabase
    .from("galerias_comprobantes")
    .select("id, slug, password_hash, session_version, estado")
    .eq("slug", slug)
    .maybeSingle();

  if (galErr || !galeria || galeria.estado !== "ACTIVA") {
    // Ejecutar scrypt dummy para no filtrar existencia por temporización
    verifyPasswordGaleria(password, null);
    return { ok: false, error: GENERIC_AUTH_ERROR };
  }

  const passwordValida = verifyPasswordGaleria(password, galeria.password_hash);
  if (!passwordValida) {
    return { ok: false, error: GENERIC_AUTH_ERROR };
  }

  const signedToken = signGaleriaSessionToken({
    slug: galeria.slug,
    galeriaId: galeria.id,
    sessionVersion: Number(galeria.session_version) || 1,
  });

  if (!signedToken) {
    return { ok: false, error: "Error de configuración de seguridad en el servidor." };
  }

  const jar = await cookies();
  jar.set(GALERIA_SESSION_COOKIE_NAME, signedToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: buildGaleriaPath(galeria.slug),
    maxAge: GALERIA_SESSION_MAX_AGE_SECONDS,
  });

  return { ok: true };
}

export async function cerrarSesionGaleriaPrivadaAction(slugRaw: string): Promise<void> {
  const slug = typeof slugRaw === "string" ? slugRaw.trim() : "";
  if (!esSlugGaleriaValido(slug)) return;
  const jar = await cookies();
  jar.set(GALERIA_SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: buildGaleriaPath(slug),
    maxAge: 0,
  });
}

/**
 * Verifica la sesión activa de la galería y devuelve los participantes agrupados
 * con sus comprobantes (identificados únicamente por `itemId` opaco).
 *
 * Si la galería fue revocada o la sesión venció/fue invalidada, devuelve `authorized: false`.
 */
export async function obtenerGaleriaPrivadaAutorizada(slugRaw: string): Promise<
  | { authorized: true; galeria: GaleriaPublicaAutorizadaDTO }
  | { authorized: false }
> {
  const slug = typeof slugRaw === "string" ? slugRaw.trim() : "";
  if (!esSlugGaleriaValido(slug)) {
    return { authorized: false };
  }

  const jar = await cookies();
  const rawToken = jar.get(GALERIA_SESSION_COOKIE_NAME)?.value;
  const session = verifyGaleriaSessionToken(rawToken, slug);
  if (!session) {
    return { authorized: false };
  }

  const supabase = createCampamentoClient();

  const { data: galeria, error: galErr } = await supabase
    .from("galerias_comprobantes")
    .select("id, slug, titulo, created_at, estado, session_version")
    .eq("id", session.galeriaId)
    .eq("slug", slug)
    .maybeSingle();

  if (
    galErr ||
    !galeria ||
    galeria.estado !== "ACTIVA" ||
    Number(galeria.session_version) !== session.sv
  ) {
    return { authorized: false };
  }

  const [linksRes, itemsRes] = await Promise.all([
    supabase
      .from("galeria_inscriptos")
      .select("inscripto_id, orden")
      .eq("galeria_id", galeria.id)
      .order("orden", { ascending: true }),
    supabase
      .from("galeria_comprobantes_items")
      .select("id, inscripto_id, storage_path, monto, fecha_pago, estado_pago, es_efectivo, orden")
      .eq("galeria_id", galeria.id)
      .order("orden", { ascending: true }),
  ]);

  if (linksRes.error || itemsRes.error) {
    return { authorized: false };
  }

  const links = linksRes.data || [];
  const items = itemsRes.data || [];
  const inscriptoIds = links.map((l) => l.inscripto_id);

  const inscriptosMap = new Map<
    string,
    Pick<InscriptoCampamento, "id" | "apellido" | "nombre" | "etapa" | "destino">
  >();

  if (inscriptoIds.length > 0) {
    const { data: insRows } = await supabase
      .from("inscriptos")
      .select("id, apellido, nombre, etapa, destino")
      .in("id", inscriptoIds);

    for (const row of insRows || []) {
      inscriptosMap.set(row.id, row as Pick<
        InscriptoCampamento,
        "id" | "apellido" | "nombre" | "etapa" | "destino"
      >);
    }
  }

  const itemsPorInscripto = new Map<string, GaleriaPublicaComprobanteItem[]>();
  for (const item of items) {
    const arr = itemsPorInscripto.get(item.inscripto_id) || [];
    const storagePath = String(item.storage_path || "");
    const esPdf = storagePath.toLowerCase().endsWith(".pdf");
    arr.push({
      itemId: item.id,
      monto: Number(item.monto) || 0,
      fechaPago: item.fecha_pago || null,
      estadoPago: String(item.estado_pago || "APROBADO"),
      esEfectivo: Boolean(item.es_efectivo),
      esPdf,
      nombreArchivo: obtenerNombreArchivoSeguro(storagePath, arr.length),
    });
    itemsPorInscripto.set(item.inscripto_id, arr);
  }

  const grupos: GaleriaPublicaGrupoParticipante[] = links.map((l, idx) => {
    const ins = inscriptosMap.get(l.inscripto_id);
    return {
      grupoKey: `p-${idx + 1}`,
      apellido: ins?.apellido || "Participante",
      nombre: ins?.nombre || "",
      etapa: ins?.etapa || "",
      destino: ins?.destino || "",
      comprobantes: itemsPorInscripto.get(l.inscripto_id) || [],
    };
  });

  return {
    authorized: true,
    galeria: {
      slug: galeria.slug,
      titulo: galeria.titulo,
      createdAt: galeria.created_at,
      totalParticipantes: grupos.length,
      totalComprobantes: items.length,
      grupos,
    },
  };
}
