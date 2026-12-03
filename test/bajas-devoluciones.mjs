import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as XLSX from "xlsx";

console.log("==========================================================================");
console.log("SUITE DE PRUEBAS — BAJAS ADMINISTRATIVAS Y DEVOLUCIONES (CAMPAMENTOS 2027)");
console.log("NOTA: Ejecuta el código TypeScript real con mocks en memoria de Next.js/Supabase.");
console.log("Las políticas RLS y RPCs reales en PostgreSQL requieren verificación en Supabase.");
console.log("==========================================================================\n");

const projectRoot = process.cwd();
const MOCK_SUPABASE_URL = "https://mock-campa.supabase.co";
process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL = MOCK_SUPABASE_URL;

let mockCampaSession = null;
let mockAdminGeneralSession = false;

const dbState = {
  inscriptos: [],
  pagos: [],
  devoluciones: [],
};

function resetDb() {
  mockCampaSession = null;
  mockAdminGeneralSession = false;
  dbState.inscriptos = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      created_at: "2026-04-01T10:00:00.000Z",
      apellido: "Pereira",
      nombre: "Matilda",
      dni: "46000001",
      etapa: "1ra Etapa",
      rol: "CRVQUISTA",
      destino: "Junín",
      tarifa: 550000,
      dificultad_pago: false,
      regimen_alimentario: "Omnívoro",
      detalle_alimentario: null,
      quiere_aportar: false,
      contacto_donacion: null,
      estado_inscripcion: "ACTIVO",
      baja_at: null,
      baja_por: null,
      baja_motivo: null,
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      created_at: "2026-04-01T10:05:00.000Z",
      apellido: "Troncoso",
      nombre: "Bautista Lihue",
      dni: "46000002",
      etapa: "1ra Etapa",
      rol: "CRVQUISTA",
      destino: "Junín",
      tarifa: 550000,
      dificultad_pago: false,
      regimen_alimentario: "Omnívoro",
      detalle_alimentario: null,
      quiere_aportar: false,
      contacto_donacion: null,
      estado_inscripcion: "ACTIVO",
      baja_at: null,
      baja_por: null,
      baja_motivo: null,
    },
    {
      id: "33333333-3333-4333-8333-333333333333",
      created_at: "2026-04-01T10:10:00.000Z",
      apellido: "Gómez",
      nombre: "Lucía",
      dni: "46000003",
      etapa: "1ra Etapa",
      rol: "CRVQUISTA",
      destino: "Junín",
      tarifa: 550000,
      dificultad_pago: false,
      regimen_alimentario: "Omnívoro",
      detalle_alimentario: null,
      quiere_aportar: false,
      contacto_donacion: null,
      estado_inscripcion: "ACTIVO",
      baja_at: null,
      baja_por: null,
      baja_motivo: null,
    },
  ];
  dbState.pagos = [
    {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      created_at: "2026-04-05T12:00:00.000Z",
      inscripto_id: "22222222-2222-4222-8222-222222222222",
      monto: 100000,
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/1700000000000-0123456789abcdef01234567.jpg`,
      observaciones: "Primera cuota",
      registrado_por: "Familia",
      estado: "APROBADO",
      subido_por: "FAMILIA",
      contacto_telefono: "2995550001",
      verificado_por: "Coord E1",
      verificado_at: "2026-04-05T14:00:00.000Z",
      motivo_rechazo: null,
      es_efectivo: false,
      recibido_por: null,
    },
    {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      created_at: "2026-04-06T12:00:00.000Z",
      inscripto_id: "33333333-3333-4333-8333-333333333333",
      monto: 200000,
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/1700000000001-fedcba9876543210fedcba98.pdf`,
      observaciones: null,
      registrado_por: "Familia",
      estado: "APROBADO",
      subido_por: "FAMILIA",
      contacto_telefono: "2995550002",
      verificado_por: "Coord E1",
      verificado_at: "2026-04-06T14:00:00.000Z",
      motivo_rechazo: null,
      es_efectivo: false,
      recibido_por: null,
    },
  ];
  dbState.devoluciones = [];
}

function createQueryBuilder(table) {
  const filters = [];
  const builder = {
    select() {
      return builder;
    },
    eq(col, val) {
      filters.push((row) => row[col] === val);
      return builder;
    },
    in(col, vals) {
      const set = new Set(vals);
      filters.push((row) => set.has(row[col]));
      return builder;
    },
    ilike(col, pattern) {
      const prefix = pattern.replace(/%$/, "").toLowerCase();
      filters.push((row) => String(row[col] || "").toLowerCase().startsWith(prefix));
      return builder;
    },
    order() {
      return builder;
    },
    async maybeSingle() {
      const rows = (dbState[table] || []).filter((r) => filters.every((fn) => fn(r)));
      return { data: rows[0] ? { ...rows[0] } : null, error: null };
    },
    then(resolve, reject) {
      const rows = (dbState[table] || []).filter((r) => filters.every((fn) => fn(r)));
      return Promise.resolve({ data: rows.map((r) => ({ ...r })), error: null }).then(resolve, reject);
    },
  };
  return builder;
}

const mockSupabaseClient = {
  from(table) {
    return createQueryBuilder(table);
  },
  async rpc(name, params) {
    if (name === "campa_dar_de_baja_inscripto") {
      const ins = dbState.inscriptos.find((i) => i.id === params.p_inscripto_id);
      if (!ins) return { data: [{ ok: false, error_code: "NOT_FOUND", devolucion_id: null, monto_devolucion: 0 }], error: null };
      if (ins.estado_inscripcion === "BAJA") {
        return { data: [{ ok: false, error_code: "ALREADY_BAJA", devolucion_id: null, monto_devolucion: 0 }], error: null };
      }
      const totalAprobado = dbState.pagos
        .filter((p) => p.inscripto_id === ins.id && (p.estado === "APROBADO" || !p.estado))
        .reduce((s, p) => s + Number(p.monto), 0);

      ins.estado_inscripcion = "BAJA";
      ins.baja_at = new Date().toISOString();
      ins.baja_por = params.p_coordinador;
      ins.baja_motivo = params.p_motivo;

      let devId = null;
      if (totalAprobado > 0) {
        devId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
        dbState.devoluciones.push({
          id: devId,
          created_at: new Date().toISOString(),
          inscripto_id: ins.id,
          monto: totalAprobado,
          estado: "PENDIENTE",
          medio_devolucion: params.p_medio_devolucion || "EFECTIVO",
          observaciones: params.p_motivo,
          creado_por: params.p_coordinador,
          confirmado_por: null,
          confirmado_at: null,
        });
      }
      return { data: [{ ok: true, error_code: null, devolucion_id: devId, monto_devolucion: totalAprobado }], error: null };
    }

    if (name === "campa_aprobar_pago_campamento") {
      const pago = dbState.pagos.find((p) => p.id === params.p_pago_id);
      if (!pago) return { data: [{ ok: false, error_code: "PAGO_NOT_FOUND" }], error: null };
      const ins = dbState.inscriptos.find((i) => i.id === pago.inscripto_id);
      if (!ins) return { data: [{ ok: false, error_code: "INSCRIPTO_NOT_FOUND" }], error: null };
      if (!String(ins.etapa || "").startsWith(String(params.p_etapa_esperada || ""))) {
        return { data: [{ ok: false, error_code: "WRONG_ETAPA" }], error: null };
      }
      if (ins.estado_inscripcion === "BAJA") {
        return { data: [{ ok: false, error_code: "INSCRIPTO_BAJA" }], error: null };
      }
      pago.estado = "APROBADO";
      pago.verificado_por = params.p_coordinador;
      pago.verificado_at = new Date().toISOString();
      pago.motivo_rechazo = null;
      return { data: [{ ok: true, error_code: null }], error: null };
    }

    if (name === "campa_confirmar_devolucion") {
      const dev = dbState.devoluciones.find((d) => d.id === params.p_devolucion_id);
      if (!dev) return { data: [{ ok: false, error_code: "NOT_FOUND", monto: 0, confirmado_at: null }], error: null };
      if (dev.estado === "REALIZADA") {
        return { data: [{ ok: false, error_code: "ALREADY_CONFIRMED", monto: dev.monto, confirmado_at: null }], error: null };
      }
      dev.estado = "REALIZADA";
      dev.confirmado_por = params.p_coordinador;
      dev.confirmado_at = new Date().toISOString();
      if (params.p_observaciones) {
        dev.observaciones = dev.observaciones
          ? `${dev.observaciones} | Confirmación: ${params.p_observaciones}`
          : params.p_observaciones;
      }
      return { data: [{ ok: true, error_code: null, monto: dev.monto, confirmado_at: dev.confirmado_at }], error: null };
    }

    return { data: null, error: { message: `RPC desconocida: ${name}` } };
  },
};

globalThis.__TEST_BAJAS_MOCK__ = {
  getCampaSession: async () => mockCampaSession,
  verificarAdminGeneralSession: async () => mockAdminGeneralSession,
  createCampamentoClient: () => mockSupabaseClient,
};

const virtualModules = {
  "virtual:next-cache": `export function revalidatePath() {}`,
  "virtual:supabase-campa": `export function createCampamentoClient() { return globalThis.__TEST_BAJAS_MOCK__.createCampamentoClient(); }`,
  "virtual:coordinacion-auth": `export async function getCampaSession() { return globalThis.__TEST_BAJAS_MOCK__.getCampaSession(); }`,
  "virtual:admin-general-auth": `export async function verificarAdminGeneralSession() { return globalThis.__TEST_BAJAS_MOCK__.verificarAdminGeneralSession(); }`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/cache") return { url: "virtual:next-cache", shortCircuit: true };
    if (specifier === "@/lib/supabase/campamento") return { url: "virtual:supabase-campa", shortCircuit: true };
    if (specifier === "./coordinacion-auth") return { url: "virtual:coordinacion-auth", shortCircuit: true };
    if (specifier === "./admin-general-auth") return { url: "virtual:admin-general-auth", shortCircuit: true };
    if (specifier.startsWith("@/")) {
      const target = path.join(projectRoot, "src", specifier.slice(2));
      for (const candidate of [`${target}.ts`, `${target}.tsx`, path.join(target, "index.ts")]) {
        try {
          return nextResolve(pathToFileURL(candidate).href, context);
        } catch {}
      }
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const base = path.dirname(new URL(context.parentURL).pathname);
      const target = path.resolve(base, specifier);
      for (const candidate of [`${target}.ts`, `${target}.tsx`, target]) {
        try {
          return nextResolve(pathToFileURL(candidate).href, context);
        } catch {}
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (virtualModules[url]) {
      return { format: "module", source: virtualModules[url], shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const {
  getInscriptosEtapa,
  darDeBajaInscriptoEtapa,
  confirmarDevolucionEtapa,
  registrarPagoCampamento,
  actualizarPagoCampamento,
  observarPagoCampamento,
  aprobarPagoCampamento,
} = await import("../src/app/campamento/actions/coordinacion-pagos.ts");

const {
  obtenerDatosAdminGeneral,
  exportarCampamentoExcelAction,
} = await import("../src/app/campamento/actions/admin-general-actions.ts");

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`❌ FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

await test("1. Caso A (sin pagos: Pereira, Matilda) se da de baja sin generar movimiento contable", async () => {
  resetDb();
  mockCampaSession = { etapa: "1ra", etapaNum: "1", coordinador: "Coord E1", esDefaultPin: false };

  const res = await darDeBajaInscriptoEtapa("11111111-1111-4111-8111-111111111111", "1", {
    motivo: "No puede asistir",
  });

  assert.equal(res.ok, true);
  assert.equal(res.devolucionId, null);
  assert.equal(res.montoDevolucion, 0);
  assert.equal(dbState.devoluciones.length, 0);

  const etapa = await getInscriptosEtapa("1");
  assert.equal(etapa.ok, true);
  assert.equal(etapa.inscriptos.length, 2); // Troncoso + Gómez activos
  assert.equal(etapa.inscriptosBaja.length, 1); // Pereira en bajas
  assert.equal(etapa.inscriptosBaja[0].apellido, "Pereira");
  assert.equal(etapa.metricas.totalInscriptos, 2);
  assert.equal(etapa.metricas.totalBajas, 1);
  assert.equal(etapa.metricas.totalCobradoHistorico, 300000);
  assert.equal(etapa.metricas.totalDevuelto, 0);
  assert.equal(etapa.metricas.totalRecaudadoNeto, 300000);
});

await test("2. Caso B (con pago $100.000: Troncoso) conserva pago/comprobante y crea devolución PENDIENTE", async () => {
  resetDb();
  mockCampaSession = { etapa: "1ra", etapaNum: "1", coordinador: "Coord E1", esDefaultPin: false };

  const res = await darDeBajaInscriptoEtapa("22222222-2222-4222-8222-222222222222", "1", {
    motivo: "No asistirá al campamento",
    medioDevolucion: "EFECTIVO",
  });

  assert.equal(res.ok, true);
  assert.ok(res.devolucionId);
  assert.equal(res.montoDevolucion, 100000);

  // El pago original y su comprobante siguen intactos
  const pagoTroncoso = dbState.pagos.find((p) => p.id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  assert.ok(pagoTroncoso);
  assert.equal(pagoTroncoso.monto, 100000);
  assert.equal(pagoTroncoso.estado, "APROBADO");
  assert.ok(pagoTroncoso.comprobante_url.includes("comprobantes-campa"));

  const etapa = await getInscriptosEtapa("1");
  assert.equal(etapa.metricas.totalInscriptos, 2);
  assert.equal(etapa.metricas.totalBajas, 1);
  assert.equal(etapa.metricas.devolucionesPendientesCount, 1);
  assert.equal(etapa.metricas.totalDevolucionesPendientes, 100000);
  assert.equal(etapa.metricas.totalCobradoHistorico, 300000);
  assert.equal(etapa.metricas.totalDevuelto, 0);
  assert.equal(etapa.metricas.totalRecaudadoNeto, 300000);
});

await test("3. Confirmar devolución la registra una sola vez, actualiza recaudación neta y bloquea duplicados", async () => {
  resetDb();
  mockCampaSession = { etapa: "1ra", etapaNum: "1", coordinador: "Coord E1", esDefaultPin: false };

  const bajaRes = await darDeBajaInscriptoEtapa("22222222-2222-4222-8222-222222222222", "1", {
    medioDevolucion: "EFECTIVO",
  });
  assert.equal(bajaRes.ok, true);

  const conf1 = await confirmarDevolucionEtapa(bajaRes.devolucionId, "1", {
    observaciones: "Entregado en efectivo en mano",
  });
  assert.equal(conf1.ok, true);
  assert.equal(conf1.monto, 100000);
  assert.ok(conf1.confirmadoAt);

  // Segundo intento debe rechazarse
  const conf2 = await confirmarDevolucionEtapa(bajaRes.devolucionId, "1");
  assert.equal(conf2.ok, false);

  // Contabilidad separada: histórico=$300k, devuelto=$100k, neto=$200k (Troncoso ya no figura como disponible)
  const etapa = await getInscriptosEtapa("1");
  assert.equal(etapa.metricas.totalCobradoHistorico, 300000);
  assert.equal(etapa.metricas.totalDevuelto, 100000);
  assert.equal(etapa.metricas.totalDevolucionesPendientes, 0);
  assert.equal(etapa.metricas.totalRecaudadoNeto, 200000);
  assert.equal(etapa.inscriptosBaja[0].pagos.length, 1); // historial preservado

  // Admin General refleja la misma contabilidad separada
  mockAdminGeneralSession = true;
  const adminRes = await obtenerDatosAdminGeneral();
  assert.equal(adminRes.ok, true);
  assert.equal(adminRes.inscriptos.length, 2); // solo activos
  assert.equal(adminRes.inscriptosBaja.length, 1); // Troncoso
  assert.equal(adminRes.metricas.totalCobradoHistorico, 300000);
  assert.equal(adminRes.metricas.totalDevuelto, 100000);
  assert.equal(adminRes.metricas.totalRecaudadoNeto, 200000);
});

await test("4. Exportación Excel activa excluye a las personas dadas de baja", async () => {
  resetDb();
  mockCampaSession = { etapa: "1ra", etapaNum: "1", coordinador: "Coord E1", esDefaultPin: false };
  await darDeBajaInscriptoEtapa("11111111-1111-4111-8111-111111111111", "1");
  await darDeBajaInscriptoEtapa("22222222-2222-4222-8222-222222222222", "1");

  mockAdminGeneralSession = true;
  const exp = await exportarCampamentoExcelAction({
    columnas: ["apellido", "nombre", "dni", "totalPagado"],
  });
  assert.equal(exp.ok, true);
  assert.equal(exp.total, 1);

  const wb = XLSX.read(Buffer.from(exp.base64, "base64"), { type: "buffer" });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 });
  assert.equal(rows.length, 2); // cabecera + Gómez solamente
  assert.equal(rows[1][0], "Gómez");
});

await test("5. Seguridad negativa: otra etapa no puede dar de baja ni registrar pagos sobre una baja", async () => {
  resetDb();
  // Coordinador de etapa 2 intenta dar de baja a participante de etapa 1
  mockCampaSession = { etapa: "2da", etapaNum: "2", coordinador: "Coord E2", esDefaultPin: false };
  const crossBaja = await darDeBajaInscriptoEtapa("11111111-1111-4111-8111-111111111111", "2");
  assert.equal(crossBaja.ok, false);

  // Coordinador de etapa 1 da de baja y luego intenta registrar un pago manual sobre esa baja
  mockCampaSession = { etapa: "1ra", etapaNum: "1", coordinador: "Coord E1", esDefaultPin: false };
  await darDeBajaInscriptoEtapa("11111111-1111-4111-8111-111111111111", "1");
  const fd = new FormData();
  fd.set("inscriptoId", "11111111-1111-4111-8111-111111111111");
  fd.set("monto", "50000");
  fd.set("etapa", "1");
  const pagoEnBaja = await registrarPagoCampamento(fd);
  assert.equal(pagoEnBaja.ok, false);

  // Dar de baja a Troncoso (tiene pago) e intentar editar, observar o aprobar su pago histórico -> todos rechazados
  await darDeBajaInscriptoEtapa("22222222-2222-4222-8222-222222222222", "1");
  const editBaja = await actualizarPagoCampamento(
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    { es_efectivo: true, recibido_por: "Alguien", observaciones: "Alteración" },
    "1",
  );
  assert.equal(editBaja.ok, false);

  const obsBaja = await observarPagoCampamento(
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "Intento de rechazo sobre baja",
    "1",
  );
  assert.equal(obsBaja.ok, false);

  const aprobBaja = await aprobarPagoCampamento("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "1");
  assert.equal(aprobBaja.ok, false);
});

await test("6. Consistencia contable Global vs Destino vs Etapa con los 4 perfiles (activo, baja sin pago, baja pend., baja realizada)", async () => {
  resetDb();
  // Agregar 4to participante en Regina (4ta Etapa) con $100.000 pagados y devolución REALIZADA
  dbState.inscriptos.push({
    id: "44444444-4444-4444-8444-444444444444",
    created_at: "2026-04-01T10:15:00.000Z",
    apellido: "Méndez",
    nombre: "Bruno",
    dni: "46000004",
    etapa: "4ta Etapa",
    rol: "CRVQUISTA",
    destino: "Regina",
    tarifa: 200000,
    dificultad_pago: false,
    regimen_alimentario: "Omnívoro",
    detalle_alimentario: null,
    quiere_aportar: false,
    contacto_donacion: null,
    estado_inscripcion: "BAJA",
    baja_at: "2026-04-10T10:00:00.000Z",
    baja_por: "Coord E4",
    baja_motivo: "No asiste",
  });
  dbState.pagos.push({
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    created_at: "2026-04-07T12:00:00.000Z",
    inscripto_id: "44444444-4444-4444-8444-444444444444",
    monto: 100000,
    comprobante_url: null,
    observaciones: null,
    registrado_por: "Coord E4",
    estado: "APROBADO",
    subido_por: "COORDINADOR",
    es_efectivo: true,
    recibido_por: "Coord E4",
  });
  dbState.devoluciones.push({
    id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    created_at: "2026-04-10T10:00:00.000Z",
    inscripto_id: "44444444-4444-4444-8444-444444444444",
    monto: 100000,
    estado: "REALIZADA",
    medio_devolucion: "EFECTIVO",
    observaciones: "Entregado",
    creado_por: "Coord E4",
    confirmado_por: "Coord E4",
    confirmado_at: "2026-04-11T10:00:00.000Z",
  });

  // En Etapa 1 (Junín): Pereira baja sin pago; Troncoso baja con $100k devolución PENDIENTE; Gómez activo con $200k
  mockCampaSession = { etapa: "1ra", etapaNum: "1", coordinador: "Coord E1", esDefaultPin: false };
  await darDeBajaInscriptoEtapa("11111111-1111-4111-8111-111111111111", "1");
  await darDeBajaInscriptoEtapa("22222222-2222-4222-8222-222222222222", "1");

  mockAdminGeneralSession = true;
  const admin = await obtenerDatosAdminGeneral();
  assert.equal(admin.ok, true);

  const m = admin.metricas;
  // Global: 1 activo (Gómez), 3 bajas (Pereira, Troncoso, Méndez)
  assert.equal(m.totalInscriptos, 1);
  assert.equal(m.totalBajas, 3);
  assert.equal(m.totalCobradoHistorico, 400000); // 200k Gómez + 100k Troncoso + 100k Méndez
  assert.equal(m.totalDevuelto, 100000); // Méndez realizada
  assert.equal(m.totalDevolucionesPendientes, 100000); // Troncoso pendiente (NO descontada todavía)
  assert.equal(m.totalRecaudadoNeto, 300000); // 400k - 100k

  // Junín: 1 activo, 2 bajas, histórico 300k, devuelto 0, pendiente 100k, neto 300k
  assert.equal(m.porDestino.Junín.totalInscriptos, 1);
  assert.equal(m.porDestino.Junín.totalBajas, 2);
  assert.equal(m.porDestino.Junín.totalCobradoHistorico, 300000);
  assert.equal(m.porDestino.Junín.totalDevuelto, 0);
  assert.equal(m.porDestino.Junín.totalDevolucionesPendientes, 100000);
  assert.equal(m.porDestino.Junín.totalRecaudadoNeto, 300000);

  // Regina: 0 activos, 1 baja, histórico 100k, devuelto 100k, pendiente 0, neto 0
  assert.equal(m.porDestino.Regina.totalInscriptos, 0);
  assert.equal(m.porDestino.Regina.totalBajas, 1);
  assert.equal(m.porDestino.Regina.totalCobradoHistorico, 100000);
  assert.equal(m.porDestino.Regina.totalDevuelto, 100000);
  assert.equal(m.porDestino.Regina.totalRecaudadoNeto, 0);

  // Consistencia estricta: suma de destinos === global y suma de etapas === global
  assert.equal(
    m.porDestino.Junín.totalRecaudadoNeto + m.porDestino.Regina.totalRecaudadoNeto,
    m.totalRecaudadoNeto,
  );
  const sumaEtapasNeto = Object.values(m.porEtapa).reduce((s, e) => s + e.totalRecaudadoNeto, 0);
  assert.equal(sumaEtapasNeto, m.totalRecaudadoNeto);
});

console.log(`\nResultado: ${passed} pruebas aprobadas.`);
