"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { createCampamentoClient } from "@/lib/supabase/campamento";
import {
  loginAdminGeneral,
  verificarAdminGeneralSession,
} from "@/app/campamento/actions/admin-general-auth";
import { resolveTrustedClientIpFromHeaders } from "@/lib/campamento/trusted-ip";
import { esEtapaRaviolesValida } from "@/config/ravioles";
import { calcularTotalesSaldo } from "@/lib/campamento/saldos";
import {
  calcularMetricasRavioles,
  esUuidValidoRavioles,
  normalizarDniRavioles,
} from "@/lib/ravioles/domain";
import {
  COMPROBANTES_RAVIOLES_BUCKET,
  COMPROBANTE_RAVIOLES_SIGNED_URL_TTL_SECONDS,
  validarOrigenSignedDownloadUrlRavioles,
  validarPathComprobanteRavioles,
} from "@/lib/ravioles/comprobante-storage";
import {
  debeExigirIpConfiableRavioles,
  deriveRaviolesRateLimitHash,
  getRaviolesSecret,
} from "@/lib/ravioles/tokens";
import type { MovimientoSaldo, PersonaCampamento } from "@/types/campamento";
import type {
  MetricasRaviolesAdmin,
  RaviolesMovimientoHistorialItem,
  RaviolesPedidoAdmin,
  RaviolesPedidoEventoRow,
  RaviolesPedidoRow,
} from "@/types/ravioles";

const PAGE_SIZE = 500;
const MAX_PAGES = 40; // Tope defensivo (20.000 filas)
const RATE_LIMIT_RPC_NAME = "campa_check_and_increment_rate_limit";

const ADMIN_LOGIN_RATE_LIMIT_IP = {
  scope: "ravioles_admin_login_ip" as const,
  maxAttempts: 5,
  windowSeconds: 900, // 15 minutos
  blockSeconds: 1800, // 30 minutos
};

const ADMIN_LOGIN_RATE_LIMIT_GLOBAL = {
  scope: "ravioles_admin_login_global" as const,
  maxAttempts: 15,
  windowSeconds: 900, // 15 minutos
  blockSeconds: 1800, // 30 minutos
};

const ADMIN_LOGIN_RATE_LIMIT_GLOBAL_DEGRADED = {
  scope: "ravioles_admin_login_global" as const,
  maxAttempts: 5,
  windowSeconds: 900, // 15 minutos
  blockSeconds: 1800, // 30 minutos
};

async function verificarRateLimitAdminLogin(
  supabase: ReturnType<typeof createCampamentoClient>,
  config: {
    scope: "ravioles_admin_login_ip" | "ravioles_admin_login_global";
    maxAttempts: number;
    windowSeconds: number;
    blockSeconds: number;
  },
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
      console.error(`[ravioles-admin-login] Error al evaluar rate limit (${config.scope}).`);
      return {
        allowed: false,
        error: "No se pudo validar el acceso en este momento. Intentá nuevamente en unos minutos.",
      };
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row.allowed !== "boolean") {
      return {
        allowed: false,
        error: "No se pudo validar el acceso en este momento. Intentá nuevamente en unos minutos.",
      };
    }

    if (!row.allowed) {
      return {
        allowed: false,
        error:
          "Demasiados intentos de ingreso. Por favor aguardá unos minutos antes de volver a intentar.",
      };
    }

    return { allowed: true };
  } catch {
    console.error(`[ravioles-admin-login] Excepción al evaluar rate limit (${config.scope}).`);
    return {
      allowed: false,
      error: "No se pudo validar el acceso en este momento. Intentá nuevamente en unos minutos.",
    };
  }
}

// ─── 0. Login administrativo protegido contra fuerza bruta ───────────────────

/**
 * Autentica el acceso a `/ravioles/admin` aplicando rate limiting persistente en
 * `public.campa_rate_limits` (`ravioles_admin_login_ip` + `ravioles_admin_login_global`)
 * con resolución de IP confiable (`resolveTrustedClientIpFromHeaders`, fail-closed en
 * producción) antes de delegar la verificación en tiempo constante y emisión de cookie
 * a `loginAdminGeneral`.
 */
export async function loginAdminRaviolesAction(
  password: string,
): Promise<{ ok: boolean; error?: string }> {
  if (typeof password !== "string" || password.trim().length === 0 || password.length > 256) {
    return { ok: false, error: "Ingresá la contraseña de Administración General." };
  }

  const secret = getRaviolesSecret();
  if (!secret) {
    console.error("[loginAdminRaviolesAction] Secreto de servidor no configurado.");
    return {
      ok: false,
      error: "El servicio de acceso administrativo no está disponible en este momento.",
    };
  }

  let ipResolution;
  try {
    const hdrs = await headers();
    ipResolution = resolveTrustedClientIpFromHeaders(hdrs);
  } catch {
    ipResolution = { ip: null, reason: "HEADERS_UNAVAILABLE" as const };
  }

  const requireTrustedIp = debeExigirIpConfiableRavioles();
  const supabase = createCampamentoClient();

  if (ipResolution.ip) {
    const ipCheck = await verificarRateLimitAdminLogin(
      supabase,
      ADMIN_LOGIN_RATE_LIMIT_IP,
      `ip:${ipResolution.ip}`,
      secret,
    );
    if (!ipCheck.allowed) {
      return { ok: false, error: ipCheck.error };
    }
  } else {
    console.warn(
      `[ravioles-admin-login][ip-control] ip_confiable=false reason=${ipResolution.reason} modo=${
        requireTrustedIp ? "FAIL_CLOSED" : "DEGRADED_GLOBAL_LIMIT"
      }`,
    );
    if (requireTrustedIp) {
      return {
        ok: false,
        error: "No se pudo validar el origen de red de la solicitud. Intentá nuevamente.",
      };
    }
  }

  const globalCheck = await verificarRateLimitAdminLogin(
    supabase,
    ipResolution.ip ? ADMIN_LOGIN_RATE_LIMIT_GLOBAL : ADMIN_LOGIN_RATE_LIMIT_GLOBAL_DEGRADED,
    "admin:ravioles",
    secret,
  );
  if (!globalCheck.allowed) {
    return { ok: false, error: globalCheck.error };
  }

  return loginAdminGeneral(password);
}

function esTablaNoEncontrada(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  if (error.code === "42P01" || error.code === "PGRST205") return true;
  const msg = (error.message || "").toLowerCase();
  return msg.includes("does not exist") || msg.includes("could not find the table");
}

function normalizarResponsable(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim();
  if (clean.length < 2 || clean.length > 120) return null;
  return clean;
}

async function fetchAllPaginated<T>(
  fetchPage: (
    from: number,
    to: number,
  ) => PromiseLike<{ data: T[] | null; error: { code?: string; message?: string } | null }>,
): Promise<{ ok: true; rows: T[] } | { ok: false; error: { code?: string; message?: string } }> {
  const all: T[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;
    const { data, error } = await fetchPage(from, to);
    if (error) {
      return { ok: false, error };
    }
    const batch = Array.isArray(data) ? data : [];
    all.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return { ok: true, rows: all };
}

// ─── 1. Consulta consolidada del dashboard administrativo ────────────────────

export interface ObtenerDashboardRaviolesResult {
  ok: boolean;
  error?: string;
  migracionPendiente?: boolean;
  pedidos: RaviolesPedidoAdmin[];
  personas: PersonaCampamento[];
  historialMovimientos: RaviolesMovimientoHistorialItem[];
  metricas: MetricasRaviolesAdmin;
}

export async function obtenerDashboardRaviolesAction(): Promise<ObtenerDashboardRaviolesResult> {
  const emptyMetricas = calcularMetricasRavioles([]);
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return {
      ok: false,
      error: "No autorizado. Iniciá sesión en Administración General.",
      pedidos: [],
      personas: [],
      historialMovimientos: [],
      metricas: emptyMetricas,
    };
  }

  try {
    const supabase = createCampamentoClient();

    const [pedidosRes, eventosRes, personasRes, movimientosRes] = await Promise.all([
      fetchAllPaginated<RaviolesPedidoRow>((from, to) =>
        supabase
          .from("ravioles_pedidos")
          .select(
            "id, created_at, updated_at, campania, envio_key, dni, persona_id, identidad_estado, identidad_verificada_por, identidad_verificada_at, identidad_excepcion_motivo, apellido, nombre, etapa, cajas_pollo, cajas_verdura, precio_caja, credito_caja, total_cajas, importe_total, credito_total, comprobante_path, comprobante_sha256, comprobante_bytes, comprobante_content_type, estado_pago, revisado_por, revisado_at, motivo_rechazo, movimiento_saldo_id, reversion_movimiento_id, revertido_por, revertido_at, motivo_reversion, estado_retiro, retiro_registrado_por, retirado_at, retiro_observaciones",
          )
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to),
      ),
      fetchAllPaginated<RaviolesPedidoEventoRow>((from, to) =>
        supabase
          .from("ravioles_pedidos_eventos")
          .select("id, created_at, pedido_id, tipo, responsable, detalle")
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to),
      ),
      fetchAllPaginated<PersonaCampamento>((from, to) =>
        supabase
          .from("personas")
          .select("id, created_at, updated_at, dni, apellido, nombre, etapa_referencia")
          .order("apellido", { ascending: true })
          .order("nombre", { ascending: true })
          .range(from, to),
      ),
      fetchAllPaginated<MovimientoSaldo>((from, to) =>
        supabase
          .from("saldos_movimientos")
          .select(
            "id, created_at, persona_id, tipo, importe, concepto, categoria, responsable, referencia_origen, reversion_de_id, idempotency_key, metadata",
          )
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to),
      ),
    ]);

    if (!pedidosRes.ok) {
      if (esTablaNoEncontrada(pedidosRes.error)) {
        return {
          ok: true,
          migracionPendiente: true,
          pedidos: [],
          personas: [],
          historialMovimientos: [],
          metricas: emptyMetricas,
        };
      }
      console.error("[obtenerDashboardRaviolesAction] Error consultando ravioles_pedidos.");
      return {
        ok: false,
        error: "Ocurrió un error al consultar los pedidos de ravioles.",
        pedidos: [],
        personas: [],
        historialMovimientos: [],
        metricas: emptyMetricas,
      };
    }

    if (!personasRes.ok) {
      if (esTablaNoEncontrada(personasRes.error)) {
        return {
          ok: true,
          migracionPendiente: true,
          pedidos: [],
          personas: [],
          historialMovimientos: [],
          metricas: emptyMetricas,
        };
      }
      console.error("[obtenerDashboardRaviolesAction] Error consultando personas.");
      return {
        ok: false,
        error: "Ocurrió un error al consultar el padrón de personas.",
        pedidos: [],
        personas: [],
        historialMovimientos: [],
        metricas: emptyMetricas,
      };
    }

    if (!movimientosRes.ok) {
      if (esTablaNoEncontrada(movimientosRes.error)) {
        return {
          ok: true,
          migracionPendiente: true,
          pedidos: [],
          personas: [],
          historialMovimientos: [],
          metricas: emptyMetricas,
        };
      }
      console.error("[obtenerDashboardRaviolesAction] Error consultando saldos.");
      return {
        ok: false,
        error: "Ocurrió un error al consultar el libro mayor de saldos a favor.",
        pedidos: [],
        personas: [],
        historialMovimientos: [],
        metricas: emptyMetricas,
      };
    }

    if (!eventosRes.ok) {
      if (esTablaNoEncontrada(eventosRes.error)) {
        return {
          ok: true,
          migracionPendiente: true,
          pedidos: [],
          personas: [],
          historialMovimientos: [],
          metricas: emptyMetricas,
        };
      }
      console.error("[obtenerDashboardRaviolesAction] Error consultando ravioles_pedidos_eventos.");
      return {
        ok: false,
        error: "Ocurrió un error al consultar la bitácora de auditoría de pedidos.",
        pedidos: [],
        personas: [],
        historialMovimientos: [],
        metricas: emptyMetricas,
      };
    }

    const pedidosRaw = pedidosRes.rows;
    const eventosRaw = eventosRes.rows;
    const personas = personasRes.rows;
    const movimientosRaw = movimientosRes.rows.map((m) => ({
      ...m,
      importe: Math.trunc(Number(m.importe) || 0),
    }));

    const personasById = new Map<string, PersonaCampamento>();
    for (const p of personas) {
      personasById.set(p.id, p);
    }

    const eventosByPedido = new Map<string, RaviolesPedidoEventoRow[]>();
    for (const ev of eventosRaw) {
      const list = eventosByPedido.get(ev.pedido_id) || [];
      list.push(ev);
      eventosByPedido.set(ev.pedido_id, list);
    }

    const movById = new Map<string, MovimientoSaldo>();
    const movsByPersona = new Map<string, MovimientoSaldo[]>();
    const revertidosSet = new Set<string>();

    for (const mov of movimientosRaw) {
      movById.set(mov.id, mov);
      const list = movsByPersona.get(mov.persona_id) || [];
      list.push(mov);
      movsByPersona.set(mov.persona_id, list);
      if (mov.reversion_de_id) {
        revertidosSet.add(mov.reversion_de_id);
      }
    }

    const saldoByPersona = new Map<string, number>();
    for (const [personaId, movs] of movsByPersona.entries()) {
      saldoByPersona.set(personaId, calcularTotalesSaldo(movs).saldoDisponible);
    }

    const pedidosEnriquecidos: RaviolesPedidoAdmin[] = pedidosRaw.map((row) => {
      const normalized: RaviolesPedidoRow = {
        ...row,
        cajas_pollo: Math.trunc(Number(row.cajas_pollo) || 0),
        cajas_verdura: Math.trunc(Number(row.cajas_verdura) || 0),
        precio_caja: Math.trunc(Number(row.precio_caja) || 0),
        credito_caja: Math.trunc(Number(row.credito_caja) || 0),
        total_cajas: Math.trunc(Number(row.total_cajas) || 0),
        importe_total: Math.trunc(Number(row.importe_total) || 0),
        credito_total: Math.trunc(Number(row.credito_total) || 0),
        comprobante_bytes: Math.trunc(Number(row.comprobante_bytes) || 0),
      };

      const persona = normalized.persona_id ? personasById.get(normalized.persona_id) ?? null : null;
      const creditoRevertidoExternamente = Boolean(
        normalized.estado_pago === "APROBADO" &&
          normalized.movimiento_saldo_id &&
          revertidosSet.has(normalized.movimiento_saldo_id),
      );
      return {
        ...normalized,
        persona,
        eventos: eventosByPedido.get(normalized.id) || [],
        movimientoSaldo: normalized.movimiento_saldo_id
          ? movById.get(normalized.movimiento_saldo_id) ?? null
          : null,
        reversionMovimiento: normalized.reversion_movimiento_id
          ? movById.get(normalized.reversion_movimiento_id) ?? null
          : null,
        saldoDisponiblePersona: normalized.persona_id
          ? saldoByPersona.get(normalized.persona_id) ?? 0
          : null,
        creditoRevertidoExternamente,
      };
    });

    const personasEnPedidos = new Set(
      pedidosEnriquecidos.map((p) => p.persona_id).filter((id): id is string => Boolean(id)),
    );

    const historialMovimientos: RaviolesMovimientoHistorialItem[] = movimientosRaw
      .filter((m) => m.categoria === "VENTA_RAVIOLES" || personasEnPedidos.has(m.persona_id))
      .map((m) => {
        const per = personasById.get(m.persona_id);
        return {
          ...m,
          personaNombre: per?.nombre || "",
          personaApellido: per?.apellido || "",
          personaDni: per?.dni || "",
          personaEtapa: per?.etapa_referencia || null,
          estaRevertido: revertidosSet.has(m.id),
        };
      });

    const metricas = calcularMetricasRavioles(pedidosEnriquecidos);

    return {
      ok: true,
      pedidos: pedidosEnriquecidos,
      personas,
      historialMovimientos,
      metricas,
    };
  } catch {
    console.error("[obtenerDashboardRaviolesAction] Error inesperado cargando dashboard.");
    return {
      ok: false,
      error: "Ocurrió un error inesperado al cargar el panel de Ravioles.",
      pedidos: [],
      personas: [],
      historialMovimientos: [],
      metricas: emptyMetricas,
    };
  }
}

// ─── 2. URL firmada temporal (120 s) para comprobante privado ────────────────

export async function obtenerUrlComprobanteRaviolesAction(pedidoIdRaw: string): Promise<
  | { ok: true; signedUrl: string; expiresInSeconds: number }
  | { ok: false; error: string }
> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "Sesión administrativa no autorizada. Volvé a iniciar sesión." };
  }

  if (!esUuidValidoRavioles(pedidoIdRaw)) {
    return { ok: false, error: "Identificador de pedido inválido." };
  }

  const supabase = createCampamentoClient();
  const { data: pedido, error: pedError } = await supabase
    .from("ravioles_pedidos")
    .select("id, comprobante_path")
    .eq("id", pedidoIdRaw.trim())
    .maybeSingle();

  if (pedError || !pedido) {
    return { ok: false, error: "No se encontró el pedido solicitado." };
  }

  const storagePath = validarPathComprobanteRavioles(pedido.comprobante_path);
  if (!storagePath) {
    return {
      ok: false,
      error: "La ruta del comprobante no es válida o no pertenece al prefijo autorizado.",
    };
  }

  const { data, error } = await supabase.storage
    .from(COMPROBANTES_RAVIOLES_BUCKET)
    .createSignedUrl(storagePath, COMPROBANTE_RAVIOLES_SIGNED_URL_TTL_SECONDS);

  if (
    error ||
    !data?.signedUrl ||
    !validarOrigenSignedDownloadUrlRavioles(
      data.signedUrl,
      process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL,
      storagePath,
    )
  ) {
    return {
      ok: false,
      error: "No se pudo generar el enlace temporal del comprobante. Intentá nuevamente.",
    };
  }

  return {
    ok: true,
    signedUrl: data.signedUrl,
    expiresInSeconds: COMPROBANTE_RAVIOLES_SIGNED_URL_TTL_SECONDS,
  };
}

// ─── 3. Resolver identidad estándar (exige coincidencia EXACTA de DNI) ───────

export type ResolverIdentidadRaviolesInput =
  | {
      modo: "VINCULAR_EXISTENTE";
      pedidoId: string;
      responsable: string;
      personaId: string;
    }
  | {
      modo: "CREAR_PERSONA";
      pedidoId: string;
      responsable: string;
      dni: string;
      apellido: string;
      nombre: string;
      etapa?: string | null;
    };

export async function resolverIdentidadPedidoRaviolesAction(
  input: ResolverIdentidadRaviolesInput,
): Promise<{ ok: boolean; error?: string; personaId?: string }> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en Administración General." };
  }

  if (!input || !esUuidValidoRavioles(input.pedidoId)) {
    return { ok: false, error: "Identificador de pedido inválido." };
  }

  const responsable = normalizarResponsable(input.responsable);
  if (!responsable) {
    return { ok: false, error: "Ingresá el nombre del responsable (mínimo 2 caracteres)." };
  }

  const supabase = createCampamentoClient();
  let rpcParams: Record<string, unknown>;

  if (input.modo === "CREAR_PERSONA") {
    const dni = normalizarDniRavioles(input.dni);
    if (!dni) return { ok: false, error: "El DNI ingresado no es válido." };
    const apellido = typeof input.apellido === "string" ? input.apellido.trim() : "";
    const nombre = typeof input.nombre === "string" ? input.nombre.trim() : "";
    if (apellido.length < 1 || apellido.length > 120 || nombre.length < 1 || nombre.length > 120) {
      return { ok: false, error: "Ingresá nombre y apellido válidos para dar de alta la persona." };
    }
    const etapa =
      typeof input.etapa === "string" && input.etapa.trim().length > 0
        ? input.etapa.trim().slice(0, 60)
        : null;
    if (etapa !== null && !esEtapaRaviolesValida(etapa)) {
      return {
        ok: false,
        error: "La etapa seleccionada no es válida. Seleccioná una etapa entre 1ra Etapa y 7ma Etapa.",
      };
    }

    rpcParams = {
      p_pedido_id: input.pedidoId.trim(),
      p_responsable: responsable,
      p_persona_id: null,
      p_crear_persona: true,
      p_dni: dni,
      p_apellido: apellido,
      p_nombre: nombre,
      p_etapa: etapa,
    };
  } else {
    if (!esUuidValidoRavioles(input.personaId)) {
      return { ok: false, error: "Seleccioná una persona válida del padrón." };
    }
    rpcParams = {
      p_pedido_id: input.pedidoId.trim(),
      p_responsable: responsable,
      p_persona_id: input.personaId.trim(),
      p_crear_persona: false,
      p_dni: null,
      p_apellido: null,
      p_nombre: null,
      p_etapa: null,
    };
  }

  const { data, error } = await supabase.rpc("rav_resolver_identidad", rpcParams);
  if (error) {
    console.error("[resolverIdentidadPedidoRaviolesAction] Error ejecutando RPC.");
    return { ok: false, error: "No se pudo resolver la identidad del pedido." };
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row || row.ok !== true) {
    const code = String(row?.error_code || "");
    if (code === "PERSONA_DNI_MISMATCH" || code === "DNI_MISMATCH") {
      return {
        ok: false,
        error:
          "El DNI de la persona seleccionada/creada no coincide exactamente con el DNI del pedido. Si hubo un error de tipeo del animador, usá el flujo explícito de excepción administrativa con motivo.",
      };
    }
    if (code === "PERSONA_YA_EXISTE") {
      return {
        ok: false,
        error: "Ya existe una persona en el padrón con ese DNI. Vinculala directamente en lugar de darla de alta.",
      };
    }
    if (code === "IDENTIDAD_YA_RESUELTA") {
      return {
        ok: false,
        error: "Este pedido ya tiene identidad asignada y no puede reasignarse silenciosamente.",
      };
    }
    if (code === "ESTADO_INVALIDO") {
      return { ok: false, error: "Solo se puede resolver identidad en pedidos pendientes." };
    }
    return { ok: false, error: "No se pudo verificar la identidad del pedido." };
  }

  revalidatePath("/ravioles/admin");
  revalidatePath("/campamento/admin-general");
  return { ok: true, personaId: row.persona_id };
}

// ─── 4. Excepción administrativa explícita de identidad (typo de DNI) ────────

export async function corregirIdentidadExcepcionRaviolesAction(input: {
  pedidoId: string;
  responsable: string;
  personaId: string;
  motivo: string;
}): Promise<{ ok: boolean; error?: string; personaId?: string }> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en Administración General." };
  }

  if (!esUuidValidoRavioles(input?.pedidoId) || !esUuidValidoRavioles(input?.personaId)) {
    return { ok: false, error: "Identificador de pedido o persona inválido." };
  }

  const responsable = normalizarResponsable(input?.responsable);
  if (!responsable) {
    return { ok: false, error: "Ingresá el nombre del responsable (mínimo 2 caracteres)." };
  }

  const motivo = typeof input?.motivo === "string" ? input.motivo.trim() : "";
  if (motivo.length < 10 || motivo.length > 300) {
    return {
      ok: false,
      error: "Ingresá un motivo detallado de la excepción (entre 10 y 300 caracteres).",
    };
  }

  const supabase = createCampamentoClient();
  const { data, error } = await supabase.rpc("rav_corregir_identidad_excepcion", {
    p_pedido_id: input.pedidoId.trim(),
    p_responsable: responsable,
    p_persona_id: input.personaId.trim(),
    p_motivo: motivo,
  });

  if (error) {
    console.error("[corregirIdentidadExcepcionRaviolesAction] Error ejecutando RPC.");
    return { ok: false, error: "No se pudo registrar la excepción de identidad." };
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row || row.ok !== true) {
    const code = String(row?.error_code || "");
    if (code === "USE_STANDARD_LINK") {
      return {
        ok: false,
        error: "El DNI coincide exactamente con el pedido: utilizá la vinculación estándar.",
      };
    }
    if (code === "IDENTIDAD_YA_RESUELTA") {
      return {
        ok: false,
        error:
          "La excepción solo aplica a pedidos con DNI no encontrado. Si un pedido con coincidencia declarada pertenece a otra persona, rechazalo.",
      };
    }
    if (code === "INVALID_MOTIVO") {
      return { ok: false, error: "El motivo debe tener entre 10 y 300 caracteres." };
    }
    return { ok: false, error: "No se pudo aplicar la excepción administrativa de identidad." };
  }

  revalidatePath("/ravioles/admin");
  return { ok: true, personaId: row.persona_id };
}

// ─── 5. Aprobar pedido (acredita saldo atómicamente en `saldos_movimientos`) ─

export async function aprobarPedidoRaviolesAction(input: {
  pedidoId: string;
  responsable: string;
}): Promise<{
  ok: boolean;
  error?: string;
  alreadyApproved?: boolean;
  movimientoId?: string;
  credito?: number;
  nuevoSaldo?: number | null;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en Administración General." };
  }

  if (!esUuidValidoRavioles(input?.pedidoId)) {
    return { ok: false, error: "Identificador de pedido inválido." };
  }

  const responsable = normalizarResponsable(input?.responsable);
  if (!responsable) {
    return { ok: false, error: "Ingresá el nombre del responsable antes de aprobar." };
  }

  const supabase = createCampamentoClient();
  const { data, error } = await supabase.rpc("rav_aprobar_pedido", {
    p_pedido_id: input.pedidoId.trim(),
    p_responsable: responsable,
  });

  if (error) {
    console.error("[aprobarPedidoRaviolesAction] Error ejecutando RPC rav_aprobar_pedido.");
    return { ok: false, error: "No se pudo aprobar el pedido en este momento." };
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row || row.ok !== true) {
    const code = String(row?.error_code || "");
    if (code === "IDENTIDAD_NO_VERIFICADA") {
      return {
        ok: false,
        error:
          "Este pedido no tiene identidad verificada en el padrón. Vinculá o creá la persona antes de aprobar.",
      };
    }
    if (code === "PERSONA_DNI_MISMATCH") {
      return {
        ok: false,
        error:
          "Bloqueo de integridad: el DNI de la persona vinculada difiere del DNI del pedido.",
      };
    }
    if (code === "ESTADO_INVALIDO") {
      return { ok: false, error: "Solo pueden aprobarse pedidos en estado Pendiente." };
    }
    return { ok: false, error: "No se pudo completar la aprobación y acreditación." };
  }

  revalidatePath("/ravioles/admin");
  revalidatePath("/campamento/admin-general");

  return {
    ok: true,
    alreadyApproved: Boolean(row.already_approved),
    movimientoId: row.movimiento_id ?? undefined,
    credito: Number(row.credito) || 0,
    nuevoSaldo: row.nuevo_saldo === null || row.nuevo_saldo === undefined ? null : Number(row.nuevo_saldo),
  };
}

// ─── 6. Rechazar pedido (sin impacto en saldos) ──────────────────────────────

export async function rechazarPedidoRaviolesAction(input: {
  pedidoId: string;
  responsable: string;
  motivo: string;
}): Promise<{ ok: boolean; error?: string; alreadyRejected?: boolean }> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en Administración General." };
  }

  if (!esUuidValidoRavioles(input?.pedidoId)) {
    return { ok: false, error: "Identificador de pedido inválido." };
  }

  const responsable = normalizarResponsable(input?.responsable);
  if (!responsable) {
    return { ok: false, error: "Ingresá el nombre del responsable." };
  }

  const motivo = typeof input?.motivo === "string" ? input.motivo.trim() : "";
  if (motivo.length < 3 || motivo.length > 300) {
    return { ok: false, error: "Ingresá un motivo de rechazo (entre 3 y 300 caracteres)." };
  }

  const supabase = createCampamentoClient();
  const { data, error } = await supabase.rpc("rav_rechazar_pedido", {
    p_pedido_id: input.pedidoId.trim(),
    p_responsable: responsable,
    p_motivo: motivo,
  });

  if (error) {
    console.error("[rechazarPedidoRaviolesAction] Error ejecutando RPC rav_rechazar_pedido.");
    return { ok: false, error: "No se pudo rechazar el pedido." };
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row || row.ok !== true) {
    if (row?.error_code === "ESTADO_INVALIDO") {
      return {
        ok: false,
        error:
          "No se puede rechazar un pedido ya aprobado o revertido. Si necesitás anular un crédito acreditado, utilizá Revertir aprobación.",
      };
    }
    return { ok: false, error: "No se pudo rechazar el pedido." };
  }

  revalidatePath("/ravioles/admin");
  return { ok: true, alreadyRejected: Boolean(row.already_rejected) };
}

// ─── 7. Revertir aprobación (movimiento compensatorio vía RPC existente) ─────

export async function revertirAprobacionRaviolesAction(input: {
  pedidoId: string;
  responsable: string;
  motivo: string;
}): Promise<{
  ok: boolean;
  error?: string;
  alreadyReverted?: boolean;
  reversionMovimientoId?: string;
  nuevoSaldo?: number | null;
}> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en Administración General." };
  }

  if (!esUuidValidoRavioles(input?.pedidoId)) {
    return { ok: false, error: "Identificador de pedido inválido." };
  }

  const responsable = normalizarResponsable(input?.responsable);
  if (!responsable) {
    return { ok: false, error: "Ingresá el nombre del responsable." };
  }

  const motivo = typeof input?.motivo === "string" ? input.motivo.trim() : "";
  if (motivo.length < 3 || motivo.length > 180) {
    return { ok: false, error: "Ingresá un motivo de reversión (entre 3 y 180 caracteres)." };
  }

  const supabase = createCampamentoClient();
  const { data, error } = await supabase.rpc("rav_revertir_aprobacion", {
    p_pedido_id: input.pedidoId.trim(),
    p_responsable: responsable,
    p_motivo: motivo,
  });

  if (error) {
    console.error("[revertirAprobacionRaviolesAction] Error ejecutando RPC rav_revertir_aprobacion.");
    return { ok: false, error: "No se pudo revertir la aprobación del pedido." };
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row || row.ok !== true) {
    const code = String(row?.error_code || "");
    if (code === "RETIRO_YA_REGISTRADO") {
      return {
        ok: false,
        error:
          "No se puede revertir la aprobación de un pedido que figura como RETIRADO. Si fue un error de entrega, anulá primero el retiro desde la pestaña Entrega y Retiro.",
      };
    }
    if (code === "SALDO_INSUFFICIENT_BALANCE_FOR_REVERSAL") {
      return {
        ok: false,
        error:
          "No se puede revertir el crédito porque el saldo disponible actual de la persona es menor al importe acreditado.",
      };
    }
    if (code === "ESTADO_INVALIDO") {
      return { ok: false, error: "Solo pueden revertirse pedidos en estado Aprobado." };
    }
    return { ok: false, error: "No se pudo completar la reversión del crédito." };
  }

  revalidatePath("/ravioles/admin");
  revalidatePath("/campamento/admin-general");

  return {
    ok: true,
    alreadyReverted: Boolean(row.already_reverted),
    reversionMovimientoId: row.reversion_movimiento_id ?? undefined,
    nuevoSaldo: row.nuevo_saldo === null || row.nuevo_saldo === undefined ? null : Number(row.nuevo_saldo),
  };
}

// ─── 8. Registrar / anular retiro (19/12 — independiente del pago) ───────────

export async function registrarRetiroRaviolesAction(input: {
  pedidoId: string;
  retirado: boolean;
  responsable: string;
  observaciones?: string | null;
}): Promise<{ ok: boolean; error?: string; sinCambios?: boolean }> {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    return { ok: false, error: "No autorizado. Iniciá sesión en Administración General." };
  }

  if (!esUuidValidoRavioles(input?.pedidoId)) {
    return { ok: false, error: "Identificador de pedido inválido." };
  }

  const responsable = normalizarResponsable(input?.responsable);
  if (!responsable) {
    return { ok: false, error: "Ingresá el nombre del responsable de entrega." };
  }

  const observaciones =
    typeof input?.observaciones === "string" && input.observaciones.trim().length > 0
      ? input.observaciones.trim().slice(0, 300)
      : null;

  const supabase = createCampamentoClient();
  const { data, error } = await supabase.rpc("rav_registrar_retiro", {
    p_pedido_id: input.pedidoId.trim(),
    p_retirado: Boolean(input.retirado),
    p_responsable: responsable,
    p_observaciones: observaciones,
  });

  if (error) {
    console.error("[registrarRetiroRaviolesAction] Error ejecutando RPC rav_registrar_retiro.");
    return { ok: false, error: "No se pudo actualizar el estado de retiro." };
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row || row.ok !== true) {
    if (row?.error_code === "PAGO_NO_APROBADO") {
      return {
        ok: false,
        error: "Solo se puede marcar como retirado un pedido cuyo pago esté Aprobado.",
      };
    }
    return { ok: false, error: "No se pudo registrar el estado de retiro." };
  }

  revalidatePath("/ravioles/admin");
  return { ok: true, sinCambios: Boolean(row.sin_cambios) };
}
