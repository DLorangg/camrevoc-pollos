import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

console.log("==========================================================================");
console.log("SUITE DE PRUEBAS DE SEGURIDAD — PRIVACIDAD DE COMPROBANTES (MOCKS EN MEMORIA NODE.JS)");
console.log("NOTA: Esta suite ejecuta el código TypeScript real con mocks de Next.js y Supabase.");
console.log("NO reemplaza la verificación contra el proyecto real de Supabase Storage.");
console.log("==========================================================================\n");

const projectRoot = process.cwd();
const MOCK_SUPABASE_URL = "https://mock-campa.supabase.co";
process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL = MOCK_SUPABASE_URL;

// ─── Estado en memoria para mocks de auth y Supabase ────────────────────────
let mockCampaSession = null;
let mockAdminGeneralSession = false;

const dbState = {
  clientCalls: 0,
  signedUrlCalls: [],
  inscriptos: [],
  pagos: [],
  forceSignError: false,
};

function resetMockState() {
  mockCampaSession = null;
  mockAdminGeneralSession = false;
  dbState.clientCalls = 0;
  dbState.signedUrlCalls = [];
  dbState.forceSignError = false;
  dbState.inscriptos = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      dni: "45000001",
      nombre: "Sofía",
      apellido: "Pérez",
      etapa: "1ra Etapa",
      precio_total: 100000,
      created_at: "2026-04-01T10:00:00.000Z",
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      dni: "45000002",
      nombre: "Mateo",
      apellido: "Pérez",
      etapa: "3ra Etapa",
      precio_total: 100000,
      created_at: "2026-04-01T10:05:00.000Z",
    },
  ];
  dbState.pagos = [
    {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      inscripto_id: "11111111-1111-4111-8111-111111111111",
      monto: 50000,
      estado: "APROBADO",
      es_efectivo: false,
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/1/11111111-1111-4111-8111-111111111111/1700000000000-foto%20comprobante.jpg`,
      created_at: "2026-04-02T12:00:00.000Z",
    },
    {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      inscripto_id: "11111111-1111-4111-8111-111111111111",
      monto: 25000,
      estado: "PENDIENTE",
      es_efectivo: false,
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/1700000000000-0123456789abcdef01234567.pdf`,
      created_at: "2026-04-03T12:00:00.000Z",
    },
    {
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      inscripto_id: "22222222-2222-4222-8222-222222222222",
      monto: 25000,
      estado: "PENDIENTE",
      es_efectivo: false,
      // Mismo comprobante compartido entre los dos hermanos
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/1700000000000-0123456789abcdef01234567.pdf`,
      created_at: "2026-04-03T12:00:00.000Z",
    },
    {
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      inscripto_id: "11111111-1111-4111-8111-111111111111",
      monto: 10000,
      estado: "PENDIENTE",
      es_efectivo: false,
      comprobante_url: "https://evil.example/storage/v1/object/public/comprobantes-campa/familias/1700000000000-0123456789abcdef01234567.pdf",
      created_at: "2026-04-04T12:00:00.000Z",
    },
    {
      id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      inscripto_id: "11111111-1111-4111-8111-111111111111",
      monto: 10000,
      estado: "PENDIENTE",
      es_efectivo: false,
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/../../comprobantes/secreto.pdf`,
      created_at: "2026-04-04T12:05:00.000Z",
    },
    {
      id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      inscripto_id: "11111111-1111-4111-8111-111111111111",
      monto: 10000,
      estado: "PENDIENTE",
      es_efectivo: false,
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes/pollos-otro-bucket.jpg`,
      created_at: "2026-04-04T12:10:00.000Z",
    },
  ];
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
    order() {
      return builder;
    },
    async maybeSingle() {
      const source = table === "pagos" ? dbState.pagos : dbState.inscriptos;
      const found = source.find((row) => filters.every((fn) => fn(row))) ?? null;
      return { data: found, error: null };
    },
    then(resolve, reject) {
      const source = table === "pagos" ? dbState.pagos : dbState.inscriptos;
      const filtered = source.filter((row) => filters.every((fn) => fn(row)));
      return Promise.resolve({ data: filtered, error: null }).then(resolve, reject);
    },
  };
  return builder;
}

function createMockCampamentoClient() {
  dbState.clientCalls += 1;
  return {
    from(table) {
      return createQueryBuilder(table);
    },
    storage: {
      from(bucket) {
        return {
          async createSignedUrl(storagePath, expiresIn) {
            dbState.signedUrlCalls.push({ bucket, storagePath, expiresIn });
            if (dbState.forceSignError) {
              return { data: null, error: { message: "Object not found" } };
            }
            return {
              data: {
                signedUrl: `${MOCK_SUPABASE_URL}/storage/v1/object/sign/${bucket}/${encodeURI(storagePath)}?token=signed-demo-token`,
              },
              error: null,
            };
          },
        };
      },
    },
  };
}

globalThis.__MOCK_GET_CAMPA_SESSION__ = async () => mockCampaSession;
globalThis.__MOCK_VERIFICAR_ADMIN_GENERAL__ = async () => mockAdminGeneralSession;
globalThis.__MOCK_CREATE_CAMPAMENTO_CLIENT__ = () => createMockCampamentoClient();

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/lib/supabase/campamento") {
      return { url: "mock:supabase-campamento", shortCircuit: true };
    }
    if (specifier === "./coordinacion-auth") {
      return { url: "mock:coordinacion-auth", shortCircuit: true };
    }
    if (specifier === "./admin-general-auth") {
      return { url: "mock:admin-general-auth", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const targetPath = path.join(projectRoot, "src", `${specifier.slice(2)}.ts`);
      return { url: pathToFileURL(targetPath).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:supabase-campamento") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export const createCampamentoClient = () => globalThis.__MOCK_CREATE_CAMPAMENTO_CLIENT__();",
      };
    }
    if (url === "mock:coordinacion-auth") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export const getCampaSession = () => globalThis.__MOCK_GET_CAMPA_SESSION__();",
      };
    }
    if (url === "mock:admin-general-auth") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export const verificarAdminGeneralSession = () => globalThis.__MOCK_VERIFICAR_ADMIN_GENERAL__();",
      };
    }
    return nextLoad(url, context);
  },
});

const storageHelper = await import("../src/lib/campamento/comprobante-storage.ts");
const comprobantesPrivados = await import("../src/app/campamento/actions/comprobantes-privados.ts");
const adminGeneralActions = await import("../src/app/campamento/actions/admin-general-actions.ts");

const {
  COMPROBANTES_CAMPA_BUCKET,
  COMPROBANTE_SIGNED_URL_TTL_SECONDS,
  extraerPathComprobanteCampamento,
} = storageHelper;
const {
  obtenerUrlFirmadaComprobanteCoordinador,
  obtenerUrlFirmadaComprobanteAdminGeneral,
} = comprobantesPrivados;
const { obtenerDatosAdminGeneral } = adminGeneralActions;

let passed = 0;

async function runTest(name, fn) {
  resetMockState();
  await fn();
  passed += 1;
  console.log(`✅ [PASS] ${name}`);
}

// 1. Coordinador autorizado puede ver comprobante de su etapa (histórico URL pública)
await runTest("1. Coordinador autorizado de Etapa 1 obtiene URL firmada (120s) para comprobante histórico", async () => {
  mockCampaSession = { etapa: "1ra Etapa", etapaNum: "1", coordinador: "Coord 1", esDefaultPin: false };

  const res = await obtenerUrlFirmadaComprobanteCoordinador("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  assert.equal(res.ok, true);
  assert.equal(res.expiresInSeconds, 120);
  assert.equal(COMPROBANTE_SIGNED_URL_TTL_SECONDS, 120);
  assert.equal(dbState.signedUrlCalls.length, 1);
  assert.equal(dbState.signedUrlCalls[0].bucket, COMPROBANTES_CAMPA_BUCKET);
  assert.equal(
    dbState.signedUrlCalls[0].storagePath,
    "1/11111111-1111-4111-8111-111111111111/1700000000000-foto comprobante.jpg",
  );
  assert.equal(dbState.signedUrlCalls[0].expiresIn, 120);
  assert.ok(res.signedUrl.includes("/storage/v1/object/sign/comprobantes-campa/"));
});

// 2. Coordinador de otra etapa NO puede verlo
await runTest("2. Coordinador de Etapa 2 es rechazado al intentar ver comprobante de Etapa 1 (anti-IDOR)", async () => {
  mockCampaSession = { etapa: "2da Etapa", etapaNum: "2", coordinador: "Coord 2", esDefaultPin: false };

  const res = await obtenerUrlFirmadaComprobanteCoordinador("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  assert.equal(res.ok, false);
  assert.equal(dbState.signedUrlCalls.length, 0);
});

// 3. Usuario no autenticado NO puede verlo (ni como coordinador ni como admin-general)
await runTest("3. Usuario no autenticado es rechazado antes de consultar DB o Storage", async () => {
  const resCoord = await obtenerUrlFirmadaComprobanteCoordinador("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  assert.equal(resCoord.ok, false);

  const resAdmin = await obtenerUrlFirmadaComprobanteAdminGeneral("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  assert.equal(resAdmin.ok, false);

  assert.equal(dbState.clientCalls, 0);
  assert.equal(dbState.signedUrlCalls.length, 0);
});

// 4. Tesorería autorizada puede ver comprobantes de cualquier etapa
await runTest("4. Tesorería (Admin General) autorizada obtiene URL firmada (120s) para cualquier etapa", async () => {
  mockAdminGeneralSession = true;

  const resEtapa1 = await obtenerUrlFirmadaComprobanteAdminGeneral("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  const resEtapa3 = await obtenerUrlFirmadaComprobanteAdminGeneral("cccccccc-cccc-4ccc-8ccc-cccccccccccc");

  assert.equal(resEtapa1.ok, true);
  assert.equal(resEtapa3.ok, true);
  assert.equal(resEtapa1.expiresInSeconds, 120);
  assert.equal(resEtapa3.expiresInSeconds, 120);
  assert.equal(dbState.signedUrlCalls.length, 2);
  assert.equal(dbState.signedUrlCalls[0].expiresIn, 120);
  assert.equal(dbState.signedUrlCalls[1].expiresIn, 120);
});

// 5. Tesorería no autorizada es rechazada
await runTest("5. Tesorería sin sesión válida es rechazada sin invocar Supabase", async () => {
  mockAdminGeneralSession = false;
  // Incluso si hay sesión de coordinador, no autoriza el endpoint de Admin General
  mockCampaSession = { etapa: "1ra Etapa", etapaNum: "1", coordinador: "Coord 1", esDefaultPin: false };

  const res = await obtenerUrlFirmadaComprobanteAdminGeneral("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
  assert.equal(res.ok, false);
  assert.equal(dbState.clientCalls, 0);
  assert.equal(dbState.signedUrlCalls.length, 0);
});

// 6. Paths manipulados, dominios externos, traversal y buckets ajenos son rechazados
await runTest("6. Paths manipulados, orígenes externos, traversal y buckets distintos son rechazados", async () => {
  // Pruebas unitarias directas del extractor
  const invalidInputs = [
    "",
    "   ",
    null,
    undefined,
    "../secret.pdf",
    "familias/../1/secret.pdf",
    "familias/%2e%2e/secret.pdf",
    "/familias/1700000000000-0123456789abcdef01234567.pdf",
    "familias/1700000000000-0123456789abcdef01234567.pdf?download=1",
    "familias/1700000000000-0123456789abcdef01234567.pdf#frag",
    "familias/file\x00.pdf",
    "otro-prefijo/1700000000000-a.pdf",
    "8/uuid/archivo.jpg",
    "https://evil.example/storage/v1/object/public/comprobantes-campa/familias/1700000000000-0123456789abcdef01234567.pdf",
    `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes/1700000000000-pollos.jpg`,
    `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/../../comprobantes/secreto.pdf`,
    `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/a.pdf?token=fake`,
    `${MOCK_SUPABASE_URL}/storage/v1/object/sign/comprobantes-campa/familias/a.pdf`,
  ];

  for (const input of invalidInputs) {
    assert.equal(
      extraerPathComprobanteCampamento(input, MOCK_SUPABASE_URL),
      null,
      `Debió rechazar input malicioso: ${String(input)}`,
    );
  }

  // Pruebas end-to-end contra Server Actions con registros manipulados en DB
  mockAdminGeneralSession = true;
  const resExternal = await obtenerUrlFirmadaComprobanteAdminGeneral("dddddddd-dddd-4ddd-8ddd-dddddddddddd");
  const resTraversal = await obtenerUrlFirmadaComprobanteAdminGeneral("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
  const resWrongBucket = await obtenerUrlFirmadaComprobanteAdminGeneral("ffffffff-ffff-4fff-8fff-ffffffffffff");
  const resInvalidId = await obtenerUrlFirmadaComprobanteAdminGeneral("../../../etc/passwd");

  assert.equal(resExternal.ok, false);
  assert.equal(resTraversal.ok, false);
  assert.equal(resWrongBucket.ok, false);
  assert.equal(resInvalidId.ok, false);
  assert.equal(dbState.signedUrlCalls.length, 0);
});

// 7. Comprobante nuevo de Fase 2 (URL pública almacenada y path relativo) funciona con URL firmada
await runTest("7. Comprobante de Fase 2 (familias/<ts>-<hmac>.pdf) genera URL firmada válida", async () => {
  mockCampaSession = { etapa: "1ra Etapa", etapaNum: "1", coordinador: "Coord 1", esDefaultPin: false };

  const res = await obtenerUrlFirmadaComprobanteCoordinador("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  assert.equal(res.ok, true);
  assert.equal(res.expiresInSeconds, 120);
  assert.equal(
    dbState.signedUrlCalls[0].storagePath,
    "familias/1700000000000-0123456789abcdef01234567.pdf",
  );

  // También acepta path relativo puro si en el futuro se almacena sin prefijo HTTP
  assert.equal(
    extraerPathComprobanteCampamento(
      "familias/1700000000000-0123456789abcdef01234567.pdf",
      MOCK_SUPABASE_URL,
    ),
    "familias/1700000000000-0123456789abcdef01234567.pdf",
  );
});

// 8. Comprobantes compartidos siguen agrupándose en Admin General sin mutar comprobante_url
await runTest("8. Comprobantes compartidos siguen agrupándose en Admin General sin sobrescribir comprobante_url", async () => {
  mockAdminGeneralSession = true;
  const originalUrl = dbState.pagos[1].comprobante_url;

  const dashboard = await obtenerDatosAdminGeneral();
  assert.equal(dashboard.ok, true);
  assert.equal(dashboard.inscriptos.length, 2);

  const sofia = dashboard.inscriptos.find((i) => i.id === "11111111-1111-4111-8111-111111111111");
  const mateo = dashboard.inscriptos.find((i) => i.id === "22222222-2222-4222-8222-222222222222");
  assert.ok(sofia && mateo);

  assert.ok(sofia.comprobantesCompartidosDetalle[originalUrl]);
  assert.equal(sofia.comprobantesCompartidosDetalle[originalUrl].length, 1);
  assert.equal(sofia.comprobantesCompartidosDetalle[originalUrl][0].inscriptoId, mateo.id);

  assert.ok(mateo.comprobantesCompartidosDetalle[originalUrl]);
  assert.equal(mateo.comprobantesCompartidosDetalle[originalUrl].length, 1);
  assert.equal(mateo.comprobantesCompartidosDetalle[originalUrl][0].inscriptoId, sofia.id);

  // Solicitar la URL firmada NO modifica el valor almacenado en pagos.comprobante_url
  const signedRes = await obtenerUrlFirmadaComprobanteAdminGeneral("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  assert.equal(signedRes.ok, true);
  assert.equal(dbState.pagos[1].comprobante_url, originalUrl);
});

console.log(`\n==========================================================================`);
console.log(`RESULTADO: ${passed} / ${passed} pruebas aprobadas (mocks en memoria Node.js).`);
console.log(`==========================================================================`);
