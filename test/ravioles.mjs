import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

console.log("==========================================================================");
console.log("SUITE DE PRUEBAS — MÓDULO RAVIOLES (DOMINIO, PUBLIC, ADMIN, SALDOS, RETIRO)");
console.log("NOTA: Ejecuta código TypeScript real con fixtures sintéticos (cero PII real).");
console.log("==========================================================================\n");

const projectRoot = process.cwd();
process.env.CAMPAMENTO_SESSION_SECRET = "test-ravioles-secret-key-at-least-32-bytes-long-2026";
process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL = "https://mock-campa.supabase.co";

let mockAdminAuth = false;
let mockAdminPassword = "secret-admin-password-2026";
let mockHeadersMap = new Map([["x-vercel-forwarded-for", "198.51.100.25"]]);

let seq = 1;
function nextUuid() {
  return `88888888-8888-4888-8888-${String(seq++).padStart(12, "0")}`;
}

const db = {
  personas: [],
  pedidos: [],
  eventos: [],
  movimientos: [],
  rateLimits: new Map(),
  storage: new Map(),
  removedStoragePaths: [],
  simulateMissingTable: false,
  simulateDbError: false,
  simulateEventosError: false,
};

function resetState() {
  mockAdminAuth = false;
  mockHeadersMap = new Map([["x-vercel-forwarded-for", "198.51.100.25"]]);
  globalThis.__RAVIOLES_TEST_CLOCK_OFFSET_MS__ = 0;
  delete process.env.CAMPAMENTO_REQUIRE_TRUSTED_IP;
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  process.env.NODE_ENV = "test";

  db.simulateMissingTable = false;
  db.simulateDbError = false;
  db.simulateEventosError = false;
  db.rateLimits.clear();
  db.storage.clear();
  db.removedStoragePaths = [];
  db.pedidos = [];
  db.eventos = [];
  db.movimientos = [];
  db.personas = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      created_at: "2026-04-01T10:00:00.000Z",
      updated_at: "2026-04-01T10:00:00.000Z",
      dni: "41000001",
      apellido: "Sosa",
      nombre: "Camila",
      etapa_referencia: "4ta Etapa",
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      created_at: "2026-04-01T10:05:00.000Z",
      updated_at: "2026-04-01T10:05:00.000Z",
      dni: "41000002",
      apellido: "Ríos",
      nombre: "Tomás",
      etapa_referencia: "5ta Etapa",
    },
    {
      id: "33333333-3333-4333-8333-333333333333",
      created_at: "2026-04-01T10:10:00.000Z",
      updated_at: "2026-04-01T10:10:00.000Z",
      dni: "41000003",
      apellido: "Vega",
      nombre: "Elena",
      etapa_referencia: null,
    },
  ];
}

function getSaldoPersona(personaId) {
  return db.movimientos
    .filter((m) => m.persona_id === personaId)
    .reduce((acc, m) => acc + (m.tipo === "CREDITO" ? m.importe : -m.importe), 0);
}

function makeQuery(table) {
  const filters = [];
  let rangeStart = 0;
  let rangeEnd = Infinity;

  const exec = () => {
    if (db.simulateMissingTable && table === "ravioles_pedidos") {
      return { data: null, error: { code: "42P01", message: 'relation "ravioles_pedidos" does not exist' } };
    }
    if (db.simulateDbError && table === "ravioles_pedidos") {
      return { data: null, error: { code: "08006", message: "connection failure" } };
    }
    if (db.simulateEventosError && table === "ravioles_pedidos_eventos") {
      return { data: null, error: { code: "08006", message: "eventos connection failure" } };
    }
    const source =
      table === "personas"
        ? db.personas
        : table === "ravioles_pedidos"
          ? db.pedidos
          : table === "ravioles_pedidos_eventos"
            ? db.eventos
            : table === "saldos_movimientos"
              ? db.movimientos
              : [];

    let rows = source.filter((r) =>
      filters.every(([op, col, val]) => (op === "eq" ? r[col] === val : r[col] !== val)),
    );
    if (Number.isFinite(rangeEnd)) {
      rows = rows.slice(rangeStart, rangeEnd + 1);
    }
    return { data: rows.map((r) => ({ ...r })), error: null };
  };

  const q = {
    select() {
      return q;
    },
    eq(col, val) {
      filters.push(["eq", col, val]);
      return q;
    },
    neq(col, val) {
      filters.push(["neq", col, val]);
      return q;
    },
    order() {
      return q;
    },
    range(from, to) {
      rangeStart = from;
      rangeEnd = to;
      return q;
    },
    maybeSingle() {
      const res = exec();
      if (res.error) return Promise.resolve({ data: null, error: res.error });
      return Promise.resolve({ data: res.data[0] ?? null, error: null });
    },
    then(resolve, reject) {
      return Promise.resolve(exec()).then(resolve, reject);
    },
  };
  return q;
}

const VALID_RATE_SCOPES = new Set([
  "familia_buscar_dni_ip",
  "familia_buscar_dni_dni",
  "familia_subir_pago_ip",
  "familia_subir_pago_dni",
  "galeria_auth_ip",
  "galeria_auth_slug",
  "ravioles_buscar_dni_ip",
  "ravioles_buscar_dni_dni",
  "ravioles_enviar_ip",
  "ravioles_enviar_dni",
  "ravioles_admin_login_ip",
  "ravioles_admin_login_global",
]);

function handleRpc(name, params) {
  if (name === "campa_check_and_increment_rate_limit") {
    if (!VALID_RATE_SCOPES.has(params.p_scope)) {
      return { data: null, error: { message: "INVALID_RATE_LIMIT_SCOPE" } };
    }
    const key = `${params.p_scope}:${params.p_subject_hash}`;
    const count = (db.rateLimits.get(key) || 0) + 1;
    db.rateLimits.set(key, count);
    const allowed = count <= params.p_max_attempts;
    return {
      data: [{ allowed, remaining: Math.max(0, params.p_max_attempts - count), retry_after_seconds: allowed ? 0 : params.p_block_seconds }],
      error: null,
    };
  }

  if (name === "rav_registrar_pedido") {
    const existing = db.pedidos.find((p) => p.envio_key === params.p_envio_key);
    if (existing) {
      if (existing.comprobante_path !== params.p_comprobante_path) {
        return { data: [{ ok: false, error_code: "ENVIO_KEY_CONFLICT", already_existed: false, pedido_id: null }], error: null };
      }
      return {
        data: [{
          ok: true, error_code: null, already_existed: true, pedido_id: existing.id,
          precio_caja: existing.precio_caja, credito_caja: existing.credito_caja,
          importe_total: existing.importe_total, credito_total: existing.credito_total,
        }],
        error: null,
      };
    }
    if (db.pedidos.some((p) => p.comprobante_sha256 === params.p_comprobante_sha256 && p.estado_pago !== "RECHAZADO")) {
      return { data: [{ ok: false, error_code: "COMPROBANTE_DUPLICADO", already_existed: false, pedido_id: null }], error: null };
    }
    let identidadEstado = "NO_ENCONTRADA";
    let apellido = params.p_apellido;
    let nombre = params.p_nombre;
    let etapa = params.p_etapa || null;
    if (params.p_persona_id) {
      const per = db.personas.find((x) => x.id === params.p_persona_id);
      if (!per) return { data: [{ ok: false, error_code: "PERSONA_NOT_FOUND", already_existed: false, pedido_id: null }], error: null };
      if (per.dni !== params.p_dni) return { data: [{ ok: false, error_code: "PERSONA_DNI_MISMATCH", already_existed: false, pedido_id: null }], error: null };
      identidadEstado = "COINCIDENCIA_DECLARADA";
      apellido = per.apellido;
      nombre = per.nombre;
      etapa = per.etapa_referencia || null;
    } else {
      const perByDni = db.personas.find((x) => x.dni === params.p_dni);
      if (perByDni) {
        etapa = perByDni.etapa_referencia || null;
      }
    }
    const precioCaja = 7000;
    const creditoCaja = 3500;
    const totalCajas = params.p_cajas_pollo + params.p_cajas_verdura;
    const ped = {
      id: nextUuid(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      campania: params.p_campania,
      envio_key: params.p_envio_key,
      dni: params.p_dni,
      persona_id: params.p_persona_id || null,
      identidad_estado: identidadEstado,
      identidad_verificada_por: null,
      identidad_verificada_at: null,
      identidad_excepcion_motivo: null,
      apellido,
      nombre,
      etapa,
      cajas_pollo: params.p_cajas_pollo,
      cajas_verdura: params.p_cajas_verdura,
      precio_caja: precioCaja,
      credito_caja: creditoCaja,
      total_cajas: totalCajas,
      importe_total: totalCajas * precioCaja,
      credito_total: totalCajas * creditoCaja,
      comprobante_path: params.p_comprobante_path,
      comprobante_sha256: params.p_comprobante_sha256,
      comprobante_bytes: params.p_comprobante_bytes,
      comprobante_content_type: params.p_comprobante_content_type,
      estado_pago: "PENDIENTE",
      revisado_por: null,
      revisado_at: null,
      motivo_rechazo: null,
      movimiento_saldo_id: null,
      reversion_movimiento_id: null,
      revertido_por: null,
      revertido_at: null,
      motivo_reversion: null,
      estado_retiro: "PENDIENTE",
      retiro_registrado_por: null,
      retirado_at: null,
      retiro_observaciones: null,
    };
    db.pedidos.push(ped);
    db.eventos.push({ id: db.eventos.length + 1, created_at: ped.created_at, pedido_id: ped.id, tipo: "CREADO", responsable: "formulario-publico", detalle: {} });
    return {
      data: [{ ok: true, error_code: null, already_existed: false, pedido_id: ped.id, precio_caja: precioCaja, credito_caja: creditoCaja, importe_total: ped.importe_total, credito_total: ped.credito_total }],
      error: null,
    };
  }

  if (name === "rav_resolver_identidad") {
    const ped = db.pedidos.find((p) => p.id === params.p_pedido_id);
    if (!ped) return { data: [{ ok: false, error_code: "PEDIDO_NOT_FOUND", persona_id: null }], error: null };
    if (ped.estado_pago !== "PENDIENTE") return { data: [{ ok: false, error_code: "ESTADO_INVALIDO", persona_id: null }], error: null };
    if (ped.identidad_estado !== "NO_ENCONTRADA" || ped.persona_id !== null) {
      return { data: [{ ok: false, error_code: "IDENTIDAD_YA_RESUELTA", persona_id: null }], error: null };
    }
    let targetId = null;
    if (params.p_crear_persona) {
      if (params.p_dni !== ped.dni) return { data: [{ ok: false, error_code: "DNI_MISMATCH", persona_id: null }], error: null };
      const dup = db.personas.find((x) => x.dni === params.p_dni);
      if (dup) return { data: [{ ok: false, error_code: "PERSONA_YA_EXISTE", persona_id: dup.id }], error: null };
      const nueva = {
        id: nextUuid(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        dni: params.p_dni,
        apellido: params.p_apellido,
        nombre: params.p_nombre,
        etapa_referencia: params.p_etapa || null,
      };
      db.personas.push(nueva);
      targetId = nueva.id;
    } else {
      const per = db.personas.find((x) => x.id === params.p_persona_id);
      if (!per) return { data: [{ ok: false, error_code: "PERSONA_NOT_FOUND", persona_id: null }], error: null };
      if (per.dni !== ped.dni) return { data: [{ ok: false, error_code: "PERSONA_DNI_MISMATCH", persona_id: null }], error: null };
      targetId = per.id;
    }
    ped.persona_id = targetId;
    ped.identidad_estado = "VERIFICADA_ADMIN";
    ped.identidad_verificada_por = params.p_responsable;
    ped.identidad_verificada_at = new Date().toISOString();
    return { data: [{ ok: true, error_code: null, persona_id: targetId }], error: null };
  }

  if (name === "rav_corregir_identidad_excepcion") {
    const ped = db.pedidos.find((p) => p.id === params.p_pedido_id);
    if (!ped) return { data: [{ ok: false, error_code: "PEDIDO_NOT_FOUND", persona_id: null }], error: null };
    if (ped.estado_pago !== "PENDIENTE") return { data: [{ ok: false, error_code: "ESTADO_INVALIDO", persona_id: null }], error: null };
    if (ped.identidad_estado !== "NO_ENCONTRADA" || ped.persona_id !== null) {
      return { data: [{ ok: false, error_code: "IDENTIDAD_YA_RESUELTA", persona_id: null }], error: null };
    }
    const per = db.personas.find((x) => x.id === params.p_persona_id);
    if (!per) return { data: [{ ok: false, error_code: "PERSONA_NOT_FOUND", persona_id: null }], error: null };
    if (per.dni === ped.dni) return { data: [{ ok: false, error_code: "USE_STANDARD_LINK", persona_id: per.id }], error: null };
    ped.persona_id = per.id;
    ped.identidad_estado = "EXCEPCION_ADMIN";
    ped.identidad_verificada_por = params.p_responsable;
    ped.identidad_verificada_at = new Date().toISOString();
    ped.identidad_excepcion_motivo = params.p_motivo;
    return { data: [{ ok: true, error_code: null, persona_id: per.id }], error: null };
  }

  if (name === "rav_aprobar_pedido") {
    const ped = db.pedidos.find((p) => p.id === params.p_pedido_id);
    if (!ped) return { data: [{ ok: false, error_code: "PEDIDO_NOT_FOUND", already_approved: false, movimiento_id: null, credito: 0, nuevo_saldo: null }], error: null };
    if (ped.estado_pago === "APROBADO") {
      return { data: [{ ok: true, error_code: null, already_approved: true, movimiento_id: ped.movimiento_saldo_id, credito: ped.credito_total, nuevo_saldo: null }], error: null };
    }
    if (ped.estado_pago !== "PENDIENTE") return { data: [{ ok: false, error_code: "ESTADO_INVALIDO", already_approved: false, movimiento_id: null, credito: 0, nuevo_saldo: null }], error: null };
    if (!ped.persona_id || ped.identidad_estado === "NO_ENCONTRADA") {
      return { data: [{ ok: false, error_code: "IDENTIDAD_NO_VERIFICADA", already_approved: false, movimiento_id: null, credito: 0, nuevo_saldo: null }], error: null };
    }
    const per = db.personas.find((x) => x.id === ped.persona_id);
    if (!per) return { data: [{ ok: false, error_code: "PERSONA_NOT_FOUND", already_approved: false, movimiento_id: null, credito: 0, nuevo_saldo: null }], error: null };
    if (ped.identidad_estado !== "EXCEPCION_ADMIN" && per.dni !== ped.dni) {
      return { data: [{ ok: false, error_code: "PERSONA_DNI_MISMATCH", already_approved: false, movimiento_id: null, credito: 0, nuevo_saldo: null }], error: null };
    }
    const idem = `ravioles:pedido:${ped.id}`;
    let mov = db.movimientos.find((m) => m.idempotency_key === idem);
    if (!mov) {
      mov = {
        id: nextUuid(),
        created_at: new Date().toISOString(),
        persona_id: ped.persona_id,
        tipo: "CREDITO",
        importe: ped.credito_total,
        concepto: `Venta de ravioles: ${ped.total_cajas} caja(s)`,
        categoria: "VENTA_RAVIOLES",
        responsable: params.p_responsable,
        referencia_origen: `ravioles_pedidos:${ped.id}`,
        reversion_de_id: null,
        idempotency_key: idem,
        metadata: { pedido_id: ped.id },
      };
      db.movimientos.push(mov);
    }
    ped.estado_pago = "APROBADO";
    ped.movimiento_saldo_id = mov.id;
    ped.revisado_por = params.p_responsable;
    ped.revisado_at = new Date().toISOString();
    return { data: [{ ok: true, error_code: null, already_approved: false, movimiento_id: mov.id, credito: ped.credito_total, nuevo_saldo: getSaldoPersona(ped.persona_id) }], error: null };
  }

  if (name === "rav_rechazar_pedido") {
    const ped = db.pedidos.find((p) => p.id === params.p_pedido_id);
    if (!ped) return { data: [{ ok: false, error_code: "PEDIDO_NOT_FOUND", already_rejected: false }], error: null };
    if (ped.estado_pago === "RECHAZADO") return { data: [{ ok: true, error_code: null, already_rejected: true }], error: null };
    if (ped.estado_pago !== "PENDIENTE") return { data: [{ ok: false, error_code: "ESTADO_INVALIDO", already_rejected: false }], error: null };
    ped.estado_pago = "RECHAZADO";
    ped.revisado_por = params.p_responsable;
    ped.revisado_at = new Date().toISOString();
    ped.motivo_rechazo = params.p_motivo;
    return { data: [{ ok: true, error_code: null, already_rejected: false }], error: null };
  }

  if (name === "rav_revertir_aprobacion") {
    const ped = db.pedidos.find((p) => p.id === params.p_pedido_id);
    if (!ped) return { data: [{ ok: false, error_code: "PEDIDO_NOT_FOUND", already_reverted: false, reversion_movimiento_id: null, nuevo_saldo: null }], error: null };
    if (ped.estado_pago === "REVERTIDO") return { data: [{ ok: true, error_code: null, already_reverted: true, reversion_movimiento_id: ped.reversion_movimiento_id, nuevo_saldo: null }], error: null };
    if (ped.estado_pago !== "APROBADO" || !ped.movimiento_saldo_id) return { data: [{ ok: false, error_code: "ESTADO_INVALIDO", already_reverted: false, reversion_movimiento_id: null, nuevo_saldo: null }], error: null };
    const existingRev = db.movimientos.find((m) => m.reversion_de_id === ped.movimiento_saldo_id && m.persona_id === ped.persona_id);
    if (ped.estado_retiro === "RETIRADO" && !existingRev) {
      return { data: [{ ok: false, error_code: "RETIRO_YA_REGISTRADO", already_reverted: false, reversion_movimiento_id: null, nuevo_saldo: null }], error: null };
    }
    let revMov = existingRev;
    if (!revMov) {
      const saldo = getSaldoPersona(ped.persona_id);
      if (saldo < ped.credito_total) {
        return { data: [{ ok: false, error_code: "SALDO_INSUFFICIENT_BALANCE_FOR_REVERSAL", already_reverted: false, reversion_movimiento_id: null, nuevo_saldo: saldo }], error: null };
      }
      revMov = {
        id: nextUuid(),
        created_at: new Date().toISOString(),
        persona_id: ped.persona_id,
        tipo: "DEBITO",
        importe: ped.credito_total,
        concepto: `Reversión: ${params.p_motivo}`,
        categoria: "VENTA_RAVIOLES",
        responsable: params.p_responsable,
        referencia_origen: `ravioles_pedidos:${ped.id}`,
        reversion_de_id: ped.movimiento_saldo_id,
        idempotency_key: `rev:${ped.movimiento_saldo_id}`,
        metadata: {},
      };
      db.movimientos.push(revMov);
    }
    ped.estado_pago = "REVERTIDO";
    ped.reversion_movimiento_id = revMov.id;
    ped.revertido_por = params.p_responsable;
    ped.revertido_at = new Date().toISOString();
    ped.motivo_reversion = params.p_motivo;
    return { data: [{ ok: true, error_code: null, already_reverted: false, reversion_movimiento_id: revMov.id, nuevo_saldo: getSaldoPersona(ped.persona_id) }], error: null };
  }

  if (name === "rav_registrar_retiro") {
    const ped = db.pedidos.find((p) => p.id === params.p_pedido_id);
    if (!ped) return { data: [{ ok: false, error_code: "PEDIDO_NOT_FOUND", sin_cambios: false }], error: null };
    if (params.p_retirado) {
      if (ped.estado_retiro === "RETIRADO") return { data: [{ ok: true, error_code: null, sin_cambios: true }], error: null };
      if (ped.estado_pago !== "APROBADO") return { data: [{ ok: false, error_code: "PAGO_NO_APROBADO", sin_cambios: false }], error: null };
      ped.estado_retiro = "RETIRADO";
      ped.retiro_registrado_por = params.p_responsable;
      ped.retirado_at = new Date().toISOString();
    } else {
      if (ped.estado_retiro === "PENDIENTE") return { data: [{ ok: true, error_code: null, sin_cambios: true }], error: null };
      ped.estado_retiro = "PENDIENTE";
      ped.retiro_registrado_por = null;
      ped.retirado_at = null;
    }
    return { data: [{ ok: true, error_code: null, sin_cambios: false }], error: null };
  }

  return { data: null, error: { message: `Unknown RPC ${name}` } };
}

globalThis.__RAVIOLES_TEST_STATE__ = {
  getAdminAuth: () => mockAdminAuth,
  loginAdmin: (pwd) => {
    if (pwd.trim() === mockAdminPassword) {
      mockAdminAuth = true;
      return { ok: true };
    }
    return { ok: false, error: "Contraseña incorrecta." };
  },
  getHeaders: () => mockHeadersMap,
  createClient: () => ({
    from: (table) => makeQuery(table),
    rpc: (name, params) => Promise.resolve(handleRpc(name, params)),
    storage: {
      from: (bucket) => ({
        createSignedUploadUrl: async (filePath) => ({
          data: {
            signedUrl: `https://mock-campa.supabase.co/storage/v1/object/upload/sign/${bucket}/${filePath}?token=mock`,
            token: "mock",
            path: filePath,
          },
          error: null,
        }),
        createSignedUrl: async (filePath, ttl) => ({
          data: {
            signedUrl: `https://mock-campa.supabase.co/storage/v1/object/sign/${bucket}/${filePath}?ttl=${ttl}`,
          },
          error: null,
        }),
        info: async (filePath) => {
          const buf = db.storage.get(filePath);
          if (!buf) return { data: null, error: { status: 404 } };
          return { data: { size: buf.length }, error: null };
        },
        download: async (filePath) => {
          const buf = db.storage.get(filePath);
          if (!buf) return { data: null, error: { status: 404 } };
          return { data: buf, error: null };
        },
        remove: async (paths) => {
          for (const p of paths) {
            db.storage.delete(p);
            db.removedStoragePaths.push(p);
          }
          return { error: null };
        },
      }),
    },
  }),
};

// Mock hooks para Next.js y Supabase en Node.js
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/headers") return { url: "mock:next-headers", shortCircuit: true };
    if (specifier === "next/cache") return { url: "mock:next-cache", shortCircuit: true };
    if (specifier === "@/lib/supabase/campamento") return { url: "mock:supabase-campa", shortCircuit: true };
    if (specifier === "@/app/campamento/actions/admin-general-auth") return { url: "mock:admin-auth", shortCircuit: true };
    if (specifier.startsWith("@/")) {
      const rel = specifier.slice(2);
      const target = path.resolve(projectRoot, "src", rel + (rel.endsWith(".ts") ? "" : ".ts"));
      return { url: pathToFileURL(target).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:next-headers") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function headers() { const m = globalThis.__RAVIOLES_TEST_STATE__.getHeaders(); return { get: (k) => m.get(k.toLowerCase()) ?? null }; }`,
      };
    }
    if (url === "mock:next-cache") {
      return { format: "module", shortCircuit: true, source: `export function revalidatePath() {}` };
    }
    if (url === "mock:supabase-campa") {
      return { format: "module", shortCircuit: true, source: `export function createCampamentoClient() { return globalThis.__RAVIOLES_TEST_STATE__.createClient(); }` };
    }
    if (url === "mock:admin-auth") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function verificarAdminGeneralSession() { return globalThis.__RAVIOLES_TEST_STATE__.getAdminAuth(); }
export async function loginAdminGeneral(password) { return globalThis.__RAVIOLES_TEST_STATE__.loginAdmin(password); }`,
      };
    }
    return nextLoad(url, context);
  },
});

const domain = await import(pathToFileURL(path.resolve(projectRoot, "src/lib/ravioles/domain.ts")).href);
const storageLib = await import(pathToFileURL(path.resolve(projectRoot, "src/lib/ravioles/comprobante-storage.ts")).href);
const config = await import(pathToFileURL(path.resolve(projectRoot, "src/config/ravioles.ts")).href);
const publicActions = await import(pathToFileURL(path.resolve(projectRoot, "src/app/ravioles/actions/public-actions.ts")).href);
const adminActions = await import(pathToFileURL(path.resolve(projectRoot, "src/app/ravioles/actions/admin-actions.ts")).href);

function makeJpegFixture(tag = "1") {
  const buf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]), Buffer.from(`comprobante-ravioles-${tag}`)]);
  return {
    buffer: buf,
    meta: {
      nombre: `comp-${tag}.jpg`,
      tipoDeclarado: "image/jpeg",
      tamanoBytes: buf.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
      cabeceraHex: buf.subarray(0, 16).toString("hex"),
    },
  };
}

let passed = 0;
async function test(name, fn) {
  resetState();
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

// 1. Reglas comerciales puras, cantidades y fecha de cierre
await test("1. Reglas comerciales ($7.000 venta / $3.500 crédito), cantidades y cierre 14/12/2026", () => {
  const resumen = domain.calcularResumenPedidoRavioles(3, 4);
  assert.equal(resumen.totalCajas, 7);
  assert.equal(resumen.importeTotal, 49000);
  assert.equal(resumen.creditoTotal, 24500);

  assert.equal(domain.validarCantidadesRavioles(0, 0).ok, false);
  assert.equal(domain.validarCantidadesRavioles(-1, 2).ok, false);
  assert.equal(domain.validarCantidadesRavioles(1.5, 0).ok, false);
  assert.equal(domain.validarCantidadesRavioles(201, 0).ok, false);
  assert.equal(domain.validarCantidadesRavioles(true, 1).ok, false);
  assert.equal(domain.validarCantidadesRavioles(0, 1).ok, true);

  assert.equal(config.estaCerradaVentaRavioles(Date.parse("2026-12-14T23:59:58-03:00")), false);
  assert.equal(config.estaCerradaVentaRavioles(Date.parse("2026-12-15T00:00:01-03:00")), true);
});

// 2. Consulta pública por DNI (encontrado, inexistente, DTO mínimo sin UUID ni saldo, rate limit)
await test("2. Búsqueda por DNI expone DTO mínimo (sin UUID/saldo) y aplica rate limiting dual", async () => {
  const found = await publicActions.buscarAnimadorRaviolesPorDni("41.000.001");
  assert.equal(found.ok, true);
  assert.equal(found.animador.encontrado, true);
  assert.equal(found.animador.nombre, "Camila");
  assert.equal(found.animador.apellido, "Sosa");
  assert.equal("id" in found.animador, false, "Jamás debe exponer persona.id");
  assert.equal("saldo" in found.animador, false, "Jamás debe exponer saldo");

  const notFound = await publicActions.buscarAnimadorRaviolesPorDni("49999999");
  assert.equal(notFound.ok, true);
  assert.equal(notFound.animador.encontrado, false);
  assert.ok(notFound.animador.identityToken.length > 20);

  // Superar rate limit por DNI (6 intentos en 10 min)
  for (let i = 0; i < 5; i++) {
    const r = await publicActions.buscarAnimadorRaviolesPorDni("41000001");
    assert.equal(r.ok, true);
  }
  const blocked = await publicActions.buscarAnimadorRaviolesPorDni("41000001");
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /demasiados intentos/i);

  // Modo no-productivo sin IP confiable -> límite degradado por DNI (3) + bucket anti-enumeración global (5)
  mockHeadersMap = new Map();
  for (let i = 0; i < 3; i++) {
    assert.equal((await publicActions.buscarAnimadorRaviolesPorDni("41000002")).ok, true);
  }
  assert.equal((await publicActions.buscarAnimadorRaviolesPorDni("41000002")).ok, false);
});

// 2B. Punto 1: Etapa exclusivamente desde personas.etapa_referencia (ignora etapa del cliente)
await test("2B. Si DNI existe en padrón, etapa sale EXCLUSIVAMENTE de etapa_referencia (ignora cliente)", async () => {
  // Caso A: persona con etapa_referencia = "4ta Etapa", cliente intenta inyectar "1ra Etapa"
  const l1 = await publicActions.buscarAnimadorRaviolesPorDni("41000001");
  const jpg1 = makeJpegFixture("etapa-override");
  const prep1 = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000001",
    identityToken: l1.animador.identityToken,
    identidadConfirmada: true,
    etapa: "1ra Etapa",
    cajasPollo: 1,
    cajasVerdura: 0,
    archivo: jpg1.meta,
  });
  assert.equal(prep1.ok, true);
  const path1 = prep1.signedUploadUrl.split("/comprobantes-campa/")[1].split("?")[0];
  db.storage.set(path1, jpg1.buffer);
  const conf1 = await publicActions.confirmarPedidoRavioles(prep1.uploadAuthToken);
  assert.equal(conf1.ok, true);
  const saved1 = db.pedidos.find((p) => p.id === conf1.pedidoId);
  assert.equal(saved1.etapa, "4ta Etapa", "Debe usar exclusivamente etapa_referencia del padrón");

  // Caso B: persona existente en padrón con etapa_referencia = NULL, cliente intenta inyectar "7ma Etapa"
  const l3 = await publicActions.buscarAnimadorRaviolesPorDni("41000003");
  assert.equal(l3.ok, true);
  assert.equal(l3.animador.encontrado, true);
  assert.equal(l3.animador.etapa, null);
  const jpg3 = makeJpegFixture("etapa-null");
  const prep3 = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000003",
    identityToken: l3.animador.identityToken,
    identidadConfirmada: true,
    etapa: "7ma Etapa",
    cajasPollo: 2,
    cajasVerdura: 0,
    archivo: jpg3.meta,
  });
  assert.equal(prep3.ok, true);
  const path3 = prep3.signedUploadUrl.split("/comprobantes-campa/")[1].split("?")[0];
  db.storage.set(path3, jpg3.buffer);
  const conf3 = await publicActions.confirmarPedidoRavioles(prep3.uploadAuthToken);
  assert.equal(conf3.ok, true);
  const saved3 = db.pedidos.find((p) => p.id === conf3.pedidoId);
  assert.equal(saved3.etapa, null, "Con etapa_referencia NULL en padrón jamás debe aceptar etapa del cliente");
});

// 2C. Punto 2: En producción exige IP confiable (fail-closed) y sin IP confiable frena enumeración de DNIs distintos
await test("2C. Producción exige IP confiable (fail-closed) y sin IP frena enumeración de DNIs distintos", async () => {
  mockHeadersMap = new Map([["x-forwarded-for", "203.0.113.99"]]); // cabecera inyectable NO confiable

  // En producción (NODE_ENV=production o VERCEL_ENV=production o VERCEL=1) -> fail-closed inmediato
  process.env.NODE_ENV = "production";
  const prodBlocked = await publicActions.buscarAnimadorRaviolesPorDni("41000001");
  assert.equal(prodBlocked.ok, false);
  assert.match(prodBlocked.error, /origen de red/i);

  process.env.NODE_ENV = "test";
  process.env.VERCEL_ENV = "production";
  assert.equal((await publicActions.buscarAnimadorRaviolesPorDni("41000001")).ok, false);

  delete process.env.VERCEL_ENV;
  process.env.VERCEL = "1";
  assert.equal((await publicActions.buscarAnimadorRaviolesPorDni("41000001")).ok, false);

  // En entorno no productivo sin IP confiable: intentar enumerar >5 DNIs distintos debe bloquearse
  delete process.env.VERCEL;
  for (let i = 1; i <= 5; i++) {
    const res = await publicActions.buscarAnimadorRaviolesPorDni(`4500000${i}`);
    assert.equal(res.ok, true, `Intento ${i} en dev sin IP dentro del tope`);
  }
  const enumBlocked = await publicActions.buscarAnimadorRaviolesPorDni("45000006");
  assert.equal(enumBlocked.ok, false, "Intento 6 con DNI distinto sin IP confiable debe bloquear enumeración");
  assert.match(enumBlocked.error, /demasiados intentos/i);
});

// 2D. Punto 3: Protección contra fuerza bruta en login administrativo
await test("2D. Login administrativo Ravioles aplica rate limiting por IP, global y fail-closed en producción", async () => {
  // 5 intentos fallidos desde la misma IP -> 6to bloqueado (incluso con contraseña correcta)
  for (let i = 0; i < 5; i++) {
    const r = await adminActions.loginAdminRaviolesAction("clave-incorrecta");
    assert.equal(r.ok, false);
    assert.match(r.error, /incorrecta/i);
  }
  const locked = await adminActions.loginAdminRaviolesAction(mockAdminPassword);
  assert.equal(locked.ok, false, "Debe bloquear fuerza bruta tras 5 intentos en la misma IP");
  assert.match(locked.error, /demasiados intentos/i);

  // Desde otra IP confiable con clave correcta -> éxito
  mockHeadersMap = new Map([["x-vercel-forwarded-for", "198.51.100.77"]]);
  const okLogin = await adminActions.loginAdminRaviolesAction(mockAdminPassword);
  assert.equal(okLogin.ok, true);

  // En producción sin IP confiable -> fail-closed
  mockHeadersMap = new Map();
  process.env.NODE_ENV = "production";
  const prodNoIp = await adminActions.loginAdminRaviolesAction(mockAdminPassword);
  assert.equal(prodNoIp.ok, false);
  assert.match(prodNoIp.error, /origen de red/i);
});

// 3. Intento de manipulación de precios desde el cliente rechazado explícitamente
await test("3. Rechaza cualquier intento de manipular precios, importes o créditos desde el cliente", async () => {
  const lookup = await publicActions.buscarAnimadorRaviolesPorDni("41000001");
  const jpg = makeJpegFixture("price");

  for (const badField of ["precioCaja", "creditoCaja", "importeTotal", "creditoTotal", "monto", "precio_caja"]) {
    const res = await publicActions.prepararSubidaComprobanteRavioles({
      dni: "41000001",
      identityToken: lookup.animador.identityToken,
      identidadConfirmada: true,
      cajasPollo: 2,
      cajasVerdura: 1,
      archivo: jpg.meta,
      [badField]: 1,
    });
    assert.equal(res.ok, false, `Debe rechazar campo manipulado ${badField}`);
    assert.match(res.error, /precios ni importes/i);
  }
});

// 4. Confirmación obligatoria de identidad, token inválido y cierre por fecha
await test("4. Exige confirmación explícita de identidad, token válido y respeta fecha de cierre", async () => {
  const lookup = await publicActions.buscarAnimadorRaviolesPorDni("41000001");
  const jpg = makeJpegFixture("conf");

  const noConf = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000001",
    identityToken: lookup.animador.identityToken,
    identidadConfirmada: false,
    cajasPollo: 1,
    cajasVerdura: 0,
    archivo: jpg.meta,
  });
  assert.equal(noConf.ok, false);

  const badTok = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000001",
    identityToken: lookup.animador.identityToken + "tamper",
    identidadConfirmada: true,
    cajasPollo: 1,
    cajasVerdura: 0,
    archivo: jpg.meta,
  });
  assert.equal(badTok.ok, false);

  // Simular fecha posterior al 14/12/2026
  globalThis.__RAVIOLES_TEST_CLOCK_OFFSET_MS__ = Date.parse("2026-12-16T10:00:00-03:00") - Date.now();
  const closedLookup = await publicActions.buscarAnimadorRaviolesPorDni("41000001");
  assert.equal(closedLookup.ok, false);
  assert.match(closedLookup.error, /cerró el 14\/12\/2026/i);
});

// 5. Validación de comprobante inválido, archivo adulterado en Storage y limpieza de huérfano
await test("5. Rechaza comprobantes inválidos, detecta archivo adulterado en Storage y limpia huérfano", async () => {
  const lookup = await publicActions.buscarAnimadorRaviolesPorDni("41000001");

  // Extensión no permitida (.svg)
  const badExt = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000001",
    identityToken: lookup.animador.identityToken,
    identidadConfirmada: true,
    cajasPollo: 1,
    cajasVerdura: 0,
    archivo: { nombre: "evil.svg", tipoDeclarado: "image/svg+xml", tamanoBytes: 500, sha256: "a".repeat(64), cabeceraHex: "3c7376673e20202020202020" },
  });
  assert.equal(badExt.ok, false);

  // Magic bytes falsos declarados como .jpg
  const fakeJpg = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000001",
    identityToken: lookup.animador.identityToken,
    identidadConfirmada: true,
    cajasPollo: 1,
    cajasVerdura: 0,
    archivo: { nombre: "fake.jpg", tipoDeclarado: "image/jpeg", tamanoBytes: 500, sha256: "a".repeat(64), cabeceraHex: Buffer.from("<html>not jpeg!!").toString("hex") },
  });
  assert.equal(fakeJpg.ok, false);

  // Preparación válida pero el cliente sube bytes distintos a los autorizados -> falla SHA-256 y borra huérfano
  const jpg = makeJpegFixture("tampered");
  const prep = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000001",
    identityToken: lookup.animador.identityToken,
    identidadConfirmada: true,
    cajasPollo: 1,
    cajasVerdura: 0,
    archivo: jpg.meta,
  });
  assert.equal(prep.ok, true);
  const uploadedPath = prep.signedUploadUrl.split("/comprobantes-campa/")[1].split("?")[0];
  assert.match(uploadedPath, storageLib.AUTHORIZED_RAVIOLES_STORAGE_PATH_REGEX);

  // Simular subida de bytes alterados de igual tamaño
  const tamperedBuf = Buffer.from(jpg.buffer);
  tamperedBuf[tamperedBuf.length - 1] ^= 0xff;
  db.storage.set(uploadedPath, tamperedBuf);

  const confirmBad = await publicActions.confirmarPedidoRavioles(prep.uploadAuthToken);
  assert.equal(confirmBad.ok, false);
  assert.match(confirmBad.error, /huella criptográfica/i);
  // Validación estricta de origen y path en URLs firmadas (upload y download)
  assert.equal(
    storageLib.validarOrigenSignedUploadUrlRavioles(
      "https://mock-campa.supabase.co/storage/v1/object/upload/sign/comprobantes-campa/ravioles/1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.jpg?token=1",
      "https://mock-campa.supabase.co",
      "ravioles/1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.jpg",
    ),
    true,
  );
  assert.equal(
    storageLib.validarOrigenSignedUploadUrlRavioles(
      "https://evil.example.com/storage/v1/object/upload/sign/comprobantes-campa/ravioles/1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.jpg?token=1",
      "https://mock-campa.supabase.co",
      "ravioles/1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.jpg",
    ),
    false,
  );
  assert.equal(
    storageLib.validarOrigenSignedUploadUrlRavioles(
      "https://mock-campa.supabase.co/storage/v1/object/upload/sign/comprobantes-campa/ravioles/1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.jpg?token=1",
      undefined,
    ),
    false,
    "Sin NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL debe fallar cerrado",
  );
  assert.equal(
    storageLib.validarOrigenSignedDownloadUrlRavioles(
      "https://mock-campa.supabase.co/storage/v1/object/sign/comprobantes-campa/familias/1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.jpg?token=1",
      "https://mock-campa.supabase.co",
      "ravioles/1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.jpg",
    ),
    false,
  );
});

// 6. Flujo público completo (padrón + DNI inexistente), duplicado de comprobante e idempotencia
await test("6. Registro completo (padrón y DNI inexistente), duplicado de comprobante e idempotencia sin acreditar", async () => {
  // Caso A: en padrón (3 pollo + 4 verdura = $49.000 / $24.500)
  const l1 = await publicActions.buscarAnimadorRaviolesPorDni("41000001");
  const jpg1 = makeJpegFixture("ok1");
  const prep1 = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000001",
    identityToken: l1.animador.identityToken,
    identidadConfirmada: true,
    cajasPollo: 3,
    cajasVerdura: 4,
    archivo: jpg1.meta,
  });
  assert.equal(prep1.ok, true);
  assert.equal(prep1.resumenServidor.importeTotal, 49000);
  assert.equal(prep1.resumenServidor.creditoTotal, 24500);
  const path1 = prep1.signedUploadUrl.split("/comprobantes-campa/")[1].split("?")[0];
  db.storage.set(path1, jpg1.buffer);

  const conf1 = await publicActions.confirmarPedidoRavioles(prep1.uploadAuthToken);
  assert.equal(conf1.ok, true);
  assert.equal(conf1.importeTotal, 49000);
  assert.equal(conf1.creditoTotal, 24500);
  assert.equal(conf1.identidadEstado, "COINCIDENCIA_DECLARADA");
  assert.equal(db.movimientos.length, 0, "NO se debe acreditar saldo al enviar el formulario");

  // Reintento idempotente con mismo pedido y comprobante -> yaRegistrado
  const prep1Retry = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000001",
    identityToken: l1.animador.identityToken,
    identidadConfirmada: true,
    cajasPollo: 3,
    cajasVerdura: 4,
    archivo: jpg1.meta,
  });
  assert.equal(prep1Retry.ok, true);
  assert.equal(prep1Retry.yaRegistrado, true);
  assert.equal(prep1Retry.pedidoId, conf1.pedidoId);

  // Mismo comprobante usado por otro animador -> bloqueado
  const l2 = await publicActions.buscarAnimadorRaviolesPorDni("41000002");
  const prepDup = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000002",
    identityToken: l2.animador.identityToken,
    identidadConfirmada: true,
    cajasPollo: 1,
    cajasVerdura: 0,
    archivo: jpg1.meta,
  });
  assert.equal(prepDup.ok, false);
  assert.match(prepDup.error, /ya fue cargado/i);

  // Caso B: DNI inexistente en padrón -> solo admite etapas 1ra a 7ma (rechaza "Animadores"/"Coordinación")
  assert.deepEqual(Array.from(config.ETAPAS_RAVIOLES), [
    "1ra Etapa",
    "2da Etapa",
    "3ra Etapa",
    "4ta Etapa",
    "5ta Etapa",
    "6ta Etapa",
    "7ma Etapa",
  ]);
  const l3 = await publicActions.buscarAnimadorRaviolesPorDni("49123456");
  assert.equal(l3.animador.encontrado, false);
  const jpg2 = makeJpegFixture("unmatched");
  const prepInvalidEtapa = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "49123456",
    identityToken: l3.animador.identityToken,
    identidadConfirmada: true,
    apellido: "Ledesma",
    nombre: "Bruno",
    etapa: "Animadores",
    cajasPollo: 2,
    cajasVerdura: 0,
    archivo: jpg2.meta,
  });
  assert.equal(prepInvalidEtapa.ok, false);
  assert.match(prepInvalidEtapa.error, /1ra Etapa y 7ma Etapa/i);

  const prep2 = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "49123456",
    identityToken: l3.animador.identityToken,
    identidadConfirmada: true,
    apellido: "Ledesma",
    nombre: "Bruno",
    etapa: "6ta Etapa",
    cajasPollo: 2,
    cajasVerdura: 0,
    archivo: jpg2.meta,
  });
  assert.equal(prep2.ok, true);
  const path2 = prep2.signedUploadUrl.split("/comprobantes-campa/")[1].split("?")[0];
  db.storage.set(path2, jpg2.buffer);
  const conf2 = await publicActions.confirmarPedidoRavioles(prep2.uploadAuthToken);
  assert.equal(conf2.ok, true);
  assert.equal(conf2.identidadEstado, "NO_ENCONTRADA");
  assert.equal(db.movimientos.length, 0);
});

// 7. Protección administrativa en todas las Server Actions de admin
await test("7. Todas las Server Actions administrativas rechazan sesiones no autenticadas", async () => {
  mockAdminAuth = false;
  const fakeId = "11111111-1111-4111-8111-111111111111";
  assert.equal((await adminActions.obtenerDashboardRaviolesAction()).ok, false);
  assert.equal((await adminActions.obtenerUrlComprobanteRaviolesAction(fakeId)).ok, false);
  assert.equal((await adminActions.aprobarPedidoRaviolesAction({ pedidoId: fakeId, responsable: "Admin" })).ok, false);
  assert.equal((await adminActions.rechazarPedidoRaviolesAction({ pedidoId: fakeId, responsable: "Admin", motivo: "Test" })).ok, false);
  assert.equal((await adminActions.revertirAprobacionRaviolesAction({ pedidoId: fakeId, responsable: "Admin", motivo: "Test" })).ok, false);
  assert.equal((await adminActions.registrarRetiroRaviolesAction({ pedidoId: fakeId, retirado: true, responsable: "Admin" })).ok, false);
  assert.equal((await adminActions.resolverIdentidadPedidoRaviolesAction({ modo: "VINCULAR_EXISTENTE", pedidoId: fakeId, responsable: "Admin", personaId: fakeId })).ok, false);
  assert.equal((await adminActions.corregirIdentidadExcepcionRaviolesAction({ pedidoId: fakeId, responsable: "Admin", personaId: fakeId, motivo: "Motivo suficientemente largo" })).ok, false);
});

// 8. Aprobación, doble aprobación idempotente, rechazo, reversión compensatoria y retiro
await test("8. Aprobación con crédito, doble aprobación idempotente, rechazo, reversión y retiro", async () => {
  // Crear 2 pedidos: uno en padrón (41000001) y uno sin padrón (49000001)
  const l1 = await publicActions.buscarAnimadorRaviolesPorDni("41000001");
  const jpg1 = makeJpegFixture("adm1");
  const p1 = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000001", identityToken: l1.animador.identityToken, identidadConfirmada: true,
    cajasPollo: 3, cajasVerdura: 4, archivo: jpg1.meta,
  });
  db.storage.set(p1.signedUploadUrl.split("/comprobantes-campa/")[1].split("?")[0], jpg1.buffer);
  const c1 = await publicActions.confirmarPedidoRavioles(p1.uploadAuthToken);

  const l2 = await publicActions.buscarAnimadorRaviolesPorDni("49000001");
  const jpg2 = makeJpegFixture("adm2");
  const p2 = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "49000001", identityToken: l2.animador.identityToken, identidadConfirmada: true,
    apellido: "Paz", nombre: "Mateo", etapa: "2da Etapa", cajasPollo: 1, cajasVerdura: 1, archivo: jpg2.meta,
  });
  db.storage.set(p2.signedUploadUrl.split("/comprobantes-campa/")[1].split("?")[0], jpg2.buffer);
  const c2 = await publicActions.confirmarPedidoRavioles(p2.uploadAuthToken);

  mockAdminAuth = true;

  // URL firmada temporal de comprobante (120s)
  const signed = await adminActions.obtenerUrlComprobanteRaviolesAction(c1.pedidoId);
  assert.equal(signed.ok, true);
  assert.equal(signed.expiresInSeconds, 120);
  assert.match(signed.signedUrl, /\/ravioles\//);

  // Pedido 2 (NO_ENCONTRADA) no puede aprobarse hasta verificar identidad
  const apprBlocked = await adminActions.aprobarPedidoRaviolesAction({ pedidoId: c2.pedidoId, responsable: "Sol C." });
  assert.equal(apprBlocked.ok, false);
  assert.match(apprBlocked.error, /identidad verificada/i);

  // Intentar vincular pedido 2 a persona con DNI distinto -> rechazado
  const badLink = await adminActions.resolverIdentidadPedidoRaviolesAction({
    modo: "VINCULAR_EXISTENTE", pedidoId: c2.pedidoId, responsable: "Sol C.",
    personaId: "11111111-1111-4111-8111-111111111111",
  });
  assert.equal(badLink.ok, false);
  assert.match(badLink.error, /no coincide/i);

  // Intentar crear persona con DNI distinto -> rechazado
  const badCreate = await adminActions.resolverIdentidadPedidoRaviolesAction({
    modo: "CREAR_PERSONA", pedidoId: c2.pedidoId, responsable: "Sol C.",
    dni: "49000099", apellido: "Paz", nombre: "Mateo",
  });
  assert.equal(badCreate.ok, false);

  // Crear persona con DNI exacto -> OK
  const goodCreate = await adminActions.resolverIdentidadPedidoRaviolesAction({
    modo: "CREAR_PERSONA", pedidoId: c2.pedidoId, responsable: "Sol C.",
    dni: "49000001", apellido: "Paz", nombre: "Mateo", etapa: "2da Etapa",
  });
  assert.equal(goodCreate.ok, true);

  // Retiro bloqueado antes de aprobar pago
  const retPre = await adminActions.registrarRetiroRaviolesAction({ pedidoId: c1.pedidoId, retirado: true, responsable: "Mesa Retiro" });
  assert.equal(retPre.ok, false);

  // Aprobar pedido 1 -> acredita $24.500 exactamente una vez
  const appr1 = await adminActions.aprobarPedidoRaviolesAction({ pedidoId: c1.pedidoId, responsable: "Sol C." });
  assert.equal(appr1.ok, true);
  assert.equal(appr1.alreadyApproved, false);
  assert.equal(appr1.credito, 24500);
  assert.equal(appr1.nuevoSaldo, 24500);

  // Doble aprobación -> idempotente, NO duplica crédito
  const appr1Dup = await adminActions.aprobarPedidoRaviolesAction({ pedidoId: c1.pedidoId, responsable: "Sol C." });
  assert.equal(appr1Dup.ok, true);
  assert.equal(appr1Dup.alreadyApproved, true);
  assert.equal(getSaldoPersona("11111111-1111-4111-8111-111111111111"), 24500);
  assert.equal(db.movimientos.length, 1);

  // Retiro habilitado en APROBADO; mientras esté RETIRADO no se permite revertir sin anular retiro antes
  assert.equal((await adminActions.registrarRetiroRaviolesAction({ pedidoId: c1.pedidoId, retirado: true, responsable: "Mesa Retiro" })).ok, true);
  const revBlockedByRetiro = await adminActions.revertirAprobacionRaviolesAction({ pedidoId: c1.pedidoId, responsable: "Sol C.", motivo: "Intento con retiro activo" });
  assert.equal(revBlockedByRetiro.ok, false, "No debe revertir un pedido con retiro activo");
  assert.match(revBlockedByRetiro.error, /retirado/i);

  // Al anular retiro, ya permite revertir
  assert.equal((await adminActions.registrarRetiroRaviolesAction({ pedidoId: c1.pedidoId, retirado: false, responsable: "Mesa Retiro" })).ok, true);

  // Rechazar pedido 2 -> sin movimiento de saldo
  const rej2 = await adminActions.rechazarPedidoRaviolesAction({ pedidoId: c2.pedidoId, responsable: "Sol C.", motivo: "Comprobante borroso" });
  assert.equal(rej2.ok, true);
  assert.equal(db.movimientos.length, 1);

  // Revertir pedido 1 -> genera débito compensatorio sin borrar el crédito original
  const rev1 = await adminActions.revertirAprobacionRaviolesAction({ pedidoId: c1.pedidoId, responsable: "Sol C.", motivo: "Transferencia rebotada" });
  assert.equal(rev1.ok, true);
  assert.equal(rev1.nuevoSaldo, 0);
  assert.equal(db.movimientos.length, 2, "Debe conservar el crédito original y sumar el débito compensatorio");
  assert.equal(db.movimientos[1].tipo, "DEBITO");
  assert.equal(db.movimientos[1].reversion_de_id, db.movimientos[0].id);

  // Retiro bloqueado tras reversión
  assert.equal((await adminActions.registrarRetiroRaviolesAction({ pedidoId: c1.pedidoId, retirado: true, responsable: "Mesa Retiro" })).ok, false);
});

// 9. Excepción administrativa de identidad y métricas/agrupación de retiro
await test("9. Excepción administrativa auditada, métricas y agrupación operativa de retiro 19/12", async () => {
  const l = await publicActions.buscarAnimadorRaviolesPorDni("41000099"); // typo de 41000002
  const jpg = makeJpegFixture("exc");
  const p = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000099", identityToken: l.animador.identityToken, identidadConfirmada: true,
    apellido: "Ríos", nombre: "Tomás", etapa: "5ta Etapa", cajasPollo: 2, cajasVerdura: 3, archivo: jpg.meta,
  });
  db.storage.set(p.signedUploadUrl.split("/comprobantes-campa/")[1].split("?")[0], jpg.buffer);
  const c = await publicActions.confirmarPedidoRavioles(p.uploadAuthToken);

  mockAdminAuth = true;
  // Motivo corto rechazado
  const shortMot = await adminActions.corregirIdentidadExcepcionRaviolesAction({
    pedidoId: c.pedidoId, responsable: "Sol C.",
    personaId: "22222222-2222-4222-8222-222222222222", motivo: "corto",
  });
  assert.equal(shortMot.ok, false);

  // Excepción válida -> EXCEPCION_ADMIN y permite aprobar
  const okExc = await adminActions.corregirIdentidadExcepcionRaviolesAction({
    pedidoId: c.pedidoId, responsable: "Sol C.",
    personaId: "22222222-2222-4222-8222-222222222222",
    motivo: "Error de tipeo en los últimos dos dígitos verificado con comprobante",
  });
  assert.equal(okExc.ok, true);
  assert.equal((await adminActions.aprobarPedidoRaviolesAction({ pedidoId: c.pedidoId, responsable: "Sol C." })).ok, true);

  const dash = await adminActions.obtenerDashboardRaviolesAction();
  assert.equal(dash.ok, true);
  assert.equal(dash.metricas.totalPedidos, 1);
  assert.equal(dash.metricas.cajasPolloAprobadas, 2);
  assert.equal(dash.metricas.cajasVerduraAprobadas, 3);
  assert.equal(dash.metricas.totalCajasAprobadas, 5);
  assert.equal(dash.metricas.recaudacionAprobada, 35000);
  assert.equal(dash.metricas.creditosGenerados, 17500);
  assert.equal(dash.historialMovimientos.length, 1);

  const retiros = domain.agruparRetirosPorAnimador(dash.pedidos);
  assert.equal(retiros.length, 1);
  assert.equal(retiros[0].totalCajasAprobadas, 5);
  assert.equal(retiros[0].todosRetirados, false);
});

// 10. Detección exacta de migración pendiente (42P01) sin enmascarar otros errores de BD
await test("10. Distingue migración pendiente (42P01) de otros errores de BD en dashboard", async () => {
  mockAdminAuth = true;
  db.simulateMissingTable = true;
  const pend = await adminActions.obtenerDashboardRaviolesAction();
  assert.equal(pend.ok, true);
  assert.equal(pend.migracionPendiente, true);

  db.simulateMissingTable = false;
  db.simulateDbError = true;
  const err = await adminActions.obtenerDashboardRaviolesAction();
  assert.equal(err.ok, false);
  assert.equal(Boolean(err.migracionPendiente), false);

  // Error en tabla de eventos (bitácora) NO se oculta silenciosamente
  db.simulateDbError = false;
  db.simulateEventosError = true;
  const evErr = await adminActions.obtenerDashboardRaviolesAction();
  assert.equal(evErr.ok, false);
  assert.match(evErr.error, /bitácora/i);
});

// 11. Limpieza de huérfano nunca borra comprobante ya vinculado + detección de reversión externa en Saldos
await test("11. Protección de comprobante confirmado, reenvío tras rechazo y detección de reversión externa", async () => {
  const l1 = await publicActions.buscarAnimadorRaviolesPorDni("41000001");
  const jpg = makeJpegFixture("protected");
  const prep = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000001", identityToken: l1.animador.identityToken, identidadConfirmada: true,
    cajasPollo: 1, cajasVerdura: 1, archivo: jpg.meta,
  });
  const storedPath = prep.signedUploadUrl.split("/comprobantes-campa/")[1].split("?")[0];
  db.storage.set(storedPath, jpg.buffer);
  const conf = await publicActions.confirmarPedidoRavioles(prep.uploadAuthToken);
  assert.equal(conf.ok, true);

  // Cancelar con el token de un pedido ya confirmado NO debe borrar el archivo en Storage
  await publicActions.cancelarSubidaComprobanteRavioles(prep.uploadAuthToken);
  assert.equal(db.storage.has(storedPath), true, "Jamás debe borrar un comprobante confirmado");

  // Aprobar y simular reversión directa desde Saldos General -> dashboard la señala para sincronizar
  mockAdminAuth = true;
  const appr = await adminActions.aprobarPedidoRaviolesAction({ pedidoId: conf.pedidoId, responsable: "Sol C." });
  assert.equal(appr.ok, true);
  db.movimientos.push({
    id: nextUuid(),
    created_at: new Date().toISOString(),
    persona_id: "11111111-1111-4111-8111-111111111111",
    tipo: "DEBITO",
    importe: 7000,
    concepto: "Reversión directa desde Saldos General",
    categoria: "VENTA_RAVIOLES",
    responsable: "Tesoreria",
    referencia_origen: `ravioles_pedidos:${conf.pedidoId}`,
    reversion_de_id: appr.movimientoId,
    idempotency_key: `rev:${appr.movimientoId}`,
    metadata: {},
  });

  const dash = await adminActions.obtenerDashboardRaviolesAction();
  assert.equal(dash.ok, true);
  assert.equal(dash.pedidos[0].creditoRevertidoExternamente, true);

  // Reenvío exacto de un pedido RECHAZADO no devuelve yaRegistrado=true engañosamente
  const l2 = await publicActions.buscarAnimadorRaviolesPorDni("41000002");
  const jpgRej = makeJpegFixture("rej-retry");
  const pRej = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000002", identityToken: l2.animador.identityToken, identidadConfirmada: true,
    cajasPollo: 1, cajasVerdura: 0, archivo: jpgRej.meta,
  });
  db.storage.set(pRej.signedUploadUrl.split("/comprobantes-campa/")[1].split("?")[0], jpgRej.buffer);
  const cRej = await publicActions.confirmarPedidoRavioles(pRej.uploadAuthToken);
  await adminActions.rechazarPedidoRaviolesAction({ pedidoId: cRej.pedidoId, responsable: "Sol C.", motivo: "Comprobante borroso" });
  const retryRejected = await publicActions.prepararSubidaComprobanteRavioles({
    dni: "41000002", identityToken: l2.animador.identityToken, identidadConfirmada: true,
    cajasPollo: 1, cajasVerdura: 0, archivo: jpgRej.meta,
  });
  assert.equal(retryRejected.ok, false);
  assert.match(retryRejected.error, /rechazado/i);
});

console.log(`\n✅ TODAS LAS PRUEBAS UNITARIAS E INTEGRACIÓN RAVIOLES PASARON (${passed}/14 casos)`);
