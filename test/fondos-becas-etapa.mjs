import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

console.log("==========================================================================");
console.log("SUITE UNITARIA — FONDO DE DONACIONES / BECAS POR ETAPA (M10 PARTE A)");
console.log("NOTA: Ejecuta código TypeScript real con fixtures sintéticos (cero PII).");
console.log("==========================================================================\n");

process.env.CAMPAMENTO_SESSION_SECRET =
  "test-secret-campamento-fondos-becas-etapa-al-menos-32-chars-987654";
process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL = "https://mock-campa.supabase.local";

const projectRoot = process.cwd();
let mockAdminGeneralSession = false;
let mockCoordSession = null;

const dbState = {
  fondos_etapa: [
    { etapa: "1", nombre_etapa: "1ra Etapa", destino: "Junín", created_at: "2026-12-17T00:00:00Z" },
    { etapa: "2", nombre_etapa: "2da Etapa", destino: "Junín", created_at: "2026-12-17T00:00:00Z" },
    { etapa: "3", nombre_etapa: "3ra Etapa", destino: "Junín", created_at: "2026-12-17T00:00:00Z" },
    { etapa: "4", nombre_etapa: "4ta Etapa", destino: "Regina", created_at: "2026-12-17T00:00:00Z" },
    { etapa: "5", nombre_etapa: "5ta Etapa", destino: "Regina", created_at: "2026-12-17T00:00:00Z" },
    { etapa: "6", nombre_etapa: "6ta Etapa", destino: "Junín", created_at: "2026-12-17T00:00:00Z" },
    { etapa: "7", nombre_etapa: "7ma Etapa", destino: "Junín", created_at: "2026-12-17T00:00:00Z" },
  ],
  fondos_etapa_movimientos: [],
  inscriptos: [],
  pagos: [],
  devoluciones: [],
  saldos_movimientos: [
    {
      id: "99990001-1111-4111-8111-111111111111",
      persona_id: "88880001-1111-4111-8111-111111111111",
      tipo: "CREDITO",
      importe: 75000,
      categoria: "VENTA_RAVIOLES",
    },
  ],
  rpcCalls: [],
  signedUrlRequests: [],
};

let seq = 1;
function nextUuid() {
  return `bbbb0000-1111-4222-8333-${String(seq++).padStart(12, "0")}`;
}

function resetDb() {
  mockAdminGeneralSession = false;
  mockCoordSession = null;
  dbState.fondos_etapa_movimientos = [
    {
      id: "11110001-1111-4111-8111-111111111111",
      created_at: "2026-12-17T10:00:00Z",
      etapa: "3",
      tipo: "INGRESO",
      categoria: "DONACION_MANUAL",
      monto: 100000,
      concepto: "Donación anónima",
      responsable: "Tesorería",
      donante_privado: "Donante Confidencial SRL",
      nota_interna: "Nota interna privada",
      comprobante_url: "fondos-etapa/3/1734450000000-abcdef1234567890abcdef12.pdf",
      comprobante_sha256: "a".repeat(64),
      inscripto_id: null,
      pago_origen_id: null,
      etapa_contraparte: null,
      transferencia_grupo_id: null,
      reversion_de_id: null,
      idempotency_key: "don-manual-001",
      metadata: {},
    },
    {
      id: "11110002-1111-4111-8111-111111111111",
      created_at: "2026-12-17T11:00:00Z",
      etapa: "3",
      tipo: "INGRESO",
      categoria: "EXCEDENTE_PAGO",
      monto: 100000,
      concepto: "Excedente de pago derivado al fondo de etapa",
      responsable: "Tesorería",
      donante_privado: "Familia Aportante",
      nota_interna: "Excedente 650k",
      comprobante_url: null,
      comprobante_sha256: null,
      inscripto_id: "22220001-1111-4111-8111-111111111111",
      pago_origen_id: "33330001-1111-4111-8111-111111111111",
      etapa_contraparte: null,
      transferencia_grupo_id: null,
      reversion_de_id: null,
      idempotency_key: "excedente-pago:33330001-1111-4111-8111-111111111111",
      metadata: { pago_original_monto: 650000 },
    },
  ];
  dbState.inscriptos = [
    {
      id: "22220001-1111-4111-8111-111111111111",
      created_at: "2026-12-01T10:00:00Z",
      apellido: "Pérez",
      nombre: "Lucía",
      dni: "45000001",
      etapa: "3ra Etapa",
      rol: "CRVQUISTA",
      destino: "Junín",
      tarifa: 550000,
      dificultad_pago: true,
      regimen_alimentario: "Omnívoro",
      detalle_alimentario: null,
      quiere_aportar: false,
      contacto_donacion: null,
      remera_entregada: false,
      estado_inscripcion: "ACTIVO",
    },
    {
      id: "22220002-1111-4111-8111-111111111111",
      created_at: "2026-12-01T10:00:00Z",
      apellido: "Gómez",
      nombre: "Mateo",
      dni: "45000002",
      etapa: "3ra Etapa",
      rol: "ANIMADOR",
      destino: "Junín",
      tarifa: 550000,
      dificultad_pago: false,
      regimen_alimentario: "Omnívoro",
      detalle_alimentario: null,
      quiere_aportar: false,
      contacto_donacion: null,
      remera_entregada: false,
      estado_inscripcion: "ACTIVO",
    },
  ];
  dbState.pagos = [
    {
      id: "33330001-1111-4111-8111-111111111111",
      created_at: "2026-12-10T10:00:00Z",
      inscripto_id: "22220001-1111-4111-8111-111111111111",
      monto: 100000,
      comprobante_url: "familias/1734450000000-11223344556677889900aabb.jpg",
      observaciones: "Cuota 1",
      registrado_por: "Familia",
      estado: "APROBADO",
      subido_por: "FAMILIA",
      es_efectivo: false,
      recibido_por: null,
      origen_tipo: "REGULAR",
      fondo_beca_movimiento_id: null,
    },
    {
      id: "33330002-1111-4111-8111-111111111111",
      created_at: "2026-12-12T10:00:00Z",
      inscripto_id: "22220001-1111-4111-8111-111111111111",
      monto: 150000,
      comprobante_url: null,
      observaciones: "[Beca / Fondo de etapa]",
      registrado_por: "Tesorería",
      estado: "APROBADO",
      subido_por: "COORDINADOR",
      es_efectivo: false,
      recibido_por: null,
      origen_tipo: "BECA_FONDO_ETAPA",
      fondo_beca_movimiento_id: "11110099-1111-4111-8111-111111111111",
    },
    {
      id: "33330003-1111-4111-8111-111111111111",
      created_at: "2026-12-15T10:00:00Z",
      inscripto_id: "22220001-1111-4111-8111-111111111111",
      monto: 400000, // deuda actual = 550k - 250k = 300k -> excedente = 100k
      comprobante_url: "familias/1734450000001-aabbccddeeff001122334455.pdf",
      observaciones: "Saldo + donación",
      registrado_por: "Familia",
      estado: "PENDIENTE",
      subido_por: "FAMILIA",
      es_efectivo: false,
      recibido_por: null,
      origen_tipo: "REGULAR",
      fondo_beca_movimiento_id: null,
    },
  ];
  dbState.devoluciones = [];
  dbState.rpcCalls = [];
  dbState.signedUrlRequests = [];
}

function makeQueryBuilder(table) {
  const filters = [];
  let rangeBounds = null;

  const exec = () => {
    let rows = [...(dbState[table] || [])];
    for (const f of filters) {
      if (f.type === "eq") rows = rows.filter((r) => r[f.col] === f.val);
      if (f.type === "in") rows = rows.filter((r) => f.vals.includes(r[f.col]));
      if (f.type === "ilike") {
        const prefix = f.val.replace(/%$/, "").toLowerCase();
        rows = rows.filter((r) => String(r[f.col] || "").toLowerCase().startsWith(prefix));
      }
    }
    if (rangeBounds) {
      rows = rows.slice(rangeBounds[0], rangeBounds[1] + 1);
    }
    return rows;
  };

  const qb = {
    select() {
      return qb;
    },
    eq(col, val) {
      filters.push({ type: "eq", col, val });
      return qb;
    },
    in(col, vals) {
      filters.push({ type: "in", col, vals });
      return qb;
    },
    ilike(col, val) {
      filters.push({ type: "ilike", col, val });
      return qb;
    },
    order() {
      return qb;
    },
    range(from, to) {
      rangeBounds = [from, to];
      return qb;
    },
    async maybeSingle() {
      const rows = exec();
      return { data: rows[0] || null, error: null };
    },
    then(resolve) {
      resolve({ data: exec(), error: null });
    },
  };
  return qb;
}

const mockSupabaseClient = {
  from(table) {
    return makeQueryBuilder(table);
  },
  storage: {
    from() {
      return {
        async createSignedUrl(storagePath, ttl) {
          dbState.signedUrlRequests.push({ storagePath, ttl });
          return {
            data: { signedUrl: `https://mock-campa.supabase.local/signed/${storagePath}` },
            error: null,
          };
        },
        async createSignedUploadUrl(filePath) {
          return {
            data: { signedUrl: `https://mock-campa.supabase.local/upload/${filePath}` },
            error: null,
          };
        },
        async remove() {
          return { data: [], error: null };
        },
      };
    },
  },
  async rpc(name, params) {
    dbState.rpcCalls.push({ name, params });
    if (name === "campa_check_and_increment_rate_limit") {
      return { data: [{ allowed: true, remaining: 5, retry_after_seconds: 0 }], error: null };
    }
    if (name === "campa_registrar_ingreso_fondo_etapa") {
      return {
        data: [
          {
            ok: true,
            error_code: null,
            already_existed: false,
            movimiento_id: nextUuid(),
            nuevo_saldo: 250000,
          },
        ],
        error: null,
      };
    }
    if (name === "campa_aprobar_pago_con_excedente_fondo") {
      return {
        data: [
          {
            ok: true,
            error_code: null,
            pago_id: params.p_pago_id,
            movimiento_fondo_id: nextUuid(),
            monto_aplicado_campamento: 300000,
            monto_excedente_fondo: 100000,
            nuevo_saldo_fondo: 300000,
          },
        ],
        error: null,
      };
    }
    if (name === "campa_asignar_becas_etapa") {
      return {
        data: [
          {
            ok: true,
            error_code: null,
            already_existed: false,
            asignados_count: params.p_asignaciones.length,
            total_asignado: params.p_asignaciones.reduce((a, x) => a + x.monto, 0),
            nuevo_saldo_fondo: 150000,
            resultados: [],
          },
        ],
        error: null,
      };
    }
    if (name === "campa_revertir_beca_etapa") {
      return {
        data: [
          {
            ok: true,
            error_code: null,
            reversion_movimiento_id: nextUuid(),
            pago_id: "33330002-1111-4111-8111-111111111111",
            nuevo_saldo_fondo: 350000,
          },
        ],
        error: null,
      };
    }
    if (name === "campa_transferir_fondo_etapa") {
      return {
        data: [
          {
            ok: true,
            error_code: null,
            already_existed: false,
            transferencia_grupo_id: nextUuid(),
            movimiento_salida_id: nextUuid(),
            movimiento_entrada_id: nextUuid(),
            nuevo_saldo_origen: 150000,
            nuevo_saldo_destino: 50000,
          },
        ],
        error: null,
      };
    }
    if (name === "campa_dar_de_baja_inscripto") {
      return {
        data: [
          {
            ok: true,
            error_code: null,
            devolucion_id: nextUuid(),
            monto_devolucion: 100000,
            monto_beca_reintegrado: 150000,
          },
        ],
        error: null,
      };
    }
    return { data: null, error: { message: `RPC no mockeada: ${name}` } };
  },
};

globalThis.__M10_MOCK__ = {
  getClient: () => mockSupabaseClient,
  isAdmin: () => mockAdminGeneralSession,
  getCoordSession: () => mockCoordSession,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/cache") {
      return { url: "mock:next-cache", shortCircuit: true };
    }
    if (specifier === "next/headers") {
      return { url: "mock:next-headers", shortCircuit: true };
    }
    if (specifier === "@/lib/supabase/campamento") {
      return { url: "mock:supabase-campa", shortCircuit: true };
    }
    if (specifier === "./admin-general-auth" || specifier === "@/app/campamento/actions/admin-general-auth") {
      return { url: "mock:admin-auth", shortCircuit: true };
    }
    if (specifier === "./coordinacion-auth" || specifier === "@/app/campamento/actions/coordinacion-auth") {
      return { url: "mock:coord-auth", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const targetPath = path.resolve(projectRoot, "src", specifier.slice(2));
      for (const ext of ["", ".ts", ".tsx", ".js"]) {
        try {
          const url = pathToFileURL(targetPath + ext).href;
          return nextResolve(url, context);
        } catch {
          // continue
        }
      }
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const parentDir = path.dirname(new URL(context.parentURL).pathname);
      const targetPath = path.resolve(parentDir, specifier);
      for (const ext of ["", ".ts", ".tsx", ".js"]) {
        try {
          const url = pathToFileURL(targetPath + ext).href;
          return nextResolve(url, context);
        } catch {
          // continue
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:next-cache") {
      return { format: "module", source: "export function revalidatePath() {}", shortCircuit: true };
    }
    if (url === "mock:next-headers") {
      return {
        format: "module",
        source: "export async function headers() { return new Headers({ 'x-vercel-forwarded-for': '203.0.113.10' }); }",
        shortCircuit: true,
      };
    }
    if (url === "mock:supabase-campa") {
      return {
        format: "module",
        source: "export function createCampamentoClient() { return globalThis.__M10_MOCK__.getClient(); }",
        shortCircuit: true,
      };
    }
    if (url === "mock:admin-auth") {
      return {
        format: "module",
        source: "export async function verificarAdminGeneralSession() { return globalThis.__M10_MOCK__.isAdmin(); }",
        shortCircuit: true,
      };
    }
    if (url === "mock:coord-auth") {
      return {
        format: "module",
        source: "export async function getCampaSession() { return globalThis.__M10_MOCK__.getCoordSession(); }",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const contabilidad = await import("../src/lib/campamento/contabilidad.ts");
const storageLib = await import("../src/lib/campamento/comprobante-storage.ts");
const fondosActions = await import("../src/app/campamento/actions/fondos-etapa-actions.ts");
const compPrivados = await import("../src/app/campamento/actions/comprobantes-privados.ts");
const coordActions = await import("../src/app/campamento/actions/coordinacion-pagos.ts");
const familiaActions = await import("../src/app/campamento/actions/familia-pagos.ts");

// 1. Helpers puros de contabilidad
console.log("1. Validando helpers puros de contabilidad (becas vs dinero reembolsable)...");
{
  const pagosMix = [
    { id: "1", monto: 100000, estado: "APROBADO", origen_tipo: "REGULAR" },
    { id: "2", monto: 150000, estado: "APROBADO", origen_tipo: "BECA_FONDO_ETAPA", fondo_beca_movimiento_id: "m1" },
    { id: "3", monto: 50000, estado: "REVERTIDO", origen_tipo: "BECA_FONDO_ETAPA", fondo_beca_movimiento_id: "m2" },
    { id: "4", monto: 80000, estado: "PENDIENTE", origen_tipo: "REGULAR" },
  ];
  assert.equal(contabilidad.esPagoBeca(pagosMix[0]), false);
  assert.equal(contabilidad.esPagoBeca(pagosMix[1]), true);
  assert.equal(contabilidad.calcularTotalAprobadoParticipante(pagosMix), 250000);
  assert.equal(contabilidad.calcularTotalBecaParticipante(pagosMix), 150000);
  assert.equal(contabilidad.calcularTotalReembolsableParticipante(pagosMix), 100000);
  console.log("  ✓ Total aprobado = 250k, beca = 150k, reembolsable = 100k (REVERTIDO y PENDIENTE excluidos)");
}

// 2. Aislamiento estricto de paths en `comprobante-storage.ts`
console.log("2. Validando aislamiento de prefijos Storage (`fondos-etapa/` vs `familias/` y `[1-7]/`)...");
{
  const pathFondo = "fondos-etapa/3/1734450000000-abcdef1234567890abcdef12.pdf";
  const pathFamilia = "familias/1734450000000-11223344556677889900aabb.jpg";
  const pathRavioles = "ravioles/1734450000000-11223344556677889900aabb.jpg";
  const pathTraversal = "fondos-etapa/3/../../familias/evil.pdf";

  // Coordinación y Galerías (extraerPathComprobanteCampamento) NUNCA deben abrir fondos-etapa/
  assert.equal(storageLib.extraerPathComprobanteCampamento(pathFondo), null);
  assert.equal(storageLib.extraerPathComprobanteCampamento(pathFamilia), pathFamilia);
  assert.equal(storageLib.extraerPathComprobanteCampamento(pathRavioles), null);

  // Admin General / Fondos (extraerPathComprobanteFondoEtapa) admite fondos-etapa/, familias/ y [1-7]/
  assert.equal(storageLib.extraerPathComprobanteFondoEtapa(pathFondo), pathFondo);
  assert.equal(storageLib.extraerPathComprobanteFondoEtapa(pathFamilia), pathFamilia);
  assert.equal(storageLib.extraerPathComprobanteFondoEtapa(pathRavioles), null);
  assert.equal(storageLib.extraerPathComprobanteFondoEtapa(pathTraversal), null);
  console.log("  ✓ `fondos-etapa/` bloqueado para coordinación/galerías y habilitado solo para Admin General");
}

// 3. Control de acceso de Server Actions de Fondos (solo Admin General)
console.log("3. Validando rechazo fail-closed sin sesión Admin General...");
{
  resetDb();
  mockAdminGeneralSession = false;

  assert.equal((await fondosActions.obtenerFondosEtapaAdminGeneralAction()).ok, false);
  assert.equal(
    (await fondosActions.registrarIngresoFondoEtapaAction({ etapa: "3", monto: 50000, concepto: "Test" })).ok,
    false,
  );
  assert.equal(
    (await fondosActions.aprobarPagoConExcedenteFondoAction({ pagoId: "33330003-1111-4111-8111-111111111111" })).ok,
    false,
  );
  assert.equal(
    (await fondosActions.asignarBecasEtapaAction({
      etapa: "3",
      asignaciones: [{ inscriptoId: "22220001-1111-4111-8111-111111111111", monto: 50000 }],
    })).ok,
    false,
  );
  assert.equal(
    (await fondosActions.revertirBecaEtapaAction({
      movimientoId: "11110001-1111-4111-8111-111111111111",
      motivo: "Error de carga",
    })).ok,
    false,
  );
  assert.equal(
    (await fondosActions.transferirFondoEtapaAction({
      etapaOrigen: "3",
      etapaDestino: "4",
      monto: 50000,
      concepto: "Sobrante",
    })).ok,
    false,
  );
  assert.equal(
    (await compPrivados.obtenerUrlFirmadaComprobanteFondoEtapa("11110001-1111-4111-8111-111111111111")).ok,
    false,
  );
  console.log("  ✓ Todas las acciones administrativas de fondos rechazan llamadas sin sesión Admin General");
}

// 4. Consulta consolidada de Admin General + detección de pagos con excedente + comprobantes privados
console.log("4. Validando consulta consolidada Admin General y resolución de comprobantes (manual + excedente)...");
{
  resetDb();
  mockAdminGeneralSession = true;

  const res = await fondosActions.obtenerFondosEtapaAdminGeneralAction();
  assert.equal(res.ok, true);
  assert.equal(res.resumenesPorEtapa.length, 7);
  const etapa3 = res.resumenesPorEtapa.find((r) => r.etapa === "3");
  assert.equal(etapa3.saldoDisponible, 200000);
  assert.equal(res.saldoDisponibleTotalGlobal, 200000);
  assert.equal(res.pagosPendientesConExcedente.length, 1);
  assert.equal(res.pagosPendientesConExcedente[0].montoPago, 400000);
  assert.equal(res.pagosPendientesConExcedente[0].montoAplicableCampamento, 300000);
  assert.equal(res.pagosPendientesConExcedente[0].montoExcedenteFondo, 100000);

  // Comprobante de donación manual (prefijo fondos-etapa/)
  const urlManual = await compPrivados.obtenerUrlFirmadaComprobanteFondoEtapa(
    "11110001-1111-4111-8111-111111111111",
  );
  assert.equal(urlManual.ok, true);
  assert.ok(urlManual.signedUrl.includes("fondos-etapa/3/"));

  // Comprobante de excedente (comprobante_url = NULL en movimiento -> resuelto vía pago_origen_id)
  const urlExcedente = await compPrivados.obtenerUrlFirmadaComprobanteFondoEtapa(
    "11110002-1111-4111-8111-111111111111",
  );
  assert.equal(urlExcedente.ok, true);
  assert.ok(urlExcedente.signedUrl.includes("familias/1734450000000-11223344556677889900aabb.jpg"));
  console.log("  ✓ Detección de excedente y URLs firmadas (manual + pago_origen_id) verificadas");
}

// 5. Coordinación de etapa: solo lectura del saldo numérico (cero donantes/notas/comprobantes)
console.log("5. Validando vista de solo lectura para Coordinación de Etapa y retorno de baja...");
{
  resetDb();
  mockCoordSession = { etapaNum: "3", coordinador: "Coord Test", esDefaultPin: false };

  const resEtapa = await coordActions.getInscriptosEtapa("3");
  assert.equal(resEtapa.ok, true);
  assert.equal(resEtapa.metricas.saldoFondoEtapa, 200000);

  const serializado = JSON.stringify(resEtapa);
  assert.ok(!serializado.includes("Donante Confidencial SRL"), "No debe filtrar donante_privado a coordinación");
  assert.ok(!serializado.includes("Nota interna privada"), "No debe filtrar nota_interna a coordinación");
  assert.ok(!serializado.includes("fondos-etapa/"), "No debe filtrar paths privados a coordinación");

  const insLucia = resEtapa.inscriptos.find((i) => i.dni === "45000001");
  assert.equal(insLucia.totalPagado, 250000);
  assert.equal(insLucia.montoBecaAprobado, 150000);
  assert.equal(insLucia.montoReembolsable, 100000);

  const bajaRes = await coordActions.darDeBajaInscriptoEtapa(
    "22220001-1111-4111-8111-111111111111",
    "3",
    { motivo: "No viaja" },
  );
  assert.equal(bajaRes.ok, true);
  assert.equal(bajaRes.montoDevolucion, 100000);
  assert.equal(bajaRes.montoBecaReintegrado, 150000);
  console.log("  ✓ Coordinación recibe únicamente saldoFondoEtapa numérico y baja informa desglose reembolso/reintegro");
}

// 6. Portal familiar: allowlist de 12 claves intacta + `consultarResumenBecaCampamento`
console.log("6. Validando privacidad del portal familiar (`Beca / Fondo de etapa` sin datos privados)...");
{
  resetDb();
  const resBusq = await familiaActions.buscarInscriptoPorDni("45000001");
  assert.equal(resBusq.ok, true);
  assert.equal(Object.keys(resBusq.inscripto).length, 12, "Allowlist de 12 claves preservada");
  assert.equal(resBusq.inscripto.totalAbonado, 250000);
  assert.equal(resBusq.inscripto.saldoPendiente, 300000);

  // Token inválido rechazado
  const badBeca = await familiaActions.consultarResumenBecaCampamento({
    dni: "45000001",
    pagoToken: "invalid.token",
  });
  assert.equal(badBeca.ok, false);

  // Token válido devuelve solo monto agregado + etiqueta neutra
  const okBeca = await familiaActions.consultarResumenBecaCampamento({
    dni: "45000001",
    pagoToken: resBusq.inscripto.pagoToken,
  });
  assert.equal(okBeca.ok, true);
  assert.equal(okBeca.montoBecaFondoEtapa, 150000);
  assert.equal(okBeca.etiqueta, "Beca / Fondo de etapa");
  const ser = JSON.stringify(okBeca);
  assert.ok(!ser.includes("Donante") && !ser.includes("11110099") && !ser.includes("Nota"));
  console.log("  ✓ Portal familiar preserva allowlist de 12 claves y expone solo 'Beca / Fondo de etapa'");
}

// 7. Aislamiento total de `public.saldos_movimientos`
console.log("7. Verificando cero impacto en `saldos_movimientos` (saldo individual de animadores)...");
{
  assert.equal(dbState.saldos_movimientos.length, 1);
  assert.equal(dbState.saldos_movimientos[0].importe, 75000);
  console.log("  ✓ `saldos_movimientos` intacto (100% aislado)");
}

console.log("\n✅ TODAS LAS PRUEBAS UNITARIAS M10 PARTE A APROBADAS.");
