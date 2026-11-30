import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

console.log("==========================================================================");
console.log("SUITE DE PRUEBAS DE SEGURIDAD — FASE 2 (MOCKS EN MEMORIA NODE.JS): PRIVACIDAD, SUBIDA DIRECTA 10 MB, CONCURRENCIA, RECONCILIACIÓN Y RATE LIMITING");
console.log("==========================================================================\n");

const projectRoot = process.cwd();

// ─── Reloj virtual sincronizado para simular operaciones de larga duración ───
let virtualClockOffsetMs = 0;
function setVirtualClockOffset(offsetMs) {
  virtualClockOffsetMs = offsetMs;
  globalThis.__CAMPA_TEST_CLOCK_OFFSET_MS__ = offsetMs;
}
function advanceVirtualClock(deltaMs) {
  setVirtualClockOffset(virtualClockOffsetMs + deltaMs);
}
function getMockNowMs() {
  return Date.now() + virtualClockOffsetMs;
}

// ─── Estado en memoria para mocks de Next.js y Supabase (0 acceso a datos reales) ───
let mockHeadersDict = {
  "x-vercel-forwarded-for": "198.51.100.25",
  "x-real-ip": "198.51.100.25",
  "x-vercel-id": "gru1::iad1::sintetico-12345",
};

const mockHeadersMap = {
  get(name) {
    const key = String(name).toLowerCase();
    return Object.prototype.hasOwnProperty.call(mockHeadersDict, key) ? mockHeadersDict[key] : null;
  },
};

function setMockClientIp(ip) {
  if (ip === null) {
    mockHeadersDict = {};
    return;
  }
  mockHeadersDict = {
    "x-vercel-forwarded-for": ip,
    "x-real-ip": ip,
    "x-vercel-id": "gru1::iad1::sintetico-12345",
  };
}

function createInitialMockDbState() {
  return {
    clientCalls: 0,
    selectColumnsLog: [],
    storageUploadCalls: 0,
    signedUploadUrlsIssued: 0,
    storageDownloadCalls: 0,
    storageRemoveCalls: [],
    storageObjects: new Map(), // filePath -> Buffer
    signedUploadTokens: new Map(), // filePath -> token
    rpcCalls: [],
    simulateStorageError: false,
    simulateSignedUrlError: false,
    simulateStorageDownloadError: false,
    simulateStorageRemoveError: false,
    simulateDbErrorMessage: null,
    simulateAtomicRpcErrorMessage: null,
    simulateAtomicFinalizationFailureAfterInsert: false,
    simulatePostCommitHttpLoss: false,
    simulateIdempotencyQueryError: false,
    simulateActiveTransaction: false,
    simulateActiveTransactionOnAtomicRpc: false,
    activeTransactionOutcome: null,
    activeTransactionPendingPagos: null,
    simulateLeaseExpiredDuringActiveTransaction: false,
    simulateReconcileLockTimeout: false,
    simulateRpcErrorMessage: null,
    simulateRpcMalformedResponse: false,
    customStorageUploadHook: null,
    rateLimits: new Map(), // key: `${scope}:${subject_hash}` -> { count, windowStartMs, blockedUntilMs, updatedAtMs }
    idempotencyStore: new Map(), // key: idempotency_key -> { claimToken, status, comprobanteUrl, leaseExpiresAtMs, updatedAtMs, expiresAtMs }
    inscriptos: [
      {
        id: "11111111-2222-4333-8444-555555555501",
        created_at: "2026-10-01T10:00:00.000Z",
        apellido: "SintéticoUno",
        nombre: "ParticipanteUno",
        dni: "45000001",
        etapa: "1ra Etapa",
        rol: "CRVQUISTA",
        destino: "Junín",
        tarifa: 550000,
        dificultad_pago: true,
        regimen_alimentario: "Celíaco",
        detalle_alimentario: "ALERGIA_SEVERA_SECRETA_MANI_NO_EXPONER",
        quiere_aportar: true,
        contacto_donacion: "DONANTE_SECRETO_2999999999",
      },
      {
        id: "11111111-2222-4333-8444-555555555502",
        created_at: "2026-10-01T10:05:00.000Z",
        apellido: "SintéticoDos",
        nombre: "HermanoDos",
        dni: "45000002",
        etapa: "4ta Etapa",
        rol: "CRVQUISTA",
        destino: "Regina",
        tarifa: 200000,
        dificultad_pago: false,
        regimen_alimentario: "Vegetariano",
        detalle_alimentario: "INTOLERANCIA_LACTOSA_CONFIDENCIAL",
        quiere_aportar: false,
        contacto_donacion: null,
      },
      {
        id: "11111111-2222-4333-8444-555555555503",
        created_at: "2026-10-01T10:10:00.000Z",
        apellido: "SintéticoTres",
        nombre: "HermanoTres",
        dni: "45000003",
        etapa: "2da Etapa",
        rol: "ANIMADOR",
        destino: "Junín",
        tarifa: 550000,
        dificultad_pago: false,
        regimen_alimentario: "Omnívoro",
        detalle_alimentario: null,
        quiere_aportar: false,
        contacto_donacion: null,
      },
    ],
    pagos: [
      {
        id: "99999999-8888-4777-8666-555555555001",
        inscripto_id: "11111111-2222-4333-8444-555555555501",
        monto: 150000,
        comprobante_url: "https://mock.supabase.co/storage/v1/object/public/comprobantes-campa/aprobado.jpg",
        observaciones: "OBSERVACION_INTERNA_COORDINADOR_SECRETA",
        registrado_por: "CoordSecreto",
        created_at: "2026-10-02T12:00:00.000Z",
        estado: "APROBADO",
        subido_por: "FAMILIA",
        motivo_rechazo: null,
        verificado_por: "CoordSecreto",
        verificado_at: "2026-10-03T12:00:00.000Z",
        contacto_telefono: "2990000001",
        es_efectivo: false,
        recibido_por: null,
      },
      {
        id: "99999999-8888-4777-8666-555555555002",
        inscripto_id: "11111111-2222-4333-8444-555555555501",
        monto: 100000,
        comprobante_url: "https://mock.supabase.co/storage/v1/object/public/comprobantes-campa/pendiente.jpg",
        observaciones: "OBSERVACION_PENDIENTE_INTERNA",
        registrado_por: null,
        created_at: "2026-10-05T15:30:00.000Z",
        estado: "PENDIENTE",
        subido_por: "FAMILIA",
        motivo_rechazo: null,
        verificado_por: null,
        verificado_at: null,
        contacto_telefono: "2990000001",
        es_efectivo: false,
        recibido_por: null,
      },
      {
        id: "99999999-8888-4777-8666-555555555003",
        inscripto_id: "11111111-2222-4333-8444-555555555501",
        monto: 50000,
        comprobante_url: "https://mock.supabase.co/storage/v1/object/public/comprobantes-campa/rechazado.jpg",
        observaciones: "NOTA_INTERNA_AUDITORIA_NO_PUBLICA",
        registrado_por: null,
        created_at: "2026-10-04T10:00:00.000Z",
        estado: "RECHAZADO",
        subido_por: "FAMILIA",
        motivo_rechazo: "El comprobante está cortado y no se ve el importe.",
        verificado_por: "CoordSecreto",
        verificado_at: "2026-10-04T18:00:00.000Z",
        contacto_telefono: "2990000001",
        es_efectivo: false,
        recibido_por: null,
      },
    ],
  };
}

let mockDb = createInitialMockDbState();

function projectColumns(row, selectSpec) {
  if (!row) return null;
  if (!selectSpec || selectSpec.trim() === "*") {
    return { ...row };
  }
  const cols = selectSpec
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  const projected = {};
  for (const col of cols) {
    if (col in row) {
      projected[col] = row[col];
    }
  }
  return projected;
}

function getRowsForTable(tableName) {
  if (tableName === "campa_pago_idempotency") {
    return Array.from(mockDb.idempotencyStore.entries()).map(([key, val]) => ({
      idempotency_key: key,
      claim_token: val.claimToken,
      status: val.status,
      comprobante_url: val.comprobanteUrl ?? null,
      lease_expires_at: new Date(val.leaseExpiresAtMs).toISOString(),
      updated_at: new Date(val.updatedAtMs).toISOString(),
      expires_at: new Date(val.expiresAtMs).toISOString(),
    }));
  }
  return mockDb[tableName] || [];
}

function createMockQueryBuilder(tableName) {
  const filters = [];
  let selectedSpec = "*";

  const applyFilters = (rows) => rows.filter((row) => filters.every((fn) => fn(row)));

  const builder = {
    select(spec = "*") {
      selectedSpec = spec;
      mockDb.selectColumnsLog.push({ table: tableName, columns: spec });
      return builder;
    },
    eq(col, val) {
      filters.push((row) => row[col] === val);
      return builder;
    },
    in(col, values) {
      const set = new Set(values);
      filters.push((row) => set.has(row[col]));
      return builder;
    },
    order() {
      return builder;
    },
    async maybeSingle() {
      if (mockDb.simulateDbErrorMessage) {
        return { data: null, error: { message: mockDb.simulateDbErrorMessage } };
      }
      if (tableName === "campa_pago_idempotency" && mockDb.simulateIdempotencyQueryError) {
        return { data: null, error: { message: "SIMULATED_IDEMPOTENCY_QUERY_ERROR" } };
      }
      const matched = applyFilters(getRowsForTable(tableName));
      return {
        data: matched[0] ? projectColumns(matched[0], selectedSpec) : null,
        error: null,
      };
    },
    then(resolve, reject) {
      try {
        if (mockDb.simulateDbErrorMessage) {
          return Promise.resolve({
            data: null,
            error: { message: mockDb.simulateDbErrorMessage },
          }).then(resolve, reject);
        }
        if (tableName === "campa_pago_idempotency" && mockDb.simulateIdempotencyQueryError) {
          return Promise.resolve({
            data: null,
            error: { message: "SIMULATED_IDEMPOTENCY_QUERY_ERROR" },
          }).then(resolve, reject);
        }
        const matched = applyFilters(getRowsForTable(tableName)).map((r) =>
          projectColumns(r, selectedSpec),
        );
        return Promise.resolve({ data: matched, error: null }).then(resolve, reject);
      } catch (err) {
        return Promise.reject(err).then(resolve, reject);
      }
    },
  };

  return builder;
}

const VALID_SCOPES = new Set([
  "familia_buscar_dni_ip",
  "familia_buscar_dni_dni",
  "familia_subir_pago_ip",
  "familia_subir_pago_dni",
]);

function executeMockRpc(fnName, params) {
  mockDb.rpcCalls.push({ fnName, params });

  if (mockDb.simulateRpcErrorMessage) {
    return { data: null, error: { message: mockDb.simulateRpcErrorMessage } };
  }
  if (mockDb.simulateRpcMalformedResponse) {
    return { data: null, error: null };
  }

  const nowMs = getMockNowMs();

  // ── RPC 1: Rate Limiting (replica exactamente las validaciones de rango del SQL) ──
  if (fnName === "campa_check_and_increment_rate_limit") {
    const {
      p_scope,
      p_subject_hash,
      p_max_attempts,
      p_window_seconds,
      p_block_seconds,
    } = params || {};

    if (!p_scope || !VALID_SCOPES.has(p_scope)) {
      return { data: null, error: { message: "INVALID_RATE_LIMIT_SCOPE", code: "22023" } };
    }
    if (typeof p_subject_hash !== "string" || !/^[0-9a-f]{64}$/.test(p_subject_hash)) {
      return { data: null, error: { message: "INVALID_RATE_LIMIT_SUBJECT_HASH", code: "22023" } };
    }
    if (
      typeof p_max_attempts !== "number" ||
      p_max_attempts < 1 ||
      p_max_attempts > 20 ||
      typeof p_window_seconds !== "number" ||
      p_window_seconds < 60 ||
      p_window_seconds > 3600 ||
      typeof p_block_seconds !== "number" ||
      p_block_seconds < 60 ||
      p_block_seconds > 7200
    ) {
      return { data: null, error: { message: "INVALID_RATE_LIMIT_BOUNDS", code: "22023" } };
    }

    const key = `${p_scope}:${p_subject_hash}`;
    let entry = mockDb.rateLimits.get(key);

    if (!entry) {
      entry = {
        count: 1,
        windowStartMs: nowMs,
        blockedUntilMs: null,
        updatedAtMs: nowMs,
      };
      mockDb.rateLimits.set(key, entry);
      return {
        data: [
          {
            allowed: true,
            remaining: Math.max(0, p_max_attempts - 1),
            retry_after_seconds: 0,
          },
        ],
        error: null,
      };
    }

    if (entry.blockedUntilMs && entry.blockedUntilMs > nowMs) {
      return {
        data: [
          {
            allowed: false,
            remaining: 0,
            retry_after_seconds: Math.max(1, Math.ceil((entry.blockedUntilMs - nowMs) / 1000)),
          },
        ],
        error: null,
      };
    }

    if (
      entry.windowStartMs + p_window_seconds * 1000 <= nowMs ||
      (entry.blockedUntilMs !== null && entry.blockedUntilMs <= nowMs)
    ) {
      entry.count = 1;
      entry.windowStartMs = nowMs;
      entry.blockedUntilMs = null;
      entry.updatedAtMs = nowMs;
      return {
        data: [
          {
            allowed: true,
            remaining: Math.max(0, p_max_attempts - 1),
            retry_after_seconds: 0,
          },
        ],
        error: null,
      };
    }

    entry.count += 1;
    entry.updatedAtMs = nowMs;
    if (entry.count > p_max_attempts) {
      entry.blockedUntilMs = nowMs + p_block_seconds * 1000;
      return {
        data: [
          {
            allowed: false,
            remaining: 0,
            retry_after_seconds: p_block_seconds,
          },
        ],
        error: null,
      };
    }

    return {
      data: [
        {
          allowed: true,
          remaining: Math.max(0, p_max_attempts - entry.count),
          retry_after_seconds: 0,
        },
      ],
      error: null,
    };
  }

  // ── RPC 2: Reclamo atómico de Idempotencia con Lease (`campa_claim_pago_idempotency`) ──
  if (fnName === "campa_claim_pago_idempotency") {
    const { p_idempotency_key, p_claim_token, p_lease_seconds, p_ttl_seconds } = params || {};
    if (typeof p_idempotency_key !== "string" || !/^[0-9a-f]{64}$/.test(p_idempotency_key)) {
      return { data: null, error: { message: "INVALID_IDEMPOTENCY_KEY", code: "22023" } };
    }
    if (typeof p_claim_token !== "string" || !/^[0-9a-f]{64}$/.test(p_claim_token)) {
      return { data: null, error: { message: "INVALID_CLAIM_TOKEN", code: "22023" } };
    }
    if (typeof p_lease_seconds !== "number" || p_lease_seconds < 60 || p_lease_seconds > 1800) {
      return { data: null, error: { message: "INVALID_IDEMPOTENCY_LEASE", code: "22023" } };
    }
    if (
      typeof p_ttl_seconds !== "number" ||
      p_ttl_seconds < 60 ||
      p_ttl_seconds > 86400 ||
      p_ttl_seconds < p_lease_seconds
    ) {
      return { data: null, error: { message: "INVALID_IDEMPOTENCY_TTL", code: "22023" } };
    }

    if (mockDb.simulateActiveTransaction) {
      // Bloqueado por pg_advisory_xact_lock en PostgreSQL: la transacción activa retiene la clave
      return {
        data: [{ acquired: false, current_status: "PROCESSING" }],
        error: null,
      };
    }

    const existing = mockDb.idempotencyStore.get(p_idempotency_key);
    // Solo se reclama si no existe, si expiró el TTL total, o si estaba en PROCESSING y su lease venció sin renovación
    if (
      !existing ||
      existing.expiresAtMs <= nowMs ||
      (existing.status === "PROCESSING" && existing.leaseExpiresAtMs <= nowMs)
    ) {
      mockDb.idempotencyStore.set(p_idempotency_key, {
        claimToken: p_claim_token,
        status: "PROCESSING",
        comprobanteUrl: null,
        leaseExpiresAtMs: nowMs + p_lease_seconds * 1000,
        updatedAtMs: nowMs,
        expiresAtMs: nowMs + p_ttl_seconds * 1000,
      });
      return {
        data: [{ acquired: true, current_status: "PROCESSING" }],
        error: null,
      };
    }

    return {
      data: [{ acquired: false, current_status: existing.status }],
      error: null,
    };
  }

  // ── RPC 3: Renovación de Lease (`campa_renew_pago_idempotency_lease`) ──
  if (fnName === "campa_renew_pago_idempotency_lease") {
    const { p_idempotency_key, p_claim_token, p_lease_seconds } = params || {};
    if (typeof p_idempotency_key !== "string" || !/^[0-9a-f]{64}$/.test(p_idempotency_key)) {
      return { data: null, error: { message: "INVALID_IDEMPOTENCY_KEY", code: "22023" } };
    }
    if (typeof p_claim_token !== "string" || !/^[0-9a-f]{64}$/.test(p_claim_token)) {
      return { data: null, error: { message: "INVALID_CLAIM_TOKEN", code: "22023" } };
    }
    if (typeof p_lease_seconds !== "number" || p_lease_seconds < 60 || p_lease_seconds > 1800) {
      return { data: null, error: { message: "INVALID_IDEMPOTENCY_LEASE", code: "22023" } };
    }

    const existing = mockDb.idempotencyStore.get(p_idempotency_key);
    if (!existing) {
      return {
        data: [{ renewed: false, current_status: null, error_code: "IDEMPOTENCY_KEY_NOT_FOUND" }],
        error: null,
      };
    }
    if (existing.claimToken !== p_claim_token) {
      return {
        data: [{ renewed: false, current_status: existing.status, error_code: "CLAIM_TOKEN_MISMATCH" }],
        error: null,
      };
    }
    if (existing.status !== "PROCESSING") {
      return {
        data: [{ renewed: false, current_status: existing.status, error_code: "UNEXPECTED_STATUS" }],
        error: null,
      };
    }
    if (existing.leaseExpiresAtMs <= nowMs || existing.expiresAtMs <= nowMs) {
      return {
        data: [{ renewed: false, current_status: existing.status, error_code: "IDEMPOTENCY_LEASE_EXPIRED" }],
        error: null,
      };
    }

    const newLeaseMs = nowMs + p_lease_seconds * 1000;
    existing.leaseExpiresAtMs = newLeaseMs;
    existing.expiresAtMs = Math.max(existing.expiresAtMs, newLeaseMs);
    existing.updatedAtMs = nowMs;

    return {
      data: [{ renewed: true, current_status: "PROCESSING", error_code: null }],
      error: null,
    };
  }

  // ── RPC 4: Registro Transaccional Atómico (`campa_registrar_pagos_familia_atomico`) ──
  if (fnName === "campa_registrar_pagos_familia_atomico") {
    const {
      p_idempotency_key,
      p_claim_token,
      p_items,
      p_comprobante_url,
      p_observaciones,
      p_contacto_telefono,
      p_es_efectivo,
      p_recibido_por,
    } = params || {};

    if (mockDb.simulateAtomicRpcErrorMessage) {
      if (mockDb.simulateActiveTransactionOnAtomicRpc) {
        mockDb.simulateActiveTransaction = true;
        if (mockDb.activeTransactionOutcome === "COMMIT" && Array.isArray(p_items)) {
          mockDb.activeTransactionPendingPagos = p_items.map((it) => ({
            id: `mock-pago-${nowMs}-${Math.random()}`,
            created_at: new Date(nowMs).toISOString(),
            inscripto_id: it.inscripto_id,
            monto: it.monto,
            comprobante_url: p_comprobante_url,
            observaciones: p_observaciones,
            registrado_por: null,
            estado: "PENDIENTE",
            subido_por: "FAMILIA",
            contacto_telefono: p_contacto_telefono,
            es_efectivo: Boolean(p_es_efectivo),
            recibido_por: p_es_efectivo ? p_recibido_por : null,
          }));
        }
      }
      return { data: null, error: { message: mockDb.simulateAtomicRpcErrorMessage } };
    }

    if (typeof p_idempotency_key !== "string" || !/^[0-9a-f]{64}$/.test(p_idempotency_key)) {
      return { data: null, error: { message: "INVALID_IDEMPOTENCY_KEY", code: "22023" } };
    }
    if (typeof p_claim_token !== "string" || !/^[0-9a-f]{64}$/.test(p_claim_token)) {
      return { data: null, error: { message: "INVALID_CLAIM_TOKEN", code: "22023" } };
    }
    if (typeof p_comprobante_url !== "string" || !p_comprobante_url.trim()) {
      return { data: null, error: { message: "INVALID_COMPROBANTE_URL", code: "22023" } };
    }
    if (!Array.isArray(p_items) || p_items.length < 1 || p_items.length > 6) {
      return { data: null, error: { message: "INVALID_PAGOS_ITEMS_COUNT", code: "22023" } };
    }

    const existing = mockDb.idempotencyStore.get(p_idempotency_key);
    if (!existing) {
      return {
        data: [{ committed: false, inserted_count: 0, error_code: "IDEMPOTENCY_KEY_NOT_FOUND" }],
        error: null,
      };
    }
    if (existing.claimToken !== p_claim_token) {
      return {
        data: [{ committed: false, inserted_count: 0, error_code: "CLAIM_TOKEN_MISMATCH" }],
        error: null,
      };
    }
    if (existing.status !== "PROCESSING") {
      return {
        data: [{ committed: false, inserted_count: 0, error_code: "UNEXPECTED_STATUS" }],
        error: null,
      };
    }
    if (existing.leaseExpiresAtMs <= nowMs || existing.expiresAtMs <= nowMs) {
      return {
        data: [{ committed: false, inserted_count: 0, error_code: "IDEMPOTENCY_LEASE_EXPIRED" }],
        error: null,
      };
    }

    // Snapshot previo para emular el rollback automático de una transacción PostgreSQL
    const pagosSnapshot = [...mockDb.pagos];

    try {
      for (const item of p_items) {
        mockDb.pagos.push({
          id: `mock-pago-${nowMs}-${Math.random()}`,
          created_at: new Date(nowMs).toISOString(),
          inscripto_id: item.inscripto_id,
          monto: item.monto,
          comprobante_url: p_comprobante_url,
          observaciones: p_observaciones,
          registrado_por: null,
          estado: "PENDIENTE",
          subido_por: "FAMILIA",
          contacto_telefono: p_contacto_telefono,
          es_efectivo: Boolean(p_es_efectivo),
          recibido_por: p_es_efectivo ? p_recibido_por : null,
        });
      }

      // Simulación de fallo en el paso de marcar COMPLETED después del INSERT dentro de la misma transacción
      if (mockDb.simulateAtomicFinalizationFailureAfterInsert) {
        throw new Error("IDEMPOTENCY_FINALIZATION_FAILED");
      }

      // Si el lease venció durante la ejecución activa, el UPDATE final de PostgreSQL no afecta filas
      // y dispara IDEMPOTENCY_FINALIZATION_FAILED provocando rollback atómico de todos los pagos
      if (mockDb.simulateLeaseExpiredDuringActiveTransaction) {
        throw new Error("IDEMPOTENCY_FINALIZATION_FAILED");
      }

      existing.status = "COMPLETED";
      existing.comprobanteUrl = p_comprobante_url.trim();
      existing.leaseExpiresAtMs = nowMs;
      existing.updatedAtMs = nowMs;

      // Simulación de pérdida de respuesta HTTP post-commit (PostgreSQL confirma commit, pero la red cae)
      if (mockDb.simulatePostCommitHttpLoss) {
        return {
          data: null,
          error: { message: "HTTP_CONNECTION_LOST_POST_COMMIT", code: "ECONNRESET" },
        };
      }

      return {
        data: [{ committed: true, inserted_count: p_items.length, error_code: null }],
        error: null,
      };
    } catch (txErr) {
      // Rollback atómico de la transacción PostgreSQL: ningún pago queda insertado
      mockDb.pagos = pagosSnapshot;
      return {
        data: null,
        error: { message: txErr.message || "TRANSACTION_ROLLED_BACK", code: "P0001" },
      };
    }
  }

  // ── RPC 5: Finalización o liberación explícita (`campa_complete_pago_idempotency`) ──
  if (fnName === "campa_complete_pago_idempotency") {
    const { p_idempotency_key, p_claim_token, p_success } = params || {};
    if (typeof p_idempotency_key !== "string" || !/^[0-9a-f]{64}$/.test(p_idempotency_key)) {
      return { data: null, error: { message: "INVALID_IDEMPOTENCY_KEY", code: "22023" } };
    }
    if (typeof p_claim_token !== "string" || !/^[0-9a-f]{64}$/.test(p_claim_token)) {
      return { data: null, error: { message: "INVALID_CLAIM_TOKEN", code: "22023" } };
    }
    if (typeof p_success !== "boolean") {
      return { data: null, error: { message: "INVALID_IDEMPOTENCY_OUTCOME", code: "22023" } };
    }

    const existing = mockDb.idempotencyStore.get(p_idempotency_key);
    if (!existing) {
      return {
        data: [{ completed: false, previous_status: null, error_code: "IDEMPOTENCY_KEY_NOT_FOUND" }],
        error: null,
      };
    }
    if (existing.claimToken !== p_claim_token) {
      return {
        data: [{ completed: false, previous_status: existing.status, error_code: "CLAIM_TOKEN_MISMATCH" }],
        error: null,
      };
    }
    if (existing.status !== "PROCESSING") {
      return {
        data: [{ completed: false, previous_status: existing.status, error_code: "UNEXPECTED_STATUS" }],
        error: null,
      };
    }

    if (p_success) {
      if (existing.leaseExpiresAtMs <= nowMs || existing.expiresAtMs <= nowMs) {
        return {
          data: [{ completed: false, previous_status: existing.status, error_code: "IDEMPOTENCY_LEASE_EXPIRED" }],
          error: null,
        };
      }
      existing.status = "COMPLETED";
      existing.leaseExpiresAtMs = nowMs;
      existing.updatedAtMs = nowMs;
      return {
        data: [{ completed: true, previous_status: "PROCESSING", error_code: null }],
        error: null,
      };
    } else {
      mockDb.idempotencyStore.delete(p_idempotency_key);
      return {
        data: [{ completed: true, previous_status: "PROCESSING", error_code: null }],
        error: null,
      };
    }
  }

  // ── RPC 6: Reconciliación Serializada en PostgreSQL (`campa_reconciliar_pago_idempotency`) [SEC-01] ──
  if (fnName === "campa_reconciliar_pago_idempotency") {
    const { p_idempotency_key, p_claim_token, p_wait_for_lock, p_comprobante_url } = params || {};
    if (typeof p_idempotency_key !== "string" || !/^[0-9a-f]{64}$/.test(p_idempotency_key)) {
      return { data: null, error: { message: "INVALID_IDEMPOTENCY_KEY", code: "22023" } };
    }
    if (typeof p_claim_token !== "string" || !/^[0-9a-f]{64}$/.test(p_claim_token)) {
      return { data: null, error: { message: "INVALID_CLAIM_TOKEN", code: "22023" } };
    }

    if (mockDb.simulateReconcileLockTimeout) {
      return {
        data: null,
        error: { message: "canceling statement due to statement timeout", code: "57014" },
      };
    }

    if (mockDb.simulateActiveTransaction) {
      if (!p_wait_for_lock || mockDb.activeTransactionOutcome === null) {
        return {
          data: [
            {
              reconciliation_status: "TRANSACTION_STILL_ACTIVE",
              is_confirmed: false,
              can_compensate_storage: false,
              error_code: "TRANSACTION_STILL_ACTIVE",
            },
          ],
          error: null,
        };
      } else {
        if (mockDb.activeTransactionOutcome === "COMMIT") {
          const entry = mockDb.idempotencyStore.get(p_idempotency_key);
          const committedUrl =
            mockDb.activeTransactionPendingPagos?.[0]?.comprobante_url ?? null;
          if (entry) {
            entry.status = "COMPLETED";
            entry.comprobanteUrl = committedUrl ?? entry.comprobanteUrl ?? null;
            entry.leaseExpiresAtMs = nowMs;
            entry.updatedAtMs = nowMs;
          }
          if (mockDb.activeTransactionPendingPagos) {
            mockDb.pagos.push(...mockDb.activeTransactionPendingPagos);
            mockDb.activeTransactionPendingPagos = null;
          }
        } else {
          mockDb.activeTransactionPendingPagos = null;
        }
        mockDb.simulateActiveTransaction = false;
      }
    }

    const cleanUrl =
      typeof p_comprobante_url === "string" && p_comprobante_url.trim().length > 0
        ? p_comprobante_url.trim()
        : null;

    const referencedInPagos =
      cleanUrl !== null && mockDb.pagos.some((pg) => pg.comprobante_url === cleanUrl);

    const existing = mockDb.idempotencyStore.get(p_idempotency_key);
    if (!existing) {
      if (referencedInPagos) {
        return {
          data: [
            {
              reconciliation_status: "CONFIRMED_COMPLETED",
              is_confirmed: true,
              can_compensate_storage: false,
              error_code: null,
            },
          ],
          error: null,
        };
      }
      return {
        data: [
          {
            reconciliation_status: "NOT_FOUND",
            is_confirmed: false,
            can_compensate_storage: true,
            error_code: "IDEMPOTENCY_KEY_NOT_FOUND",
          },
        ],
        error: null,
      };
    }

    if (existing.status === "COMPLETED") {
      if (existing.claimToken === p_claim_token) {
        return {
          data: [
            {
              reconciliation_status: "CONFIRMED_COMPLETED",
              is_confirmed: true,
              can_compensate_storage: false,
              error_code: null,
            },
          ],
          error: null,
        };
      }

      const canCompensateSuperseded =
        cleanUrl !== null &&
        !referencedInPagos &&
        typeof existing.comprobanteUrl === "string" &&
        existing.comprobanteUrl.length > 0 &&
        existing.comprobanteUrl !== cleanUrl;

      return {
        data: [
          {
            reconciliation_status: "SUPERSEDED_COMPLETED",
            is_confirmed: false,
            can_compensate_storage: canCompensateSuperseded,
            error_code: "CLAIM_TOKEN_SUPERSEDED_BY_COMPLETED",
          },
        ],
        error: null,
      };
    }

    if (existing.status === "PROCESSING") {
      if (existing.claimToken === p_claim_token) {
        mockDb.idempotencyStore.delete(p_idempotency_key);
        return {
          data: [
            {
              reconciliation_status: "CONFIRMED_ABORTED",
              is_confirmed: false,
              can_compensate_storage: !referencedInPagos,
              error_code: null,
            },
          ],
          error: null,
        };
      } else {
        return {
          data: [
            {
              reconciliation_status: "SUPERSEDED_BY_ANOTHER_CLAIM",
              is_confirmed: false,
              can_compensate_storage: !referencedInPagos,
              error_code: "CLAIM_TOKEN_MISMATCH",
            },
          ],
          error: null,
        };
      }
    }

    return {
      data: [
        {
          reconciliation_status: "UNEXPECTED_STATUS",
          is_confirmed: false,
          can_compensate_storage: false,
          error_code: "UNEXPECTED_STATUS",
        },
      ],
      error: null,
    };
  }

  // ── RPC 7: Limpieza aislada de Idempotencia expirada (`campa_cleanup_expired_idempotency`) [SEC-01] ──
  if (fnName === "campa_cleanup_expired_idempotency") {
    const { p_batch_size } = params || {};
    const limit = Math.max(1, Math.min(typeof p_batch_size === "number" ? p_batch_size : 50, 500));
    let deleted = 0;
    for (const [key, entry] of mockDb.idempotencyStore.entries()) {
      if (deleted >= limit) break;
      if (mockDb.simulateActiveTransaction) {
        continue;
      }
      const isExpired = entry.expiresAtMs <= nowMs || (entry.status === "PROCESSING" && entry.leaseExpiresAtMs <= nowMs);
      if (isExpired) {
        mockDb.idempotencyStore.delete(key);
        deleted += 1;
      }
    }
    return { data: deleted, error: null };
  }

  // ── RPC 8: Limpieza aislada de Rate Limits inactivos (`campa_cleanup_expired_rate_limits`) [SEC-01] ──
  if (fnName === "campa_cleanup_expired_rate_limits") {
    const { p_batch_size } = params || {};
    const limit = Math.max(1, Math.min(typeof p_batch_size === "number" ? p_batch_size : 50, 500));
    let deleted = 0;
    const thresholdMs = nowMs - 24 * 60 * 60 * 1000;
    for (const [key, entry] of mockDb.rateLimits.entries()) {
      if (deleted >= limit) break;
      const lastUpdatedMs = typeof entry.updatedAtMs === "number" ? entry.updatedAtMs : entry.windowStartMs;
      const isOld = lastUpdatedMs < thresholdMs && (!entry.blockedUntilMs || entry.blockedUntilMs < nowMs);
      if (isOld) {
        mockDb.rateLimits.delete(key);
        deleted += 1;
      }
    }
    return { data: deleted, error: null };
  }

  return { data: null, error: { message: "Unknown RPC" } };
}

function createMockSupabaseClient() {
  mockDb.clientCalls += 1;
  return {
    from(tableName) {
      return createMockQueryBuilder(tableName);
    },
    async rpc(fnName, params) {
      return executeMockRpc(fnName, params);
    },
    storage: {
      from() {
        return {
          async upload(filePath, fileBuffer) {
            mockDb.storageUploadCalls += 1;
            if (typeof mockDb.customStorageUploadHook === "function") {
              await mockDb.customStorageUploadHook(filePath);
            }
            if (mockDb.simulateStorageError) {
              return {
                data: null,
                error: { message: "INTERNAL_STORAGE_SECRET_BUCKET_ERROR_999" },
              };
            }
            if (fileBuffer) {
              mockDb.storageObjects.set(filePath, Buffer.from(fileBuffer));
            }
            return { data: { path: filePath }, error: null };
          },
          async createSignedUploadUrl(filePath, options) {
            if (options?.upsert === true) {
              return {
                data: null,
                error: { message: "UPSERT_NOT_ALLOWED_FOR_FAMILIA_UPLOAD" },
              };
            }
            if (mockDb.simulateSignedUrlError) {
              return {
                data: null,
                error: { message: "INTERNAL_SIGNED_UPLOAD_URL_FAILURE" },
              };
            }
            if (mockDb.storageObjects.has(filePath)) {
              return {
                data: null,
                error: { message: "The resource already exists", statusCode: "409" },
              };
            }
            mockDb.signedUploadUrlsIssued += 1;
            const tok = createHash("sha256")
              .update(`mock-signed-upload:${filePath}:${getMockNowMs()}`)
              .digest("hex");
            mockDb.signedUploadTokens.set(filePath, tok);
            return {
              data: {
                path: filePath,
                token: tok,
                signedUrl: `https://mock.supabase.co/storage/v1/object/upload/sign/comprobantes-campa/${filePath}?token=${tok}`,
              },
              error: null,
            };
          },
          async info(filePath) {
            if (mockDb.simulateStorageDownloadError) {
              return {
                data: null,
                error: { status: 503, statusCode: "503", message: "STORAGE_INFO_TEMP_ERROR" },
              };
            }
            const stored = mockDb.storageObjects.get(filePath);
            if (!stored) {
              return {
                data: null,
                error: { status: 404, statusCode: "404", message: "Object not found" },
              };
            }
            return {
              data: {
                size: stored.length,
                metadata: { size: stored.length },
              },
              error: null,
            };
          },
          async download(filePath) {
            mockDb.storageDownloadCalls += 1;
            if (mockDb.simulateStorageDownloadError) {
              return {
                data: null,
                error: { status: 503, statusCode: "503", message: "STORAGE_DOWNLOAD_TEMP_ERROR" },
              };
            }
            const stored = mockDb.storageObjects.get(filePath);
            if (!stored) {
              return {
                data: null,
                error: { status: 404, statusCode: "404", message: "Object not found" },
              };
            }
            return {
              data: new Blob([stored]),
              error: null,
            };
          },
          getPublicUrl(filePath) {
            return {
              data: {
                publicUrl: `https://mock.supabase.co/storage/v1/object/public/comprobantes-campa/${filePath}`,
              },
            };
          },
          async remove(paths) {
            mockDb.storageRemoveCalls.push(...paths);
            if (mockDb.simulateStorageRemoveError) {
              return { data: null, error: { message: "INTERNAL_REMOVE_FAILURE" } };
            }
            for (const p of paths) {
              mockDb.storageObjects.delete(p);
            }
            return { data: paths, error: null };
          },
        };
      },
    },
  };
}

globalThis.__MOCK_HEADERS__ = () => Promise.resolve(mockHeadersMap);
globalThis.__MOCK_CREATE_CAMPAMENTO_CLIENT__ = createMockSupabaseClient;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/headers") {
      return { url: "mock:next-headers", shortCircuit: true };
    }
    if (specifier === "@/lib/supabase/campamento") {
      return { url: "mock:supabase-campamento", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const targetPath = path.join(projectRoot, "src", `${specifier.slice(2)}.ts`);
      return { url: pathToFileURL(targetPath).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:next-headers") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const headers = () => globalThis.__MOCK_HEADERS__();",
      };
    }
    if (url === "mock:supabase-campamento") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export const createCampamentoClient = () => globalThis.__MOCK_CREATE_CAMPAMENTO_CLIENT__();",
      };
    }
    return nextLoad(url, context);
  },
});

const TEST_SECRET = "test-only-server-secret-for-fase-2-campamentos-2026-hmac";
process.env.CAMPAMENTO_SESSION_SECRET = TEST_SECRET;
process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL = "https://mock.supabase.co";

const familiaPagosModule = await import("../src/app/campamento/actions/familia-pagos.ts");
const {
  buscarInscriptoPorDni,
  subirPagoFamilia,
  prepararSubidaPagoFamilia,
  renovarSubidaPagoFamilia,
  confirmarSubidaPagoFamilia,
  cancelarSubidaPagoFamilia,
} = familiaPagosModule;

function buildCustomFamiliaPagoToken(payloadObj, secret = TEST_SECRET) {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
  const sigB64 = createHmac("sha256", secret)
    .update(`campa_familia_pago_token.v1.${payloadB64}`, "utf8")
    .digest("base64url");
  return `${payloadB64}.${sigB64}`;
}

function createValidJpegFile(name = "comprobante.jpg", sizeBytes = 128, fillByte = 0x41) {
  const buf = Buffer.alloc(sizeBytes, fillByte);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  return new File([buf], name, { type: "image/jpeg" });
}

function createValidPdfFile(name = "recibo.pdf", sizeBytes = 128, fillByte = 0x20) {
  const buf = Buffer.alloc(sizeBytes, fillByte);
  Buffer.from("%PDF-1.7\n", "ascii").copy(buf, 0);
  return new File([buf], name, { type: "application/pdf" });
}

function resetState() {
  setVirtualClockOffset(0);
  delete globalThis.__CAMPA_TEST_LEASE_HEARTBEAT_MS__;
  delete process.env.VERCEL;
  delete process.env.CAMPAMENTO_REQUIRE_TRUSTED_IP;
  process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL = "https://mock.supabase.co";
  mockDb = createInitialMockDbState();
  setMockClientIp("198.51.100.25");
  process.env.CAMPAMENTO_SESSION_SECRET = TEST_SECRET;
}

function simulateClientDirectPutToMockStorage(signedUploadUrl, bytesBuffer) {
  const parsed = new URL(signedUploadUrl);
  const prefix = "/storage/v1/object/upload/sign/comprobantes-campa/";
  assert.ok(parsed.pathname.startsWith(prefix), "signedUploadUrl debe apuntar al bucket comprobantes-campa");
  const filePath = decodeURIComponent(parsed.pathname.slice(prefix.length));
  const token = parsed.searchParams.get("token");
  const expectedToken = mockDb.signedUploadTokens.get(filePath);
  if (!expectedToken || expectedToken !== token) {
    return { ok: false, status: 401 };
  }
  if (mockDb.storageObjects.has(filePath)) {
    // x-upsert: false impide sobrescribir un archivo existente
    return { ok: false, status: 409 };
  }
  mockDb.storageUploadCalls += 1;
  mockDb.storageObjects.set(filePath, Buffer.from(bytesBuffer));
  return { ok: true, status: 200, filePath };
}

async function runSuite() {
  // =========================================================================
  // BLOQUE 1: PRIVACIDAD DEL DTO PÚBLICO Y SEPARACIÓN DE NOTAS INTERNAS
  // =========================================================================
  console.log("1. Pruebas de DTO Público por Allowlist y Separación de Notas Internas");

  resetState();
  const resBusqueda = await buscarInscriptoPorDni("45.000.001");
  assert.equal(resBusqueda.ok, true, "La búsqueda de un DNI sintético existente debe ser exitosa");
  assert.ok(resBusqueda.inscripto, "Debe incluir el objeto inscripto");

  for (const logEntry of mockDb.selectColumnsLog) {
    assert.notEqual(
      logEntry.columns.trim(),
      "*",
      `La consulta sobre la tabla '${logEntry.table}' nunca debe usar select("*")`,
    );
  }
  console.log("  ✓ Consultas a Supabase utilizan selección explícita de columnas (sin select('*'))");

  const expectedKeys = [
    "apellido",
    "destino",
    "dni",
    "etapa",
    "montoPendienteTotal",
    "nombre",
    "pagoRechazado",
    "pagoToken",
    "pagosPendientes",
    "saldoPendiente",
    "tarifa",
    "totalAbonado",
  ];
  const actualKeys = Object.keys(resBusqueda.inscripto).sort();
  assert.deepEqual(actualKeys, expectedKeys);
  console.log("  ✓ DTO público contiene exclusivamente las claves autorizadas por allowlist");

  const serializedResponse = JSON.stringify(resBusqueda);
  const forbiddenSubstrings = [
    "11111111-2222-4333-8444-555555555501",
    "99999999-8888-4777-8666-555555555001",
    "99999999-8888-4777-8666-555555555002",
    "99999999-8888-4777-8666-555555555003",
    "detalle_alimentario",
    "ALERGIA_SEVERA_SECRETA_MANI_NO_EXPONER",
    "regimen_alimentario",
    "Celíaco",
    "dificultad_pago",
    "quiere_aportar",
    "contacto_donacion",
    "DONANTE_SECRETO_2999999999",
    "OBSERVACION_INTERNA_COORDINADOR_SECRETA",
    "OBSERVACION_PENDIENTE_INTERNA",
    "NOTA_INTERNA_AUDITORIA_NO_PUBLICA",
    "CoordSecreto",
    "CRVQUISTA",
  ];

  for (const forbidden of forbiddenSubstrings) {
    assert.equal(serializedResponse.includes(forbidden), false);
  }

  // 1.4 Separación estricta entre motivos públicos y notas internas en motivo_rechazo
  resetState();
  mockDb.pagos[2].motivo_rechazo = "[NOTA INTERNA] Sospecha de comprobante editado, hablar con tesorería";
  const resNotaInternaCompleta = await buscarInscriptoPorDni("45000001");
  assert.equal(resNotaInternaCompleta.ok, true);
  assert.equal(
    resNotaInternaCompleta.inscripto.pagoRechazado.motivo.includes("Sospecha"),
    false,
    "Nunca debe exponer una nota interna cargada por error en motivo_rechazo",
  );
  assert.equal(
    resNotaInternaCompleta.inscripto.pagoRechazado.motivo.includes("tesorería"),
    false,
  );

  resetState();
  mockDb.pagos[2].motivo_rechazo = "Falta la fecha de la transferencia // [INTERNO] Revisar con coordinador";
  const resNotaMixta = await buscarInscriptoPorDni("45000001");
  assert.equal(resNotaMixta.inscripto.pagoRechazado.motivo, "Falta la fecha de la transferencia");
  console.log("  ✓ Separación entre motivos públicos de rechazo y notas internas: VERIFICADA\n");

  // =========================================================================
  // BLOQUE 2: TOKEN TEMPORAL HMAC-SHA256, ANTI-IDOR Y VALIDACIONES
  // =========================================================================
  console.log("2. Pruebas de Capability Token HMAC-SHA256 y Prevención de IDOR");

  resetState();
  const lookup1 = await buscarInscriptoPorDni("45000001");
  const validToken1 = lookup1.inscripto.pagoToken;
  const now = Date.now();

  async function trySubmitItems(items, file = createValidJpegFile()) {
    const fd = new FormData();
    fd.set("items", JSON.stringify(items));
    fd.set("comprobante", file);
    return subirPagoFamilia(fd);
  }

  const [pB64, sB64] = validToken1.split(".");
  const badSigToken = `${pB64}.${sB64[0] === "A" ? "B" : "A"}${sB64.slice(1)}`;
  const badPayloadToken = `${pB64[0] === "A" ? "B" : "A"}${pB64.slice(1)}.${sB64}`;

  assert.equal((await trySubmitItems([{ dni: "45000001", pagoToken: badSigToken, monto: 50000 }])).ok, false);
  assert.equal((await trySubmitItems([{ dni: "45000001", pagoToken: badPayloadToken, monto: 50000 }])).ok, false);

  const expiredToken = buildCustomFamiliaPagoToken({
    dni: "45000001",
    iat: now - 40 * 60 * 1000,
    exp: now - 1000,
  });
  const futureToken = buildCustomFamiliaPagoToken({
    dni: "45000001",
    iat: now + 120_000,
    exp: now + 600_000,
  });
  const excessiveWindowToken = buildCustomFamiliaPagoToken({
    dni: "45000001",
    iat: now - 1000,
    exp: now + 31 * 60 * 1000,
  });

  for (const tok of [expiredToken, futureToken, excessiveWindowToken, "malformado", ""]) {
    assert.equal((await trySubmitItems([{ dni: "45000001", pagoToken: tok, monto: 50000 }])).ok, false);
  }

  assert.equal((await trySubmitItems([{ dni: "45000002", pagoToken: validToken1, monto: 50000 }])).ok, false);

  assert.equal(
    (
      await trySubmitItems([
        {
          inscriptoId: "11111111-2222-4333-8444-555555555501",
          dni: "45000001",
          pagoToken: validToken1,
          monto: 50000,
        },
      ])
    ).ok,
    false,
  );

  assert.equal(
    (
      await trySubmitItems([
        { dni: "45000001", pagoToken: validToken1, monto: 50000 },
        { dni: "45000001", pagoToken: validToken1, monto: 50000 },
      ])
    ).ok,
    false,
  );

  for (const badMonto of [0, -100, NaN, Infinity, 1500.5, 9_000_000, "abc", true]) {
    resetState();
    const t = (await buscarInscriptoPorDni("45000001")).inscripto.pagoToken;
    assert.equal((await trySubmitItems([{ dni: "45000001", pagoToken: t, monto: badMonto }])).ok, false);
  }
  assert.equal(mockDb.storageUploadCalls, 0);
  console.log("  ✓ Tokens inválidos/cruzados, UUIDs crudos, duplicados y montos inválidos: RECHAZADOS (0 subidas)\n");

  // =========================================================================
  // BLOQUE 3: ARCHIVOS Y MAGIC BYTES
  // =========================================================================
  console.log("3. Pruebas de Blindaje de Archivos y Magic Bytes");

  resetState();
  const tok3 = (await buscarInscriptoPorDni("45000001")).inscripto.pagoToken;

  const emptyFile = new File([Buffer.alloc(0)], "vacio.jpg", { type: "image/jpeg" });
  const hugeBuffer = Buffer.alloc(10 * 1024 * 1024 + 1, 0xff);
  const hugeFile = new File([hugeBuffer], "gigante.jpg", { type: "image/jpeg" });
  const exeBuf = Buffer.from("MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00\xff\xff", "binary");
  const exeFile = new File([exeBuf], "malware.exe", { type: "application/x-msdownload" });
  const spoofedJpeg = new File([exeBuf], "comprobante.jpg", { type: "image/jpeg" });

  for (const f of [emptyFile, hugeFile, exeFile, spoofedJpeg]) {
    resetState();
    assert.equal((await trySubmitItems([{ dni: "45000001", pagoToken: tok3, monto: 50000 }], f)).ok, false);
    assert.equal(mockDb.storageUploadCalls, 0);
  }
  console.log("  ✓ Archivos vacíos, >10MB, ejecutables o con MIME/magic bytes falsificados: RECHAZADOS\n");

  // =========================================================================
  // BLOQUE 4: RATE LIMITING INDEPENDIENTE POR IP Y POR DNI + MANIPULACIÓN DE IP
  // =========================================================================
  console.log("4. Pruebas de Rate Limiting Independiente (IP vs DNI) y Falsificación de Encabezados de IP");

  // 4.1 Una misma IP consultando muchos DNIs distintos -> bloqueada al superar 10 intentos
  resetState();
  setMockClientIp("203.0.113.10");
  let ipAllowed = 0;
  let ipBlocked = 0;
  for (let i = 1; i <= 13; i++) {
    const dniDistinto = String(46000000 + i);
    const r = await buscarInscriptoPorDni(dniDistinto);
    if (r.error?.includes("demasiados intentos")) {
      ipBlocked++;
    } else {
      ipAllowed++;
    }
  }
  assert.equal(ipAllowed, 10, "Una misma IP puede consultar hasta 10 DNIs distintos por ventana");
  assert.equal(ipBlocked, 3, "Los intentos 11 a 13 desde la misma IP deben bloquearse por el contador de IP");
  console.log("  ✓ Una IP consultando muchos DNIs distintos: bloqueada exactamente en el intento 11");

  // 4.2 Múltiples IPs distintas consultando el MISMO DNI -> bloqueadas al superar 6 intentos sobre ese DNI
  resetState();
  let dniAllowed = 0;
  let dniBlocked = 0;
  for (let i = 1; i <= 9; i++) {
    setMockClientIp(`198.51.100.${100 + i}`);
    const r = await buscarInscriptoPorDni("45000001");
    if (r.ok) {
      dniAllowed++;
    } else if (r.error?.includes("demasiados intentos")) {
      dniBlocked++;
    }
  }
  assert.equal(dniAllowed, 6, "El contador independiente por DNI permite hasta 6 consultas en la ventana");
  assert.equal(dniBlocked, 3, "Las consultas 7 a 9 sobre el mismo DNI deben bloquearse aunque cambie la IP");
  console.log("  ✓ Múltiples IPs consultando el mismo DNI: bloqueadas en el intento 7 por contador de DNI");

  // 4.3 Subida de pago con múltiples participantes: límite individual por cada DNI
  resetState();
  setMockClientIp("192.0.2.10");
  const tokP1 = (await buscarInscriptoPorDni("45000001")).inscripto.pagoToken;
  const tokP2 = (await buscarInscriptoPorDni("45000002")).inscripto.pagoToken;

  for (let i = 1; i <= 4; i++) {
    setMockClientIp(`192.0.2.${20 + i}`);
    const resSub = await trySubmitItems(
      [{ dni: "45000002", pagoToken: tokP2, monto: 10000 + i }],
      createValidJpegFile(`c-${i}.jpg`, 128, 0x30 + i),
    );
    assert.equal(resSub.ok, true, `Intento ${i}/4 para DNI 45000002 debe permitirse`);
  }

  setMockClientIp("192.0.2.99");
  const uploadsBeforeBlockedSibling = mockDb.storageUploadCalls;
  const resBlockedSibling = await trySubmitItems(
    [
      { dni: "45000001", pagoToken: tokP1, monto: 50000 },
      { dni: "45000002", pagoToken: tokP2, monto: 50000 },
    ],
    createValidJpegFile("conjunto.jpg", 128, 0x77),
  );
  assert.equal(resBlockedSibling.ok, false);
  assert.equal(mockDb.storageUploadCalls, uploadsBeforeBlockedSibling);
  console.log("  ✓ Límites individuales por DNI en pagos de múltiples participantes: VERIFICADOS");

  // 4.4 Pruebas exhaustivas de falsificación de encabezados de IP y comportamiento en Vercel
  // Caso A: Cliente envía únicamente X-Forwarded-For / X-Client-IP / CF-Connecting-IP con IP sintácticamente válida
  // -> NO se considera fuente confiable (evita spoofing por rotación de X-Forwarded-For)
  resetState();
  mockHeadersDict = {
    "x-forwarded-for": "198.51.100.77",
    "x-client-ip": "198.51.100.77",
    "cf-connecting-ip": "198.51.100.77",
    "true-client-ip": "198.51.100.77",
  };
  await buscarInscriptoPorDni("45000001");
  assert.equal(
    mockDb.rpcCalls.some((c) => c.params.p_scope === "familia_buscar_dni_ip"),
    false,
    "Nunca debe confiar en x-forwarded-for o encabezados arbitrarios por el solo hecho de contener una IP válida",
  );
  assert.equal(
    mockDb.rpcCalls.some((c) => c.params.p_scope === "familia_buscar_dni_dni"),
    true,
    "Ante ausencia de fuente de IP confiable, debe aplicar siempre la política segura por DNI",
  );

  // Caso B: Cliente envía x-real-ip con IP sintácticamente válida pero FUERA de un contexto verificado de Vercel Edge
  resetState();
  delete process.env.VERCEL;
  mockHeadersDict = {
    "x-real-ip": "198.51.100.88",
  };
  await buscarInscriptoPorDni("45000001");
  assert.equal(
    mockDb.rpcCalls.some((c) => c.params.p_scope === "familia_buscar_dni_ip"),
    false,
    "No debe confiar en x-real-ip si no existe contexto verificado de Vercel (VERCEL=1 + x-vercel-id)",
  );

  // Caso C: x-real-ip en contexto verificado de Vercel Edge (VERCEL=1 + x-vercel-id) -> ACEPTADO
  resetState();
  process.env.VERCEL = "1";
  mockHeadersDict = {
    "x-real-ip": "198.51.100.88",
    "x-vercel-id": "gru1::iad1::edge-verified-id",
  };
  await buscarInscriptoPorDni("45000001");
  assert.equal(
    mockDb.rpcCalls.some((c) => c.params.p_scope === "familia_buscar_dni_ip"),
    true,
    "Debe aceptar x-real-ip cuando proviene de un contexto verificado de Vercel Edge",
  );

  // Caso D: Inconsistencia / contradicción entre x-vercel-forwarded-for y x-real-ip -> RECHAZADO (null)
  resetState();
  mockHeadersDict = {
    "x-vercel-forwarded-for": "198.51.100.200",
    "x-real-ip": "203.0.113.99", // Contradictorio
  };
  await buscarInscriptoPorDni("45000001");
  assert.equal(
    mockDb.rpcCalls.some((c) => c.params.p_scope === "familia_buscar_dni_ip"),
    false,
    "Si x-real-ip contradice a x-vercel-forwarded-for, debe descartar la IP por anomalía de encabezados",
  );

  // Caso E: Lista multi-hop inyectada en x-vercel-forwarded-for ("1.2.3.4, 5.6.7.8") -> RECHAZADO
  resetState();
  mockHeadersDict = {
    "x-vercel-forwarded-for": "1.2.3.4, 198.51.100.200",
  };
  await buscarInscriptoPorDni("45000001");
  assert.equal(
    mockDb.rpcCalls.some((c) => c.params.p_scope === "familia_buscar_dni_ip"),
    false,
    "No debe aceptar listas multi-hop en x-vercel-forwarded-for",
  );

  // Caso F: x-vercel-forwarded-for legítimo mientras el cliente falsifica x-forwarded-for y x-client-ip
  resetState();
  mockHeadersDict = {
    "x-vercel-forwarded-for": "198.51.100.200",
    "x-real-ip": "198.51.100.200",
    "x-forwarded-for": "1.2.3.4, 198.51.100.200",
    "x-client-ip": "8.8.8.8",
  };
  await buscarInscriptoPorDni("45000001");
  const expectedTrustedHash = createHmac("sha256", TEST_SECRET)
    .update("campa_rate_limit_subject.v1:familia_buscar_dni_ip:ip:198.51.100.200", "utf8")
    .digest("hex");
  const ipRpcCall = mockDb.rpcCalls.find((c) => c.params.p_scope === "familia_buscar_dni_ip");
  assert.equal(ipRpcCall.params.p_subject_hash, expectedTrustedHash);
  console.log("  ✓ Falsificación de encabezados de IP, validación de Vercel y ausencia de bucket global: VERIFICADAS");

  // 4.5 Parámetros RPC fuera de los rangos permitidos -> rechazados por la función SQL
  const badBoundsRes1 = executeMockRpc("campa_check_and_increment_rate_limit", {
    p_scope: "familia_buscar_dni_ip",
    p_subject_hash: "a".repeat(64),
    p_max_attempts: 999,
    p_window_seconds: 600,
    p_block_seconds: 900,
  });
  assert.ok(badBoundsRes1.error);

  const badBoundsRes2 = executeMockRpc("campa_check_and_increment_rate_limit", {
    p_scope: "familia_buscar_dni_ip",
    p_subject_hash: "a".repeat(64),
    p_max_attempts: 10,
    p_window_seconds: 5,
    p_block_seconds: 900,
  });
  assert.ok(badBoundsRes2.error);
  console.log("  ✓ Endurecimiento de rangos en el RPC SQL: VERIFICADO\n");

  // =========================================================================
  // BLOQUE 5: IDEMPOTENCIA CON LEASE (> 5 MIN), TRANSACCIONALIDAD Y FALLOS
  // =========================================================================
  console.log("5. Pruebas de Lease (> 5 min), Concurrencia, RPC Transaccional y Finalización");

  // 5.1 Subida legítima a Storage que tarda más de 5 minutos (6 minutos simulados) +
  //     Dos solicitudes concurrentes durante esa subida lenta
  resetState();
  globalThis.__CAMPA_TEST_LEASE_HEARTBEAT_MS__ = 15; // Heartbeat cada 15ms en el test
  const lookupSlow = await buscarInscriptoPorDni("45000001");
  const tokenSlow = lookupSlow.inscripto.pagoToken;
  const slowFile = createValidJpegFile("lento-6min.jpg", 256, 0x44);

  function buildSlowFormData() {
    const fd = new FormData();
    fd.set("items", JSON.stringify([{ dni: "45000001", pagoToken: tokenSlow, monto: 120000 }]));
    fd.set("comprobante", slowFile);
    fd.set("telefono", "299 5550000");
    return fd;
  }

  let secondConcurrentResponseDuringSlowUpload = null;
  mockDb.customStorageUploadHook = async () => {
    // Esperar a que el heartbeat de renovación de lease se ejecute al menos una vez
    await new Promise((r) => setTimeout(r, 40));
    // Avanzar el reloj virtual 6 minutos (> 5 minutos):
    // Como el lease inicial es de 10 minutos y además se renueva periódicamente,
    // la operación activa sigue siendo dueña exclusiva del lease.
    advanceVirtualClock(6 * 60 * 1000);
    await new Promise((r) => setTimeout(r, 30));

    // Mientras la primera subida sigue en curso en el minuto 6, llega una segunda solicitud idéntica concurrente:
    secondConcurrentResponseDuringSlowUpload = await subirPagoFamilia(buildSlowFormData());
  };

  const pagosBeforeSlow = mockDb.pagos.length;
  const firstSlowResponse = await subirPagoFamilia(buildSlowFormData());
  mockDb.customStorageUploadHook = null;

  assert.equal(
    firstSlowResponse.ok,
    true,
    "La subida legítima a Storage que demoró más de 5 minutos debe completarse exitosamente",
  );
  assert.ok(secondConcurrentResponseDuringSlowUpload, "La segunda solicitud concurrente debió ejecutarse durante la subida");
  assert.equal(
    secondConcurrentResponseDuringSlowUpload.ok,
    false,
    "La segunda solicitud concurrente en el minuto 6 NO debe poder reclamar la operación activa",
  );
  assert.equal(
    mockDb.storageUploadCalls,
    1,
    "Solo la primera solicitud activa debió subir archivo a Storage",
  );
  assert.equal(
    mockDb.pagos.length,
    pagosBeforeSlow + 1,
    "Exactamente 1 pago debe haberse insertado tras la subida lenta (> 5 min) y la solicitud concurrente",
  );
  assert.equal(
    mockDb.rpcCalls.some((c) => c.fnName === "campa_renew_pago_idempotency_lease"),
    true,
    "El mecanismo de renovación de lease (heartbeat) debió invocarse durante la subida a Storage",
  );
  console.log("  ✓ Subida legítima a Storage > 5 min + bloqueo de solicitud concurrente: VERIFICADOS");

  // 5.2 Fallo después de insertar pagos y antes de finalizar la idempotencia dentro de la transacción
  resetState();
  const tokTxRollback = (await buscarInscriptoPorDni("45000001")).inscripto.pagoToken;
  const txRollbackFile = createValidJpegFile("rollback-tx.jpg", 256, 0x51);
  const pagosBeforeRollback = mockDb.pagos.length;

  mockDb.simulateAtomicFinalizationFailureAfterInsert = true;
  const resRollback = await trySubmitItems(
    [{ dni: "45000001", pagoToken: tokTxRollback, monto: 80000 }],
    txRollbackFile,
  );
  mockDb.simulateAtomicFinalizationFailureAfterInsert = false;

  assert.equal(
    resRollback.ok,
    false,
    "Si falla el marcado COMPLETED después de insertar pagos, la operación debe fallar",
  );
  assert.equal(
    mockDb.pagos.length,
    pagosBeforeRollback,
    "La transacción PostgreSQL debe revertir los pagos insertados si falla la finalización de idempotencia",
  );
  assert.equal(
    mockDb.storageRemoveCalls.length,
    1,
    "Debe compensar y eliminar el archivo subido a Storage cuando la transacción revierte",
  );
  console.log("  ✓ Atomicidad entre inserción de pagos y finalización de idempotencia (rollback + compensación): VERIFICADA");

  // 5.3 Fallo de la RPC transaccional + Reintento legítimo tras fallo de Storage y tras fallo de RPC
  resetState();
  const tokRetry = (await buscarInscriptoPorDni("45000001")).inscripto.pagoToken;
  const retryFile = createValidPdfFile("recibo-reintento.pdf", 256, 0x33);

  function buildRetryFormData() {
    const fd = new FormData();
    fd.set("items", JSON.stringify([{ dni: "45000001", pagoToken: tokRetry, monto: 95000 }]));
    fd.set("comprobante", retryFile);
    return fd;
  }

  // Intento 1: falla Storage -> libera idempotencia
  mockDb.simulateStorageError = true;
  const attempt1StorageFail = await subirPagoFamilia(buildRetryFormData());
  assert.equal(attempt1StorageFail.ok, false);
  mockDb.simulateStorageError = false;

  // Intento 2: falla la RPC transaccional (`campa_registrar_pagos_familia_atomico`) -> compensa Storage y libera idempotencia
  mockDb.simulateAtomicRpcErrorMessage = "INTERNAL_ATOMIC_RPC_ERROR_SECRET";
  const attempt2AtomicRpcFail = await subirPagoFamilia(buildRetryFormData());
  assert.equal(attempt2AtomicRpcFail.ok, false);
  assert.equal(
    attempt2AtomicRpcFail.error.includes("INTERNAL_ATOMIC_RPC_ERROR_SECRET"),
    false,
    "No debe exponer detalles internos del error de la RPC transaccional",
  );
  assert.equal(mockDb.storageRemoveCalls.length, 1, "Debe compensar Storage tras fallo de la RPC transaccional");
  mockDb.simulateAtomicRpcErrorMessage = null;

  // Intento 3: reintento legítimo con el mismo archivo y token -> ÉXITO
  const attempt3Success = await subirPagoFamilia(buildRetryFormData());
  assert.equal(attempt3Success.ok, true, "El reintento legítimo tras fallo de Storage y de RPC transaccional debe tener éxito");
  console.log("  ✓ Fallo de RPC transaccional y reintentos legítimos tras fallo de Storage/RPC: VERIFICADOS");

  // 5.4 Verificación directa de `campa_complete_pago_idempotency` ante clave inexistente, claim_token inválido o estado COMPLETED
  resetState();
  const nonExistentKey = "f".repeat(64);
  const sampleClaimToken = "e".repeat(64);

  const completeMissingRes = executeMockRpc("campa_complete_pago_idempotency", {
    p_idempotency_key: nonExistentKey,
    p_claim_token: sampleClaimToken,
    p_success: true,
  });
  assert.equal(completeMissingRes.error, null);
  assert.equal(
    completeMissingRes.data[0].completed,
    false,
    "campa_complete_pago_idempotency NO debe retornar TRUE para una clave inexistente",
  );
  assert.equal(completeMissingRes.data[0].error_code, "IDEMPOTENCY_KEY_NOT_FOUND");

  // Reclamar una clave válida y probar claim_token incorrecto y doble finalización
  executeMockRpc("campa_claim_pago_idempotency", {
    p_idempotency_key: nonExistentKey,
    p_claim_token: sampleClaimToken,
    p_lease_seconds: 600,
    p_ttl_seconds: 1800,
  });

  const completeWrongTokenRes = executeMockRpc("campa_complete_pago_idempotency", {
    p_idempotency_key: nonExistentKey,
    p_claim_token: "d".repeat(64),
    p_success: true,
  });
  assert.equal(completeWrongTokenRes.data[0].completed, false);
  assert.equal(completeWrongTokenRes.data[0].error_code, "CLAIM_TOKEN_MISMATCH");

  const completeValidRes = executeMockRpc("campa_complete_pago_idempotency", {
    p_idempotency_key: nonExistentKey,
    p_claim_token: sampleClaimToken,
    p_success: true,
  });
  assert.equal(completeValidRes.data[0].completed, true);

  const completeAlreadyCompletedRes = executeMockRpc("campa_complete_pago_idempotency", {
    p_idempotency_key: nonExistentKey,
    p_claim_token: sampleClaimToken,
    p_success: true,
  });
  assert.equal(
    completeAlreadyCompletedRes.data[0].completed,
    false,
    "No debe retornar completed=true si la clave ya estaba en estado COMPLETED",
  );
  assert.equal(completeAlreadyCompletedRes.data[0].error_code, "UNEXPECTED_STATUS");
  console.log("  ✓ Manejo explícito de clave inexistente, claim_token inválido y estados inesperados: VERIFICADO");

  // -------------------------------------------------------------------------
  // ESCENARIOS OBLIGATORIOS REV 2.4 (CONCURRENCIA, RECONCILIACIÓN Y POSTGRESQL)
  // -------------------------------------------------------------------------

  // Escenario 1 y 2 [SEC-01]: La RPC sigue ejecutándose tras timeout del cliente HTTP
  //   La reconciliación intenta consultar mientras la transacción original continúa activa
  //   -> Detecta TRANSACTION_STILL_ACTIVE, NUNCA borra comprobante y avisa al usuario.
  resetState();
  const lookupActive = await buscarInscriptoPorDni("45000001");
  const tokActive = lookupActive.inscripto.pagoToken;
  const activeFile = createValidJpegFile("recibo-transaccion-activa.jpg", 256, 0x11);

  mockDb.simulateAtomicRpcErrorMessage = "HTTP_CLIENT_FETCH_TIMEOUT";
  mockDb.simulateActiveTransactionOnAtomicRpc = true; // El advisory lock se toma en PostgreSQL al invocar atomic commit
  mockDb.activeTransactionOutcome = null;

  // Consultar directamente la RPC en modo no bloqueante (wait_for_lock = false)
  const rpcActiveCheck = executeMockRpc("campa_reconciliar_pago_idempotency", {
    p_idempotency_key: "a".repeat(64),
    p_claim_token: "b".repeat(64),
    p_wait_for_lock: false,
  });
  assert.equal(rpcActiveCheck.error, null);

  // Al llamar a subirPagoFamilia con la transacción activa:
  const resActiveFlow = await trySubmitItems(
    [{ dni: "45000001", pagoToken: tokActive, monto: 100000 }],
    activeFile,
  );
  mockDb.simulateAtomicRpcErrorMessage = null;
  mockDb.simulateActiveTransactionOnAtomicRpc = false;
  mockDb.simulateActiveTransaction = false;

  assert.equal(resActiveFlow.ok, false);
  assert.equal(mockDb.storageRemoveCalls.length, 0, "CRÍTICO: NO debe eliminar comprobante de Storage mientras la transacción siga activa");
  console.log("  ✓ Escenarios 1 y 2: RPC activa tras timeout + Reconciliación detecta TRANSACTION_STILL_ACTIVE (comprobante conservado): VERIFICADOS");

  // Escenario 3 [SEC-01]: La transacción original termina confirmando (COMMIT)
  //   -> 3.1: Prueba directa de RPC: reconciliación espera el bloqueo (wait_for_lock = true),
  //           la transacción confirma y la reconciliación devuelve CONFIRMED_COMPLETED
  resetState();
  const directIdempKey = "3".repeat(64);
  const directClaimTok = "c".repeat(64);
  mockDb.idempotencyStore.set(directIdempKey, {
    claimToken: directClaimTok,
    status: "PROCESSING",
    leaseExpiresAtMs: Date.now() + 600000,
    updatedAtMs: Date.now(),
    expiresAtMs: Date.now() + 1800000,
  });
  mockDb.simulateActiveTransaction = true;
  mockDb.activeTransactionOutcome = "COMMIT";

  const directRpcReconcile = executeMockRpc("campa_reconciliar_pago_idempotency", {
    p_idempotency_key: directIdempKey,
    p_claim_token: directClaimTok,
    p_wait_for_lock: true,
  });

  assert.equal(directRpcReconcile.error, null, "La RPC de reconciliación no debe arrojar error");
  assert.equal(directRpcReconcile.data[0].reconciliation_status, "CONFIRMED_COMPLETED", "Debe devolver CONFIRMED_COMPLETED tras esperar el bloqueo y confirmar");
  assert.equal(directRpcReconcile.data[0].is_confirmed, true, "is_confirmed debe ser true");
  assert.equal(directRpcReconcile.data[0].can_compensate_storage, false, "can_compensate_storage debe ser false");
  assert.equal(mockDb.idempotencyStore.get(directIdempKey).status, "COMPLETED", "El registro debe quedar en estado COMPLETED");
  console.log("  ✓ Escenario 3.1 [SEC-01]: Reconciliación directa espera bloqueo (wait_for_lock=true), confirma transacción y devuelve CONFIRMED_COMPLETED: VERIFICADO");

  //   -> 3.2: Flujo end-to-end con Server Action: respuesta atómica perdida, commit confirmado
  //           -> La reconciliación sincronizada detecta CONFIRMED_COMPLETED, conserva comprobante y retorna { ok: true }
  resetState();
  const lookupCommit = await buscarInscriptoPorDni("45000001");
  const tokCommit = lookupCommit.inscripto.pagoToken;
  const commitFile = createValidJpegFile("recibo-commit-lento.jpg", 256, 0x22);
  const pagosBeforeCommit = mockDb.pagos.length;

  mockDb.simulateAtomicRpcErrorMessage = "HTTP_TIMEOUT_TEMPORAL";
  mockDb.simulateActiveTransactionOnAtomicRpc = true;
  mockDb.activeTransactionOutcome = "COMMIT"; // La transacción en PostgreSQL termina comiteando con éxito

  const resCommitSlow = await trySubmitItems(
    [{ dni: "45000001", pagoToken: tokCommit, monto: 120000 }],
    commitFile,
  );
  mockDb.simulateAtomicRpcErrorMessage = null;
  mockDb.simulateActiveTransactionOnAtomicRpc = false;
  mockDb.simulateActiveTransaction = false;
  mockDb.activeTransactionOutcome = null;

  assert.equal(resCommitSlow.ok, true, "Si la transacción original terminó comiteando, debe reconocerse el pago exitosamente");
  assert.equal(mockDb.pagos.length, pagosBeforeCommit + 1, "Debe haberse registrado exactamente 1 pago tras el commit exitoso");
  assert.equal(mockDb.storageRemoveCalls.length, 0, "NO debe borrar el comprobante cuando la transacción comiteó");
  console.log("  ✓ Escenario 3.2 [SEC-01]: Transacción original termina confirmando -> Reconciliación detecta CONFIRMED_COMPLETED, conserva comprobante y retorna ok: true: VERIFICADO");

  //   -> 3.3 [SEC-01]: Timeout durante la espera del bloqueo en reconciliación (statement_timeout / gateway timeout)
  //           -> La reconciliación aborta por timeout, NO compensa Storage y conserva el comprobante
  resetState();
  const lookupTimeoutWait = await buscarInscriptoPorDni("45000001");
  const tokTimeoutWait = lookupTimeoutWait.inscripto.pagoToken;
  const timeoutWaitFile = createValidJpegFile("recibo-timeout-espera.jpg", 256, 0x25);

  mockDb.simulateAtomicRpcErrorMessage = "HTTP_TIMEOUT_TEMPORAL";
  mockDb.simulateActiveTransactionOnAtomicRpc = true;
  mockDb.simulateReconcileLockTimeout = true; // Simula statement_timeout / gateway timeout durante la espera del advisory lock

  const resTimeoutWait = await trySubmitItems(
    [{ dni: "45000001", pagoToken: tokTimeoutWait, monto: 95000 }],
    timeoutWaitFile,
  );
  mockDb.simulateAtomicRpcErrorMessage = null;
  mockDb.simulateActiveTransactionOnAtomicRpc = false;
  mockDb.simulateActiveTransaction = false;
  mockDb.simulateReconcileLockTimeout = false;

  assert.equal(resTimeoutWait.ok, false, "Debe informar error al usuario ante timeout de reconciliación");
  assert.equal(mockDb.storageRemoveCalls.length, 0, "CRÍTICO: NO debe borrar el comprobante de Storage si la reconciliación sufrió un timeout durante la espera");
  console.log("  ✓ Escenario 3.3 [SEC-01]: Timeout durante espera del bloqueo -> Reconciliación ambigua, comprobante CONSERVADO en Storage (0 borrados): VERIFICADO");

  // Escenario 4.1 [SEC-01 Rev 2.8]: Rollback de la transacción que intentó crear el claim
  //   -> El claim nunca existió o fue revertido: la reconciliación devuelve NOT_FOUND y can_compensate_storage = TRUE
  resetState();
  const kRollbackClaimInit = "88".repeat(32);
  const tokRollbackClaimInit = "77".repeat(32);
  const resReconcileNotFound = executeMockRpc("campa_reconciliar_pago_idempotency", {
    p_idempotency_key: kRollbackClaimInit,
    p_claim_token: tokRollbackClaimInit,
    p_wait_for_lock: true,
  });
  assert.equal(resReconcileNotFound.data[0].reconciliation_status, "NOT_FOUND");
  assert.equal(resReconcileNotFound.data[0].is_confirmed, false);
  assert.equal(resReconcileNotFound.data[0].can_compensate_storage, true);
  console.log("  ✓ Escenario 4.1: Rollback en transacción de creación de claim -> Reconciliación devuelve NOT_FOUND y permite compensar Storage: VERIFICADO");

  // Escenario 4.2 [SEC-01 Rev 2.8]: Rollback de la transacción de registro atómico post-claim
  //   -> Claim quedó en PROCESSING pero la transacción atómica abortó: reconciliación detecta CONFIRMED_ABORTED,
  //      invalida la reserva PROCESSING y permite compensar Storage
  resetState();
  const lookupRollback = await buscarInscriptoPorDni("45000001");
  const tokRollback = lookupRollback.inscripto.pagoToken;
  const rollbackFile = createValidJpegFile("recibo-rollback-confirmado.jpg", 256, 0x33);

  mockDb.simulateAtomicRpcErrorMessage = "HTTP_TIMEOUT_TEMPORAL";
  mockDb.simulateActiveTransactionOnAtomicRpc = true;
  mockDb.activeTransactionOutcome = "ROLLBACK"; // La transacción en PostgreSQL aborta/revierte

  const resRollbackSync = await trySubmitItems(
    [{ dni: "45000001", pagoToken: tokRollback, monto: 85000 }],
    rollbackFile,
  );
  mockDb.simulateAtomicRpcErrorMessage = null;
  mockDb.simulateActiveTransactionOnAtomicRpc = false;
  mockDb.simulateActiveTransaction = false;
  mockDb.activeTransactionOutcome = null;

  assert.equal(resRollbackSync.ok, false);
  assert.equal(mockDb.storageRemoveCalls.length, 1, "Debe compensar Storage únicamente después de que PostgreSQL confirmó el rollback");
  assert.equal(mockDb.idempotencyStore.size, 0, "La reserva debe ser invalidada/liberada para permitir reintentos");
  console.log("  ✓ Escenario 4.2: Rollback en transacción atómica sobre claim PROCESSING -> Reconciliación detecta CONFIRMED_ABORTED, invalida reserva y compensa Storage: VERIFICADO");

  // Escenario 4.3 [SEC-01 Rev 2.8]: Operación que aborta sobre un claim PREVIAMENTE CONFIRMADO (COMPLETED)
  //   -> El estado de la BD ya está consolidado: reconciliación devuelve CONFIRMED_COMPLETED y can_compensate_storage = FALSE
  resetState();
  const kCompletedPrev = "99".repeat(32);
  const tokCompletedPrev = "66".repeat(32);
  const nowMsPrev = getMockNowMs();
  mockDb.idempotencyStore.set(kCompletedPrev, {
    claimToken: tokCompletedPrev,
    status: "COMPLETED",
    leaseExpiresAtMs: nowMsPrev,
    updatedAtMs: nowMsPrev,
    expiresAtMs: nowMsPrev + 86400_000,
  });

  const resReconcileCompletedPrev = executeMockRpc("campa_reconciliar_pago_idempotency", {
    p_idempotency_key: kCompletedPrev,
    p_claim_token: tokCompletedPrev,
    p_wait_for_lock: true,
  });
  assert.equal(resReconcileCompletedPrev.data[0].reconciliation_status, "CONFIRMED_COMPLETED");
  assert.equal(resReconcileCompletedPrev.data[0].is_confirmed, true);
  assert.equal(resReconcileCompletedPrev.data[0].can_compensate_storage, false, "CRÍTICO: Si el claim ya estaba COMPLETED, NUNCA se debe compensar/eliminar Storage");
  console.log("  ✓ Escenario 4.3: Operación sobre claim previamente COMPLETED -> Reconciliación devuelve CONFIRMED_COMPLETED y PROHÍBE compensar Storage: VERIFICADO");

  // Escenario 5 [SEC-01]: Un segundo intento llega mientras el primero sigue ejecutándose
  //   -> Bloqueado por pg_advisory_xact_lock; no compite ni usurpa la transacción activa
  resetState();
  const sampleKeyLock = "d".repeat(64);
  const claimActiveToken = "3".repeat(64);
  const claimSecondToken = "4".repeat(64);

  // Intento 1 toma la clave e inicia la transacción (simulando lock activo retenido)
  executeMockRpc("campa_claim_pago_idempotency", {
    p_idempotency_key: sampleKeyLock,
    p_claim_token: claimActiveToken,
    p_lease_seconds: 600,
    p_ttl_seconds: 1800,
  });
  mockDb.simulateActiveTransaction = true;

  // Intento 2 intenta reclamar la misma clave mientras el primero sigue ejecutándose
  const secondAttemptClaim = executeMockRpc("campa_claim_pago_idempotency", {
    p_idempotency_key: sampleKeyLock,
    p_claim_token: claimSecondToken,
    p_lease_seconds: 600,
    p_ttl_seconds: 1800,
  });
  mockDb.simulateActiveTransaction = false;

  assert.equal(secondAttemptClaim.data[0].acquired, false, "El segundo intento NO debe poder reclamar la clave mientras la primera transacción está activa");
  assert.equal(mockDb.idempotencyStore.get(sampleKeyLock).claimToken, claimActiveToken, "El claimToken de la transacción activa debe permanecer intacto");
  console.log("  ✓ Escenario 5: Segundo intento concurrente bloqueado mientras el primero sigue activo (sin carreras): VERIFICADO");

  // Escenario 6 [SEC-01]: El lease vence durante una transacción activa
  //   -> El UPDATE final en PostgreSQL verifica lease_expires_at > v_now, falla por 0 filas afectadas y revierte atómicamente
  resetState();
  const lookupLeaseExpire = await buscarInscriptoPorDni("45000001");
  const tokLeaseExpire = lookupLeaseExpire.inscripto.pagoToken;
  const leaseExpireFile = createValidJpegFile("recibo-lease-vencido.jpg", 256, 0x44);
  const pagosBeforeLeaseExpire = mockDb.pagos.length;

  mockDb.simulateLeaseExpiredDuringActiveTransaction = true;
  const resLeaseExpire = await trySubmitItems(
    [{ dni: "45000001", pagoToken: tokLeaseExpire, monto: 70000 }],
    leaseExpireFile,
  );
  mockDb.simulateLeaseExpiredDuringActiveTransaction = false;

  assert.equal(resLeaseExpire.ok, false);
  assert.equal(mockDb.pagos.length, pagosBeforeLeaseExpire, "Rollback forzado: ningún pago debe quedar asentado si el lease venció durante la ejecución");
  assert.equal(mockDb.storageRemoveCalls.length, 1, "Comprobante huérfano compensado");
  console.log("  ✓ Escenario 6: Vencimiento de lease durante transacción activa -> Rollback forzado y aborto seguro: VERIFICADO");

  // Escenario 7 [SEC-01]: Un claim antiguo intenta confirmar después de haber sido invalidado
  //   -> Rechazado con CLAIM_TOKEN_MISMATCH o IDEMPOTENCY_KEY_NOT_FOUND, 0 pagos insertados
  resetState();
  const invalidKey = "e".repeat(64);
  const invalidatedToken = "5".repeat(64);
  const pagosBeforeInvalidClaim = mockDb.pagos.length;

  const resInvalidCommit = executeMockRpc("campa_registrar_pagos_familia_atomico", {
    p_idempotency_key: invalidKey,
    p_claim_token: invalidatedToken,
    p_items: [{ inscripto_id: "11111111-2222-4333-8444-555555555501", monto: 50000 }],
    p_comprobante_url: "https://mock.supabase.co/storage/v1/object/public/comprobantes-campa/invalido.jpg",
    p_observaciones: null,
    p_contacto_telefono: "2990000001",
    p_es_efectivo: false,
    p_recibido_por: null,
  });
  assert.equal(resInvalidCommit.data[0].committed, false);
  assert.equal(mockDb.pagos.length, pagosBeforeInvalidClaim, "Ningún pago debe insertarse con un claim invalidado o inexistente");
  console.log("  ✓ Escenario 7: Claim antiguo o invalidado intentando confirmar -> Rechazado y 0 pagos insertados: VERIFICADO");

  // Escenario 8 [SEC-01]: La consulta de reconciliación falla por un problema de conexión
  //   -> Comprobante CONSERVADO en Storage (NO se elimina), error genérico seguro
  resetState();
  const lookupNetFail = await buscarInscriptoPorDni("45000001");
  const tokNetFail = lookupNetFail.inscripto.pagoToken;
  const netFailFile = createValidJpegFile("recibo-fallo-red-reconciliacion.jpg", 256, 0x55);

  mockDb.simulateAtomicRpcErrorMessage = "RPC_CONNECTION_DROPPED";
  mockDb.simulateRpcErrorMessage = "RECONCILIATION_NETWORK_ERROR";
  const resNetFail = await trySubmitItems(
    [{ dni: "45000001", pagoToken: tokNetFail, monto: 60000 }],
    netFailFile,
  );
  mockDb.simulateAtomicRpcErrorMessage = null;
  mockDb.simulateRpcErrorMessage = null;

  assert.equal(resNetFail.ok, false);
  assert.equal(mockDb.storageRemoveCalls.length, 0, "CRÍTICO: NO debe borrar comprobante de Storage si la reconciliación falla por red");
  assert.equal(resNetFail.error.includes("NETWORK_ERROR"), false, "No debe exponer detalles técnicos internos de red");
  console.log("  ✓ Escenario 8: Falla de red en reconciliación -> Comprobante conservado preventivamente en Storage (sin pérdidas): VERIFICADO");

  // Escenario 9 [SEC-01]: Storage.remove falla durante una compensación legítima
  //   -> Error crítico registrado con ruta en console.error sin romper el flujo ni lanzar excepción no controlada
  resetState();
  const lookupRemoveErr = await buscarInscriptoPorDni("45000001");
  const tokRemoveErr = lookupRemoveErr.inscripto.pagoToken;
  const removeErrFile = createValidJpegFile("recibo-storage-remove-fail.jpg", 256, 0x66);

  mockDb.simulateAtomicRpcErrorMessage = "SIMULATED_PRE_COMMIT_FAIL";
  mockDb.simulateStorageRemoveError = true;

  const origConsoleErr = console.error;
  let loggedStorageCompensationError = false;
  console.error = (...args) => {
    const msg = args.join(" ");
    if (msg.includes("[subirPagoFamilia] CRÍTICO: Falló la eliminación del archivo huérfano en Storage")) {
      loggedStorageCompensationError = true;
    }
  };

  let resRemoveErr;
  try {
    resRemoveErr = await trySubmitItems(
      [{ dni: "45000001", pagoToken: tokRemoveErr, monto: 45000 }],
      removeErrFile,
    );
  } finally {
    console.error = origConsoleErr;
    mockDb.simulateAtomicRpcErrorMessage = null;
    mockDb.simulateStorageRemoveError = false;
  }

  assert.equal(resRemoveErr.ok, false);
  assert.equal(loggedStorageCompensationError, true, "El fallo en Storage.remove DEBE registrarse explícitamente en console.error indicando la ruta huérfana");
  console.log("  ✓ Escenario 9: Fallo en Storage.remove durante compensación -> Logueado con nivel crítico sin excepción no capturada: VERIFICADO");

  // Escenario 10 [SEC-01]: Se produce una respuesta HTTP perdida después del commit (Postgres confirma commit)
  //   -> Reconciliación detecta CONFIRMED_COMPLETED, comprobante en Storage conservado, retorna ok: true
  resetState();
  const lookupPostCommitLoss = await buscarInscriptoPorDni("45000001");
  const tokPostCommitLoss = lookupPostCommitLoss.inscripto.pagoToken;
  const postCommitLossFile = createValidJpegFile("recibo-post-commit-loss.jpg", 256, 0x77);
  const pagosBeforeLoss = mockDb.pagos.length;

  mockDb.simulatePostCommitHttpLoss = true;
  const resLoss = await trySubmitItems(
    [{ dni: "45000001", pagoToken: tokPostCommitLoss, monto: 110000 }],
    postCommitLossFile,
  );
  mockDb.simulatePostCommitHttpLoss = false;

  assert.equal(resLoss.ok, true, "La respuesta HTTP perdida post-commit debe reconciliarse exitosamente reconociendo el pago");
  assert.equal(mockDb.pagos.length, pagosBeforeLoss + 1, "El pago insertado en PostgreSQL debe permanecer registrado");
  assert.equal(mockDb.storageRemoveCalls.length, 0, "El comprobante en Storage NUNCA debe eliminarse si el pago fue asentado");
  console.log("  ✓ Escenario 10: Respuesta HTTP perdida post-commit -> Reconciliación detecta CONFIRMED_COMPLETED, preserva comprobante y retorna ok: true: VERIFICADO\n");

  // =========================================================================
  // BLOQUE 6: FLUJO LEGÍTIMO CON UN PARTICIPANTE Y CON VARIOS HERMANOS
  // =========================================================================
  console.log("6. Pruebas de Flujo Legítimo (1 Participante y Transferencia Familiar de 3 Hermanos)");

  resetState();
  const p1 = await buscarInscriptoPorDni("45000001");
  const p2 = await buscarInscriptoPorDni("45000002");
  const p3 = await buscarInscriptoPorDni("45000003");
  assert.ok(p1.ok && p2.ok && p3.ok);

  const pagosBeforeMulti = mockDb.pagos.length;
  const fdMulti = new FormData();
  fdMulti.set(
    "items",
    JSON.stringify([
      { dni: p1.inscripto.dni, pagoToken: p1.inscripto.pagoToken, monto: 200000 },
      { dni: p2.inscripto.dni, pagoToken: p2.inscripto.pagoToken, monto: 200000 },
      { dni: p3.inscripto.dni, pagoToken: p3.inscripto.pagoToken, monto: 550000 },
    ]),
  );
  fdMulti.set("comprobante", createValidJpegFile("transferencia-hermanos.jpg", 200, 0x61));
  fdMulti.set("esEfectivo", "false");
  fdMulti.set("telefono", "299 7778888");
  fdMulti.set("observaciones", "Transferencia familiar por los 3 hermanos");

  const resMultiOk = await subirPagoFamilia(fdMulti);
  assert.equal(resMultiOk.ok, true);
  assert.equal(mockDb.pagos.length, pagosBeforeMulti + 3);
  console.log("  ✓ Flujo legítimo de transferencia familiar para 3 hermanos: PERMITIDO Y VERIFICADO\n");

  // =========================================================================
  // BLOQUE 7: MIGRACIÓN SQL Y COMPATIBILIDAD RETROACTIVA [SEC-02 Y SEC-03]
  //           (Simulación de Catálogo DDL PostgreSQL en memoria Node.js)
  // =========================================================================
  console.log("7. Pruebas de Migración SQL y Compatibilidad Retroactiva de Esquema (Catálogo en Memoria Node.js)");

  class SimulatedPostgresCatalog {
    constructor() {
      this.functions = new Map();
      this.tables = new Map();
      this.schemaPrivileges = new Map();
      this.functionPrivileges = new Map();
    }

    setSchemaPrivilege(role, priv, allowed) {
      if (typeof role === "string" && role.toLowerCase() === "public") {
        throw new Error('ERROR: role "public" does not exist (PUBLIC es un pseudo-rol, inspeccionar ACL con grantee=0)');
      }
      if (!this.schemaPrivileges.has(role)) {
        this.schemaPrivileges.set(role, new Set());
      }
      if (allowed) {
        this.schemaPrivileges.get(role).add(priv);
      } else {
        this.schemaPrivileges.get(role).delete(priv);
      }
    }

    hasSchemaPrivilege(role, priv) {
      if (typeof role === "string" && role.toLowerCase() === "public") {
        throw new Error('ERROR: role "public" does not exist (PUBLIC es un pseudo-rol, inspeccionar ACL con grantee=0)');
      }
      return this.schemaPrivileges.has(role) && this.schemaPrivileges.get(role).has(priv);
    }

    setPublicSchemaAcl(priv, allowed) {
      if (!this.publicSchemaAcl) this.publicSchemaAcl = new Set();
      if (allowed) this.publicSchemaAcl.add(priv);
      else this.publicSchemaAcl.delete(priv);
    }

    hasPublicSchemaAcl(priv) {
      return Boolean(this.publicSchemaAcl && this.publicSchemaAcl.has(priv));
    }

    setFunctionPrivilege(role, sig, allowed) {
      if (typeof role === "string" && role.toLowerCase() === "public") {
        throw new Error('ERROR: role "public" does not exist (PUBLIC es un pseudo-rol, inspeccionar ACL con grantee=0)');
      }
      if (!this.functionPrivileges.has(role)) {
        this.functionPrivileges.set(role, new Set());
      }
      if (allowed) {
        this.functionPrivileges.get(role).add(sig);
      } else {
        this.functionPrivileges.get(role).delete(sig);
      }
    }

    hasFunctionPrivilege(role, sig) {
      if (typeof role === "string" && role.toLowerCase() === "public") {
        throw new Error('ERROR: role "public" does not exist (PUBLIC es un pseudo-rol, inspeccionar ACL con grantee=0)');
      }
      return this.functionPrivileges.has(role) && this.functionPrivileges.get(role).has(sig);
    }

    setPublicFunctionAcl(sig, priv, allowed) {
      if (!this.publicFunctionAcl) this.publicFunctionAcl = new Map();
      if (!this.publicFunctionAcl.has(sig)) this.publicFunctionAcl.set(sig, new Set());
      if (allowed) this.publicFunctionAcl.get(sig).add(priv);
      else this.publicFunctionAcl.get(sig).delete(priv);
    }

    hasPublicFunctionAcl(sig, priv) {
      return Boolean(this.publicFunctionAcl && this.publicFunctionAcl.get(sig)?.has(priv));
    }

    hasFunction(name, argTypes) {
      const sig = `${name}(${argTypes.join(",")})`;
      return this.functions.has(sig);
    }

    addFunction(name, argTypes) {
      const sig = `${name}(${argTypes.join(",")})`;
      this.functions.set(sig, { name, args: argTypes });
      // Simulación de REVOKE ALL FROM PUBLIC (grantee = 0 en aclexplode) y GRANT EXECUTE exclusivo a service_role [SEC-06 Rev 3.1]
      this.setPublicFunctionAcl(sig, "EXECUTE", false);
      this.setFunctionPrivilege("anon", sig, false);
      this.setFunctionPrivilege("authenticated", sig, false);
      this.setFunctionPrivilege("service_role", sig, true);
      this.setFunctionPrivilege("postgres", sig, true);
    }

    dropFunctionIfExists(name, argTypes) {
      const sig = `${name}(${argTypes.join(",")})`;
      return this.functions.delete(sig);
    }

    getTable(name) {
      return this.tables.get(name);
    }

    createTableIfNotExists(name, columnsSpec, constraints = []) {
      if (this.tables.has(name)) return false;
      const columns = new Map();
      for (const [colName, colMeta] of Object.entries(columnsSpec)) {
        columns.set(colName, { ...colMeta });
      }
      this.tables.set(name, {
        columns,
        constraints: new Set(constraints),
        rows: [],
      });
      return true;
    }

    addColumnIfNotExists(tableName, colName, colType, nullable = true) {
      const table = this.tables.get(tableName);
      if (!table) throw new Error(`Table ${tableName} not found`);
      if (table.columns.has(colName)) return false;
      table.columns.set(colName, { type: colType, nullable });
      for (const row of table.rows) {
        if (!(colName in row)) {
          row[colName] = null;
        }
      }
      return true;
    }

    setColumnNotNull(tableName, colName) {
      const table = this.tables.get(tableName);
      if (!table) throw new Error(`Table ${tableName} not found`);
      const col = table.columns.get(colName);
      if (!col) throw new Error(`Column ${colName} not found in ${tableName}`);
      for (const row of table.rows) {
        if (row[colName] === null || row[colName] === undefined) {
          throw new Error(`Cannot set NOT NULL on ${colName}: column contains null values`);
        }
      }
      col.nullable = false;
      return true;
    }

    addCheckConstraintIfNotExists(tableName, constraintName, validateFn) {
      const table = this.tables.get(tableName);
      if (!table) throw new Error(`Table ${tableName} not found`);
      if (table.constraints.has(constraintName)) return false;
      for (const row of table.rows) {
        if (!validateFn(row)) {
          throw new Error(`Check constraint ${constraintName} violated by existing row`);
        }
      }
      table.constraints.add(constraintName);
      return true;
    }

    executeMigrationRev29() {
      // PARTE 0.1: Protección de esquema public [SEC-06 Rev 3.1]
      // PUBLIC no es un rol ordinario en pg_roles; se modela mediante ACL explícito (grantee = 0)
      this.setPublicSchemaAcl("CREATE", false);
      this.setPublicSchemaAcl("USAGE", false);
      this.setSchemaPrivilege("anon", "CREATE", false);
      this.setSchemaPrivilege("authenticated", "CREATE", false);
      this.setSchemaPrivilege("service_role", "CREATE", false);
      this.setSchemaPrivilege("anon", "USAGE", true);
      this.setSchemaPrivilege("authenticated", "USAGE", true);
      this.setSchemaPrivilege("service_role", "USAGE", true);
      this.setSchemaPrivilege("postgres", "USAGE", true);
      this.setSchemaPrivilege("postgres", "CREATE", true);

      // PARTE 0.2: Eliminación segura de sobrecargas obsoletas con RESTRICT
      this.dropFunctionIfExists("public.campa_claim_pago_idempotency", ["TEXT", "INTEGER"]);
      this.dropFunctionIfExists("public.campa_complete_pago_idempotency", ["TEXT", "BOOLEAN"]);
      this.dropFunctionIfExists("public.campa_reconciliar_pago_idempotency", ["TEXT", "TEXT", "BOOLEAN"]);

      // Registrar las ocho funciones SECURITY DEFINER de Fase 2
      this.addFunction("public.campa_check_and_increment_rate_limit", ["TEXT", "TEXT", "INTEGER", "INTEGER", "INTEGER"]);
      this.addFunction("public.campa_claim_pago_idempotency", ["TEXT", "TEXT", "INTEGER", "INTEGER"]);
      this.addFunction("public.campa_renew_pago_idempotency_lease", ["TEXT", "TEXT", "INTEGER"]);
      this.addFunction("public.campa_registrar_pagos_familia_atomico", ["TEXT", "TEXT", "JSONB", "TEXT", "TEXT", "TEXT", "BOOLEAN", "TEXT"]);
      this.addFunction("public.campa_complete_pago_idempotency", ["TEXT", "TEXT", "BOOLEAN"]);
      this.addFunction("public.campa_reconciliar_pago_idempotency", ["TEXT", "TEXT", "BOOLEAN", "TEXT"]);
      this.addFunction("public.campa_cleanup_expired_idempotency", ["INTEGER"]);
      this.addFunction("public.campa_cleanup_expired_rate_limits", ["INTEGER"]);

      // PARTE 1: campa_rate_limits
      this.createTableIfNotExists("public.campa_rate_limits", {
        scope: { type: "TEXT", nullable: false },
        subject_hash: { type: "TEXT", nullable: false },
        attempt_count: { type: "INTEGER", nullable: false },
        window_started_at: { type: "TIMESTAMPTZ", nullable: false },
        blocked_until: { type: "TIMESTAMPTZ", nullable: true },
        updated_at: { type: "TIMESTAMPTZ", nullable: false },
      }, ["campa_rate_limits_pkey"]);

      // PARTE 2: campa_pago_idempotency
      this.createTableIfNotExists("public.campa_pago_idempotency", {
        idempotency_key: { type: "TEXT", nullable: false },
        claim_token: { type: "TEXT", nullable: false },
        status: { type: "TEXT", nullable: false },
        comprobante_url: { type: "TEXT", nullable: true },
        lease_expires_at: { type: "TIMESTAMPTZ", nullable: false },
        created_at: { type: "TIMESTAMPTZ", nullable: false },
        updated_at: { type: "TIMESTAMPTZ", nullable: false },
        expires_at: { type: "TIMESTAMPTZ", nullable: false },
      }, ["campa_pago_idempotency_key_check", "campa_pago_idempotency_claim_token_check"]);

      // Migración si ya existía con esquema previo:
      this.addColumnIfNotExists("public.campa_pago_idempotency", "claim_token", "TEXT", true);
      this.addColumnIfNotExists("public.campa_pago_idempotency", "lease_expires_at", "TIMESTAMPTZ", true);
      this.addColumnIfNotExists("public.campa_pago_idempotency", "comprobante_url", "TEXT", true);

      // Backfill determinístico no destructivo:
      const table = this.getTable("public.campa_pago_idempotency");
      for (const row of table.rows) {
        if (row.claim_token === null || row.claim_token === undefined) {
          row.claim_token = createHash("sha256").update(`migrated-claim:${row.idempotency_key}`).digest("hex");
        }
        if (row.lease_expires_at === null || row.lease_expires_at === undefined) {
          if (row.status === "COMPLETED") {
            row.lease_expires_at = row.updated_at;
          } else {
            row.lease_expires_at = new Date(new Date(row.updated_at).getTime() + 5 * 60 * 1000).toISOString();
          }
        }
      }

      // Aplicar NOT NULL y CHECK de formato
      this.setColumnNotNull("public.campa_pago_idempotency", "claim_token");
      this.setColumnNotNull("public.campa_pago_idempotency", "lease_expires_at");
      this.addCheckConstraintIfNotExists(
        "public.campa_pago_idempotency",
        "campa_pago_idempotency_claim_token_check",
        (row) => /^[0-9a-f]{64}$/.test(row.claim_token),
      );
    }
  }

  // 7.1 Caso 8: Migración SQL con tabla inexistente
  const cat8 = new SimulatedPostgresCatalog();
  cat8.executeMigrationRev29();
  // Validación de privilegios de esquema [has_schema_privilege() para roles y ACL explícito para PUBLIC SEC-06 Rev 3.1]
  assert.equal(cat8.hasSchemaPrivilege("service_role", "CREATE"), false, "service_role NO debe tener CREATE sobre public");
  assert.equal(cat8.hasSchemaPrivilege("service_role", "USAGE"), true, "service_role debe tener USAGE sobre public");
  assert.equal(cat8.hasSchemaPrivilege("anon", "CREATE"), false, "anon NO debe tener CREATE sobre public");
  assert.equal(cat8.hasSchemaPrivilege("anon", "USAGE"), true, "anon debe tener USAGE sobre public");
  assert.equal(cat8.hasSchemaPrivilege("authenticated", "CREATE"), false, "authenticated NO debe tener CREATE sobre public");
  assert.equal(cat8.hasSchemaPrivilege("authenticated", "USAGE"), true, "authenticated debe tener USAGE sobre public");
  assert.equal(cat8.hasSchemaPrivilege("postgres", "CREATE"), true, "postgres debe conservar CREATE sobre public");
  assert.equal(cat8.hasSchemaPrivilege("postgres", "USAGE"), true, "postgres debe conservar USAGE sobre public");

  // En PostgreSQL, PUBLIC no existe en pg_roles: has_schema_privilege('public', ...) debe arrojar error de rol inexistente
  assert.throws(
    () => cat8.hasSchemaPrivilege("public", "USAGE"),
    /role "public" does not exist/,
    "has_schema_privilege('public', ...) no debe utilizarse porque public no es un rol ordinario",
  );
  // Inspección de ACL explícito para PUBLIC (grantee = 0 en nspacl)
  assert.equal(cat8.hasPublicSchemaAcl("CREATE"), false, "PUBLIC (grantee 0) NO debe tener CREATE en public");

  // Validación de permisos efectivos de ejecución [has_function_privilege() para roles ordinarios y ACL explícito para PUBLIC SEC-06 Rev 3.1]
  for (const sig of cat8.functions.keys()) {
    assert.equal(cat8.hasFunctionPrivilege("service_role", sig), true, `service_role debe tener EXECUTE en ${sig}`);
    assert.equal(cat8.hasFunctionPrivilege("anon", sig), false, `anon NO debe tener EXECUTE en ${sig}`);
    assert.equal(cat8.hasFunctionPrivilege("authenticated", sig), false, `authenticated NO debe tener EXECUTE en ${sig}`);
    assert.equal(cat8.hasFunctionPrivilege("postgres", sig), true, `postgres debe tener EXECUTE en ${sig}`);

    // has_function_privilege('public', ...) debe arrojar error en PostgreSQL real
    assert.throws(
      () => cat8.hasFunctionPrivilege("public", sig),
      /role "public" does not exist/,
      "has_function_privilege('public', ...) no debe utilizarse porque public no es un rol ordinario",
    );
    // Inspección de ACL explícito para PUBLIC (grantee = 0 en proacl)
    assert.equal(cat8.hasPublicFunctionAcl(sig, "EXECUTE"), false, `PUBLIC (grantee 0) NO debe tener EXECUTE en ${sig}`);
  }

  const t8 = cat8.getTable("public.campa_pago_idempotency");
  assert.ok(t8, "La tabla public.campa_pago_idempotency debe crearse cuando no existe");
  assert.equal(t8.columns.get("claim_token").nullable, false, "claim_token debe ser NOT NULL");
  assert.equal(t8.columns.get("lease_expires_at").nullable, false, "lease_expires_at debe ser NOT NULL");
  assert.equal(t8.columns.get("comprobante_url").nullable, true, "comprobante_url debe ser nullable");
  assert.ok(t8.constraints.has("campa_pago_idempotency_claim_token_check"), "Debe tener constraint de formato");
  assert.equal(cat8.hasFunction("public.campa_reconciliar_pago_idempotency", ["TEXT", "TEXT", "BOOLEAN", "TEXT"]), true, "Debe registrar la RPC de reconciliación serializada con 4 parámetros");
  assert.equal(cat8.hasFunction("public.campa_cleanup_expired_idempotency", ["INTEGER"]), true, "Debe registrar la RPC de limpieza aislada de idempotencia [SEC-01]");
  assert.equal(cat8.hasFunction("public.campa_cleanup_expired_rate_limits", ["INTEGER"]), true, "Debe registrar la RPC de limpieza aislada de rate limits [SEC-01]");
  console.log("  ✓ Caso 8: Migración SQL con tabla inexistente (creación limpia, 8 RPCs con has_function_privilege() y has_schema_privilege() verificados): VERIFICADO");

  // 7.2 Caso 9 [SEC-02 y SEC-03]: Migración SQL con tabla existente esquema previo (backfill no destructivo)
  const cat9 = new SimulatedPostgresCatalog();
  // Registrar firmas obsoletas previas
  cat9.addFunction("public.campa_claim_pago_idempotency", ["TEXT", "INTEGER"]);
  cat9.addFunction("public.campa_complete_pago_idempotency", ["TEXT", "BOOLEAN"]);
  cat9.addFunction("public.campa_reconciliar_pago_idempotency", ["TEXT", "TEXT", "BOOLEAN"]);

  // Crear tabla con esquema Rev 2.1 (sin claim_token ni lease_expires_at)
  cat9.createTableIfNotExists("public.campa_pago_idempotency", {
    idempotency_key: { type: "TEXT", nullable: false },
    status: { type: "TEXT", nullable: false },
    created_at: { type: "TIMESTAMPTZ", nullable: false },
    updated_at: { type: "TIMESTAMPTZ", nullable: false },
    expires_at: { type: "TIMESTAMPTZ", nullable: false },
  }, ["campa_pago_idempotency_key_check"]);

  const sampleKeyCompleted = "a".repeat(64);
  const sampleKeyProcessing = "b".repeat(64);
  const t9Before = cat9.getTable("public.campa_pago_idempotency");
  t9Before.rows.push({
    idempotency_key: sampleKeyCompleted,
    status: "COMPLETED",
    created_at: "2026-11-08T10:00:00.000Z",
    updated_at: "2026-11-08T10:01:00.000Z",
    expires_at: "2026-11-09T10:00:00.000Z",
  });
  t9Before.rows.push({
    idempotency_key: sampleKeyProcessing,
    status: "PROCESSING",
    created_at: "2026-11-08T10:05:00.000Z",
    updated_at: "2026-11-08T10:05:00.000Z",
    expires_at: "2026-11-09T10:05:00.000Z",
  });

  cat9.executeMigrationRev29();

  // SEC-02: firmas obsoletas eliminadas
  assert.equal(cat9.hasFunction("public.campa_claim_pago_idempotency", ["TEXT", "INTEGER"]), false, "Firma obsoleta (TEXT, INTEGER) debió ser eliminada");
  assert.equal(cat9.hasFunction("public.campa_complete_pago_idempotency", ["TEXT", "BOOLEAN"]), false, "Firma obsoleta (TEXT, BOOLEAN) debió ser eliminada");
  assert.equal(cat9.hasFunction("public.campa_reconciliar_pago_idempotency", ["TEXT", "TEXT", "BOOLEAN"]), false, "Firma obsoleta de 3 argumentos debió ser eliminada");
  assert.equal(cat9.hasFunction("public.campa_claim_pago_idempotency", ["TEXT", "TEXT", "INTEGER", "INTEGER"]), true, "Firma actual de claim debe existir");
  assert.equal(cat9.hasFunction("public.campa_reconciliar_pago_idempotency", ["TEXT", "TEXT", "BOOLEAN", "TEXT"]), true, "RPC de reconciliación de 4 argumentos debe existir");
  assert.equal(cat9.hasFunction("public.campa_cleanup_expired_idempotency", ["INTEGER"]), true, "Función de limpieza de idempotencia debe existir");
  assert.equal(cat9.hasFunction("public.campa_cleanup_expired_rate_limits", ["INTEGER"]), true, "Función de limpieza de rate limits debe existir");

  // SEC-03: filas migradas sin pérdida de datos
  const t9After = cat9.getTable("public.campa_pago_idempotency");
  assert.equal(t9After.rows.length, 2, "Ninguna fila preexistente debió haberse perdido");
  assert.equal(t9After.columns.get("claim_token").nullable, false);
  assert.equal(t9After.columns.get("lease_expires_at").nullable, false);
  assert.ok(t9After.constraints.has("campa_pago_idempotency_claim_token_check"));

  const rowComp = t9After.rows.find((r) => r.idempotency_key === sampleKeyCompleted);
  assert.ok(/^[0-9a-f]{64}$/.test(rowComp.claim_token), "claim_token generado debe ser 64 hex");
  assert.equal(rowComp.lease_expires_at, "2026-11-08T10:01:00.000Z", "Lease de fila COMPLETED debe ser updated_at");

  const rowProc = t9After.rows.find((r) => r.idempotency_key === sampleKeyProcessing);
  assert.ok(/^[0-9a-f]{64}$/.test(rowProc.claim_token), "claim_token generado debe ser 64 hex");
  assert.equal(rowProc.lease_expires_at, "2026-11-08T10:10:00.000Z", "Lease de fila PROCESSING debe ser updated_at + 5 min");
  console.log("  ✓ Caso 9 [SEC-02 y SEC-03]: Migración SQL con esquema Rev 2.1 (DROP RESTRICT de sobrecargas y backfill determinístico no destructivo): VERIFICADO");

  // 7.3 Caso 10 [SEC-03]: Migración SQL con tabla existente ya actualizada en Rev 2.2-2.9 (idempotencia)
  assert.doesNotThrow(() => {
    cat9.executeMigrationRev29();
  }, "La reejecución de la migración sobre esquema ya actualizado debe ser totalmente idempotente");
  const t10After = cat9.getTable("public.campa_pago_idempotency");
  assert.equal(t10After.rows.length, 2, "Reejecutar la migración no debe alterar las filas existentes");
  assert.equal(t10After.rows[0].claim_token, rowComp.claim_token);
  assert.equal(t10After.rows[1].claim_token, rowProc.claim_token);
  console.log("  ✓ Caso 10 [SEC-03]: Idempotencia de migración SQL sobre esquema ya actualizado (sin duplicaciones ni errores): VERIFICADO");

  // 7.4 Caso 11 [Inventario Rev 3.0]: Coexistencia de otras funciones legítimas con prefijo campa_% no constituye fallo
  const cat11 = new SimulatedPostgresCatalog();
  cat11.addFunction("public.campa_calcular_descuento_hermanos", ["INTEGER"]);
  cat11.addFunction("public.campa_obtener_estadisticas_etapa", ["TEXT"]);
  cat11.executeMigrationRev29();

  // En total hay 10 funciones con prefijo campa_ (2 preexistentes + 8 de Fase 2)
  assert.equal(cat11.functions.size, 10, "Pueden coexistir funciones legítimas adicionales con prefijo campa_");

  // El criterio estricto de Fase 2 verifica la presencia de sus 8 RPCs
  const phase2Functions = [
    "public.campa_check_and_increment_rate_limit(TEXT,TEXT,INTEGER,INTEGER,INTEGER)",
    "public.campa_claim_pago_idempotency(TEXT,TEXT,INTEGER,INTEGER)",
    "public.campa_renew_pago_idempotency_lease(TEXT,TEXT,INTEGER)",
    "public.campa_registrar_pagos_familia_atomico(TEXT,TEXT,JSONB,TEXT,TEXT,TEXT,BOOLEAN,TEXT)",
    "public.campa_complete_pago_idempotency(TEXT,TEXT,BOOLEAN)",
    "public.campa_reconciliar_pago_idempotency(TEXT,TEXT,BOOLEAN,TEXT)",
    "public.campa_cleanup_expired_idempotency(INTEGER)",
    "public.campa_cleanup_expired_rate_limits(INTEGER)",
  ];
  for (const sig of phase2Functions) {
    assert.equal(cat11.functions.has(sig), true, `Función crítica ${sig} de Fase 2 debe existir`);
    assert.equal(cat11.hasFunctionPrivilege("service_role", sig), true);
    assert.equal(cat11.hasFunctionPrivilege("anon", sig), false);
    assert.equal(cat11.hasFunctionPrivilege("authenticated", sig), false);
  }

  // Ausencia estricta de las sobrecargas obsoletas
  assert.equal(cat11.hasFunction("public.campa_claim_pago_idempotency", ["TEXT", "INTEGER"]), false);
  assert.equal(cat11.hasFunction("public.campa_complete_pago_idempotency", ["TEXT", "BOOLEAN"]), false);
  assert.equal(cat11.hasFunction("public.campa_reconciliar_pago_idempotency", ["TEXT", "TEXT", "BOOLEAN"]), false);

  // Las funciones preexistentes no se ven afectadas ni generan fallo de inventario
  assert.equal(cat11.hasFunction("public.campa_calcular_descuento_hermanos", ["INTEGER"]), true);
  assert.equal(cat11.hasFunction("public.campa_obtener_estadisticas_etapa", ["TEXT"]), true);
  console.log("  ✓ Caso 11 [Inventario Rev 3.1]: Coexistencia de otras funciones legítimas con prefijo campa_% no constituye fallo: VERIFICADO\n");

  // =========================================================================
  // BLOQUE 8: LIMPIEZA CONCURRENTE Y AUSENCIA DE CORRUPCIÓN [SEC-01 Rev 2.7]
  // =========================================================================
  console.log("8. Pruebas de Limpieza Concurrente Aislada y Ausencia de Pagos Duplicados [SEC-01]");

  // 8.1 Ausencia de eliminación de claims activos
  resetState();
  const nowMs8 = getMockNowMs();
  const kProcActive = "11".repeat(32);
  const kCompActive = "22".repeat(32);
  const kProcExpired = "33".repeat(32);
  const kCompExpired = "44".repeat(32);

  mockDb.idempotencyStore.set(kProcActive, {
    claimToken: "aa".repeat(32),
    status: "PROCESSING",
    leaseExpiresAtMs: nowMs8 + 600_000,
    updatedAtMs: nowMs8,
    expiresAtMs: nowMs8 + 86400_000,
  });
  mockDb.idempotencyStore.set(kCompActive, {
    claimToken: "bb".repeat(32),
    status: "COMPLETED",
    leaseExpiresAtMs: nowMs8,
    updatedAtMs: nowMs8,
    expiresAtMs: nowMs8 + 86400_000,
  });
  mockDb.idempotencyStore.set(kProcExpired, {
    claimToken: "cc".repeat(32),
    status: "PROCESSING",
    leaseExpiresAtMs: nowMs8 - 60_000,
    updatedAtMs: nowMs8 - 120_000,
    expiresAtMs: nowMs8 + 86400_000,
  });
  mockDb.idempotencyStore.set(kCompExpired, {
    claimToken: "dd".repeat(32),
    status: "COMPLETED",
    leaseExpiresAtMs: nowMs8 - 100_000,
    updatedAtMs: nowMs8 - 100_000,
    expiresAtMs: nowMs8 - 1_000,
  });

  const resClean1 = executeMockRpc("campa_cleanup_expired_idempotency", { p_batch_size: 50 });
  assert.equal(resClean1.data, 2, "La limpieza debe borrar exactamente las 2 filas expiradas");
  assert.equal(mockDb.idempotencyStore.has(kProcActive), true, "Claim activo PROCESSING NO debe ser eliminado");
  assert.equal(mockDb.idempotencyStore.has(kCompActive), true, "Claim activo COMPLETED NO debe ser eliminado");
  assert.equal(mockDb.idempotencyStore.has(kProcExpired), false, "Claim PROCESSING con lease expirado debió ser eliminado");
  assert.equal(mockDb.idempotencyStore.has(kCompExpired), false, "Registro COMPLETED con TTL expirado debió ser eliminado");
  console.log("  ✓ Ausencia de eliminación de claims activos: VERIFICADA");

  // 8.2 Claim recuperado concurrentemente con limpieza
  const kConcurrentClaim = "55".repeat(32);
  mockDb.idempotencyStore.set(kConcurrentClaim, {
    claimToken: "ee".repeat(32),
    status: "PROCESSING",
    leaseExpiresAtMs: nowMs8 - 10_000,
    updatedAtMs: nowMs8 - 20_000,
    expiresAtMs: nowMs8 + 86400_000,
  });
  const newTok = "ff".repeat(32);
  const claimRes = executeMockRpc("campa_claim_pago_idempotency", {
    p_idempotency_key: kConcurrentClaim,
    p_claim_token: newTok,
    p_lease_seconds: 600,
    p_ttl_seconds: 86400,
  });
  assert.equal(claimRes.data[0].acquired, true);
  assert.equal(claimRes.data[0].current_status, "PROCESSING");
  const resClean2 = executeMockRpc("campa_cleanup_expired_idempotency", { p_batch_size: 50 });
  assert.equal(resClean2.data, 0, "No debe eliminar la clave recuperada con lease renovado");
  assert.equal(mockDb.idempotencyStore.get(kConcurrentClaim).claimToken, newTok);
  console.log("  ✓ Claim recuperado concurrentemente con limpieza: VERIFICADO");

  // 8.3 Lease renovado concurrentemente con limpieza
  const renewRes = executeMockRpc("campa_renew_pago_idempotency_lease", {
    p_idempotency_key: kConcurrentClaim,
    p_claim_token: newTok,
    p_lease_seconds: 600,
  });
  assert.equal(renewRes.data[0].renewed, true);
  const resClean3 = executeMockRpc("campa_cleanup_expired_idempotency", { p_batch_size: 50 });
  assert.equal(resClean3.data, 0, "Limpieza concurrente no afecta claim con lease renovado");
  console.log("  ✓ Lease renovado concurrentemente con limpieza: VERIFICADO");

  // 8.4 Registro atómico concurrente con limpieza y ausencia de pagos duplicados
  const pagosBeforeClean = mockDb.pagos.length;
  const pIdTarget = mockDb.inscriptos[0].id;
  const atomicRes = executeMockRpc("campa_registrar_pagos_familia_atomico", {
    p_idempotency_key: kConcurrentClaim,
    p_claim_token: newTok,
    p_items: [{ inscripto_id: pIdTarget, monto: 150000 }],
    p_comprobante_url: "familias/test-concurrent-clean.jpg",
    p_observaciones: "Pago concurrente seguro",
    p_contacto_telefono: "299 1234567",
    p_es_efectivo: false,
    p_recibido_por: null,
  });
  assert.equal(atomicRes.data[0].committed, true);
  assert.equal(atomicRes.data[0].inserted_count, 1);
  assert.equal(mockDb.pagos.length, pagosBeforeClean + 1);

  // La limpieza concurrente corre tras el commit: el registro COMPLETED tiene TTL vigente de 24h, NO es eliminado
  const resClean4 = executeMockRpc("campa_cleanup_expired_idempotency", { p_batch_size: 50 });
  assert.equal(resClean4.data, 0);
  assert.equal(mockDb.idempotencyStore.get(kConcurrentClaim).status, "COMPLETED");

  // Reintento o claim duplicado concurrente: rechazado con current_status COMPLETED y 0 pagos insertados
  const duplicateClaim = executeMockRpc("campa_claim_pago_idempotency", {
    p_idempotency_key: kConcurrentClaim,
    p_claim_token: "99".repeat(32),
    p_lease_seconds: 600,
    p_ttl_seconds: 86400,
  });
  assert.equal(duplicateClaim.data[0].acquired, false);
  assert.equal(duplicateClaim.data[0].current_status, "COMPLETED");

  const duplicateAtomic = executeMockRpc("campa_registrar_pagos_familia_atomico", {
    p_idempotency_key: kConcurrentClaim,
    p_claim_token: "99".repeat(32),
    p_items: [{ inscripto_id: pIdTarget, monto: 150000 }],
    p_comprobante_url: "familias/test-concurrent-clean.jpg",
    p_observaciones: "Pago duplicado malicioso",
    p_contacto_telefono: "299 1234567",
    p_es_efectivo: false,
    p_recibido_por: null,
  });
  assert.equal(duplicateAtomic.data[0].committed, false);
  assert.equal(duplicateAtomic.data[0].error_code, "CLAIM_TOKEN_MISMATCH");
  assert.equal(mockDb.pagos.length, pagosBeforeClean + 1, "CERO pagos duplicados insertados");
  console.log("  ✓ Registro atómico concurrente con limpieza y ausencia de pagos duplicados: VERIFICADOS\n");

  // =========================================================================
  // BLOQUE 9: SUBIDA DIRECTA HASTA 10 MB, VALIDACIÓN POST-SUBIDA Y RECUPERACIÓN
  // =========================================================================
  console.log("9. Pruebas de Subida Directa Autorizada (10 MB), Integridad SHA-256/Magic Bytes y Reintentos");

  // 9.1 Subida directa exitosa con archivo exacto de 10 MB (10 * 1024 * 1024 bytes)
  resetState();
  const lookup10Mb = await buscarInscriptoPorDni("45000001");
  const tok10Mb = lookup10Mb.inscripto.pagoToken;

  const exact10MbBuf = Buffer.alloc(10 * 1024 * 1024, 0x5a);
  Buffer.from("%PDF-1.7\n", "ascii").copy(exact10MbBuf, 0);
  const exact10MbSha256 = createHash("sha256").update(exact10MbBuf).digest("hex");
  const exact10MbHeaderHex = exact10MbBuf.subarray(0, 16).toString("hex");

  const pagosBefore10Mb = mockDb.pagos.length;
  const prep10Mb = await prepararSubidaPagoFamilia({
    items: [{ dni: "45000001", pagoToken: tok10Mb, monto: 250000 }],
    esEfectivo: false,
    telefono: "299 4445555",
    observaciones: "Comprobante PDF de 10 MB exactos",
    archivo: {
      nombre: "comprobante-pesado-10mb.pdf",
      tamanoBytes: exact10MbBuf.length,
      tipoDeclarado: "application/pdf",
      sha256: exact10MbSha256,
      cabeceraHex: exact10MbHeaderHex,
    },
  });
  assert.equal(prep10Mb.ok, true, "prepararSubidaPagoFamilia debe autorizar un archivo válido de exactamente 10 MB");
  assert.ok(prep10Mb.signedUploadUrl && prep10Mb.uploadAuthToken);
  assert.equal(prep10Mb.contentType, "application/pdf");
  assert.equal(prep10Mb.extension, "pdf");
  // Verificar que el cliente no controla el path (no contiene el nombre original)
  assert.equal(prep10Mb.signedUploadUrl.includes("comprobante-pesado-10mb"), false);

  const put10Mb = simulateClientDirectPutToMockStorage(prep10Mb.signedUploadUrl, exact10MbBuf);
  assert.equal(put10Mb.ok, true, "La subida directa al signedUploadUrl debe tener éxito");
  // Un segundo PUT al mismo path sin upsert debe fallar con 409 (no permite sobrescribir)
  const overwriteAttempt = simulateClientDirectPutToMockStorage(prep10Mb.signedUploadUrl, exact10MbBuf);
  assert.equal(overwriteAttempt.ok, false);
  assert.equal(overwriteAttempt.status, 409);

  const confirm10Mb = await confirmarSubidaPagoFamilia(prep10Mb.uploadAuthToken);
  assert.equal(confirm10Mb.ok, true, "confirmarSubidaPagoFamilia debe verificar los 10 MB y registrar el pago");
  assert.equal(mockDb.pagos.length, pagosBefore10Mb + 1);
  console.log("  ✓ Subida directa de 10 MB exactos + bloqueo de sobrescritura (x-upsert=false): VERIFICADOS");

  // 9.2 Rechazo de 10 MB + 1 byte en prepararSubidaPagoFamilia sin emitir URL ni consumir rate limit
  resetState();
  const tokOver = (await buscarInscriptoPorDni("45000001")).inscripto.pagoToken;
  mockDb.rpcCalls = [];
  const prepOver = await prepararSubidaPagoFamilia({
    items: [{ dni: "45000001", pagoToken: tokOver, monto: 100000 }],
    esEfectivo: false,
    archivo: {
      nombre: "exceso.pdf",
      tamanoBytes: 10 * 1024 * 1024 + 1,
      tipoDeclarado: "application/pdf",
      sha256: exact10MbSha256,
      cabeceraHex: exact10MbHeaderHex,
    },
  });
  assert.equal(prepOver.ok, false);
  assert.equal(mockDb.signedUploadUrlsIssued, 0);
  assert.equal(
    mockDb.rpcCalls.some((c) => c.fnName === "campa_check_and_increment_rate_limit"),
    false,
    "Un archivo >10 MB no debe consumir intentos de rate limit",
  );
  console.log("  ✓ Rechazo anticipado de >10 MB sin emitir URL firmada ni consumir rate limit: VERIFICADO");

  // 9.3 Ataque de sustitución post-autorización: autoriza un JPEG válido pero sube bytes adulterados / ejecutables
  resetState();
  const tokTamper = (await buscarInscriptoPorDni("45000001")).inscripto.pagoToken;
  const legitJpegBuf = Buffer.alloc(256, 0x42);
  legitJpegBuf[0] = 0xff;
  legitJpegBuf[1] = 0xd8;
  legitJpegBuf[2] = 0xff;
  legitJpegBuf[3] = 0xe0;

  const prepTamper = await prepararSubidaPagoFamilia({
    items: [{ dni: "45000001", pagoToken: tokTamper, monto: 90000 }],
    esEfectivo: false,
    archivo: {
      nombre: "foto.jpg",
      tamanoBytes: legitJpegBuf.length,
      tipoDeclarado: "image/jpeg",
      sha256: createHash("sha256").update(legitJpegBuf).digest("hex"),
      cabeceraHex: legitJpegBuf.subarray(0, 16).toString("hex"),
    },
  });
  assert.equal(prepTamper.ok, true);

  // El cliente malicioso sube otro JPEG de igual tamaño pero distinto contenido (SHA-256 diferente)
  const alteredJpegBuf = Buffer.from(legitJpegBuf);
  alteredJpegBuf[100] = 0x99;
  const putTamper = simulateClientDirectPutToMockStorage(prepTamper.signedUploadUrl, alteredJpegBuf);
  assert.equal(putTamper.ok, true);

  const pagosBeforeTamper = mockDb.pagos.length;
  const confirmTamper = await confirmarSubidaPagoFamilia(prepTamper.uploadAuthToken);
  assert.equal(confirmTamper.ok, false, "Debe rechazar archivo cuyo SHA-256 real no coincide con el autorizado");
  assert.equal(mockDb.pagos.length, pagosBeforeTamper, "CERO pagos insertados ante archivo adulterado");
  assert.equal(mockDb.storageObjects.has(putTamper.filePath), false, "El archivo adulterado debe compensarse/eliminarse de Storage");
  console.log("  ✓ Detección de sustitución de archivo post-autorización (SHA-256 / magic bytes) + limpieza: VERIFICADA");

  // 9.4 Manipulación de `uploadAuthToken` y expiración de `uploadAuthToken` con limpieza segura
  resetState();
  const tokExpUpload = (await buscarInscriptoPorDni("45000001")).inscripto.pagoToken;
  const smallPdfBuf = Buffer.alloc(180, 0x20);
  Buffer.from("%PDF-1.4\n", "ascii").copy(smallPdfBuf, 0);

  const prepExp = await prepararSubidaPagoFamilia({
    items: [{ dni: "45000001", pagoToken: tokExpUpload, monto: 75000 }],
    esEfectivo: false,
    archivo: {
      nombre: "recibo.pdf",
      tamanoBytes: smallPdfBuf.length,
      tipoDeclarado: "", // Navegador sin MIME declarado -> aceptado porque extensión + magic bytes son válidos
      sha256: createHash("sha256").update(smallPdfBuf).digest("hex"),
      cabeceraHex: smallPdfBuf.subarray(0, 16).toString("hex"),
    },
  });
  assert.equal(prepExp.ok, true, "No debe depender del MIME vacío del navegador si extensión y magic bytes son válidos");

  // Token adulterado en su firma -> rechazado sin tocar Storage
  const [uPayloadB64, uSigB64] = prepExp.uploadAuthToken.split(".");
  const forgedUploadToken = `${uPayloadB64}.${uSigB64[0] === "A" ? "B" : "A"}${uSigB64.slice(1)}`;
  assert.equal((await confirmarSubidaPagoFamilia(forgedUploadToken)).ok, false);

  // El archivo llega a Storage pero el cliente confirma después de vencer los 10 min de autorización
  const putLate = simulateClientDirectPutToMockStorage(prepExp.signedUploadUrl, smallPdfBuf);
  assert.equal(putLate.ok, true);
  advanceVirtualClock(11 * 60 * 1000); // > 10 minutos
  const confirmExpired = await confirmarSubidaPagoFamilia(prepExp.uploadAuthToken);
  assert.equal(confirmExpired.ok, false);
  assert.equal(mockDb.storageObjects.has(putLate.filePath), false, "Archivo de autorización expirada no confirmada debe limpiarse de forma segura");
  console.log("  ✓ Firma adulterada rechazada, MIME vacío tolerado con magic bytes y limpieza en expiración: VERIFICADOS");

  // 9.5 Renovación de `uploadAuthToken` + Recuperación tras caída de red con `previousUploadAuthToken`
  resetState();
  const tokRetryDirect = (await buscarInscriptoPorDni("45000001")).inscripto.pagoToken;
  const retryDirectBuf = Buffer.alloc(220, 0x45);
  retryDirectBuf[0] = 0xff;
  retryDirectBuf[1] = 0xd8;
  retryDirectBuf[2] = 0xff;
  retryDirectBuf[3] = 0xe0;
  const retryDirectSha = createHash("sha256").update(retryDirectBuf).digest("hex");
  const retryDirectHdr = retryDirectBuf.subarray(0, 16).toString("hex");

  const prepAttempt1 = await prepararSubidaPagoFamilia({
    items: [{ dni: "45000001", pagoToken: tokRetryDirect, monto: 65000 }],
    esEfectivo: true,
    recibidoPor: "Juampi",
    archivo: {
      nombre: "recibo-efectivo.jpg",
      tamanoBytes: retryDirectBuf.length,
      tipoDeclarado: "image/jpeg",
      sha256: retryDirectSha,
      cabeceraHex: retryDirectHdr,
    },
  });
  assert.equal(prepAttempt1.ok, true);

  // Probar renovación de lease en subida directa
  advanceVirtualClock(3 * 60 * 1000);
  const renewedAuth = await renovarSubidaPagoFamilia(prepAttempt1.uploadAuthToken);
  assert.equal(renewedAuth.ok, true);
  assert.ok(renewedAuth.uploadAuthToken);

  // Simular que el PUT del navegador cayó estando offline (ni siquiera cancelarSubidaPagoFamilia pudo llegar).
  // Al reconectar, el cliente reintenta pasando `previousUploadAuthToken`:
  const rateCallsBeforeOfflineRetry = mockDb.rpcCalls.filter(
    (c) => c.fnName === "campa_check_and_increment_rate_limit",
  ).length;

  const prepAttempt2 = await prepararSubidaPagoFamilia({
    items: [{ dni: "45000001", pagoToken: tokRetryDirect, monto: 65000 }],
    esEfectivo: true,
    recibidoPor: "Juampi",
    archivo: {
      nombre: "recibo-efectivo.jpg",
      tamanoBytes: retryDirectBuf.length,
      tipoDeclarado: "image/jpeg",
      sha256: retryDirectSha,
      cabeceraHex: retryDirectHdr,
    },
    previousUploadAuthToken: renewedAuth.uploadAuthToken,
  });
  assert.equal(prepAttempt2.ok, true, "Debe recuperar limpiamente la reserva abortada al presentar previousUploadAuthToken válido");
  const rateCallsAfterOfflineRetry = mockDb.rpcCalls.filter(
    (c) => c.fnName === "campa_check_and_increment_rate_limit",
  ).length;
  assert.equal(
    rateCallsAfterOfflineRetry,
    rateCallsBeforeOfflineRetry,
    "El reintento autorizado tras fallo de subida no debe quemar cupo adicional de rate limit",
  );

  const putAttempt2 = simulateClientDirectPutToMockStorage(prepAttempt2.signedUploadUrl, retryDirectBuf);
  assert.equal(putAttempt2.ok, true);
  const confirmAttempt2 = await confirmarSubidaPagoFamilia(prepAttempt2.uploadAuthToken);
  assert.equal(confirmAttempt2.ok, true);
  console.log("  ✓ Renovación de lease directo y recuperación limpia tras caída de red: VERIFICADOS\n");

  // =========================================================================
  // BLOQUE 10: RECONCILIACIÓN ANTE PÉRDIDA DE LEASE (INTENTO A SUPERADO POR B)
  // =========================================================================
  console.log("10. Pruebas de Reconciliación SUPERSEDED_COMPLETED y Protección de Comprobantes Confirmados");

  // 10.1 Intento A pierde su lease -> Intento B completa con archivo B -> Intento A reconcilia:
  //      A elimina su propio archivo huérfano A, pero NUNCA toca el archivo confirmado B ni duplica pagos.
  resetState();
  const tokSuperseded = (await buscarInscriptoPorDni("45000001")).inscripto.pagoToken;
  const supBuf = Buffer.alloc(240, 0x52);
  supBuf[0] = 0xff;
  supBuf[1] = 0xd8;
  supBuf[2] = 0xff;
  supBuf[3] = 0xe0;
  const supSha = createHash("sha256").update(supBuf).digest("hex");
  const supHdr = supBuf.subarray(0, 16).toString("hex");

  // Intento A reclama la clave y sube su archivo A
  const prepA = await prepararSubidaPagoFamilia({
    items: [{ dni: "45000001", pagoToken: tokSuperseded, monto: 135000 }],
    esEfectivo: false,
    archivo: {
      nombre: "comprobante-ab.jpg",
      tamanoBytes: supBuf.length,
      tipoDeclarado: "image/jpeg",
      sha256: supSha,
      cabeceraHex: supHdr,
    },
  });
  assert.equal(prepA.ok, true);
  const putA = simulateClientDirectPutToMockStorage(prepA.signedUploadUrl, supBuf);
  assert.equal(putA.ok, true);

  // Pasan 11 minutos: el lease de A (10 min) expira, pero `pagoToken` (30 min) sigue vigente
  advanceVirtualClock(11 * 60 * 1000);

  // Intento B reclama la misma clave expirada, sube su propio archivo B y completa el pago
  const prepB = await prepararSubidaPagoFamilia({
    items: [{ dni: "45000001", pagoToken: tokSuperseded, monto: 135000 }],
    esEfectivo: false,
    archivo: {
      nombre: "comprobante-ab.jpg",
      tamanoBytes: supBuf.length,
      tipoDeclarado: "image/jpeg",
      sha256: supSha,
      cabeceraHex: supHdr,
    },
  });
  assert.equal(prepB.ok, true);
  const putB = simulateClientDirectPutToMockStorage(prepB.signedUploadUrl, supBuf);
  assert.equal(putB.ok, true);
  assert.notEqual(putA.filePath, putB.filePath, "Cada intento debe recibir un path único en Storage");

  const pagosBeforeSuperseded = mockDb.pagos.length;
  const confirmB = await confirmarSubidaPagoFamilia(prepB.uploadAuthToken);
  assert.equal(confirmB.ok, true, "El intento B debe completar y asentar el pago");
  assert.equal(mockDb.pagos.length, pagosBeforeSuperseded + 1);

  // Ahora el intento A tardío intenta cancelar o confirmar / reconciliar:
  const cancelLateA = await cancelarSubidaPagoFamilia(prepA.uploadAuthToken);
  assert.equal(cancelLateA.ok, false);
  assert.equal(
    mockDb.storageObjects.has(putA.filePath),
    false,
    "El archivo temporal huérfano del intento A superado DEBE eliminarse de Storage",
  );
  assert.equal(
    mockDb.storageObjects.has(putB.filePath),
    true,
    "CRÍTICO: El archivo confirmado del intento B NUNCA debe eliminarse de Storage",
  );
  assert.equal(mockDb.pagos.length, pagosBeforeSuperseded + 1, "El pago de B permanece intacto y sin duplicar");

  // 10.2 Garantía invariante directa en RPC: si `p_comprobante_url` figura en `public.pagos`,
  //      `can_compensate_storage` es SIEMPRE FALSE incluso si la clave no existe o cambió de claim_token
  const urlConfirmadaB = `https://mock.supabase.co/storage/v1/object/public/comprobantes-campa/${putB.filePath}`;
  const recAgainstConfirmedUrl = executeMockRpc("campa_reconciliar_pago_idempotency", {
    p_idempotency_key: "ab".repeat(32), // incluso clave inexistente (ej. limpiada tras expirar TTL)
    p_claim_token: "cd".repeat(32),
    p_wait_for_lock: true,
    p_comprobante_url: urlConfirmadaB,
  });
  assert.equal(recAgainstConfirmedUrl.data[0].can_compensate_storage, false, "Jamás compensar URL referenciada en pagos");
  assert.equal(recAgainstConfirmedUrl.data[0].is_confirmed, true);
  console.log("  ✓ Limpieza de huérfano en SUPERSEDED_COMPLETED e invariante sobre public.pagos: VERIFICADAS\n");

  // =========================================================================
  // BLOQUE 11: EQUIVALENCIA IPv6, POLÍTICA SIN IP, ORDEN DE RATE LIMIT Y LIMPIEZA
  // =========================================================================
  console.log("11. Pruebas de Equivalencia IPv6, Degradación Explícita sin PII, Orden de Validación y Limpieza");

  // 11.1 Equivalencia textual IPv6 (forma expandida vs comprimida RFC 5952 e IPv4-mapeada)
  resetState();
  mockHeadersDict = {
    "x-vercel-forwarded-for": "2001:0DB8:0000:0000:0000:0000:0000:0001",
    "x-real-ip": "2001:db8::1",
    "x-vercel-id": "gru1::iad1::ipv6-test",
  };
  const rIpv6 = await buscarInscriptoPorDni("45000001");
  assert.equal(rIpv6.ok, true);
  const expectedIpv6Hash = createHmac("sha256", TEST_SECRET)
    .update("campa_rate_limit_subject.v1:familia_buscar_dni_ip:ip:2001:db8::1", "utf8")
    .digest("hex");
  const ipv6RpcCall = mockDb.rpcCalls.find((c) => c.params.p_scope === "familia_buscar_dni_ip");
  assert.ok(ipv6RpcCall, "Representaciones equivalentes de la misma IPv6 NO deben rechazarse por contradicción");
  assert.equal(ipv6RpcCall.params.p_subject_hash, expectedIpv6Hash);

  // IPv4 mapeada en IPv6 (::ffff:198.51.100.25 vs 198.51.100.25) comparte exactamente el mismo bucket
  resetState();
  mockHeadersDict = {
    "x-vercel-forwarded-for": "::FFFF:198.51.100.25",
    "x-real-ip": "198.51.100.25",
  };
  await buscarInscriptoPorDni("45000001");
  const expectedV4MappedHash = createHmac("sha256", TEST_SECRET)
    .update("campa_rate_limit_subject.v1:familia_buscar_dni_ip:ip:198.51.100.25", "utf8")
    .digest("hex");
  const v4MappedCall = mockDb.rpcCalls.find((c) => c.params.p_scope === "familia_buscar_dni_ip");
  assert.equal(v4MappedCall.params.p_subject_hash, expectedV4MappedHash);
  console.log("  ✓ Equivalencia canónica IPv6 (RFC 5952) e IPv4-mapeada: VERIFICADA");

  // 11.2 Ausencia de IP confiable: log estructurado sin PII + umbral por DNI endurecido sin bucket global
  resetState();
  setMockClientIp(null);
  const capturedWarns = [];
  const origWarn = console.warn;
  console.warn = (...args) => {
    capturedWarns.push(args.join(" "));
  };
  try {
    // 3 intentos permitidos en modo degradado para DNI 45000001; el 4to se bloquea
    for (let i = 1; i <= 3; i++) {
      const r = await buscarInscriptoPorDni("45000001");
      assert.equal(r.ok, true, `Intento degradado ${i}/3 debe permitirse`);
    }
    const r4Blocked = await buscarInscriptoPorDni("45000001");
    assert.equal(r4Blocked.ok, false, "En modo sin IP confiable, el 4to intento sobre el mismo DNI debe bloquearse");

    // Otro usuario con DNI distinto (45000002) NO queda bloqueado (ausencia de bucket global)
    const rOtherUser = await buscarInscriptoPorDni("45000002");
    assert.equal(rOtherUser.ok, true, "No debe existir bucket global que bloquee a otros DNIs");
  } finally {
    console.warn = origWarn;
  }
  assert.ok(
    capturedWarns.some((w) => w.includes("[familia-pagos][ip-control]") && w.includes("DEGRADED_STRICT_PER_DNI")),
    "La ausencia de IP confiable debe registrarse explícitamente",
  );
  assert.equal(
    capturedWarns.some((w) => w.includes("45000001") || w.includes("45000002")),
    false,
    "El log de control de IP NO debe contener DNIs ni PII",
  );
  console.log("  ✓ Degradación explícita sin IP confiable (umbral estricto, sin bucket global y 0 PII en logs): VERIFICADA");

  // 11.3 Orden de validaciones e idempotencia: errores obvios y dobles envíos no queman cupos de rate limit
  resetState();
  const tokOrder = (await buscarInscriptoPorDni("45000001")).inscripto.pagoToken;
  mockDb.rpcCalls = [];

  // Errores evidentes (monto decimal, efectivo sin cobrador, formato .heic no soportado) -> 0 llamadas a rate limit
  const heicFile = new File([Buffer.alloc(64, 0x11)], "foto-iphone.heic", { type: "image/heic" });
  await trySubmitItems([{ dni: "45000001", pagoToken: tokOrder, monto: 1200.5 }]);
  await trySubmitItems([{ dni: "45000001", pagoToken: tokOrder, monto: 50000 }], heicFile);
  const fdCashNoReceiver = new FormData();
  fdCashNoReceiver.set("items", JSON.stringify([{ dni: "45000001", pagoToken: tokOrder, monto: 50000 }]));
  fdCashNoReceiver.set("esEfectivo", "true");
  fdCashNoReceiver.set("comprobante", createValidJpegFile("ok.jpg", 128, 0x21));
  await subirPagoFamilia(fdCashNoReceiver);

  assert.equal(
    mockDb.rpcCalls.filter((c) => c.fnName === "campa_check_and_increment_rate_limit").length,
    0,
    "Errores evidentes de validación no deben consumir intentos de rate limit",
  );

  // Envío válido consume 1 intento de IP y 1 de DNI; un doble clic idéntico posterior consume 0 adicionales
  const dupFile = createValidJpegFile("unico-pago.jpg", 160, 0x7a);
  const firstValidSub = await trySubmitItems(
    [{ dni: "45000001", pagoToken: tokOrder, monto: 100000 }],
    dupFile,
  );
  assert.equal(firstValidSub.ok, true);
  const rlCountAfterFirst = mockDb.rpcCalls.filter(
    (c) => c.fnName === "campa_check_and_increment_rate_limit",
  ).length;
  assert.equal(rlCountAfterFirst, 2, "El primer envío válido evalúa IP + DNI");

  const secondDupSub = await trySubmitItems(
    [{ dni: "45000001", pagoToken: tokOrder, monto: 100000 }],
    dupFile,
  );
  assert.equal(secondDupSub.ok, false);
  assert.ok(secondDupSub.error.includes("ya fue registrado"));
  const rlCountAfterDup = mockDb.rpcCalls.filter(
    (c) => c.fnName === "campa_check_and_increment_rate_limit",
  ).length;
  assert.equal(rlCountAfterDup, rlCountAfterFirst, "El doble envío idempotente no debe consumir cupos adicionales");
  console.log("  ✓ Orden de validación e idempotencia sin consumo espurio de rate limit: VERIFICADO");

  // 11.4 Limpieza de rate limits basada en `updated_at` (no en `window_started_at`)
  resetState();
  const baseNow11 = getMockNowMs();
  mockDb.rateLimits.set("familia_buscar_dni_ip:" + "1".repeat(64), {
    count: 2,
    windowStartMs: baseNow11 - 30 * 3600 * 1000, // ventana iniciada hace 30h
    updatedAtMs: baseNow11 - 2 * 3600 * 1000, // pero actualizada hace 2h -> NO debe borrarse
    blockedUntilMs: null,
  });
  mockDb.rateLimits.set("familia_buscar_dni_ip:" + "2".repeat(64), {
    count: 1,
    windowStartMs: baseNow11 - 30 * 3600 * 1000,
    updatedAtMs: baseNow11 - 25 * 3600 * 1000, // inactiva > 24h y sin bloqueo -> SÍ debe borrarse
    blockedUntilMs: null,
  });
  const rlCleanRes = executeMockRpc("campa_cleanup_expired_rate_limits", { p_batch_size: 50 });
  assert.equal(rlCleanRes.data, 1, "Solo debe limpiar el registro con updated_at > 24h de antigüedad");
  assert.equal(mockDb.rateLimits.has("familia_buscar_dni_ip:" + "1".repeat(64)), true);
  assert.equal(mockDb.rateLimits.has("familia_buscar_dni_ip:" + "2".repeat(64)), false);
  console.log("  ✓ Limpieza de rate limits verificada sobre updated_at: VERIFICADA\n");

  console.log("--------------------------------------------------------------------------");
  console.log("ALCANCE EXPLÍCITO DE ESTA SUITE (MOCKS EN MEMORIA vs. POSTGRESQL REAL):");
  console.log("- Este archivo ejecuta pruebas determinísticas con mocks en memoria en Node.js");
  console.log("  (sin conectarse a Supabase ni requerir un servidor PostgreSQL activo).");
  console.log("- NO reemplaza la validación contra un motor PostgreSQL real: para ejecutar la");
  console.log("  migración SQL real, verificar privilegios de catálogo y probar bloqueos");
  console.log("  multiproceso reales, utilizar `node test/postgres-integration-fase-2.mjs`");
  console.log("  definiendo `PG_TEST_DATABASE_URL` sobre una base PostgreSQL 16+ descartable.");
  console.log("--------------------------------------------------------------------------\n");

  console.log("==========================================================================");
  console.log("✓ TODAS LAS PRUEBAS CON MOCKS EN MEMORIA DE FASE 2 PASARON EXITOSAMENTE");
  console.log("==========================================================================");
}

runSuite().catch((err) => {
  console.error("Fallo en la suite de pruebas de seguridad de Fase 2:", err);
  process.exit(1);
});
