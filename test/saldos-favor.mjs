import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

console.log("==========================================================================");
console.log("SUITE DE PRUEBAS — SALDOS A FAVOR E IMPORTACIÓN RAVIOLES (CAMPAMENTOS)");
console.log("NOTA: Ejecuta código TypeScript real con fixtures sintéticos (cero PII real).");
console.log("==========================================================================\n");

const projectRoot = process.cwd();
let mockAdminGeneralSession = false;

const dbState = {
  personas: [],
  inscriptos: [],
  movimientos: [],
  failBatchOnIndex: -1,
  tableErrors: {},
  failOnRangeFrom: {},
  inQueriesLog: [],
};

function resetDb() {
  mockAdminGeneralSession = false;
  dbState.failBatchOnIndex = -1;
  dbState.tableErrors = {};
  dbState.failOnRangeFrom = {};
  dbState.inQueriesLog = [];
  dbState.personas = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      created_at: "2026-04-01T10:00:00.000Z",
      updated_at: "2026-04-01T10:00:00.000Z",
      dni: "40000001",
      apellido: "Pérez",
      nombre: "Sofía",
      etapa_referencia: "4ta Etapa",
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      created_at: "2026-04-01T10:05:00.000Z",
      updated_at: "2026-04-01T10:05:00.000Z",
      dni: "40000002",
      apellido: "Gómez",
      nombre: "Mateo",
      etapa_referencia: "5ta Etapa",
    },
    {
      id: "33333333-3333-4333-8333-333333333333",
      created_at: "2026-04-01T10:10:00.000Z",
      updated_at: "2026-04-01T10:10:00.000Z",
      dni: "40000003",
      apellido: "Martínez",
      nombre: "Lucía",
      etapa_referencia: null, // Persona sin inscripción activa a campamento
    },
  ];
  dbState.inscriptos = [
    {
      id: "aaaa1111-1111-4111-8111-111111111111",
      persona_id: "11111111-1111-4111-8111-111111111111",
      dni: "40000001",
      estado_inscripcion: "ACTIVO",
      etapa: "4ta Etapa",
      destino: "Regina",
    },
  ];
  dbState.movimientos = [];
}

function getSaldoActual(personaId) {
  return dbState.movimientos
    .filter((m) => m.persona_id === personaId)
    .reduce((acc, m) => acc + (m.tipo === "CREDITO" ? m.importe : -m.importe), 0);
}

let seqId = 1;
function nextUuid() {
  const hex = String(seqId++).padStart(12, "0");
  return `99999999-9999-4999-8999-${hex}`;
}

function makeQuery(table) {
  const filters = [];
  const orders = [];
  let rangeBounds = null;
  let pendingInsert = null;
  let wantSingle = false;

  const builder = {
    select() {
      return builder;
    },
    insert(payload) {
      pendingInsert = payload;
      return builder;
    },
    single() {
      wantSingle = true;
      return builder;
    },
    eq(col, val) {
      filters.push((row) => row[col] === val);
      return builder;
    },
    in(col, vals) {
      dbState.inQueriesLog.push({ table, col, count: vals.length });
      filters.push((row) => vals.includes(row[col]));
      return builder;
    },
    order(col, opts) {
      orders.push({ col, asc: opts?.ascending !== false });
      return builder;
    },
    range(from, to) {
      rangeBounds = [from, to];
      return builder;
    },
    then(resolve) {
      if (dbState.tableErrors[table]) {
        resolve({ data: null, error: dbState.tableErrors[table] });
        return;
      }

      if (pendingInsert) {
        if (table === "personas") {
          const exists = dbState.personas.some((p) => p.dni === pendingInsert.dni);
          if (exists) {
            resolve({ data: null, error: { code: "23505", message: "duplicate key value" } });
            return;
          }
          const created = {
            id: nextUuid(),
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            ...pendingInsert,
          };
          dbState.personas.push(created);
          resolve({ data: wantSingle ? created : [created], error: null });
          return;
        }
      }

      if (rangeBounds && dbState.failOnRangeFrom[table] === rangeBounds[0]) {
        resolve({
          data: null,
          error: { code: "57014", message: "fetch failed: connection timeout on page" },
        });
        return;
      }

      const source =
        table === "personas"
          ? dbState.personas
          : table === "inscriptos"
          ? dbState.inscriptos
          : table === "saldos_movimientos"
          ? dbState.movimientos
          : [];
      let rows = source.filter((r) => filters.every((f) => f(r)));
      if (orders.length > 0) {
        rows = [...rows].sort((a, b) => {
          for (const o of orders) {
            const av = String(a[o.col] ?? "");
            const bv = String(b[o.col] ?? "");
            const cmp = o.asc ? av.localeCompare(bv) : bv.localeCompare(av);
            if (cmp !== 0) return cmp;
          }
          return 0;
        });
      }
      // Simular límite real de 1000 filas de PostgREST
      if (rangeBounds) {
        const [from, to] = rangeBounds;
        rows = rows.slice(from, Math.min(to + 1, from + 1000));
      } else {
        rows = rows.slice(0, 1000);
      }
      resolve({ data: rows, error: null });
    },
  };
  return builder;
}

const mockSupabaseClient = {
  from(table) {
    return makeQuery(table);
  },
  async rpc(fnName, params) {
    if (fnName === "campa_registrar_movimiento_saldo") {
      const {
        p_persona_id,
        p_tipo,
        p_importe,
        p_concepto,
        p_categoria,
        p_responsable,
        p_referencia_origen,
        p_idempotency_key,
        p_metadata,
      } = params;

      const persona = dbState.personas.find((p) => p.id === p_persona_id);
      if (!persona) {
        return {
          data: [{ ok: false, error_code: "PERSONA_NOT_FOUND", already_existed: false, movimiento_id: null, nuevo_saldo: 0 }],
          error: null,
        };
      }
      if (!Number.isInteger(p_importe) || p_importe <= 0) {
        return {
          data: [{ ok: false, error_code: "INVALID_IMPORTE", already_existed: false, movimiento_id: null, nuevo_saldo: 0 }],
          error: null,
        };
      }

      if (p_idempotency_key) {
        const dup = dbState.movimientos.find((m) => m.idempotency_key === p_idempotency_key);
        if (dup) {
          if (dup.persona_id !== p_persona_id) {
            return {
              data: [{
                ok: false,
                error_code: "IDEMPOTENCY_KEY_CONFLICT",
                already_existed: false,
                movimiento_id: null,
                nuevo_saldo: getSaldoActual(p_persona_id),
              }],
              error: null,
            };
          }
          return {
            data: [{
              ok: true,
              error_code: null,
              already_existed: true,
              movimiento_id: dup.id,
              nuevo_saldo: getSaldoActual(p_persona_id),
            }],
            error: null,
          };
        }
      }

      const saldoActual = getSaldoActual(p_persona_id);
      if (p_tipo === "DEBITO" && p_importe > saldoActual) {
        return {
          data: [{
            ok: false,
            error_code: "INSUFFICIENT_BALANCE",
            already_existed: false,
            movimiento_id: null,
            nuevo_saldo: saldoActual,
          }],
          error: null,
        };
      }

      const mov = {
        id: nextUuid(),
        created_at: new Date().toISOString(),
        persona_id: p_persona_id,
        tipo: p_tipo,
        importe: p_importe,
        concepto: p_concepto,
        categoria: p_categoria,
        responsable: p_responsable,
        referencia_origen: p_referencia_origen ?? null,
        reversion_de_id: null,
        idempotency_key: p_idempotency_key ?? null,
        metadata: p_metadata ?? {},
      };
      dbState.movimientos.push(mov);

      return {
        data: [{
          ok: true,
          error_code: null,
          already_existed: false,
          movimiento_id: mov.id,
          nuevo_saldo: getSaldoActual(p_persona_id),
        }],
        error: null,
      };
    }

    if (fnName === "campa_revertir_movimiento_saldo") {
      const { p_movimiento_id, p_motivo, p_responsable, p_idempotency_key } = params;
      const orig = dbState.movimientos.find((m) => m.id === p_movimiento_id);
      if (!orig) {
        return {
          data: [{ ok: false, error_code: "MOVIMIENTO_NOT_FOUND", movimiento_id: null, nuevo_saldo: 0 }],
          error: null,
        };
      }
      if (orig.reversion_de_id) {
        return {
          data: [{ ok: false, error_code: "CANNOT_REVERT_REVERSAL", movimiento_id: null, nuevo_saldo: 0 }],
          error: null,
        };
      }
      if (dbState.movimientos.some((m) => m.reversion_de_id === p_movimiento_id)) {
        return {
          data: [{ ok: false, error_code: "ALREADY_REVERSED", movimiento_id: null, nuevo_saldo: 0 }],
          error: null,
        };
      }
      const tipoComp = orig.tipo === "CREDITO" ? "DEBITO" : "CREDITO";
      const saldoActual = getSaldoActual(orig.persona_id);
      if (tipoComp === "DEBITO" && orig.importe > saldoActual) {
        return {
          data: [{
            ok: false,
            error_code: "INSUFFICIENT_BALANCE_FOR_REVERSAL",
            movimiento_id: null,
            nuevo_saldo: saldoActual,
          }],
          error: null,
        };
      }
      const mov = {
        id: nextUuid(),
        created_at: new Date().toISOString(),
        persona_id: orig.persona_id,
        tipo: tipoComp,
        importe: orig.importe,
        concepto: `Reversión: ${orig.concepto} (${p_motivo})`,
        categoria: orig.categoria,
        responsable: p_responsable,
        referencia_origen: orig.referencia_origen,
        reversion_de_id: orig.id,
        idempotency_key: p_idempotency_key,
        metadata: { reversion_motivo: p_motivo, movimiento_original_id: orig.id },
      };
      dbState.movimientos.push(mov);
      return {
        data: [{
          ok: true,
          error_code: null,
          movimiento_id: mov.id,
          nuevo_saldo: getSaldoActual(orig.persona_id),
        }],
        error: null,
      };
    }

    if (fnName === "campa_importar_lote_saldos") {
      const { p_items, p_responsable } = params;
      const snapshot = [...dbState.movimientos];
      let procesados = 0;
      let acreditados = 0;
      let omitidos = 0;
      let totalAcreditado = 0;

      try {
        for (let i = 0; i < p_items.length; i++) {
          procesados++;
          if (dbState.failBatchOnIndex === i) {
            throw new Error("SIMULATED_MID_BATCH_DB_ERROR");
          }
          const item = p_items[i];
          const persona = dbState.personas.find((p) => p.id === item.persona_id);
          if (!persona) throw new Error("PERSONA_NOT_FOUND");
          if (!Number.isInteger(item.importe) || item.importe <= 0) {
            throw new Error("INVALID_IMPORTE");
          }
          const dup = dbState.movimientos.find(
            (m) => m.idempotency_key === item.idempotency_key,
          );
          if (dup) {
            if (dup.persona_id !== item.persona_id) {
              throw new Error("IDEMPOTENCY_KEY_CONFLICT");
            }
            omitidos++;
            continue;
          }
          dbState.movimientos.push({
            id: nextUuid(),
            created_at: new Date().toISOString(),
            persona_id: item.persona_id,
            tipo: "CREDITO",
            importe: item.importe,
            concepto: item.concepto,
            categoria: item.categoria,
            responsable: p_responsable,
            referencia_origen: item.referencia_origen,
            reversion_de_id: null,
            idempotency_key: item.idempotency_key,
            metadata: item.metadata ?? {},
          });
          acreditados++;
          totalAcreditado += item.importe;
        }
        return {
          data: [{
            procesados,
            acreditados,
            omitidos_duplicados: omitidos,
            total_acreditado: totalAcreditado,
          }],
          error: null,
        };
      } catch (err) {
        dbState.movimientos = snapshot;
        return { data: null, error: { message: err.message } };
      }
    }

    return { data: null, error: { message: `RPC_NOT_MOCKED: ${fnName}` } };
  },
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/cache") {
      return { url: "mock:next/cache", shortCircuit: true };
    }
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
      const rel = specifier.slice(2);
      const tsPath = path.resolve(projectRoot, "src", `${rel}.ts`);
      return { url: pathToFileURL(tsPath).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:next/cache") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export function revalidatePath() {}",
      };
    }
    if (url === "mock:supabase-campamento") {
      globalThis.__MOCK_CAMPA_CLIENT__ = mockSupabaseClient;
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export function createCampamentoClient() { return globalThis.__MOCK_CAMPA_CLIENT__; }",
      };
    }
    if (url === "mock:admin-general-auth") {
      globalThis.__GET_MOCK_ADMIN_SESSION__ = () => mockAdminGeneralSession;
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export async function verificarAdminGeneralSession() { return globalThis.__GET_MOCK_ADMIN_SESSION__(); }",
      };
    }
    return nextLoad(url, context);
  },
});

const saldosLib = await import("../src/lib/campamento/saldos.ts");
const saldosActions = await import("../src/app/campamento/actions/saldos-actions.ts");

let passed = 0;
async function runTest(name, fn) {
  resetDb();
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

console.log("--- 1. Pruebas de dominio puro (src/lib/campamento/saldos.ts) ---");

await runTest("normalizarDniCsv maneja enteros, puntos, espacios, sufijo .0 y rechaza notación científica", () => {
  assert.deepEqual(saldosLib.normalizarDniCsv("40.000.001"), { ok: true, dni: "40000001" });
  assert.deepEqual(saldosLib.normalizarDniCsv(" 40000001.0 "), { ok: true, dni: "40000001" });
  assert.deepEqual(saldosLib.normalizarDniCsv("40000001,00"), { ok: true, dni: "40000001" });
  assert.equal(saldosLib.normalizarDniCsv("4.0000001E+07").ok, false);
  assert.equal(saldosLib.normalizarDniCsv("12345").ok, false);
  assert.equal(saldosLib.normalizarDniCsv("").ok, false);
});

await runTest("parsearImporteEnteroArs parsea montos ARS válidos y rechaza ceros/negativos/decimales no enteros", () => {
  assert.equal(saldosLib.parsearImporteEnteroArs("$21.350"), 21350);
  assert.equal(saldosLib.parsearImporteEnteroArs("$1.470.100"), 1470100);
  assert.equal(saldosLib.parsearImporteEnteroArs("$9.150,00"), 9150);
  assert.equal(saldosLib.parsearImporteEnteroArs("15000"), 15000);
  assert.equal(saldosLib.parsearImporteEnteroArs("$0"), null);
  assert.equal(saldosLib.parsearImporteEnteroArs("-$5.000"), null);
  assert.equal(saldosLib.parsearImporteEnteroArs("$1.250,50"), null);
  assert.equal(saldosLib.parsearImporteEnteroArs("abc"), null);
});

await runTest("calcularTotalesSaldo calcula SUM(CREDITO) - SUM(DEBITO)", () => {
  const res = saldosLib.calcularTotalesSaldo([
    { tipo: "CREDITO", importe: 50000 },
    { tipo: "CREDITO", importe: 25000 },
    { tipo: "DEBITO", importe: 10000 },
  ]);
  assert.deepEqual(res, {
    totalCreditos: 75000,
    totalDebitos: 10000,
    saldoDisponible: 65000,
  });
});

await runTest("analizarCsvRavioles clasifica coincidencia exacta, dudosa, DNI duplicado, sin DNI, persona inexistente y filas resumen", () => {
  const csv = [
    "Marca temporal,Nombre y apellido del animador/a,DNI,Etapa,¿Cuántas cajas de VERDURA?,¿Cuántas cajas de POLLO?,Total,Monto,Ganacia para c/u,Comprobante",
    "2/05/2026 10:00:00,Sofía Pérez,40000001,4ta etapa,2,2,4,$60.000,$12.200,",
    "2/05/2026 10:05:00,Otra Persona Totalmente Distinta,40000002,5ta etapa,1,1,2,$30.000,$6.100,",
    "2/05/2026 10:10:00,Lucía Martínez,40000003.0,6ta etapa,1,0,1,$15.000,$3.050,",
    "2/05/2026 10:15:00,Lucía Martínez,40000003,6ta etapa,2,0,2,$30.000,$6.100,",
    "2/05/2026 10:20:00,Inexistente Test,49999999,1ra etapa,1,0,1,$15.000,$3.050,",
    ",Sin DNI Test,,3ra etapa,1,0,1,$15.000,$3.050,",
    ",,4.0000001E+07,3ra etapa,1,0,1,$15.000,$3.050,",
    ",,,,,,Ganancia total,,$1.470.100,",
  ].join("\n");

  const analisis = saldosLib.analizarCsvRavioles({
    csvText: csv,
    personas: dbState.personas,
    idempotencyKeysExistentes: new Set(),
  });

  assert.equal(analisis.ok, true);
  const { preview } = analisis;
  assert.equal(preview.periodoDetectado, "2026-05");
  assert.equal(preview.conteos.coincidenciaExacta, 1);
  assert.equal(preview.conteos.coincidenciaDudosa, 1);
  assert.equal(preview.conteos.dniDuplicado, 2);
  assert.equal(preview.conteos.personaNoEncontrada, 1);
  assert.equal(preview.conteos.incompletoOInvalido, 3);
  assert.equal(preview.totalImporteExactas, 12200);

  const filaExacta = preview.filas.find((f) => f.filaNumero === 2);
  assert.equal(filaExacta.estado, "COINCIDENCIA_EXACTA");
  assert.equal(filaExacta.personaId, "11111111-1111-4111-8111-111111111111");

  const filaDudosa = preview.filas.find((f) => f.filaNumero === 3);
  assert.equal(filaDudosa.estado, "COINCIDENCIA_DUDOSA");
  assert.equal(filaDudosa.personaId, "22222222-2222-4222-8222-222222222222");

  const filasDup = preview.filas.filter((f) => f.estado === "DNI_DUPLICADO");
  assert.equal(filasDup.length, 2);
});

console.log("\n--- 2. Pruebas de Server Actions (src/app/campamento/actions/saldos-actions.ts) ---");

await runTest("Restricción de acceso: todas las acciones rechazan sin sesión Admin General", async () => {
  mockAdminGeneralSession = false;

  const r1 = await saldosActions.obtenerSaldosAdminGeneralAction();
  assert.equal(r1.ok, false);

  const r2 = await saldosActions.registrarMovimientoSaldoAction({
    personaId: dbState.personas[0].id,
    tipo: "CREDITO",
    importe: 10000,
    concepto: "Prueba",
    categoria: "OTRO",
    responsable: "Admin",
  });
  assert.equal(r2.ok, false);

  const r3 = await saldosActions.revertirMovimientoSaldoAction({
    movimientoId: "99999999-9999-4999-8999-000000000001",
    motivo: "Error",
    responsable: "Admin",
  });
  assert.equal(r3.ok, false);

  const r4 = await saldosActions.previsualizarCsvRaviolesAction("a,b\n1,2");
  assert.equal(r4.ok, false);

  const r5 = await saldosActions.confirmarImportacionRaviolesAction({
    csvText: "a,b\n1,2",
    filasAprobadas: [2],
    responsable: "Admin",
    confirmacionExplicita: true,
  });
  assert.equal(r5.ok, false);
});

await runTest("Acreditación válida, débito válido y rechazo de débito mayor al saldo disponible", async () => {
  mockAdminGeneralSession = true;
  const personaId = dbState.personas[0].id;

  const cred = await saldosActions.registrarMovimientoSaldoAction({
    personaId,
    tipo: "CREDITO",
    importe: 30000,
    concepto: "Ganancia ravioles",
    categoria: "VENTA_RAVIOLES",
    responsable: "Tesorería",
  });
  assert.equal(cred.ok, true);
  assert.equal(cred.nuevoSaldo, 30000);

  const debOk = await saldosActions.registrarMovimientoSaldoAction({
    personaId,
    tipo: "DEBITO",
    importe: 12000,
    concepto: "Aplicado a cuota campamento",
    categoria: "CAMPAMENTO",
    responsable: "Tesorería",
  });
  assert.equal(debOk.ok, true);
  assert.equal(debOk.nuevoSaldo, 18000);

  const debFail = await saldosActions.registrarMovimientoSaldoAction({
    personaId,
    tipo: "DEBITO",
    importe: 18001,
    concepto: "Excede saldo",
    categoria: "CAMPAMENTO",
    responsable: "Tesorería",
  });
  assert.equal(debFail.ok, false);
  assert.match(debFail.error, /saldo disponible/i);
  assert.equal(getSaldoActual(personaId), 18000);
});

await runTest("Rechazo de importes inválidos (0, negativos, decimales) y persona inexistente", async () => {
  mockAdminGeneralSession = true;
  const personaId = dbState.personas[0].id;

  for (const badAmount of [0, -500, 1250.5, NaN, Infinity]) {
    const res = await saldosActions.registrarMovimientoSaldoAction({
      personaId,
      tipo: "CREDITO",
      importe: badAmount,
      concepto: "Inválido",
      categoria: "OTRO",
      responsable: "Admin",
    });
    assert.equal(res.ok, false, `Debió rechazar importe ${badAmount}`);
  }

  const noPersona = await saldosActions.registrarMovimientoSaldoAction({
    personaId: "00000000-0000-4000-8000-000000000000",
    tipo: "CREDITO",
    importe: 5000,
    concepto: "Persona inexistente",
    categoria: "OTRO",
    responsable: "Admin",
  });
  assert.equal(noPersona.ok, false);
  assert.match(noPersona.error, /no existe/i);
});

await runTest("Reversión compensatoria, bloqueo de doble reversión y bloqueo si saldo insuficiente", async () => {
  mockAdminGeneralSession = true;
  const personaId = dbState.personas[2].id; // Persona sin inscripción activa a campamento

  const cred = await saldosActions.registrarMovimientoSaldoAction({
    personaId,
    tipo: "CREDITO",
    importe: 20000,
    concepto: "Crédito inicial",
    categoria: "VENTA_RAVIOLES",
    responsable: "Admin",
  });
  assert.equal(cred.ok, true);

  const deb = await saldosActions.registrarMovimientoSaldoAction({
    personaId,
    tipo: "DEBITO",
    importe: 15000,
    concepto: "Uso parcial",
    categoria: "BUZOS",
    responsable: "Admin",
  });
  assert.equal(deb.ok, true);

  // Revertir crédito de 20000 cuando saldo actual es 5000 -> debe fallar
  const revFail = await saldosActions.revertirMovimientoSaldoAction({
    movimientoId: cred.movimientoId,
    motivo: "Prueba saldo insuficiente",
    responsable: "Admin",
  });
  assert.equal(revFail.ok, false);
  assert.match(revFail.error, /saldo disponible/i);

  // Revertir el débito de 15000 -> saldo vuelve a 20000
  const revDeb = await saldosActions.revertirMovimientoSaldoAction({
    movimientoId: deb.movimientoId,
    motivo: "Anulación de uso",
    responsable: "Admin",
  });
  assert.equal(revDeb.ok, true);
  assert.equal(revDeb.nuevoSaldo, 20000);

  // Doble reversión -> rechazado
  const revDup = await saldosActions.revertirMovimientoSaldoAction({
    movimientoId: deb.movimientoId,
    motivo: "Segundo intento",
    responsable: "Admin",
  });
  assert.equal(revDup.ok, false);
  assert.match(revDup.error, /ya fue revertido/i);

  // Ahora sí revertir el crédito de 20000 -> saldo 0
  const revCred = await saldosActions.revertirMovimientoSaldoAction({
    movimientoId: cred.movimientoId,
    motivo: "Devolución total",
    responsable: "Admin",
  });
  assert.equal(revCred.ok, true);
  assert.equal(revCred.nuevoSaldo, 0);
});

await runTest("Importación CSV Ravioles exige confirmación explícita, es idempotente y hace rollback total ante fallo intermedio", async () => {
  mockAdminGeneralSession = true;
  const csv = [
    "Marca temporal,Nombre y apellido del animador/a,DNI,Etapa,¿Cuántas cajas de VERDURA?,¿Cuántas cajas de POLLO?,Total,Monto,Ganacia para c/u,Comprobante",
    "2/05/2026 10:00:00,Sofía Pérez,40000001,4ta etapa,2,2,4,$60.000,$12.200,",
    "2/05/2026 10:10:00,Mateo Gómez,40000002,5ta etapa,1,1,2,$30.000,$6.100,",
  ].join("\n");

  // Sin confirmación explícita -> rechazado
  const sinConfirm = await saldosActions.confirmarImportacionRaviolesAction({
    csvText: csv,
    filasAprobadas: [2, 3],
    responsable: "Admin",
    confirmacionExplicita: false,
  });
  assert.equal(sinConfirm.ok, false);
  assert.equal(dbState.movimientos.length, 0);

  // Simular fallo en el 2do ítem del lote -> rollback completo (0 movimientos acreditados)
  dbState.failBatchOnIndex = 1;
  const failMid = await saldosActions.confirmarImportacionRaviolesAction({
    csvText: csv,
    filasAprobadas: [2, 3],
    responsable: "Admin",
    confirmacionExplicita: true,
  });
  assert.equal(failMid.ok, false);
  assert.equal(dbState.movimientos.length, 0);

  // Primera importación exitosa
  dbState.failBatchOnIndex = -1;
  const imp1 = await saldosActions.confirmarImportacionRaviolesAction({
    csvText: csv,
    filasAprobadas: [2, 3],
    responsable: "Admin",
    confirmacionExplicita: true,
  });
  assert.equal(imp1.ok, true);
  assert.equal(imp1.resumen.acreditados, 2);
  assert.equal(imp1.resumen.omitidosDuplicados, 0);
  assert.equal(imp1.resumen.totalAcreditado, 18300);
  assert.equal(getSaldoActual(dbState.personas[0].id), 12200);
  assert.equal(getSaldoActual(dbState.personas[1].id), 6100);

  // Segunda importación del mismo archivo -> previsualización marca yaAcreditados y confirmación no duplica
  const prev2 = await saldosActions.previsualizarCsvRaviolesAction(csv);
  assert.equal(prev2.ok, true);
  assert.equal(prev2.preview.conteos.yaAcreditados, 2);
  assert.equal(prev2.preview.totalImporteExactas, 0);
  assert.equal(
    prev2.preview.filas.every((f) => f.yaAcreditado === true && f.seleccionablePorDefecto === false),
    true,
  );

  const imp2 = await saldosActions.confirmarImportacionRaviolesAction({
    csvText: csv,
    filasAprobadas: [2, 3],
    responsable: "Admin",
    confirmacionExplicita: true,
  });
  assert.equal(imp2.ok, true);
  assert.equal(imp2.resumen.acreditados, 0);
  assert.equal(imp2.resumen.omitidosDuplicados, 2);
  assert.equal(imp2.resumen.totalAcreditado, 0);
  assert.equal(getSaldoActual(dbState.personas[0].id), 12200);
  assert.equal(getSaldoActual(dbState.personas[1].id), 6100);
});

await runTest("obtenerSaldosAdminGeneralAction lista personas incluso sin inscripción activa a campamentos", async () => {
  mockAdminGeneralSession = true;
  const res = await saldosActions.obtenerSaldosAdminGeneralAction();
  assert.equal(res.ok, true);
  assert.equal(res.resumenes.length, 3);
  const sinInscripcion = res.resumenes.find(
    (r) => r.persona.id === "33333333-3333-4333-8333-333333333333",
  );
  assert.ok(sinInscripcion);
  assert.equal(sinInscripcion.tieneInscripcionActiva, false);
});

console.log("\n--- 3. Pruebas de correcciones de auditoría (H-01 a H-08) ---");

await runTest("[H-01 & H-08] Idempotencia manual evita duplicados en reintento y bloquea colisión entre personas", async () => {
  mockAdminGeneralSession = true;
  const p1 = dbState.personas[0].id;
  const p2 = dbState.personas[1].id;
  const clave = "manual:op-estable-0001";

  const first = await saldosActions.registrarMovimientoSaldoAction({
    personaId: p1,
    tipo: "CREDITO",
    importe: 15000,
    concepto: "Crédito manual",
    categoria: "OTRO",
    responsable: "Admin",
    idempotencyKey: clave,
  });
  assert.equal(first.ok, true);
  assert.equal(first.alreadyExisted, false);
  assert.equal(first.nuevoSaldo, 15000);

  // Reintento / doble clic con la misma clave -> no duplica
  const retry = await saldosActions.registrarMovimientoSaldoAction({
    personaId: p1,
    tipo: "CREDITO",
    importe: 15000,
    concepto: "Crédito manual",
    categoria: "OTRO",
    responsable: "Admin",
    idempotencyKey: clave,
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.alreadyExisted, true);
  assert.equal(retry.movimientoId, first.movimientoId);
  assert.equal(getSaldoActual(p1), 15000);

  // H-08: misma clave usada para otra persona -> conflicto explícito
  const conflict = await saldosActions.registrarMovimientoSaldoAction({
    personaId: p2,
    tipo: "CREDITO",
    importe: 15000,
    concepto: "Colisión",
    categoria: "OTRO",
    responsable: "Admin",
    idempotencyKey: clave,
  });
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /conflicto de idempotencia/i);
  assert.equal(getSaldoActual(p2), 0);
});

await runTest("[H-02] Reordenar CSV mantiene idempotencia, permite múltiples ventas legítimas y marca filas idénticas", async () => {
  mockAdminGeneralSession = true;
  const header =
    "Marca temporal,Nombre y apellido del animador/a,DNI,Etapa,¿Cuántas cajas de VERDURA?,¿Cuántas cajas de POLLO?,Total,Monto,Ganacia para c/u,Comprobante";
  const rowA = "2/05/2026 10:00:00,Sofía Pérez,40000001,4ta etapa,2,2,4,$60.000,$12.200,";
  const rowB = "2/05/2026 10:10:00,Mateo Gómez,40000002,5ta etapa,1,1,2,$30.000,$6.100,";
  const rowC1 = "2/05/2026 11:00:00,Lucía Martínez,40000003,6ta etapa,1,0,1,$15.000,$3.050,";
  const rowC2 = "3/05/2026 18:00:00,Lucía Martínez,40000003,6ta etapa,2,0,2,$30.000,$6.100,";

  const csvOriginal = [header, rowA, rowB, rowC1, rowC2].join("\n");
  const prev1 = await saldosActions.previsualizarCsvRaviolesAction(csvOriginal);
  assert.equal(prev1.ok, true);

  // Las dos ventas distintas de Lucía (filas 4 y 5) NO se auto-seleccionan, pero tienen personaId y claves distintas
  const fC1 = prev1.preview.filas.find((f) => f.filaNumero === 4);
  const fC2 = prev1.preview.filas.find((f) => f.filaNumero === 5);
  assert.equal(fC1.estado, "DNI_DUPLICADO");
  assert.equal(fC2.estado, "DNI_DUPLICADO");
  assert.equal(fC1.seleccionablePorDefecto, false);
  assert.equal(fC2.seleccionablePorDefecto, false);
  assert.ok(fC1.personaId && fC2.personaId);
  assert.notEqual(fC1.idempotencyKey, fC2.idempotencyKey);

  // Importar todas explícitamente (incluyendo las 2 ventas legítimas de Lucía)
  const imp1 = await saldosActions.confirmarImportacionRaviolesAction({
    csvText: csvOriginal,
    filasAprobadas: [2, 3, 4, 5],
    responsable: "Admin",
    confirmacionExplicita: true,
  });
  assert.equal(imp1.ok, true);
  assert.equal(imp1.resumen.acreditados, 4);
  assert.equal(getSaldoActual(dbState.personas[2].id), 9150); // 3050 + 6100

  // Reordenar completamente el CSV y re-previsualizar -> las 4 deben aparecer yaAcreditado=true (0 duplicados)
  const csvReordenado = [header, rowC2, rowB, rowC1, rowA].join("\n");
  const prevReord = await saldosActions.previsualizarCsvRaviolesAction(csvReordenado);
  assert.equal(prevReord.ok, true);
  assert.equal(prevReord.preview.conteos.yaAcreditados, 4);
  assert.equal(prevReord.preview.filas.every((f) => f.yaAcreditado === true), true);

  // Dos filas 100% idénticas en contenido -> marcadas con esFilaIdenticaDuplicada=true y claves distintas (occ:1, occ:2)
  const csvIdenticas = [header, rowA, rowA].join("\n");
  const prevIdent = saldosLib.analizarCsvRavioles({
    csvText: csvIdenticas,
    personas: dbState.personas,
  });
  assert.equal(prevIdent.ok, true);
  assert.equal(prevIdent.preview.filas[0].esFilaIdenticaDuplicada, true);
  assert.equal(prevIdent.preview.filas[1].esFilaIdenticaDuplicada, true);
  assert.equal(prevIdent.preview.filas[0].seleccionablePorDefecto, false);
  assert.notEqual(prevIdent.preview.filas[0].idempotencyKey, prevIdent.preview.filas[1].idempotencyKey);
});

await runTest("[H-03] Paginación completa >1.000 movimientos (2.350 movs) y clasificación exacta de errores", async () => {
  mockAdminGeneralSession = true;
  const p1 = dbState.personas[0].id;

  // Insertar 2.350 créditos de $100 (= $235.000) -> 3 páginas de 1000
  for (let i = 0; i < 2350; i++) {
    dbState.movimientos.push({
      id: nextUuid(),
      created_at: `2026-05-01T10:00:${String(i % 60).padStart(2, "0")}.000Z`,
      persona_id: p1,
      tipo: "CREDITO",
      importe: 100,
      concepto: `Mov ${i}`,
      categoria: "OTRO",
      responsable: "Admin",
      referencia_origen: null,
      reversion_de_id: null,
      idempotency_key: `bulk-key-${String(i).padStart(6, "0")}`,
      metadata: {},
    });
  }

  const resFull = await saldosActions.obtenerSaldosAdminGeneralAction();
  assert.equal(resFull.ok, true);
  assert.equal(resFull.totalesGlobales.saldoDisponibleTotal, 235000);
  const rP1 = resFull.resumenes.find((r) => r.persona.id === p1);
  assert.equal(rP1.cantidadMovimientos, 2350);
  assert.equal(rP1.saldoDisponible, 235000);

  // Si falla la página 2 (offset 1000), NO debe devolver saldo parcial ni migracionPendiente
  dbState.failOnRangeFrom.saldos_movimientos = 1000;
  const resMidFail = await saldosActions.obtenerSaldosAdminGeneralAction();
  assert.equal(resMidFail.ok, false);
  assert.equal(resMidFail.errorTipo, "CONEXION");
  assert.notEqual(resMidFail.migracionPendiente, true);
  dbState.failOnRangeFrom = {};

  // Error 42P01 -> sí es MIGRACION_PENDIENTE
  dbState.tableErrors.personas = { code: "42P01", message: 'relation "public.personas" does not exist' };
  const resMig = await saldosActions.obtenerSaldosAdminGeneralAction();
  assert.equal(resMig.ok, true);
  assert.equal(resMig.migracionPendiente, true);
  assert.equal(resMig.errorTipo, "MIGRACION_PENDIENTE");

  // Error 42501 -> PERMISOS (nunca migracionPendiente)
  dbState.tableErrors.personas = { code: "42501", message: "permission denied for table personas" };
  const resPerm = await saldosActions.obtenerSaldosAdminGeneralAction();
  assert.equal(resPerm.ok, false);
  assert.equal(resPerm.errorTipo, "PERMISOS");
  assert.notEqual(resPerm.migracionPendiente, true);
});

await runTest("[H-04] Preview consulta idempotency_key filtrando por .in() acotado al lote", async () => {
  mockAdminGeneralSession = true;
  const csv = [
    "Marca temporal,Nombre y apellido del animador/a,DNI,Etapa,¿Cuántas cajas de VERDURA?,¿Cuántas cajas de POLLO?,Total,Monto,Ganacia para c/u,Comprobante",
    "2/05/2026 10:00:00,Sofía Pérez,40000001,4ta etapa,2,2,4,$60.000,$12.200,",
  ].join("\n");

  const res = await saldosActions.previsualizarCsvRaviolesAction(csv);
  assert.equal(res.ok, true);
  const inCall = dbState.inQueriesLog.find(
    (q) => q.table === "saldos_movimientos" && q.col === "idempotency_key",
  );
  assert.ok(inCall, "Debe consultar saldos_movimientos con .in('idempotency_key', ...)");
  assert.equal(inCall.count, 1);
});

await runTest("[H-05] Lectura local de CSV bloqueada explícitamente cuando NODE_ENV === 'production'", async () => {
  mockAdminGeneralSession = true;
  const prevEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const res = await saldosActions.previsualizarCsvRaviolesLocalAction();
    assert.equal(res.ok, false);
    assert.match(res.error, /deshabilitada en producción/i);
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
});

await runTest("[H-06] Alta manual de persona sin inscripción con validación de sesión, DNI y duplicados", async () => {
  mockAdminGeneralSession = false;
  const unauth = await saldosActions.crearPersonaAdminGeneralAction({
    dni: "45000001",
    apellido: "Nuevo",
    nombre: "Animador",
  });
  assert.equal(unauth.ok, false);

  mockAdminGeneralSession = true;
  const okRes = await saldosActions.crearPersonaAdminGeneralAction({
    dni: "45.000.001",
    apellido: "Nuevo",
    nombre: "Animador",
    etapaReferencia: "Animadores",
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.persona.dni, "45000001");

  // Duplicado rechazado
  const dupRes = await saldosActions.crearPersonaAdminGeneralAction({
    dni: "45000001",
    apellido: "Otro",
    nombre: "Nombre",
  });
  assert.equal(dupRes.ok, false);
  assert.match(dupRes.error, /ya existe/i);
});

console.log(`\n✅ TODAS LAS PRUEBAS DE SALDOS A FAVOR PASARON (${passed} casos)\n`);
