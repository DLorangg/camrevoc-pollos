/**
 * Suite Unitaria y de Server Actions — Importador Histórico de Ravioles e Identidad Canónica
 * Ejecuta código TypeScript real con fixtures 100% sintéticos (cero PII real).
 */

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const projectRoot = process.cwd();

let mockAdminAuth = true;
const revalidatedPaths = [];
let mockRpcBehavior = null;
let mockDb = {
  personas: [],
  movimientos: [],
  rpcCalls: [],
};

function resetMocks() {
  mockAdminAuth = true;
  revalidatedPaths.length = 0;
  mockRpcBehavior = null;
  mockDb = {
    personas: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        created_at: "2026-10-01T10:00:00.000Z",
        updated_at: "2026-10-01T10:00:00.000Z",
        dni: "41000001",
        apellido: "Gomez",
        nombre: "Lucia",
        etapa_referencia: "4ta Etapa",
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        created_at: "2026-10-01T10:00:00.000Z",
        updated_at: "2026-10-01T10:00:00.000Z",
        dni: "42000002",
        apellido: "Pereyra",
        nombre: "Tomas",
        etapa_referencia: "5ta Etapa",
      },
    ],
    movimientos: [],
    rpcCalls: [],
  };
}

function createMockSupabase() {
  return {
    from(table) {
      let eqFilter = null;
      let rangeStart = 0;
      let rangeEnd = 999;

      const builder = {
        select() {
          return builder;
        },
        eq(col, val) {
          eqFilter = { col, val };
          return builder;
        },
        order() {
          return builder;
        },
        range(from, to) {
          rangeStart = from;
          rangeEnd = to;
          return builder;
        },
        then(resolve, reject) {
          try {
            let rows =
              table === "personas"
                ? [...mockDb.personas]
                : table === "saldos_movimientos"
                  ? [...mockDb.movimientos]
                  : [];
            if (eqFilter) {
              rows = rows.filter((r) => r[eqFilter.col] === eqFilter.val);
            }
            const sliced = rows.slice(rangeStart, rangeEnd + 1);
            resolve({ data: sliced, error: null });
          } catch (err) {
            reject(err);
          }
        },
      };
      return builder;
    },
    async rpc(name, params) {
      mockDb.rpcCalls.push({ name, params });
      if (mockRpcBehavior) {
        return mockRpcBehavior(name, params);
      }
      if (name === "campa_importar_ravioles_historico_atomico") {
        const items = params.p_items || [];
        const nuevas = new Set();
        const reutilizadas = new Set();
        let acreditados = 0;
        let omitidos = 0;
        let total = 0;

        for (const it of items) {
          if (it.modo === "CREAR_PERSONA") {
            let existing = mockDb.personas.find((p) => p.dni === it.dni);
            if (!existing) {
              existing = {
                id: `99999999-9999-4999-8999-${String(mockDb.personas.length + 1).padStart(12, "0")}`,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                dni: it.dni,
                apellido: it.apellido,
                nombre: it.nombre,
                etapa_referencia: it.etapa_referencia,
              };
              mockDb.personas.push(existing);
              nuevas.add(existing.id);
            } else if (!nuevas.has(existing.id)) {
              reutilizadas.add(existing.id);
            }
          } else {
            reutilizadas.add(it.persona_id);
          }

          if (mockDb.movimientos.some((m) => m.idempotency_key === it.idempotency_key)) {
            omitidos++;
          } else {
            mockDb.movimientos.push({
              id: `mov-${mockDb.movimientos.length + 1}`,
              categoria: it.categoria,
              idempotency_key: it.idempotency_key,
              referencia_origen: it.referencia_origen,
              importe: it.importe,
              metadata: it.metadata,
            });
            acreditados++;
            total += it.importe;
          }
        }

        return {
          data: [
            {
              procesados: items.length,
              personas_creadas: nuevas.size,
              personas_reutilizadas: reutilizadas.size,
              acreditados,
              omitidos_duplicados: omitidos,
              total_acreditado: total,
            },
          ],
          error: null,
        };
      }
      return { data: null, error: { message: `RPC no mockeada: ${name}` } };
    },
  };
}

globalThis.__HIST_MOCK_SUPABASE__ = createMockSupabase;
globalThis.__HIST_MOCK_AUTH__ = () => Promise.resolve(mockAdminAuth);
globalThis.__HIST_MOCK_REVALIDATE__ = (p) => revalidatedPaths.push(p);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/cache") return { url: "mock:next-cache", shortCircuit: true };
    if (specifier === "@/lib/supabase/campamento") return { url: "mock:supabase", shortCircuit: true };
    if (specifier === "@/app/campamento/actions/admin-general-auth") {
      return { url: "mock:admin-auth", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const target = path.join(projectRoot, "src", `${specifier.slice(2)}.ts`);
      return { url: pathToFileURL(target).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:next-cache") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export function revalidatePath(p) { globalThis.__HIST_MOCK_REVALIDATE__(p); }",
      };
    }
    if (url === "mock:supabase") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export function createCampamentoClient() { return globalThis.__HIST_MOCK_SUPABASE__(); }",
      };
    }
    if (url === "mock:admin-auth") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function verificarAdminGeneralSession() { return globalThis.__HIST_MOCK_AUTH__(); }",
      };
    }
    return nextLoad(url, context);
  },
});

const saldos = await import(pathToFileURL(path.resolve(projectRoot, "src/lib/campamento/saldos.ts")).href);
const actions = await import(
  pathToFileURL(path.resolve(projectRoot, "src/app/ravioles/actions/importador-historico-actions.ts")).href
);

let passed = 0;
async function test(name, fn) {
  resetMocks();
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

console.log("==========================================================================");
console.log("SUITE UNITARIA — IMPORTADOR HISTÓRICO DE RAVIOLES E IDENTIDAD CANÓNICA");
console.log("==========================================================================\n");

await test("1. Claves de idempotencia v2 son 100% independientes del orden físico, filas vacías y pie", async () => {
  const header =
    "Marca temporal,Nombre y apellido,DNI,Etapa,Verdura,Pollo,Total,Monto,Ganacia para c/u";
  const rowA = "10/05/2026 10:00:00,Lucia Gomez,41000001,4ta,2,3,5,$35.000,$17.500";
  const rowB = "10/05/2026 11:30:00,Bruno Salazar,45111222,6ta,1,1,2,$14.000,$7.000";
  const rowC = "11/05/2026 09:15:00,Bruno Salazar,45111222,6ta,0,4,4,$28.000,$14.000";
  const footer = ",,,,,,Ganancia total,,";

  const csv1 = [header, rowA, rowB, rowC, footer].join("\n");
  const csv2 = [header, "", rowC, rowA, "", rowB].join("\n");

  const r1 = saldos.analizarCsvRavioles({ csvText: csv1, personas: mockDb.personas });
  const r2 = saldos.analizarCsvRavioles({ csvText: csv2, personas: mockDb.personas });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);

  const keys1 = r1.preview.filas
    .filter((f) => f.idempotencyKey)
    .map((f) => `${f.dniNormalizado}|${f.gananciaIndividual}|${f.idempotencyKey}|${f.referenciaOrigen}|${f.registroId}`)
    .sort();
  const keys2 = r2.preview.filas
    .filter((f) => f.idempotencyKey)
    .map((f) => `${f.dniNormalizado}|${f.gananciaIndividual}|${f.idempotencyKey}|${f.referenciaOrigen}|${f.registroId}`)
    .sort();

  assert.deepEqual(keys1, keys2, "Permutar filas o eliminar filas vacías/pie no puede cambiar las claves");
  assert.equal(keys1.length, 3);
  for (const f of r1.preview.filas.filter((x) => x.referenciaOrigen)) {
    assert.ok(!f.referenciaOrigen.includes("fila:"), "referencia_origen no debe depender del número de fila");
  }
});

await test("2. Registros 100% idénticos y empates por contenido asignan occ:N determinista sin depender del orden", async () => {
  const header =
    "Marca temporal,Nombre y apellido,DNI,Etapa,Verdura,Pollo,Total,Monto,Ganacia para c/u";
  // Dos filas 100% byte-a-byte idénticas
  const dupExact = "12/05/2026 14:00:00,Sofía Ledesma,46111333,3ra,2,0,2,$14.000,$7.000";
  // Dos filas con igual base (dni, importe, fecha, cajas) pero distinta etapa/nombre
  const tie1 = "12/05/2026 15:00:00,Ana Paz,46222444,2da,1,0,1,$7.000,$3.500";
  const tie2 = "12/05/2026 15:00:00,Ana M. Paz,46222444,5ta,1,0,1,$7.000,$3.500";

  const csvA = [header, dupExact, tie2, dupExact, tie1].join("\n");
  const csvB = [header, tie1, dupExact, tie2, dupExact].join("\n");

  const a = saldos.analizarCsvRavioles({ csvText: csvA, personas: mockDb.personas });
  const b = saldos.analizarCsvRavioles({ csvText: csvB, personas: mockDb.personas });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);

  const mapByContent = (filas) =>
    filas
      .map((f) => `${f.dniNormalizado}|${f.nombreCsv}|${f.etapaReferencia}|occ=${f.ocurrenciaCanonica}|${f.idempotencyKey}|${f.referenciaOrigen}`)
      .sort();

  assert.deepEqual(mapByContent(a.preview.filas), mapByContent(b.preview.filas));

  // Las dos filas idénticas deben generar 2 claves distintas (occ=1 y occ=2) y 2 referenciaOrigen distintas
  const dupRows = a.preview.filas.filter((f) => f.dniNormalizado === "46111333");
  assert.equal(dupRows.length, 2);
  assert.notEqual(dupRows[0].idempotencyKey, dupRows[1].idempotencyKey);
  assert.notEqual(dupRows[0].referenciaOrigen, dupRows[1].referenciaOrigen);
  assert.deepEqual(
    dupRows.map((x) => x.ocurrenciaCanonica).sort(),
    [1, 2],
  );
});

await test("3. Planilla histórica como fuente de verdad: altas nuevas, múltiples filas por DNI y exclusiones explícitas", async () => {
  const csv = [
    "Marca temporal,Apellido,Nombre,DNI,Etapa,Verdura,Pollo,Total,Monto,Ganacia para c/u,Estado conciliacion,Motivo decision",
    "10/05/2026 10:00:00,Gomez,Lucia,41000001,4ta,2,2,4,$28.000,$14.000,,",
    "10/05/2026 10:05:00,Salazar,Martin,45111222,Animadores,1,2,3,$21.000,$10.500,,Identidad independiente",
    "10/05/2026 10:10:00,Mendez,Carla,46333444,7ma,1,0,1,$7.000,$3.050,,Pedido 1",
    "11/05/2026 18:45:00,Mendez,Carla,46333444,7ma,10,14,24,$168.000,$73.200,,Pedido 2",
    "10/05/2026 10:20:00,Excluida,Persona,47444555,5ta,2,0,2,$14.000,$7.000,EXCLUIDO,Excluida por decisión operativa",
    "10/05/2026 10:30:00,,Anonimo,,3ra,5,5,10,$70.000,$35.000,PENDIENTE_IDENTIFICACION,Registro anónimo pendiente",
  ].join("\n");

  const res = saldos.analizarCsvRavioles({ csvText: csv, personas: mockDb.personas });
  assert.equal(res.ok, true);
  assert.equal(res.preview.conteos.coincidenciaExacta, 1);
  assert.equal(res.preview.conteos.altaNuevaIdentidad, 1);
  assert.equal(res.preview.conteos.multipleRegistroMismoDni, 2);
  assert.equal(res.preview.conteos.excluidoOInvalido, 2);

  const nueva = res.preview.filas.find((f) => f.dniNormalizado === "45111222");
  assert.equal(nueva.estado, "ALTA_NUEVA_IDENTIDAD");
  assert.equal(nueva.modoIdentidad, "CREAR_PERSONA");
  assert.equal(nueva.apellidoPropuesto, "Salazar");
  assert.equal(nueva.nombrePropuesto, "Martin");
  assert.equal(nueva.etapaPropuesta, null, "Rol 'Animadores' no debe guardarse como etapa");
  assert.equal(nueva.habilitadoParaImportar, true);

  const mult = res.preview.filas.filter((f) => f.dniNormalizado === "46333444");
  assert.equal(mult.length, 2);
  assert.equal(mult[0].modoIdentidad, "CREAR_PERSONA");
  assert.equal(mult[1].modoIdentidad, "CREAR_PERSONA");
  assert.notEqual(mult[0].idempotencyKey, mult[1].idempotencyKey);
  assert.notEqual(mult[0].referenciaOrigen, mult[1].referenciaOrigen);

  const excluidas = res.preview.filas.filter((f) => f.estado === "EXCLUIDO_O_INVALIDO");
  assert.equal(excluidas.length, 2);
  assert.equal(excluidas.every((f) => !f.habilitadoParaImportar), true);
});

await test("4. Server Actions exigen auth, paginan >500 filas, re-validan en servidor y requieren confirmación de altas", async () => {
  const csv = [
    "Marca temporal,Apellido,Nombre,DNI,Etapa,Verdura,Pollo,Total,Monto,Ganacia para c/u,Estado conciliacion",
    "10/05/2026 10:00:00,Gomez,Lucia,41000001,4ta,2,2,4,$28.000,$14.000,",
    "10/05/2026 10:05:00,Salazar,Martin,45111222,5ta,1,2,3,$21.000,$10.500,",
    "10/05/2026 10:30:00,,Anonimo,,3ra,5,5,10,$70.000,$35.000,PENDIENTE_IDENTIFICACION",
  ].join("\n");

  // Sin sesión admin -> rechaza
  mockAdminAuth = false;
  const unauth = await actions.previsualizarImportacionHistoricaRaviolesAction(csv);
  assert.equal(unauth.ok, false);
  const unauthConf = await actions.confirmarImportacionHistoricaRaviolesAction({
    csvText: csv,
    decisiones: [],
    responsable: "Sol C.",
    confirmacionExplicita: true,
  });
  assert.equal(unauthConf.ok, false);

  // Con > 600 personas en padrón -> paginación .range() trae la persona #601
  mockAdminAuth = true;
  for (let i = 0; i < 610; i++) {
    mockDb.personas.push({
      id: `33333333-3333-4333-8333-${String(i + 1).padStart(12, "0")}`,
      created_at: "2026-10-01T10:00:00.000Z",
      dni: String(30000000 + i),
      apellido: `Apellido${i}`,
      nombre: `Nombre${i}`,
      etapa_referencia: "1ra Etapa",
    });
  }
  const prev = await actions.previsualizarImportacionHistoricaRaviolesAction(csv);
  assert.equal(prev.ok, true);

  const filaExist = prev.preview.filas.find((f) => f.dniNormalizado === "41000001");
  const filaNueva = prev.preview.filas.find((f) => f.dniNormalizado === "45111222");
  const filaExcl = prev.preview.filas.find((f) => f.estado === "EXCLUIDO_O_INVALIDO");

  // Intento de importar fila excluida -> rechazado en servidor
  const tryExcl = await actions.confirmarImportacionHistoricaRaviolesAction({
    csvText: csv,
    decisiones: [{ registroId: filaExcl.registroId, accion: "IMPORTAR" }],
    responsable: "Sol C.",
    confirmacionExplicita: true,
  });
  assert.equal(tryExcl.ok, false);
  assert.match(tryExcl.error, /no es elegible/i);

  // Alta nueva sin confirmacionCreacionIdentidades -> rechazada
  const trySinConfAlta = await actions.confirmarImportacionHistoricaRaviolesAction({
    csvText: csv,
    decisiones: [
      { registroId: filaExist.registroId, accion: "IMPORTAR" },
      {
        registroId: filaNueva.registroId,
        accion: "IMPORTAR",
        apellido: "Salazar",
        nombre: "Martin",
        etapaReferencia: "5ta Etapa",
      },
      { registroId: filaExcl.registroId, accion: "EXCLUIR" },
    ],
    responsable: "Sol C.",
    confirmacionExplicita: true,
    confirmacionCreacionIdentidades: false,
  });
  assert.equal(trySinConfAlta.ok, false);
  assert.match(trySinConfAlta.error, /confirmación explícita de alta/i);

  // Etapa inválida ("Animadores") en alta -> rechazada en servidor
  const tryEtapaInv = await actions.confirmarImportacionHistoricaRaviolesAction({
    csvText: csv,
    decisiones: [
      {
        registroId: filaNueva.registroId,
        accion: "IMPORTAR",
        apellido: "Salazar",
        nombre: "Martin",
        etapaReferencia: "Animadores",
      },
    ],
    responsable: "Sol C.",
    confirmacionExplicita: true,
    confirmacionCreacionIdentidades: true,
  });
  assert.equal(tryEtapaInv.ok, false);
  assert.match(tryEtapaInv.error, /1ra Etapa a 7ma Etapa/i);

  // Confirmación válida completa -> ejecuta RPC atómica y revalida rutas
  const okRes = await actions.confirmarImportacionHistoricaRaviolesAction({
    csvText: csv,
    decisiones: [
      { registroId: filaExist.registroId, accion: "IMPORTAR" },
      {
        registroId: filaNueva.registroId,
        accion: "IMPORTAR",
        apellido: "Salazar",
        nombre: "Martin",
        etapaReferencia: "5ta Etapa",
      },
      { registroId: filaExcl.registroId, accion: "EXCLUIR", motivo: "Pendiente identificación" },
    ],
    responsable: "Sol C.",
    confirmacionExplicita: true,
    confirmacionCreacionIdentidades: true,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.resumen.procesados, 2);
  assert.equal(okRes.resumen.personasCreadas, 1);
  assert.equal(okRes.resumen.personasReutilizadas, 1);
  assert.equal(okRes.resumen.acreditados, 2);
  assert.equal(okRes.resumen.omitidosDuplicados, 0);
  assert.equal(okRes.resumen.excluidosExplicitos, 1);
  assert.equal(okRes.resumen.totalAcreditado, 24500);
  assert.ok(revalidatedPaths.includes("/ravioles/admin"));

  // Re-ejecución inmediata del mismo CSV (reordenado) -> 0 personas creadas, 0 acreditados, 2 duplicados omitidos
  const prevReplay = await actions.previsualizarImportacionHistoricaRaviolesAction(csv);
  assert.equal(prevReplay.ok, true);
  assert.equal(prevReplay.preview.conteos.yaAcreditados, 2);

  const replayRes = await actions.confirmarImportacionHistoricaRaviolesAction({
    csvText: csv,
    decisiones: [
      { registroId: filaExist.registroId, accion: "IMPORTAR" },
      { registroId: filaNueva.registroId, accion: "IMPORTAR" },
    ],
    responsable: "Sol C.",
    confirmacionExplicita: true,
    confirmacionCreacionIdentidades: false,
  });
  assert.equal(replayRes.ok, true);
  assert.equal(replayRes.resumen.personasCreadas, 0);
  assert.equal(replayRes.resumen.acreditados, 0);
  assert.equal(replayRes.resumen.omitidosDuplicados, 2);
  assert.equal(replayRes.resumen.totalAcreditado, 0);
});

await test("5. Distingue Migración 8 pendiente (42883/PGRST202) con mensaje claro", async () => {
  const csv = [
    "Marca temporal,Apellido,Nombre,DNI,Etapa,Verdura,Pollo,Total,Monto,Ganacia para c/u",
    "10/05/2026 10:00:00,Gomez,Lucia,41000001,4ta,2,2,4,$28.000,$14.000",
  ].join("\n");
  const prev = await actions.previsualizarImportacionHistoricaRaviolesAction(csv);
  mockRpcBehavior = () => ({
    data: null,
    error: { code: "PGRST202", message: "Could not find the function public.campa_importar_ravioles_historico_atomico" },
  });
  const res = await actions.confirmarImportacionHistoricaRaviolesAction({
    csvText: csv,
    decisiones: [{ registroId: prev.preview.filas[0].registroId, accion: "IMPORTAR" }],
    responsable: "Sol C.",
    confirmacionExplicita: true,
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /Migración 8/i);
});

await test("6. Detección estricta de período: fechas válidas/inválidas mezcladas, varias inválidas, vacías sin fallback y multi-período", async () => {
  const header =
    "Marca temporal,Apellido,Nombre,DNI,Etapa,Verdura,Pollo,Total,Monto,Ganacia para c/u,Estado conciliacion";

  // Caso 6.1: Una fecha válida y otra inválida en el mismo CSV -> DEBE rechazar
  const csvMixtaValidaInvalida = [
    header,
    "10/05/2026 10:00:00,Gomez,Lucia,41000001,4ta,1,1,2,$14.000,$7.000,",
    "31/02/2026 11:00:00,Salazar,Martin,45111222,5ta,2,0,2,$14.000,$7.000,",
  ].join("\n");
  const rMixta = saldos.analizarCsvRavioles({
    csvText: csvMixtaValidaInvalida,
    personas: mockDb.personas,
  });
  assert.equal(rMixta.ok, false);
  assert.match(rMixta.error, /fechas inválidas/i);
  assert.match(rMixta.error, /#3/);

  // Caso 6.2: Varias fechas inválidas -> DEBE rechazar listando todas las filas con fecha inválida
  assert.equal(saldos.extraerPeriodoDesdeFecha("31/02/2026 10:00:00"), null);
  assert.equal(saldos.extraerPeriodoDesdeFecha("99/99/2026"), null);
  const csvVariasInvalidas = [
    header,
    "31/02/2026 10:00:00,Gomez,Lucia,41000001,4ta,1,1,2,$14.000,$7.000,",
    "fecha-cualquiera,Salazar,Martin,45111222,5ta,2,0,2,$14.000,$7.000,",
  ].join("\n");
  const rVariasInv = saldos.analizarCsvRavioles({
    csvText: csvVariasInvalidas,
    personas: mockDb.personas,
  });
  assert.equal(rVariasInv.ok, false);
  assert.match(rVariasInv.error, /fechas inválidas/i);
  assert.match(rVariasInv.error, /#2.*#3/);

  // Caso 6.3: Todas las fechas vacías -> DEBE rechazar (sin fallback silencioso a 2026-05),
  // y aceptar únicamente si el administrador confirma un período explícito válido (YYYY-MM).
  const csvSinFechas = [
    header,
    ",Gomez,Lucia,41000001,4ta,1,1,2,$14.000,$7.000,",
    ",Salazar,Martin,45111222,5ta,2,0,2,$14.000,$7.000,",
  ].join("\n");
  const rVaciasSinExplicito = saldos.analizarCsvRavioles({
    csvText: csvSinFechas,
    personas: mockDb.personas,
  });
  assert.equal(rVaciasSinExplicito.ok, false);
  assert.match(rVaciasSinExplicito.error, /período explícito/i);

  const rVaciasExplicitoInvalido = saldos.analizarCsvRavioles({
    csvText: csvSinFechas,
    personas: mockDb.personas,
    periodoExplicito: "2026-13",
  });
  assert.equal(rVaciasExplicitoInvalido.ok, false);
  assert.match(rVaciasExplicitoInvalido.error, /YYYY-MM/i);

  const rVaciasConExplicito = saldos.analizarCsvRavioles({
    csvText: csvSinFechas,
    personas: mockDb.personas,
    periodoExplicito: "2026-05",
  });
  assert.equal(rVaciasConExplicito.ok, true);
  assert.equal(rVaciasConExplicito.preview.periodoDetectado, "2026-05");

  // También validado en Server Action (previsualizar y confirmar) sin fallback silencioso
  const saSinPeriodo = await actions.previsualizarImportacionHistoricaRaviolesAction(csvSinFechas);
  assert.equal(saSinPeriodo.ok, false);
  const saConPeriodo = await actions.previsualizarImportacionHistoricaRaviolesAction(
    csvSinFechas,
    "2026-05",
  );
  assert.equal(saConPeriodo.ok, true);
  assert.equal(saConPeriodo.preview.periodoDetectado, "2026-05");

  // Caso 6.4: Fechas válidas de dos períodos diferentes -> DEBE rechazar
  const csvMultiPeriodo = [
    header,
    "10/06/2026 10:00:00,Gomez,Lucia,41000001,4ta,1,1,2,$14.000,$7.000,",
    "20/05/2026 11:00:00,Salazar,Martin,45111222,5ta,2,0,2,$14.000,$7.000,",
  ].join("\n");
  const rMulti = saldos.analizarCsvRavioles({ csvText: csvMultiPeriodo, personas: mockDb.personas });
  assert.equal(rMulti.ok, false);
  assert.match(rMulti.error, /más de un período/i);
  assert.match(rMulti.error, /2026-05.*2026-06/);

  // Caso 6.5: Todas las fechas válidas del mismo período (DD/MM/YYYY + ISO + excluida de otro período) -> ACEPTA 2026-05
  const csvMismoPeriodoConExcluida = [
    header,
    "20/05/2026 11:00:00,Gomez,Lucia,41000001,4ta,1,1,2,$14.000,$7.000,",
    "2026-05-02 09:30:00,Salazar,Martin,45111222,5ta,2,0,2,$14.000,$7.000,",
    "15/06/2026 10:00:00,Otra,Persona,46111000,3ra,1,0,1,$7.000,$3.500,EXCLUIDO",
  ].join("\n");
  const rUnico = saldos.analizarCsvRavioles({
    csvText: csvMismoPeriodoConExcluida,
    personas: mockDb.personas,
  });
  assert.equal(rUnico.ok, true);
  assert.equal(rUnico.preview.periodoDetectado, "2026-05");

  // Si además se pasa un período explícito contradictorio con el período del CSV -> DEBE rechazar
  const rContradictorio = saldos.analizarCsvRavioles({
    csvText: csvMismoPeriodoConExcluida,
    personas: mockDb.personas,
    periodoExplicito: "2026-06",
  });
  assert.equal(rContradictorio.ok, false);
  assert.match(rContradictorio.error, /no coincide/i);
});

await test("7. Paginación fail-closed: alcanzar MAX_PAGES sin confirmar el fin devuelve error explícito", async () => {
  const csv = [
    "Marca temporal,Apellido,Nombre,DNI,Etapa,Verdura,Pollo,Total,Monto,Ganacia para c/u",
    "10/05/2026 10:00:00,Gomez,Lucia,41000001,4ta,2,2,4,$28.000,$14.000",
  ].join("\n");

  // Llenar exactamente MAX_PAGES * PAGE_SIZE (20.000) registros -> la página 40 vuelve llena (500),
  // sin comprobar el final de los datos -> debe abortar con error explícito.
  const bulkPersonas = [];
  for (let i = 0; i < 20000; i++) {
    bulkPersonas.push({
      id: `44444444-4444-4444-8444-${String(i + 1).padStart(12, "0")}`,
      created_at: "2026-10-01T10:00:00.000Z",
      dni: String(20000000 + i),
      apellido: "Bulk",
      nombre: "User",
      etapa_referencia: null,
    });
  }
  mockDb.personas = bulkPersonas;

  const prevFail = await actions.previsualizarImportacionHistoricaRaviolesAction(csv);
  assert.equal(prevFail.ok, false);
  assert.match(prevFail.error, /límite máximo de paginación/i);

  // También probar límite alcanzado sobre `saldos_movimientos`
  resetMocks();
  const bulkMovs = [];
  for (let i = 0; i < 20000; i++) {
    bulkMovs.push({
      id: `mov-${i}`,
      categoria: "VENTA_RAVIOLES",
      idempotency_key: `ravioles-hist:2026-05:${String(i).padStart(40, "0")}`,
    });
  }
  mockDb.movimientos = bulkMovs;
  const movFail = await actions.previsualizarImportacionHistoricaRaviolesAction(csv);
  assert.equal(movFail.ok, false);
  assert.match(movFail.error, /límite máximo de paginación/i);
});

await test("8. Validación estricta de respuesta RPC: rechaza respuestas vacías, incompletas, malformadas o incoherentes", async () => {
  const csv = [
    "Marca temporal,Apellido,Nombre,DNI,Etapa,Verdura,Pollo,Total,Monto,Ganacia para c/u",
    "10/05/2026 10:00:00,Gomez,Lucia,41000001,4ta,2,2,4,$28.000,$14.000",
  ].join("\n");
  const prev = await actions.previsualizarImportacionHistoricaRaviolesAction(csv);
  assert.equal(prev.ok, true);
  const decisionValida = [{ registroId: prev.preview.filas[0].registroId, accion: "IMPORTAR" }];

  const respuestasInvalidas = [
    null,
    undefined,
    [],
    {},
    [{ procesados: 1 }], // faltan campos obligatorios
    [
      {
        procesados: 1,
        personas_creadas: 0,
        personas_reutilizadas: 1,
        acreditados: "no-num",
        omitidos_duplicados: 0,
        total_acreditado: 14000,
      },
    ],
    [
      {
        procesados: 1,
        personas_creadas: 0,
        personas_reutilizadas: 1,
        acreditados: 1,
        omitidos_duplicados: 0,
        total_acreditado: -14000, // negativo
      },
    ],
    [
      {
        procesados: 2, // incoherencia: acreditados (1) + omitidos (0) !== procesados (2)
        personas_creadas: 0,
        personas_reutilizadas: 1,
        acreditados: 1,
        omitidos_duplicados: 0,
        total_acreditado: 14000,
      },
    ],
    [
      // más de 1 fila
      {
        procesados: 1,
        personas_creadas: 0,
        personas_reutilizadas: 1,
        acreditados: 1,
        omitidos_duplicados: 0,
        total_acreditado: 14000,
      },
      {
        procesados: 1,
        personas_creadas: 0,
        personas_reutilizadas: 1,
        acreditados: 1,
        omitidos_duplicados: 0,
        total_acreditado: 14000,
      },
    ],
  ];

  for (const badPayload of respuestasInvalidas) {
    revalidatedPaths.length = 0;
    mockRpcBehavior = () => ({ data: badPayload, error: null });
    const res = await actions.confirmarImportacionHistoricaRaviolesAction({
      csvText: csv,
      decisiones: decisionValida,
      responsable: "Sol C.",
      confirmacionExplicita: true,
    });
    assert.equal(res.ok, false, `Debe rechazar respuesta RPC inválida: ${JSON.stringify(badPayload)}`);
    assert.match(res.error, /respuesta vacía o malformada/i);
    assert.equal(revalidatedPaths.length, 0, "No debe revalidar rutas si la respuesta RPC es inválida");
  }

  // Caso válido con BIGINT serializado como string numérico entero (comportamiento real PostgREST/pg)
  mockRpcBehavior = () => ({
    data: [
      {
        procesados: 1,
        personas_creadas: 0,
        personas_reutilizadas: 1,
        acreditados: 1,
        omitidos_duplicados: 0,
        total_acreditado: "14000",
      },
    ],
    error: null,
  });
  const okStr = await actions.confirmarImportacionHistoricaRaviolesAction({
    csvText: csv,
    decisiones: decisionValida,
    responsable: "Sol C.",
    confirmacionExplicita: true,
  });
  assert.equal(okStr.ok, true);
  assert.equal(okStr.resumen.totalAcreditado, 14000);
});

console.log(`\n✅ TODAS LAS PRUEBAS UNITARIAS DEL IMPORTADOR HISTÓRICO PASARON (${passed}/8 casos)`);
