import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

console.log("==========================================================================");
console.log("SUITE UNITARIA — PAGOS DE CAMPAMENTO CON SALDO A FAVOR (DOMINIO + ACTIONS)");
console.log("NOTA: Ejecuta código TypeScript real con fixtures sintéticos (cero PII).");
console.log("==========================================================================\n");

process.env.CAMPAMENTO_SESSION_SECRET =
  "test-secret-campamento-pagos-con-saldo-al-menos-32-chars-123456";
process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL = "https://mock-campa.supabase.local";

const projectRoot = process.cwd();
let mockAdminGeneralSession = false;

const dbState = {
  personas: [],
  inscriptos: [],
  pagos: [],
  movimientos: [],
  solicitudes: [],
  storageFiles: new Map(),
  removedFiles: [],
};

let seq = 1;
function nextUuid() {
  return `aaaaaaaa-bbbb-4ccc-8ddd-${String(seq++).padStart(12, "0")}`;
}

function getSaldoPersona(personaId) {
  return dbState.movimientos
    .filter((m) => m.persona_id === personaId)
    .reduce((acc, m) => acc + (m.tipo === "CREDITO" ? m.importe : -m.importe), 0);
}

function getDeudaInscripto(inscriptoId) {
  const ins = dbState.inscriptos.find((i) => i.id === inscriptoId);
  if (!ins) return 0;
  const pagado = dbState.pagos
    .filter((p) => p.inscripto_id === inscriptoId && (p.estado === "APROBADO" || !p.estado))
    .reduce((acc, p) => acc + Number(p.monto), 0);
  return Math.max(0, ins.tarifa - pagado);
}

function resetDb() {
  mockAdminGeneralSession = false;
  dbState.storageFiles = new Map();
  dbState.removedFiles = [];
  dbState.personas = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      dni: "40000001",
      apellido: "Pérez",
      nombre: "Sofía",
      etapa_referencia: "4ta Etapa",
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      dni: "40000002",
      apellido: "Gómez",
      nombre: "Mateo",
      etapa_referencia: "1ra Etapa",
    },
    {
      id: "33333333-3333-4333-8333-333333333333",
      dni: "40000003",
      apellido: "Ruiz",
      nombre: "Valentín",
      etapa_referencia: "5ta Etapa",
    },
  ];
  dbState.inscriptos = [
    {
      id: "aaaa0001-1111-4111-8111-111111111111",
      persona_id: "11111111-1111-4111-8111-111111111111",
      dni: "40000001",
      apellido: "Pérez",
      nombre: "Sofía",
      etapa: "4ta Etapa",
      destino: "Regina",
      tarifa: 200000,
      estado_inscripcion: "ACTIVO",
    },
    {
      id: "aaaa0002-2222-4222-8222-222222222222",
      persona_id: "22222222-2222-4222-8222-222222222222",
      dni: "40000002",
      apellido: "Gómez",
      nombre: "Mateo",
      etapa: "1ra Etapa",
      destino: "Junín",
      tarifa: 150000,
      estado_inscripcion: "ACTIVO",
    },
    {
      id: "aaaa0003-3333-4333-8333-333333333333",
      persona_id: "33333333-3333-4333-8333-333333333333",
      dni: "40000003",
      apellido: "Ruiz",
      nombre: "Valentín",
      etapa: "5ta Etapa",
      destino: "Regina",
      tarifa: 200000,
      estado_inscripcion: "ACTIVO",
    },
  ];
  dbState.pagos = [];
  dbState.movimientos = [
    {
      id: "bbbb0001-1111-4111-8111-111111111111",
      persona_id: "11111111-1111-4111-8111-111111111111",
      tipo: "CREDITO",
      importe: 250000, // Excede la deuda de $200.000 para probar tope de privacidad
      categoria: "VENTA_RAVIOLES",
      referencia_origen: "ravioles-hist:2026-05:test1",
    },
    {
      id: "bbbb0002-2222-4222-8222-222222222222",
      persona_id: "22222222-2222-4222-8222-222222222222",
      tipo: "CREDITO",
      importe: 35000, // Parcial respecto a $150.000
      categoria: "VENTA_RAVIOLES",
      referencia_origen: "ravioles-hist:2026-05:test2",
    },
  ];
  dbState.solicitudes = [];
}

function getTable(name) {
  if (name === "personas") return dbState.personas;
  if (name === "inscriptos") return dbState.inscriptos;
  if (name === "pagos") return dbState.pagos;
  if (name === "saldos_movimientos") return dbState.movimientos;
  if (name === "solicitudes_pago_saldo") return dbState.solicitudes;
  return [];
}

function makeQuery(table) {
  const filters = [];
  let rangeBounds = null;
  let wantMaybeSingle = false;

  const builder = {
    select() {
      return builder;
    },
    eq(col, val) {
      filters.push((r) => r[col] === val);
      return builder;
    },
    order() {
      return builder;
    },
    range(from, to) {
      rangeBounds = [from, to];
      return builder;
    },
    maybeSingle() {
      wantMaybeSingle = true;
      return builder;
    },
    then(resolve) {
      let rows = getTable(table).filter((r) => filters.every((fn) => fn(r)));
      if (rangeBounds) rows = rows.slice(rangeBounds[0], rangeBounds[1] + 1);
      if (wantMaybeSingle) {
        return resolve({ data: rows[0] ?? null, error: null });
      }
      return resolve({ data: rows, error: null });
    },
  };
  return builder;
}

const mockSupabaseClient = {
  from(table) {
    return makeQuery(table);
  },
  storage: {
    from() {
      return {
        async createSignedUploadUrl(filePath) {
          return {
            data: {
              signedUrl: `https://mock-campa.supabase.local/storage/v1/object/upload/sign/comprobantes-campa/${filePath}?token=ok`,
            },
            error: null,
          };
        },
        getPublicUrl(filePath) {
          return {
            data: {
              publicUrl: `https://mock-campa.supabase.local/storage/v1/object/public/comprobantes-campa/${filePath}`,
            },
          };
        },
        async info(filePath) {
          const buf = dbState.storageFiles.get(filePath);
          if (!buf) return { data: null, error: { status: 404, message: "Not found" } };
          return { data: { size: buf.byteLength }, error: null };
        },
        async download(filePath) {
          const buf = dbState.storageFiles.get(filePath);
          if (!buf) return { data: null, error: { status: 404, message: "Not found" } };
          return { data: new Blob([buf]), error: null };
        },
        async remove(paths) {
          for (const p of paths) {
            dbState.storageFiles.delete(p);
            dbState.removedFiles.push(p);
          }
          return { error: null };
        },
      };
    },
  },
  async rpc(fnName, params) {
    if (fnName === "campa_check_and_increment_rate_limit") {
      return { data: [{ allowed: true }], error: null };
    }

    if (fnName === "campa_crear_solicitud_pago_saldo") {
      const dni = String(params.p_dni || "").replace(/\D/g, "");
      const ins = dbState.inscriptos.find((i) => i.dni === dni);
      if (!ins) {
        return { data: [{ ok: false, error_code: "INSCRIPTO_NOT_FOUND" }], error: null };
      }
      const existing = dbState.solicitudes.find((s) => s.idempotency_key === params.p_idempotency_key);
      if (existing) {
        if (existing.inscripto_id !== ins.id) {
          return { data: [{ ok: false, error_code: "IDEMPOTENCY_KEY_CONFLICT" }], error: null };
        }
        return {
          data: [{ ok: true, error_code: null, already_existed: true, solicitud_id: existing.id }],
          error: null,
        };
      }
      if (ins.estado_inscripcion === "BAJA") {
        return { data: [{ ok: false, error_code: "INSCRIPTO_DADO_DE_BAJA" }], error: null };
      }
      const saldoActual = getSaldoPersona(ins.persona_id);
      const comprometido = dbState.solicitudes
        .filter((s) => s.persona_id === ins.persona_id && s.estado === "PENDIENTE")
        .reduce((a, s) => a + s.monto_saldo, 0);
      const disponibleSolicitar = Math.max(0, saldoActual - comprometido);
      const deuda = getDeudaInscripto(ins.id);
      if (deuda <= 0) {
        return { data: [{ ok: false, error_code: "CAMPAMENTO_YA_PAGADO" }], error: null };
      }
      if (saldoActual <= 0) {
        return { data: [{ ok: false, error_code: "NO_SALDO_DISPONIBLE" }], error: null };
      }
      if (params.p_monto_saldo > disponibleSolicitar) {
        return {
          data: [
            {
              ok: false,
              error_code: "INSUFFICIENT_BALANCE",
              saldo_disponible: disponibleSolicitar,
              deuda_actual: deuda,
            },
          ],
          error: null,
        };
      }
      if (params.p_monto_saldo + params.p_monto_complemento > deuda) {
        return {
          data: [
            {
              ok: false,
              error_code: "EXCEEDS_CAMPAMENTO_DEBT",
              saldo_disponible: disponibleSolicitar,
              deuda_actual: deuda,
            },
          ],
          error: null,
        };
      }
      const sol = {
        id: nextUuid(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        inscripto_id: ins.id,
        persona_id: ins.persona_id,
        destino: ins.destino,
        etapa: ins.etapa,
        tarifa_snapshot: ins.tarifa,
        deuda_snapshot: deuda,
        monto_saldo: params.p_monto_saldo,
        monto_complemento: params.p_monto_complemento,
        es_efectivo: params.p_es_efectivo,
        recibido_por: params.p_recibido_por,
        comprobante_url: params.p_comprobante_url,
        contacto_telefono: params.p_contacto_telefono,
        observaciones: params.p_observaciones,
        estado: "PENDIENTE",
        idempotency_key: params.p_idempotency_key,
        saldo_movimiento_id: null,
        pago_saldo_id: null,
        pago_complemento_id: null,
        reversion_movimiento_id: null,
      };
      dbState.solicitudes.push(sol);
      return {
        data: [
          {
            ok: true,
            error_code: null,
            already_existed: false,
            solicitud_id: sol.id,
            deuda_actual: deuda,
            saldo_disponible: disponibleSolicitar - params.p_monto_saldo,
          },
        ],
        error: null,
      };
    }

    if (fnName === "campa_aprobar_solicitud_pago_saldo") {
      const sol = dbState.solicitudes.find((s) => s.id === params.p_solicitud_id);
      if (!sol) return { data: [{ ok: false, error_code: "SOLICITUD_NOT_FOUND" }], error: null };
      if (sol.estado === "APROBADA") {
        return { data: [{ ok: false, error_code: "ALREADY_APPROVED" }], error: null };
      }
      if (sol.estado !== "PENDIENTE") {
        return { data: [{ ok: false, error_code: "INVALID_STATE" }], error: null };
      }
      const saldoActual = getSaldoPersona(sol.persona_id);
      if (sol.monto_saldo > saldoActual) {
        return {
          data: [{ ok: false, error_code: "INSUFFICIENT_BALANCE", nuevo_saldo: saldoActual }],
          error: null,
        };
      }
      const deuda = getDeudaInscripto(sol.inscripto_id);
      if (sol.monto_saldo + sol.monto_complemento > deuda) {
        return {
          data: [{ ok: false, error_code: "EXCEEDS_CAMPAMENTO_DEBT", nuevo_saldo: saldoActual }],
          error: null,
        };
      }
      const movId = nextUuid();
      dbState.movimientos.push({
        id: movId,
        persona_id: sol.persona_id,
        tipo: "DEBITO",
        importe: sol.monto_saldo,
        categoria: "CAMPAMENTO",
        referencia_origen: `campamento:solicitud-saldo:${sol.id}`,
      });
      const pagoSaldoId = nextUuid();
      dbState.pagos.push({
        id: pagoSaldoId,
        inscripto_id: sol.inscripto_id,
        monto: sol.monto_saldo,
        estado: "APROBADO",
        comprobante_url: null,
      });
      let pagoCompId = null;
      if (sol.monto_complemento > 0) {
        pagoCompId = nextUuid();
        dbState.pagos.push({
          id: pagoCompId,
          inscripto_id: sol.inscripto_id,
          monto: sol.monto_complemento,
          estado: "APROBADO",
          comprobante_url: sol.comprobante_url,
        });
      }
      sol.estado = "APROBADA";
      sol.saldo_movimiento_id = movId;
      sol.pago_saldo_id = pagoSaldoId;
      sol.pago_complemento_id = pagoCompId;
      sol.resuelto_por = params.p_responsable;
      return {
        data: [
          {
            ok: true,
            error_code: null,
            solicitud_id: sol.id,
            saldo_movimiento_id: movId,
            pago_saldo_id: pagoSaldoId,
            pago_complemento_id: pagoCompId,
            nuevo_saldo: getSaldoPersona(sol.persona_id),
          },
        ],
        error: null,
      };
    }

    if (fnName === "campa_rechazar_solicitud_pago_saldo") {
      const sol = dbState.solicitudes.find((s) => s.id === params.p_solicitud_id);
      if (!sol) return { data: [{ ok: false, error_code: "SOLICITUD_NOT_FOUND" }], error: null };
      if (sol.estado !== "PENDIENTE") {
        return { data: [{ ok: false, error_code: "INVALID_STATE" }], error: null };
      }
      sol.estado = "RECHAZADA";
      sol.motivo_rechazo = params.p_motivo;
      sol.resuelto_por = params.p_responsable;
      return { data: [{ ok: true, error_code: null, solicitud_id: sol.id }], error: null };
    }

    if (fnName === "campa_revertir_solicitud_pago_saldo") {
      const sol = dbState.solicitudes.find((s) => s.id === params.p_solicitud_id);
      if (!sol) return { data: [{ ok: false, error_code: "SOLICITUD_NOT_FOUND" }], error: null };
      if (sol.estado === "REVERTIDA") {
        return { data: [{ ok: false, error_code: "ALREADY_REVERSED" }], error: null };
      }
      if (sol.estado !== "APROBADA") {
        return { data: [{ ok: false, error_code: "INVALID_STATE" }], error: null };
      }
      const revMovId = nextUuid();
      dbState.movimientos.push({
        id: revMovId,
        persona_id: sol.persona_id,
        tipo: "CREDITO",
        importe: sol.monto_saldo,
        categoria: "CAMPAMENTO",
        reversion_de_id: sol.saldo_movimiento_id,
      });
      for (const p of dbState.pagos) {
        if (p.id === sol.pago_saldo_id || p.id === sol.pago_complemento_id) {
          p.estado = "REVERTIDO";
        }
      }
      sol.estado = "REVERTIDA";
      sol.reversion_movimiento_id = revMovId;
      sol.revertido_por = params.p_responsable;
      sol.motivo_reversion = params.p_motivo;
      return {
        data: [
          {
            ok: true,
            error_code: null,
            solicitud_id: sol.id,
            reversion_movimiento_id: revMovId,
            nuevo_saldo: getSaldoPersona(sol.persona_id),
          },
        ],
        error: null,
      };
    }

    return { data: null, error: { message: `RPC_NOT_MOCKED: ${fnName}` } };
  },
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/cache") return { url: "mock:next/cache", shortCircuit: true };
    if (specifier === "next/headers") return { url: "mock:next/headers", shortCircuit: true };
    if (specifier === "@/lib/supabase/campamento") {
      return { url: "mock:supabase-campamento", shortCircuit: true };
    }
    if (
      specifier === "@/app/campamento/actions/admin-general-auth" ||
      specifier === "./admin-general-auth"
    ) {
      return { url: "mock:admin-general-auth", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const tsPath = path.resolve(projectRoot, "src", `${specifier.slice(2)}.ts`);
      return { url: pathToFileURL(tsPath).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:next/cache") {
      return { format: "module", shortCircuit: true, source: "export function revalidatePath() {}" };
    }
    if (url === "mock:next/headers") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function headers() { return new Headers({ "x-vercel-forwarded-for": "203.0.113.10" }); }`,
      };
    }
    if (url === "mock:supabase-campamento") {
      globalThis.__MOCK_CAMPA_CLIENT_PAGOS_SALDO__ = mockSupabaseClient;
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export function createCampamentoClient() { return globalThis.__MOCK_CAMPA_CLIENT_PAGOS_SALDO__; }",
      };
    }
    if (url === "mock:admin-general-auth") {
      globalThis.__GET_MOCK_ADMIN_SESSION_PAGOS_SALDO__ = () => mockAdminGeneralSession;
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export async function verificarAdminGeneralSession() { return globalThis.__GET_MOCK_ADMIN_SESSION_PAGOS_SALDO__(); }",
      };
    }
    return nextLoad(url, context);
  },
});

const domain = await import("../src/lib/campamento/pagos-saldo.ts");
const familiaPagos = await import("../src/app/campamento/actions/familia-pagos.ts");
const saldosActions = await import("../src/app/campamento/actions/saldos-actions.ts");

let passed = 0;
async function runTest(name, fn) {
  resetDb();
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

await runTest("1. Dominio puro: cálculo de saldo aplicable máximo y remanente ($150k deuda, $35k saldo -> $115k)", async () => {
  const max = domain.calcularSaldoAplicableMaximo({
    saldoDisponibleReal: 35000,
    deudaActualCampamento: 150000,
  });
  assert.equal(max.saldoAplicableMaximo, 35000);
  assert.equal(max.cubreTotalidadDeuda, false);
  assert.equal(max.remanenteMinimo, 115000);

  const desglose = domain.calcularDesglosePagoConSaldo({
    deudaActual: 150000,
    saldoAplicableMaximo: 35000,
    montoSaldoSolicitado: 35000,
    montoComplementoSolicitado: 115000,
  });
  assert.equal(desglose.montoComplementoRecomendado, 115000);
  assert.equal(desglose.requiereComprobante, true);
});

await runTest("2. Privacidad: buscarInscriptoPorDni no expone saldos y consultarDisponibilidad exige pagoToken y topea en deuda", async () => {
  const lookup = await familiaPagos.buscarInscriptoPorDni("40000001");
  assert.equal(lookup.ok, true);
  assert.equal("saldoAplicableMaximo" in lookup.inscripto, false);
  assert.equal("persona_id" in lookup.inscripto, false);

  // Sin pagoToken válido -> rechazado
  const sinToken = await familiaPagos.consultarDisponibilidadSaldoCampamento({
    dni: "40000001",
    pagoToken: "token-falso",
  });
  assert.equal(sinToken.ok, false);

  // Con pagoToken válido -> topeado a deuda ($200.000), jamás revela el excedente de $250.000 ni UUIDs
  const disp = await familiaPagos.consultarDisponibilidadSaldoCampamento({
    dni: "40000001",
    pagoToken: lookup.inscripto.pagoToken,
  });
  assert.equal(disp.ok, true);
  assert.equal(disp.disponibilidad.tieneSaldoDisponible, true);
  assert.equal(disp.disponibilidad.saldoAplicableMaximo, 200000);
  assert.equal(disp.disponibilidad.cubreTotalidadDeuda, true);
  assert.equal(disp.disponibilidad.remanenteMinimo, 0);
  assert.equal(JSON.stringify(disp).includes("11111111-1111-4111-8111-111111111111"), false);
  assert.equal(JSON.stringify(disp).includes("250000"), false);
});

await runTest("3. Persona sin saldo: consultarDisponibilidad devuelve tieneSaldoDisponible=false y solicitud rechazada", async () => {
  const lookup = await familiaPagos.buscarInscriptoPorDni("40000003");
  const disp = await familiaPagos.consultarDisponibilidadSaldoCampamento({
    dni: "40000003",
    pagoToken: lookup.inscripto.pagoToken,
  });
  assert.equal(disp.ok, true);
  assert.equal(disp.disponibilidad.tieneSaldoDisponible, false);
  assert.equal(disp.disponibilidad.saldoAplicableMaximo, 0);

  const sol = await familiaPagos.solicitarPagoSoloSaldoFamilia({
    dni: "40000003",
    pagoToken: lookup.inscripto.pagoToken,
    montoSaldo: 10000,
    idempotencyKey: "test-sin-saldo-0001",
  });
  assert.equal(sol.ok, false);
  assert.match(sol.error, /no tenés saldo/i);
});

await runTest("4. Pago 100% con saldo (sin comprobante): solicitud PENDIENTE -> aprobación atómica -> saldo y deuda coherentes", async () => {
  const lookup = await familiaPagos.buscarInscriptoPorDni("40000001");
  const sol = await familiaPagos.solicitarPagoSoloSaldoFamilia({
    dni: "40000001",
    pagoToken: lookup.inscripto.pagoToken,
    montoSaldo: 200000,
    telefono: "2995551111",
    idempotencyKey: "test-full-saldo-0001",
  });
  assert.equal(sol.ok, true);
  assert.equal(sol.yaRegistrado, false);

  // Regla obligatoria: la familia NO debita directamente
  assert.equal(getSaldoPersona("11111111-1111-4111-8111-111111111111"), 250000);
  assert.equal(getDeudaInscripto("aaaa0001-1111-4111-8111-111111111111"), 200000);

  // Sin sesión Admin General -> rechazado
  mockAdminGeneralSession = false;
  const unauth = await saldosActions.aprobarSolicitudPagoSaldoAction({
    solicitudId: dbState.solicitudes[0].id,
  });
  assert.equal(unauth.ok, false);

  // Con sesión Admin General -> aprueba atómicamente
  mockAdminGeneralSession = true;
  const apr = await saldosActions.aprobarSolicitudPagoSaldoAction({
    solicitudId: dbState.solicitudes[0].id,
    responsable: "Tesorería",
  });
  assert.equal(apr.ok, true);
  assert.equal(apr.nuevoSaldo, 50000); // 250k - 200k
  assert.equal(getDeudaInscripto("aaaa0001-1111-4111-8111-111111111111"), 0);

  // Doble aprobación -> rechazada
  const apr2 = await saldosActions.aprobarSolicitudPagoSaldoAction({
    solicitudId: dbState.solicitudes[0].id,
    responsable: "Tesorería",
  });
  assert.equal(apr2.ok, false);
  assert.match(apr2.error, /ya fue aprobada/i);

  // Reversión aislada del débito desde Saldos -> bloqueada para preservar sincronía con `pagos`
  const revManual = await saldosActions.revertirMovimientoSaldoAction({
    movimientoId: apr.saldoMovimientoId,
    motivo: "Intento manual aislado",
    responsable: "Admin",
  });
  assert.equal(revManual.ok, false);
  assert.match(revManual.error, /Solicitudes Saldo/i);

  // Reversión atómica de la solicitud -> restaura saldo a 250k y deuda a 200k
  const revSol = await saldosActions.revertirSolicitudPagoSaldoAction({
    solicitudId: dbState.solicitudes[0].id,
    motivo: "Anulación administrativa",
    responsable: "Tesorería",
  });
  assert.equal(revSol.ok, true);
  assert.equal(revSol.nuevoSaldo, 250000);
  assert.equal(getDeudaInscripto("aaaa0001-1111-4111-8111-111111111111"), 200000);
});

await runTest("5. Pago combinado ($35k saldo + $115k transferencia con comprobante PDF verificado) -> aprobación genera 2 pagos y 1 débito", async () => {
  const { createHash } = await import("node:crypto");
  const fakePdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
  const sha256 = createHash("sha256").update(fakePdf).digest("hex");
  const cabeceraHex = fakePdf.subarray(0, 16).toString("hex");

  const lookup = await familiaPagos.buscarInscriptoPorDni("40000002");
  const prep = await familiaPagos.prepararSolicitudPagoSaldoConComplemento({
    dni: "40000002",
    pagoToken: lookup.inscripto.pagoToken,
    montoSaldo: 35000,
    montoComplemento: 115000,
    esEfectivo: false,
    telefono: "2994442222",
    archivo: {
      nombre: "comprobante.pdf",
      tamanoBytes: fakePdf.byteLength,
      tipoDeclarado: "application/pdf",
      sha256,
      cabeceraHex,
    },
    idempotencyKey: "test-combinado-0001",
  });
  assert.equal(prep.ok, true);
  assert.ok(prep.signedUploadUrl && prep.uploadAuthToken);

  // Simular subida a Storage
  const storagePath = prep.signedUploadUrl.split("/comprobantes-campa/")[1].split("?")[0];
  dbState.storageFiles.set(storagePath, fakePdf);

  const conf = await familiaPagos.confirmarSolicitudPagoSaldoConComplemento(prep.uploadAuthToken);
  assert.equal(conf.ok, true);
  assert.equal(dbState.solicitudes.length, 1);
  assert.equal(dbState.solicitudes[0].estado, "PENDIENTE");

  mockAdminGeneralSession = true;
  const listRes = await saldosActions.obtenerSolicitudesPagoSaldoAdminGeneralAction();
  assert.equal(listRes.ok, true);
  assert.equal(listRes.solicitudes.length, 1);
  assert.equal(listRes.solicitudes[0].saldoDisponibleActual, 35000);
  assert.equal(listRes.solicitudes[0].saldoSuficienteAhora, true);

  const apr = await saldosActions.aprobarSolicitudPagoSaldoAction({
    solicitudId: dbState.solicitudes[0].id,
    responsable: "Tesorería",
  });
  assert.equal(apr.ok, true);
  assert.equal(apr.nuevoSaldo, 0);
  assert.ok(apr.pagoSaldoId);
  assert.ok(apr.pagoComplementoId);
  assert.equal(getDeudaInscripto("aaaa0002-2222-4222-8222-222222222222"), 0);
});

await runTest("6. Solicitud duplicada idempotente y solicitud rechazada (sin impacto contable)", async () => {
  const lookup = await familiaPagos.buscarInscriptoPorDni("40000002");
  const s1 = await familiaPagos.solicitarPagoSoloSaldoFamilia({
    dni: "40000002",
    pagoToken: lookup.inscripto.pagoToken,
    montoSaldo: 20000,
    idempotencyKey: "dup-key-stable-0001",
  });
  assert.equal(s1.ok, true);
  assert.equal(s1.yaRegistrado, false);

  const s2 = await familiaPagos.solicitarPagoSoloSaldoFamilia({
    dni: "40000002",
    pagoToken: lookup.inscripto.pagoToken,
    montoSaldo: 20000,
    idempotencyKey: "dup-key-stable-0001",
  });
  assert.equal(s2.ok, true);
  assert.equal(s2.yaRegistrado, true);
  assert.equal(dbState.solicitudes.length, 1);

  mockAdminGeneralSession = true;
  const rej = await saldosActions.rechazarSolicitudPagoSaldoAction({
    solicitudId: dbState.solicitudes[0].id,
    motivo: "Se acordó esperar al próximo mes",
    responsable: "Tesorería",
  });
  assert.equal(rej.ok, true);
  assert.equal(getSaldoPersona("22222222-2222-4222-8222-222222222222"), 35000);
  assert.equal(getDeudaInscripto("aaaa0002-2222-4222-8222-222222222222"), 150000);
});

console.log(`\n✅ TODAS LAS PRUEBAS UNITARIAS DE PAGOS CON SALDO PASARON (${passed} casos)\n`);
