"use server";

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { headers } from "next/headers";
import { createCampamentoClient } from "@/lib/supabase/campamento";
import {
  resolveTrustedClientIpFromHeaders,
  type TrustedClientIpResolution,
  type TrustedIpResolutionReason,
} from "@/lib/campamento/trusted-ip";
import {
  CAMPANIA_RAVIOLES_ACTUAL,
  CIERRE_PEDIDOS_RAVIOLES_LABEL,
  esEtapaRaviolesValida,
  estaCerradaVentaRavioles,
  getRaviolesEffectiveNowMs,
} from "@/config/ravioles";
import {
  calcularResumenPedidoRavioles,
  detectarCamposMonetariosManipulados,
  normalizarDniRavioles,
  validarCantidadesRavioles,
} from "@/lib/ravioles/domain";
import {
  AUTHORIZED_RAVIOLES_STORAGE_PATH_REGEX,
  COMPROBANTES_RAVIOLES_BUCKET,
  MAX_COMPROBANTE_RAVIOLES_BYTES,
  MIN_COMPROBANTE_RAVIOLES_BYTES,
  detectarFormatoComprobantePorMagicBytes,
  leerBlobConLimiteEstrictoRavioles,
  validarMetadataComprobanteRavioles,
  validarOrigenSignedUploadUrlRavioles,
  type ArchivoComprobanteRaviolesMetadata,
} from "@/lib/ravioles/comprobante-storage";
import {
  RAVIOLES_UPLOAD_AUTH_TTL_SECONDS,
  computeRaviolesEnvioKey,
  debeExigirIpConfiableRavioles,
  deriveRaviolesRateLimitHash,
  generarRutaSeguraComprobanteRavioles,
  getRaviolesSecret,
  signRaviolesIdentityToken,
  signRaviolesUploadAuthToken,
  verifyRaviolesIdentityToken,
  verifyRaviolesUploadAuthToken,
  type RaviolesRateLimitScope,
  type RaviolesUploadAuthPayload,
} from "@/lib/ravioles/tokens";
import type {
  AnimadorPadronPublicoDTO,
  IdentidadEstadoRavioles,
  RaviolesResumenCalculado,
} from "@/types/ravioles";

// ─── Rate Limiting (scopes en `campa_check_and_increment_rate_limit`, <= 20) ─

const RATE_LIMIT_RPC_NAME = "campa_check_and_increment_rate_limit";

interface RateLimitConfig {
  scope: RaviolesRateLimitScope;
  maxAttempts: number;
  windowSeconds: number;
  blockSeconds: number;
}

const RATE_LIMIT_BUSCAR_IP: RateLimitConfig = {
  scope: "ravioles_buscar_dni_ip",
  maxAttempts: 10,
  windowSeconds: 600,
  blockSeconds: 900,
};

const RATE_LIMIT_BUSCAR_UNTRUSTED_ORIGIN: RateLimitConfig = {
  scope: "ravioles_buscar_dni_ip",
  maxAttempts: 5,
  windowSeconds: 600,
  blockSeconds: 1800,
};

const RATE_LIMIT_BUSCAR_DNI: RateLimitConfig = {
  scope: "ravioles_buscar_dni_dni",
  maxAttempts: 6,
  windowSeconds: 600,
  blockSeconds: 900,
};

const RATE_LIMIT_BUSCAR_DNI_DEGRADED: RateLimitConfig = {
  scope: "ravioles_buscar_dni_dni",
  maxAttempts: 3,
  windowSeconds: 600,
  blockSeconds: 1800,
};

const RATE_LIMIT_ENVIAR_IP: RateLimitConfig = {
  scope: "ravioles_enviar_ip",
  maxAttempts: 5,
  windowSeconds: 900,
  blockSeconds: 1800,
};

const RATE_LIMIT_ENVIAR_UNTRUSTED_ORIGIN: RateLimitConfig = {
  scope: "ravioles_enviar_ip",
  maxAttempts: 5,
  windowSeconds: 900,
  blockSeconds: 1800,
};

const RATE_LIMIT_ENVIAR_DNI: RateLimitConfig = {
  scope: "ravioles_enviar_dni",
  maxAttempts: 4,
  windowSeconds: 900,
  blockSeconds: 1800,
};

const RATE_LIMIT_ENVIAR_DNI_DEGRADED: RateLimitConfig = {
  scope: "ravioles_enviar_dni",
  maxAttempts: 2,
  windowSeconds: 900,
  blockSeconds: 1800,
};

async function resolveTrustedClientIp(): Promise<TrustedClientIpResolution> {
  try {
    const hdrs = await headers();
    return resolveTrustedClientIpFromHeaders(hdrs);
  } catch {
    return { ip: null, reason: "HEADERS_UNAVAILABLE" };
  }
}

function registrarEventoSinIpConfiable(
  actionName: "buscar_dni" | "preparar_envio",
  reason: TrustedIpResolutionReason,
  failClosed: boolean,
): void {
  // Cero PII: nunca loguea IPs crudas, encabezados ni DNIs.
  console.warn(
    `[ravioles-public][ip-control] ip_confiable=false action=${actionName} reason=${reason} modo=${
      failClosed ? "FAIL_CLOSED" : "DEGRADED_STRICT_PER_DNI"
    }`,
  );
}

async function verificarRateLimitRavioles(
  supabase: ReturnType<typeof createCampamentoClient>,
  config: RateLimitConfig,
  subjectKey: string,
  secret: string,
): Promise<{ allowed: boolean; error?: string }> {
  const subjectHash = deriveRaviolesRateLimitHash(config.scope, subjectKey, secret);
  try {
    const { data, error } = await supabase.rpc(RATE_LIMIT_RPC_NAME, {
      p_scope: config.scope,
      p_subject_hash: subjectHash,
      p_max_attempts: config.maxAttempts,
      p_window_seconds: config.windowSeconds,
      p_block_seconds: config.blockSeconds,
    });

    if (error) {
      console.error(`[ravioles-public] Error al evaluar rate limit (${config.scope}).`);
      return {
        allowed: false,
        error: "No se pudo procesar la solicitud en este momento. Intentá nuevamente en unos minutos.",
      };
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row.allowed !== "boolean") {
      return {
        allowed: false,
        error: "No se pudo procesar la solicitud en este momento. Intentá nuevamente en unos minutos.",
      };
    }

    if (!row.allowed) {
      return {
        allowed: false,
        error:
          "Realizaste demasiados intentos seguidos. Por favor aguardá unos minutos antes de volver a intentar.",
      };
    }

    return { allowed: true };
  } catch {
    console.error(`[ravioles-public] Excepción al evaluar rate limit (${config.scope}).`);
    return {
      allowed: false,
      error: "No se pudo procesar la solicitud en este momento. Intentá nuevamente en unos minutos.",
    };
  }
}

async function aplicarRateLimitDual(
  supabase: ReturnType<typeof createCampamentoClient>,
  actionName: "buscar_dni" | "preparar_envio",
  dni: string,
  secret: string,
): Promise<{ allowed: boolean; error?: string }> {
  const ipResolution = await resolveTrustedClientIp();
  const requireTrustedIp = debeExigirIpConfiableRavioles();

  const ipConfig = actionName === "buscar_dni" ? RATE_LIMIT_BUSCAR_IP : RATE_LIMIT_ENVIAR_IP;
  const untrustedOriginConfig =
    actionName === "buscar_dni"
      ? RATE_LIMIT_BUSCAR_UNTRUSTED_ORIGIN
      : RATE_LIMIT_ENVIAR_UNTRUSTED_ORIGIN;
  const dniNormalConfig =
    actionName === "buscar_dni" ? RATE_LIMIT_BUSCAR_DNI : RATE_LIMIT_ENVIAR_DNI;
  const dniDegradedConfig =
    actionName === "buscar_dni" ? RATE_LIMIT_BUSCAR_DNI_DEGRADED : RATE_LIMIT_ENVIAR_DNI_DEGRADED;

  if (ipResolution.ip) {
    const ipCheck = await verificarRateLimitRavioles(
      supabase,
      ipConfig,
      `ip:${ipResolution.ip}`,
      secret,
    );
    if (!ipCheck.allowed) return ipCheck;
  } else {
    registrarEventoSinIpConfiable(actionName, ipResolution.reason, requireTrustedIp);
    // En producción (o con CAMPAMENTO_REQUIRE_TRUSTED_IP=true): fail-closed obligatorio.
    if (requireTrustedIp) {
      return {
        allowed: false,
        error: "No se pudo validar el origen de red de la solicitud. Intentá nuevamente.",
      };
    }
    // En entornos no productivos sin IP confiable: además del límite degradado por DNI,
    // aplicar un bucket global estricto por origen no confiable para impedir enumeración
    // masiva del padrón probando DNIs distintos.
    const fallbackOriginCheck = await verificarRateLimitRavioles(
      supabase,
      untrustedOriginConfig,
      `untrusted_origin:${actionName}`,
      secret,
    );
    if (!fallbackOriginCheck.allowed) return fallbackOriginCheck;
  }

  return verificarRateLimitRavioles(
    supabase,
    ipResolution.ip ? dniNormalConfig : dniDegradedConfig,
    `dni:${dni}`,
    secret,
  );
}

async function compensarArchivoHuerfanoRavioles(
  supabase: ReturnType<typeof createCampamentoClient>,
  filePath: string,
  contexto: string,
): Promise<void> {
  if (!AUTHORIZED_RAVIOLES_STORAGE_PATH_REGEX.test(filePath)) return;
  try {
    // Nunca eliminar un comprobante que ya esté referenciado por un pedido confirmado.
    const { data: existingRef, error: refErr } = await supabase
      .from("ravioles_pedidos")
      .select("id")
      .eq("comprobante_path", filePath)
      .maybeSingle();
    if (refErr || existingRef) {
      return;
    }

    const bucket = supabase.storage.from(COMPROBANTES_RAVIOLES_BUCKET) as {
      remove?: (paths: string[]) => Promise<{ error: unknown }>;
    };
    if (typeof bucket.remove === "function") {
      await bucket.remove([filePath]);
    }
  } catch {
    console.warn(`${contexto} No se pudo eliminar archivo temporal de comprobante.`);
  }
}

async function verificarArchivoSubidoEnStorageRavioles(
  supabase: ReturnType<typeof createCampamentoClient>,
  payload: RaviolesUploadAuthPayload,
): Promise<
  | { ok: true }
  | { ok: false; kind: "NOT_FOUND" | "INVALID_FILE" | "STORAGE_ERROR"; error: string }
> {
  if (!AUTHORIZED_RAVIOLES_STORAGE_PATH_REGEX.test(payload.filePath)) {
    return { ok: false, kind: "INVALID_FILE", error: "Ruta de comprobante no autorizada." };
  }

  const bucket = supabase.storage.from(COMPROBANTES_RAVIOLES_BUCKET) as {
    info?: (path: string) => Promise<{
      data: Record<string, unknown> | null;
      error: { status?: number; statusCode?: number | string } | null;
    }>;
    download?: (path: string) => PromiseLike<{
      data: unknown;
      error: { status?: number; statusCode?: number | string } | null;
    }>;
  };

  if (typeof bucket.info === "function") {
    try {
      const { data: infoData, error: infoError } = await bucket.info(payload.filePath);
      if (infoError) {
        const status = Number(infoError.status ?? infoError.statusCode ?? 0);
        if (status === 404 || status === 400) {
          return {
            ok: false,
            kind: "NOT_FOUND",
            error: "No se encontró el comprobante subido. Volvé a intentarlo.",
          };
        }
        return {
          ok: false,
          kind: "STORAGE_ERROR",
          error: "No se pudo verificar el comprobante subido en este momento.",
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
          (reportedSize < MIN_COMPROBANTE_RAVIOLES_BYTES ||
            reportedSize > MAX_COMPROBANTE_RAVIOLES_BYTES ||
            reportedSize !== payload.sizeBytes)
        ) {
          return {
            ok: false,
            kind: "INVALID_FILE",
            error: "El tamaño del comprobante subido no coincide con el archivo autorizado.",
          };
        }
      }
    } catch {
      return {
        ok: false,
        kind: "STORAGE_ERROR",
        error: "No se pudo verificar el comprobante subido en este momento.",
      };
    }
  }

  if (typeof bucket.download !== "function") {
    return {
      ok: false,
      kind: "STORAGE_ERROR",
      error: "El servicio de verificación de comprobantes no está disponible temporalmente.",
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
          error: "No se encontró el comprobante subido. Volvé a intentarlo.",
        };
      }
      return {
        ok: false,
        kind: "STORAGE_ERROR",
        error: "No se pudo leer el comprobante subido para validarlo.",
      };
    }
    downloadedData = data;
  } catch {
    return {
      ok: false,
      kind: "STORAGE_ERROR",
      error: "No se pudo leer el comprobante subido para validarlo.",
    };
  }

  const readRes = await leerBlobConLimiteEstrictoRavioles(
    downloadedData,
    MAX_COMPROBANTE_RAVIOLES_BYTES,
  );
  if (!readRes.ok) {
    return {
      ok: false,
      kind: readRes.reason === "TOO_LARGE" ? "INVALID_FILE" : "STORAGE_ERROR",
      error:
        readRes.reason === "TOO_LARGE"
          ? "El comprobante supera el límite máximo permitido de 10 MB."
          : "No se pudo verificar el contenido del comprobante subido.",
    };
  }

  const actualBuffer = readRes.buffer;
  if (
    actualBuffer.length !== payload.sizeBytes ||
    actualBuffer.length < MIN_COMPROBANTE_RAVIOLES_BYTES
  ) {
    return {
      ok: false,
      kind: "INVALID_FILE",
      error: "El tamaño del comprobante subido no coincide con la autorización emitida.",
    };
  }

  const detected = detectarFormatoComprobantePorMagicBytes(actualBuffer);
  if (!detected || detected.contentType !== payload.contentType || detected.ext !== payload.ext) {
    return {
      ok: false,
      kind: "INVALID_FILE",
      error:
        "El contenido real del archivo no corresponde a una imagen (JPG, PNG, WEBP) ni a un PDF válido.",
    };
  }

  const actualSha256 = createHash("sha256").update(actualBuffer).digest("hex");
  const actualBuf = Buffer.from(actualSha256, "utf8");
  const expectedBuf = Buffer.from(payload.fileSha256, "utf8");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return {
      ok: false,
      kind: "INVALID_FILE",
      error: "La huella criptográfica del comprobante subido no coincide con el archivo autorizado.",
    };
  }

  return { ok: true };
}

// ─── Action 1: Consulta de identidad por DNI en padrón (`public.personas`) ───

export interface BuscarAnimadorRaviolesResult {
  ok: boolean;
  error?: string;
  animador?: AnimadorPadronPublicoDTO;
}

export async function buscarAnimadorRaviolesPorDni(
  dniInput: string,
): Promise<BuscarAnimadorRaviolesResult> {
  if (estaCerradaVentaRavioles()) {
    return {
      ok: false,
      error: `La recepción de pedidos cerró el ${CIERRE_PEDIDOS_RAVIOLES_LABEL}.`,
    };
  }

  const dni = normalizarDniRavioles(dniInput);
  if (!dni) {
    return {
      ok: false,
      error: "Ingresá un DNI válido (entre 7 y 9 dígitos, sin puntos ni letras).",
    };
  }

  const secret = getRaviolesSecret();
  if (!secret) {
    console.error("[buscarAnimadorRaviolesPorDni] Secreto de servidor no configurado.");
    return {
      ok: false,
      error: "El servicio de consulta no está disponible en este momento.",
    };
  }

  const supabase = createCampamentoClient();
  const rateCheck = await aplicarRateLimitDual(supabase, "buscar_dni", dni, secret);
  if (!rateCheck.allowed) {
    return { ok: false, error: rateCheck.error };
  }

  // Allowlist estricta: jamás se selecciona `id` ni se consultan saldos.
  const { data: persona, error: personaError } = await supabase
    .from("personas")
    .select("dni, apellido, nombre, etapa_referencia")
    .eq("dni", dni)
    .maybeSingle();

  if (personaError) {
    console.error("[buscarAnimadorRaviolesPorDni] Error consultando el padrón de personas.");
    return {
      ok: false,
      error: "No pudimos consultar el padrón en este momento. Intentá nuevamente.",
    };
  }

  if (persona && typeof persona.apellido === "string" && typeof persona.nombre === "string") {
    const identityToken = signRaviolesIdentityToken(dni, true);
    if (!identityToken) {
      return { ok: false, error: "El servicio de consulta no está disponible en este momento." };
    }
    return {
      ok: true,
      animador: {
        encontrado: true,
        dni,
        apellido: persona.apellido.trim(),
        nombre: persona.nombre.trim(),
        etapa:
          typeof persona.etapa_referencia === "string" && persona.etapa_referencia.trim().length > 0
            ? persona.etapa_referencia.trim()
            : null,
        identityToken,
      },
    };
  }

  const identityToken = signRaviolesIdentityToken(dni, false);
  if (!identityToken) {
    return { ok: false, error: "El servicio de consulta no está disponible en este momento." };
  }

  return {
    ok: true,
    animador: {
      encontrado: false,
      dni,
      identityToken,
    },
  };
}

// ─── Action 2: Preparar subida directa de comprobante a Storage privado ──────

export interface PrepararSubidaComprobanteRaviolesInput {
  dni: string;
  identityToken: string;
  identidadConfirmada: boolean;
  apellido?: string;
  nombre?: string;
  etapa?: string | null;
  cajasPollo: number;
  cajasVerdura: number;
  archivo: ArchivoComprobanteRaviolesMetadata;
}

export interface PrepararSubidaComprobanteRaviolesResult {
  ok: boolean;
  error?: string;
  yaRegistrado?: boolean;
  pedidoId?: string;
  codigoCorto?: string;
  signedUploadUrl?: string;
  uploadAuthToken?: string;
  contentType?: string;
  extension?: string;
  resumenServidor?: RaviolesResumenCalculado;
}

export async function prepararSubidaComprobanteRavioles(
  input: PrepararSubidaComprobanteRaviolesInput,
): Promise<PrepararSubidaComprobanteRaviolesResult> {
  if (estaCerradaVentaRavioles()) {
    return {
      ok: false,
      error: `La recepción de pedidos cerró el ${CIERRE_PEDIDOS_RAVIOLES_LABEL}.`,
    };
  }

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Solicitud de pedido inválida." };
  }

  // Bloqueo explícito contra manipulación de precios/créditos desde el navegador
  const campoManipulado = detectarCamposMonetariosManipulados(input);
  if (campoManipulado) {
    return {
      ok: false,
      error: "No se permite enviar precios ni importes desde el navegador.",
    };
  }

  const secret = getRaviolesSecret();
  if (!secret) {
    console.error("[prepararSubidaComprobanteRavioles] Secreto de servidor no configurado.");
    return {
      ok: false,
      error: "El servicio de pedidos no está disponible en este momento.",
    };
  }

  if (input.identidadConfirmada !== true) {
    return {
      ok: false,
      error: "Debés confirmar explícitamente tu identidad antes de enviar el pedido.",
    };
  }

  const dni = normalizarDniRavioles(input.dni);
  if (!dni) {
    return { ok: false, error: "El DNI ingresado no es válido." };
  }

  const verifiedIdentity = verifyRaviolesIdentityToken(input.identityToken, dni);
  if (!verifiedIdentity) {
    return {
      ok: false,
      error: "La consulta de DNI expiró o no es válida. Volvé a buscar tu DNI para continuar.",
    };
  }

  const cantCheck = validarCantidadesRavioles(input.cajasPollo, input.cajasVerdura);
  if (!cantCheck.ok) {
    return { ok: false, error: cantCheck.error };
  }

  const archivoCheck = validarMetadataComprobanteRavioles(input.archivo);
  if (!archivoCheck.ok) {
    return { ok: false, error: archivoCheck.error };
  }

  const etapaInput =
    typeof input.etapa === "string" && input.etapa.trim().length > 0
      ? input.etapa.trim().slice(0, 60)
      : null;

  let apellidoFinal = typeof input.apellido === "string" ? input.apellido.trim().slice(0, 120) : "";
  let nombreFinal = typeof input.nombre === "string" ? input.nombre.trim().slice(0, 120) : "";

  if (!verifiedIdentity.encontrado) {
    if (apellidoFinal.length < 1 || nombreFinal.length < 1) {
      return {
        ok: false,
        error: "Ingresá tu nombre y apellido para registrar el pedido para revisión administrativa.",
      };
    }
    if (etapaInput !== null && !esEtapaRaviolesValida(etapaInput)) {
      return {
        ok: false,
        error: "La etapa seleccionada no es válida. Seleccioná una etapa entre 1ra Etapa y 7ma Etapa.",
      };
    }
  }

  const supabase = createCampamentoClient();

  // Rate limit dual IP + DNI ANTES de cualquier consulta a tablas (evita oráculos sin límite)
  const rateCheck = await aplicarRateLimitDual(supabase, "preparar_envio", dni, secret);
  if (!rateCheck.allowed) {
    return { ok: false, error: rateCheck.error };
  }

  // Consultar siempre el padrón: si el DNI existe en `public.personas`,
  // nombre, apellido y etapa salen EXCLUSIVAMENTE del padrón (`etapa_referencia`).
  const { data: persona, error: perErr } = await supabase
    .from("personas")
    .select("apellido, nombre, etapa_referencia")
    .eq("dni", dni)
    .maybeSingle();

  if (perErr) {
    console.error("[prepararSubidaComprobanteRavioles] Error leyendo padrón de personas.");
    return { ok: false, error: "No se pudo validar tu identidad en este momento." };
  }

  let encontradoEnPadron = false;
  let etapaFinal: string | null = etapaInput;
  if (persona) {
    if (!verifiedIdentity.encontrado) {
      return {
        ok: false,
        error:
          "Tus datos figuran en el padrón. Volvé a consultar tu DNI para confirmar tu identidad antes de enviar el pedido.",
      };
    }
    encontradoEnPadron = true;
    apellidoFinal = String(persona.apellido || "").trim().slice(0, 120);
    nombreFinal = String(persona.nombre || "").trim().slice(0, 120);
    etapaFinal =
      typeof persona.etapa_referencia === "string" && persona.etapa_referencia.trim().length > 0
        ? persona.etapa_referencia.trim().slice(0, 60)
        : null;
  } else if (verifiedIdentity.encontrado) {
    if (apellidoFinal.length < 1 || nombreFinal.length < 1) {
      return {
        ok: false,
        error: "Volvé a consultar tu DNI para verificar tus datos.",
      };
    }
    if (etapaFinal !== null && !esEtapaRaviolesValida(etapaFinal)) {
      etapaFinal = null;
    }
  }

  // Resumen oficial calculado exclusivamente desde la configuración del servidor
  const resumenServidor = calcularResumenPedidoRavioles(
    cantCheck.cajasPollo,
    cantCheck.cajasVerdura,
  );

  const envioKey = computeRaviolesEnvioKey(
    {
      campania: CAMPANIA_RAVIOLES_ACTUAL,
      dni,
      cajasPollo: cantCheck.cajasPollo,
      cajasVerdura: cantCheck.cajasVerdura,
      fileSha256: archivoCheck.sha256,
    },
    secret,
  );

  // Verificar idempotencia y duplicado de comprobante antes de emitir URL firmada
  const { data: existingByKey } = await supabase
    .from("ravioles_pedidos")
    .select("id, estado_pago")
    .eq("envio_key", envioKey)
    .maybeSingle();

  if (existingByKey && typeof existingByKey.id === "string") {
    if (existingByKey.estado_pago === "RECHAZADO") {
      return {
        ok: false,
        error:
          "Un pedido anterior con este mismo comprobante y cantidades fue rechazado. Adjuntá un comprobante nuevo válido para registrar otro pedido.",
      };
    }
    return {
      ok: true,
      yaRegistrado: true,
      pedidoId: existingByKey.id,
      codigoCorto: existingByKey.id.slice(0, 8).toUpperCase(),
      resumenServidor,
    };
  }

  const { data: existingBySha } = await supabase
    .from("ravioles_pedidos")
    .select("id")
    .eq("comprobante_sha256", archivoCheck.sha256)
    .neq("estado_pago", "RECHAZADO")
    .maybeSingle();

  if (existingBySha && typeof existingBySha.id === "string") {
    return {
      ok: false,
      error:
        "Este comprobante ya fue cargado en otro pedido vigente. Si necesitás hacer un nuevo pedido, adjuntá el comprobante de la nueva transferencia.",
    };
  }

  const nowMs = getRaviolesEffectiveNowMs();
  const nonce = randomBytes(16).toString("hex");
  const filePath = generarRutaSeguraComprobanteRavioles(
    envioKey,
    nonce,
    archivoCheck.formato.ext,
    secret,
    nowMs,
  );

  const storageBucket = supabase.storage.from(COMPROBANTES_RAVIOLES_BUCKET) as {
    createSignedUploadUrl?: (
      path: string,
      options?: { upsert: boolean },
    ) => Promise<{
      data: { signedUrl: string; token: string; path: string } | null;
      error: unknown;
    }>;
  };

  if (typeof storageBucket.createSignedUploadUrl !== "function") {
    console.error("[prepararSubidaComprobanteRavioles] Storage no soporta createSignedUploadUrl.");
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

    if (
      signedError ||
      !signedData ||
      !validarOrigenSignedUploadUrlRavioles(
        signedData.signedUrl,
        process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL,
        filePath,
      )
    ) {
      console.error("[prepararSubidaComprobanteRavioles] Falló emisión de URL firmada.");
      return {
        ok: false,
        error: "No se pudo autorizar la subida del comprobante. Intentá nuevamente.",
      };
    }

    const expMs = Math.min(
      nowMs + RAVIOLES_UPLOAD_AUTH_TTL_SECONDS * 1000,
      verifiedIdentity.exp,
    );
    if (expMs <= nowMs) {
      return {
        ok: false,
        error: "La consulta de DNI expiró. Por favor buscá nuevamente tu DNI.",
      };
    }

    const uploadAuthToken = signRaviolesUploadAuthToken(
      {
        envioKey,
        campania: CAMPANIA_RAVIOLES_ACTUAL,
        dni,
        encontradoEnPadron,
        apellido: apellidoFinal,
        nombre: nombreFinal,
        etapa: etapaFinal,
        cajasPollo: cantCheck.cajasPollo,
        cajasVerdura: cantCheck.cajasVerdura,
        filePath,
        fileSha256: archivoCheck.sha256,
        sizeBytes: archivoCheck.tamanoBytes,
        contentType: archivoCheck.formato.contentType,
        ext: archivoCheck.formato.ext,
        iat: nowMs,
        exp: expMs,
      },
      secret,
    );

    return {
      ok: true,
      signedUploadUrl: signedData.signedUrl,
      uploadAuthToken,
      contentType: archivoCheck.formato.contentType,
      extension: archivoCheck.formato.ext,
      resumenServidor,
    };
  } catch {
    console.error("[prepararSubidaComprobanteRavioles] Excepción generando URL firmada.");
    return {
      ok: false,
      error: "No se pudo autorizar la subida del comprobante. Intentá nuevamente.",
    };
  }
}

// ─── Action 3: Confirmar subida y registrar pedido vía RPC atómica ───────────

export interface ConfirmarPedidoRaviolesResult {
  ok: boolean;
  error?: string;
  pedidoId?: string;
  codigoCorto?: string;
  alreadyExisted?: boolean;
  importeTotal?: number;
  creditoTotal?: number;
  identidadEstado?: IdentidadEstadoRavioles;
}

export async function confirmarPedidoRavioles(
  uploadAuthToken: string,
): Promise<ConfirmarPedidoRaviolesResult> {
  if (estaCerradaVentaRavioles()) {
    return {
      ok: false,
      error: `La recepción de pedidos cerró el ${CIERRE_PEDIDOS_RAVIOLES_LABEL}.`,
    };
  }

  const verified = verifyRaviolesUploadAuthToken(uploadAuthToken);
  if (!verified.valid) {
    return {
      ok: false,
      error: "La autorización de subida expiró o es inválida. Intentá enviar el pedido nuevamente.",
    };
  }

  const payload = verified.payload;
  const supabase = createCampamentoClient();

  // 0. Fast-path idempotente antes de descargar de Storage (evita amplificación de lecturas por replay)
  const { data: existingOrder } = await supabase
    .from("ravioles_pedidos")
    .select("id, dni, cajas_pollo, cajas_verdura, comprobante_path, importe_total, credito_total, identidad_estado")
    .eq("envio_key", payload.envioKey)
    .maybeSingle();

  if (existingOrder && typeof existingOrder.id === "string") {
    if (
      existingOrder.comprobante_path === payload.filePath &&
      existingOrder.dni === payload.dni &&
      Number(existingOrder.cajas_pollo) === payload.cajasPollo &&
      Number(existingOrder.cajas_verdura) === payload.cajasVerdura
    ) {
      return {
        ok: true,
        pedidoId: existingOrder.id,
        codigoCorto: existingOrder.id.slice(0, 8).toUpperCase(),
        alreadyExisted: true,
        importeTotal: Number(existingOrder.importe_total) || 0,
        creditoTotal: Number(existingOrder.credito_total) || 0,
        identidadEstado: existingOrder.identidad_estado as IdentidadEstadoRavioles,
      };
    }
    return {
      ok: false,
      error: "Este envío ya existe con datos distintos. Revisá tu pedido antes de reintentar.",
    };
  }

  // 1. Verificar criptográficamente el archivo real almacenado en el bucket privado
  const fileCheck = await verificarArchivoSubidoEnStorageRavioles(supabase, payload);
  if (!fileCheck.ok) {
    if (fileCheck.kind === "INVALID_FILE") {
      await compensarArchivoHuerfanoRavioles(
        supabase,
        payload.filePath,
        "[confirmarPedidoRavioles]",
      );
    }
    return { ok: false, error: fileCheck.error };
  }

  // 2. Resolver `persona_id` y etapa estrictamente desde `public.personas`
  let personaId: string | null = null;
  let etapaParaRpc: string | null = payload.etapa;
  const { data: perRow, error: perErr } = await supabase
    .from("personas")
    .select("id, etapa_referencia")
    .eq("dni", payload.dni)
    .maybeSingle();

  if (perErr) {
    console.error("[confirmarPedidoRavioles] Error resolviendo persona_id en padrón.");
    return {
      ok: false,
      error: "No se pudo validar tu identidad al confirmar el pedido. Intentá nuevamente.",
    };
  }
  if (perRow && typeof perRow.id === "string") {
    etapaParaRpc =
      typeof perRow.etapa_referencia === "string" && perRow.etapa_referencia.trim().length > 0
        ? perRow.etapa_referencia.trim().slice(0, 60)
        : null;
    if (payload.encontradoEnPadron) {
      personaId = perRow.id;
    }
  }

  // 3. Registrar pedido vía RPC `rav_registrar_pedido` (sin enviar precios: salen de `ravioles_campanias`)
  const { data: rpcData, error: rpcError } = await supabase.rpc("rav_registrar_pedido", {
    p_envio_key: payload.envioKey,
    p_campania: payload.campania,
    p_dni: payload.dni,
    p_persona_id: personaId,
    p_apellido: payload.apellido,
    p_nombre: payload.nombre,
    p_etapa: personaId ? null : etapaParaRpc,
    p_cajas_pollo: payload.cajasPollo,
    p_cajas_verdura: payload.cajasVerdura,
    p_comprobante_path: payload.filePath,
    p_comprobante_sha256: payload.fileSha256,
    p_comprobante_bytes: payload.sizeBytes,
    p_comprobante_content_type: payload.contentType,
  });

  if (rpcError) {
    console.error("[confirmarPedidoRavioles] Error ejecutando RPC rav_registrar_pedido.");
    return {
      ok: false,
      error:
        "No se pudo registrar el pedido en la base de datos. Si el problema persiste, avisá a coordinación.",
    };
  }

  const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  if (!row || row.ok !== true || typeof row.pedido_id !== "string") {
    const code = String(row?.error_code || "");
    await compensarArchivoHuerfanoRavioles(supabase, payload.filePath, "[confirmarPedidoRavioles]");

    if (code === "COMPROBANTE_DUPLICADO") {
      return {
        ok: false,
        error: "Este comprobante ya está asociado a otro pedido vigente.",
      };
    }
    if (code === "VENTA_CERRADA" || code === "CAMPANIA_NO_ACTIVA") {
      return {
        ok: false,
        error: `La recepción de pedidos se encuentra cerrada (cierre: ${CIERRE_PEDIDOS_RAVIOLES_LABEL}).`,
      };
    }
    if (code === "ENVIO_KEY_CONFLICT") {
      return {
        ok: false,
        error: "Este envío ya existe con datos distintos. Revisá tu pedido antes de reintentar.",
      };
    }
    return {
      ok: false,
      error: "No se pudo confirmar el pedido. Revisá los datos e intentá nuevamente.",
    };
  }

  return {
    ok: true,
    pedidoId: row.pedido_id,
    codigoCorto: row.pedido_id.slice(0, 8).toUpperCase(),
    alreadyExisted: Boolean(row.already_existed),
    importeTotal: Number(row.importe_total) || 0,
    creditoTotal: Number(row.credito_total) || 0,
    identidadEstado: personaId ? "COINCIDENCIA_DECLARADA" : "NO_ENCONTRADA",
  };
}

// ─── Action 4: Cancelación best-effort si falla el PUT del navegador ─────────

export async function cancelarSubidaComprobanteRavioles(
  uploadAuthToken: string,
): Promise<{ ok: boolean }> {
  const verified = verifyRaviolesUploadAuthToken(uploadAuthToken, { allowExpired: true });
  if (!verified.valid) return { ok: false };

  const supabase = createCampamentoClient();
  const { data: ref } = await supabase
    .from("ravioles_pedidos")
    .select("id")
    .eq("comprobante_path", verified.payload.filePath)
    .maybeSingle();

  if (ref) {
    return { ok: true };
  }

  await compensarArchivoHuerfanoRavioles(
    supabase,
    verified.payload.filePath,
    "[cancelarSubidaComprobanteRavioles]",
  );
  return { ok: true };
}
