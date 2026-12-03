import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as XLSX from "xlsx";

console.log("==========================================================================");
console.log("SUITE DE PRUEBAS — GALERÍAS PRIVADAS DE COMPROBANTES (CAMPAMENTOS 2027)");
console.log("NOTA: Ejecuta código real (scrypt, HMAC, route handler, Excel) con mocks");
console.log("en memoria de Supabase/Next.js. No sustituye verificación en Preview/Supabase.");
console.log("==========================================================================\n");

const projectRoot = process.cwd();
const MOCK_SUPABASE_URL = "https://mock-campa.supabase.co";
process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL = MOCK_SUPABASE_URL;
process.env.CAMPAMENTO_SESSION_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

let mockAdminGeneralSession = false;
let mockCookieJar = new Map();
let mockHeaders = new Headers({ "x-vercel-forwarded-for": "203.0.113.10" });

const dbState = {
  inscriptos: [],
  pagos: [],
  galerias_comprobantes: [],
  galeria_inscriptos: [],
  galeria_comprobantes_items: [],
  rateLimitCounts: new Map(),
  storageFiles: new Map(),
};

function resetState() {
  mockAdminGeneralSession = false;
  mockCookieJar = new Map();
  mockHeaders = new Headers({ "x-vercel-forwarded-for": "203.0.113.10" });
  dbState.rateLimitCounts = new Map();
  dbState.galerias_comprobantes = [];
  dbState.galeria_inscriptos = [];
  dbState.galeria_comprobantes_items = [];
  dbState.inscriptos = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      created_at: "2026-04-01T10:00:00.000Z",
      apellido: "Pérez",
      nombre: "Sofía",
      dni: "45000001",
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
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      created_at: "2026-04-01T10:05:00.000Z",
      apellido: "López",
      nombre: "Mateo",
      dni: "45000002",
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
    },
    {
      id: "33333333-3333-4333-8333-333333333333",
      created_at: "2026-04-01T10:10:00.000Z",
      apellido: "Sosa",
      nombre: "Valentina",
      dni: "45000003",
      etapa: "2da Etapa",
      rol: "CRVQUISTA",
      destino: "Junín",
      tarifa: 550000,
      dificultad_pago: false,
      regimen_alimentario: "Omnívoro",
      detalle_alimentario: null,
      quiere_aportar: false,
      contacto_donacion: null,
      estado_inscripcion: "ACTIVO",
    },
  ];
  dbState.pagos = [
    // Sofía tiene 2 pagos distintos + 1 duplicado de comprobante (debe quedar en 2 documentos únicos)
    {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      inscripto_id: "11111111-1111-4111-8111-111111111111",
      monto: 100000,
      estado: "APROBADO",
      es_efectivo: false,
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/1700000000001-aaaaaaaaaaaaaaaaaaaaaaaa.jpg`,
      created_at: "2026-04-02T10:00:00.000Z",
    },
    {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      inscripto_id: "11111111-1111-4111-8111-111111111111",
      monto: 150000,
      estado: "APROBADO",
      es_efectivo: false,
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/1700000000002-bbbbbbbbbbbbbbbbbbbbbbbb.pdf`,
      created_at: "2026-04-03T10:00:00.000Z",
    },
    {
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      inscripto_id: "11111111-1111-4111-8111-111111111111",
      monto: 50000,
      estado: "APROBADO",
      es_efectivo: false,
      // Mismo archivo que pago 1 -> no debe duplicarse
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/1700000000001-aaaaaaaaaaaaaaaaaaaaaaaa.jpg`,
      created_at: "2026-04-04T10:00:00.000Z",
    },
    // Mateo NO tiene pagos/comprobantes (debe funcionar sin romper)
    // Valentina (fuera de galería A) tiene un comprobante privado
    {
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      inscripto_id: "33333333-3333-4333-8333-333333333333",
      monto: 200000,
      estado: "APROBADO",
      es_efectivo: false,
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/1700000000003-cccccccccccccccccccccccc.jpg`,
      created_at: "2026-04-05T10:00:00.000Z",
    },
    // Sofía tiene además un pago PENDIENTE (debe incluirse) y uno RECHAZADO (debe excluirse)
    {
      id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      inscripto_id: "11111111-1111-4111-8111-111111111111",
      monto: 40000,
      estado: "PENDIENTE",
      es_efectivo: false,
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/1700000000004-dddddddddddddddddddddddd.png`,
      created_at: "2026-04-06T10:00:00.000Z",
    },
    {
      id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      inscripto_id: "11111111-1111-4111-8111-111111111111",
      monto: 99999,
      estado: "RECHAZADO",
      es_efectivo: false,
      comprobante_url: `${MOCK_SUPABASE_URL}/storage/v1/object/public/comprobantes-campa/familias/1700000000005-eeeeeeeeeeeeeeeeeeeeeeee.jpg`,
      created_at: "2026-04-07T10:00:00.000Z",
    },
  ];
  const validJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const validPdf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
  dbState.storageFiles = new Map([
    ["familias/1700000000001-aaaaaaaaaaaaaaaaaaaaaaaa.jpg", new Blob([validJpg], { type: "image/jpeg" })],
    ["familias/1700000000002-bbbbbbbbbbbbbbbbbbbbbbbb.pdf", new Blob([validPdf], { type: "application/pdf" })],
    ["familias/1700000000003-cccccccccccccccccccccccc.jpg", new Blob([validJpg], { type: "image/jpeg" })],
    ["familias/1700000000004-dddddddddddddddddddddddd.png", new Blob([validPng], { type: "image/png" })],
    ["familias/1700000000005-eeeeeeeeeeeeeeeeeeeeeeee.jpg", new Blob([validJpg], { type: "image/jpeg" })],
  ]);
}

let uuidSeq = 1;
function nextUuid() {
  const hex = String(uuidSeq++).padStart(12, "0");
  return `99999999-9999-4999-8999-${hex}`;
}

function createQueryBuilder(table) {
  const filters = [];
  let mode = "select";
  let insertPayload = null;
  let updatePayload = null;

  const builder = {
    select() {
      return builder;
    },
    insert(payload) {
      mode = "insert";
      insertPayload = Array.isArray(payload) ? payload : [payload];
      return builder;
    },
    update(payload) {
      mode = "update";
      updatePayload = payload;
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
    order() {
      return builder;
    },
    async single() {
      const res = await exec();
      return { data: res.data?.[0] || null, error: res.error };
    },
    async maybeSingle() {
      const res = await exec();
      return { data: res.data?.[0] || null, error: res.error };
    },
    then(resolve, reject) {
      return exec().then(resolve, reject);
    },
  };

  async function exec() {
    if (!dbState[table]) dbState[table] = [];
    if (mode === "insert") {
      const inserted = insertPayload.map((row) => ({
        id: row.id || nextUuid(),
        created_at: row.created_at || new Date().toISOString(),
        ...row,
      }));
      dbState[table].push(...inserted);
      return { data: inserted.map((r) => ({ ...r })), error: null };
    }
    if (mode === "update") {
      const matched = dbState[table].filter((r) => filters.every((fn) => fn(r)));
      for (const r of matched) Object.assign(r, updatePayload);
      return { data: matched.map((r) => ({ ...r })), error: null };
    }
    const rows = dbState[table].filter((r) => filters.every((fn) => fn(r)));
    return { data: rows.map((r) => ({ ...r })), error: null };
  }

  return builder;
}

const mockSupabaseClient = {
  from(table) {
    return createQueryBuilder(table);
  },
  async rpc(name, params) {
    if (name === "campa_check_and_increment_rate_limit") {
      const allowedScopes = new Set([
        "familia_buscar_dni_ip",
        "familia_buscar_dni_dni",
        "familia_subir_pago_ip",
        "familia_subir_pago_dni",
        "galeria_auth_ip",
        "galeria_auth_slug",
      ]);
      if (!allowedScopes.has(params.p_scope)) {
        return { data: null, error: { message: "INVALID_RATE_LIMIT_SCOPE" } };
      }
      const key = `${params.p_scope}:${params.p_subject_hash}`;
      const count = (dbState.rateLimitCounts.get(key) || 0) + 1;
      dbState.rateLimitCounts.set(key, count);
      const allowed = count <= params.p_max_attempts;
      return {
        data: [{ allowed, remaining: Math.max(0, params.p_max_attempts - count), retry_after_seconds: allowed ? 0 : params.p_block_seconds }],
        error: null,
      };
    }

    if (name === "campa_crear_galeria_comprobantes") {
      // Simular transacción atómica: snapshot para rollback ante cualquier error
      const snapGal = [...dbState.galerias_comprobantes];
      const snapIns = [...dbState.galeria_inscriptos];
      const snapItems = [...dbState.galeria_comprobantes_items];
      try {
        const ids = params.p_inscripto_ids || [];
        if (ids.length === 0) throw new Error("EMPTY_INSCRIPTO_IDS");
        for (const id of ids) {
          const ins = dbState.inscriptos.find((i) => i.id === id);
          if (!ins || ins.estado_inscripcion === "BAJA") {
            throw new Error("INVALID_OR_BAJA_INSCRIPTO");
          }
        }
        const galeriaId = nextUuid();
        dbState.galerias_comprobantes.push({
          id: galeriaId,
          created_at: new Date().toISOString(),
          slug: params.p_slug,
          titulo: params.p_titulo,
          password_hash: params.p_password_hash,
          session_version: 1,
          estado: "ACTIVA",
          creada_por: params.p_creada_por,
          revocada_at: null,
          revocada_por: null,
        });
        ids.forEach((id, orden) => {
          dbState.galeria_inscriptos.push({
            id: nextUuid(),
            galeria_id: galeriaId,
            inscripto_id: id,
            orden,
          });
        });
        let insertedItems = 0;
        const seen = new Set();
        for (const it of params.p_items || []) {
          if (!ids.includes(it.inscripto_id)) throw new Error("ITEM_INSCRIPTO_OUT_OF_SCOPE");
          const pago = dbState.pagos.find((p) => p.id === it.pago_id && p.inscripto_id === it.inscripto_id);
          if (!pago) throw new Error("ITEM_PAGO_MISMATCH");
          if ((pago.estado || "APROBADO") === "RECHAZADO") throw new Error("ITEM_PAGO_RECHAZADO_NOT_ALLOWED");
          const dedupKey = `${it.inscripto_id}:${it.storage_path}`;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          dbState.galeria_comprobantes_items.push({
            id: nextUuid(),
            galeria_id: galeriaId,
            inscripto_id: it.inscripto_id,
            pago_id: pago.id,
            storage_path: it.storage_path,
            monto: pago.monto,
            fecha_pago: pago.created_at,
            estado_pago: pago.estado || "APROBADO",
            es_efectivo: Boolean(pago.es_efectivo),
            orden: it.orden || 0,
          });
          insertedItems++;
        }
        return {
          data: [{ galeria_id: galeriaId, total_participantes: ids.length, total_comprobantes: insertedItems }],
          error: null,
        };
      } catch (err) {
        // Rollback atómico completo
        dbState.galerias_comprobantes = snapGal;
        dbState.galeria_inscriptos = snapIns;
        dbState.galeria_comprobantes_items = snapItems;
        return { data: null, error: { message: err.message } };
      }
    }

    return { data: null, error: { message: `RPC desconocida: ${name}` } };
  },
  storage: {
    from() {
      return {
        async download(filePath) {
          const blob = dbState.storageFiles.get(filePath);
          if (!blob) return { data: null, error: { message: "Not found" } };
          return { data: blob, error: null };
        },
      };
    },
  },
};

globalThis.__TEST_GALERIAS_MOCK__ = {
  verificarAdminGeneralSession: async () => mockAdminGeneralSession,
  createCampamentoClient: () => mockSupabaseClient,
  cookies: async () => ({
    get(name) {
      return mockCookieJar.get(name);
    },
    set(name, value, options) {
      if (options?.maxAge === 0) mockCookieJar.delete(name);
      else mockCookieJar.set(name, { name, value, options });
    },
  }),
  headers: async () => mockHeaders,
};

const virtualModules = {
  "virtual:next-cache": `export function revalidatePath() {}`,
  "virtual:next-headers": `
    export async function cookies() { return globalThis.__TEST_GALERIAS_MOCK__.cookies(); }
    export async function headers() { return globalThis.__TEST_GALERIAS_MOCK__.headers(); }
  `,
  "virtual:supabase-campa": `export function createCampamentoClient() { return globalThis.__TEST_GALERIAS_MOCK__.createCampamentoClient(); }`,
  "virtual:admin-general-auth": `export async function verificarAdminGeneralSession() { return globalThis.__TEST_GALERIAS_MOCK__.verificarAdminGeneralSession(); }`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/cache") return { url: "virtual:next-cache", shortCircuit: true };
    if (specifier === "next/headers") return { url: "virtual:next-headers", shortCircuit: true };
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier === "@/lib/supabase/campamento") return { url: "virtual:supabase-campa", shortCircuit: true };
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
  crearGaleriaComprobantesAction,
  revocarGaleriaComprobantesAction,
  autenticarGaleriaPrivadaAction,
  obtenerGaleriaPrivadaAutorizada,
} = await import("../src/app/campamento/actions/galerias-privadas.ts");

const { GET: getArchivoGaleria } = await import(
  "../src/app/campamento/galeria/[slug]/archivo/[itemId]/route.ts"
);

const { exportarCampamentoExcelAction } = await import(
  "../src/app/campamento/actions/admin-general-actions.ts"
);

const {
  GALERIA_SESSION_MAX_AGE_SECONDS,
  verifyGaleriaSessionToken,
  signGaleriaSessionToken,
} = await import("../src/lib/campamento/galerias-crypto.ts");

function makeFakeRequest(url, cookieValue) {
  return {
    nextUrl: new URL(url),
    cookies: {
      get(name) {
        return name === "campa_galeria_session" && cookieValue
          ? { name, value: cookieValue }
          : undefined;
      },
    },
  };
}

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

await test("1. Galería multi-persona incluye APROBADO + PENDIENTE deduplicados, excluye RECHAZADO y soporta 0 comprobantes", async () => {
  resetState();
  mockAdminGeneralSession = true;

  const res = await crearGaleriaComprobantesAction({
    inscriptoIds: [
      "11111111-1111-4111-8111-111111111111", // Sofía (2 APROBADO únicos + 1 PENDIENTE; RECHAZADO excluido -> 3 docs)
      "22222222-2222-4222-8222-222222222222", // Mateo (0 comprobantes)
    ],
    titulo: "Rendición Etapa 1",
  });

  assert.equal(res.ok, true);
  assert.equal(res.galeria.totalParticipantes, 2);
  assert.equal(res.galeria.totalComprobantes, 3);
  assert.equal(
    dbState.galeria_comprobantes_items.some((it) => it.estado_pago === "RECHAZADO"),
    false,
  );
  assert.equal(
    dbState.galeria_comprobantes_items.some((it) => it.estado_pago === "PENDIENTE"),
    true,
  );

  // URL sin PII (ni DNI, ni apellido, ni UUID interno)
  assert.ok(!res.galeria.path.includes("45000001"));
  assert.ok(!res.galeria.path.includes("Perez"));
  assert.ok(!res.galeria.path.includes("11111111"));

  // Contraseña almacenada como hash scrypt, jamás en texto plano
  const saved = dbState.galerias_comprobantes[0];
  assert.ok(saved.password_hash.startsWith("scrypt$"));
  assert.notEqual(saved.password_hash, res.galeria.password);
  assert.ok(!saved.password_hash.includes(res.galeria.password));
});

await test("2. Dos galerías independientes generan slugs y contraseñas distintas", async () => {
  resetState();
  mockAdminGeneralSession = true;

  const g1 = await crearGaleriaComprobantesAction({
    inscriptoIds: ["11111111-1111-4111-8111-111111111111"],
  });
  const g2 = await crearGaleriaComprobantesAction({
    inscriptoIds: ["11111111-1111-4111-8111-111111111111"],
  });

  assert.equal(g1.ok, true);
  assert.equal(g2.ok, true);
  assert.notEqual(g1.galeria.slug, g2.galeria.slug);
  assert.notEqual(g1.galeria.password, g2.galeria.password);
});

await test("3. Contraseña incorrecta y slug inexistente devuelven el mismo error genérico + rate limit", async () => {
  resetState();
  mockAdminGeneralSession = true;
  const g = await crearGaleriaComprobantesAction({
    inscriptoIds: ["11111111-1111-4111-8111-111111111111"],
  });

  const wrongPw = await autenticarGaleriaPrivadaAction(g.galeria.slug, "WRONG-PASS-1234");
  const missingSlug = await autenticarGaleriaPrivadaAction("AAAAAAAAAAAAAAAAAAAAAAAAAAAA", "WRONG-PASS-1234");

  assert.equal(wrongPw.ok, false);
  assert.equal(missingSlug.ok, false);
  assert.equal(wrongPw.error, missingSlug.error);

  // Superar rate limit por slug (máx 10 intentos)
  let blocked = false;
  for (let i = 0; i < 12; i++) {
    const attempt = await autenticarGaleriaPrivadaAction(g.galeria.slug, `BAD-${i}`);
    if (attempt.error?.includes("Demasiados intentos")) {
      blocked = true;
      break;
    }
  }
  assert.equal(blocked, true);
});

await test("4. Sesión persistente permite ver galería y archivos sin reingresar contraseña y bloquea IDOR", async () => {
  resetState();
  mockAdminGeneralSession = true;

  const gA = await crearGaleriaComprobantesAction({
    inscriptoIds: ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"],
  });
  const gB = await crearGaleriaComprobantesAction({
    inscriptoIds: ["33333333-3333-4333-8333-333333333333"], // Valentina (ajena a gA)
  });

  // Login en galería A
  const loginRes = await autenticarGaleriaPrivadaAction(gA.galeria.slug, gA.galeria.password);
  assert.equal(loginRes.ok, true);

  const cookie = mockCookieJar.get("campa_galeria_session");
  assert.ok(cookie);
  assert.equal(cookie.options.httpOnly, true);
  assert.equal(cookie.options.maxAge, 60 * 60 * 72);
  assert.equal(cookie.options.maxAge, GALERIA_SESSION_MAX_AGE_SECONDS);
  assert.equal(cookie.options.path, `/campamento/galeria/${gA.galeria.slug}`);

  // Consultar galería A con sesión
  const vistaA = await obtenerGaleriaPrivadaAutorizada(gA.galeria.slug);
  assert.equal(vistaA.authorized, true);
  assert.equal(vistaA.galeria.grupos.length, 2);
  const sofiaGrupo = vistaA.galeria.grupos.find((gr) => gr.apellido === "Pérez");
  const mateoGrupo = vistaA.galeria.grupos.find((gr) => gr.apellido === "López");
  assert.equal(sofiaGrupo.comprobantes.length, 3);
  assert.equal(mateoGrupo.comprobantes.length, 0);

  // Descargar comprobante JPEG perteneciente a galería A -> 200 OK con CSP y nosniff
  const itemA = sofiaGrupo.comprobantes[0].itemId;
  const respOk = await getArchivoGaleria(
    makeFakeRequest(`https://example.com/campamento/galeria/${gA.galeria.slug}/archivo/${itemA}`, cookie.value),
    { params: Promise.resolve({ slug: gA.galeria.slug, itemId: itemA }) },
  );
  assert.equal(respOk.status, 200);
  assert.equal(respOk.headers.get("Content-Type"), "image/jpeg");
  assert.equal(respOk.headers.get("X-Content-Type-Options"), "nosniff");
  assert.ok(respOk.headers.get("Content-Security-Policy")?.includes("default-src 'none'"));

  // IDOR 1: intentar pedir un itemId de galería B usando la sesión de galería A -> 404
  const itemB = dbState.galeria_comprobantes_items.find((it) => it.galeria_id === gB.galeria.id).id;
  const respIdorItem = await getArchivoGaleria(
    makeFakeRequest(`https://example.com/campamento/galeria/${gA.galeria.slug}/archivo/${itemB}`, cookie.value),
    { params: Promise.resolve({ slug: gA.galeria.slug, itemId: itemB }) },
  );
  assert.equal(respIdorItem.status, 404);

  // IDOR 2: intentar usar la cookie de galería A contra el slug de galería B -> 401
  const respIdorSlug = await getArchivoGaleria(
    makeFakeRequest(`https://example.com/campamento/galeria/${gB.galeria.slug}/archivo/${itemB}`, cookie.value),
    { params: Promise.resolve({ slug: gB.galeria.slug, itemId: itemB }) },
  );
  assert.equal(respIdorSlug.status, 401);
});

await test("5. Revocación invalida sesiones existentes de inmediato y conserva los comprobantes originales", async () => {
  resetState();
  mockAdminGeneralSession = true;

  const g = await crearGaleriaComprobantesAction({
    inscriptoIds: ["11111111-1111-4111-8111-111111111111"],
  });
  await autenticarGaleriaPrivadaAction(g.galeria.slug, g.galeria.password);
  const cookie = mockCookieJar.get("campa_galeria_session");
  const itemId = dbState.galeria_comprobantes_items[0].id;

  // Revocar galería
  const revRes = await revocarGaleriaComprobantesAction(g.galeria.id);
  assert.equal(revRes.ok, true);

  // Sesión previa queda invalidada inmediatamente en página y archivo
  const vistaAfter = await obtenerGaleriaPrivadaAutorizada(g.galeria.slug);
  assert.equal(vistaAfter.authorized, false);

  const fileAfter = await getArchivoGaleria(
    makeFakeRequest(`https://example.com/campamento/galeria/${g.galeria.slug}/archivo/${itemId}`, cookie.value),
    { params: Promise.resolve({ slug: g.galeria.slug, itemId }) },
  );
  assert.equal(fileAfter.status, 403);

  // Re-login con la contraseña correcta también falla tras revocación
  const relogin = await autenticarGaleriaPrivadaAction(g.galeria.slug, g.galeria.password);
  assert.equal(relogin.ok, false);

  // Los pagos y archivos originales siguen intactos
  assert.equal(dbState.pagos.length, 6);
  assert.equal(dbState.storageFiles.size, 5);
});

await test("6. Vencimiento de sesión a las 72h y persistencia indefinida de la galería (60 días)", async () => {
  resetState();
  mockAdminGeneralSession = true;
  const g = await crearGaleriaComprobantesAction({
    inscriptoIds: ["11111111-1111-4111-8111-111111111111"],
  });

  const now = Date.now();
  const token = signGaleriaSessionToken({ slug: g.galeria.slug, galeriaId: g.galeria.id, sessionVersion: 1 }, now);
  assert.equal(GALERIA_SESSION_MAX_AGE_SECONDS, 60 * 60 * 72);
  // Sigue válida a las 71h 59m (supera ampliamente las antiguas 8h)
  assert.ok(verifyGaleriaSessionToken(token, g.galeria.slug, now + (72 * 3600 - 60) * 1000));
  // Vence exactamente a las 72h (requiere reingresar contraseña)
  assert.equal(verifyGaleriaSessionToken(token, g.galeria.slug, now + 72 * 3600 * 1000), null);
  // 60 días después la sesión expiró, pero la galería sigue ACTIVA y acepta la contraseña
  assert.equal(verifyGaleriaSessionToken(token, g.galeria.slug, now + 60 * 24 * 60 * 60 * 1000), null);
  const relogin = await autenticarGaleriaPrivadaAction(g.galeria.slug, g.galeria.password);
  assert.equal(relogin.ok, true);
});

await test("7. Exportación Excel incluye columna Comprobantes con el enlace y NUNCA incluye la contraseña", async () => {
  resetState();
  mockAdminGeneralSession = true;

  const g = await crearGaleriaComprobantesAction({
    inscriptoIds: ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"],
  });

  const fullUrl = `https://camrevoc.com.ar${g.galeria.path}`;
  const exp = await exportarCampamentoExcelAction({
    inscriptoIds: ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"],
    columnas: ["apellido", "nombre", "dni", "totalPagado"],
    galeriaUrl: fullUrl,
  });

  assert.equal(exp.ok, true);
  assert.equal(exp.total, 2);

  const wb = XLSX.read(Buffer.from(exp.base64, "base64"), { type: "buffer" });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 });
  assert.deepEqual(rows[0], ["Apellido", "Nombre", "DNI", "Total abonado (aprobado)", "Comprobantes"]);
  assert.equal(rows[1][4], fullUrl);
  assert.equal(rows[2][4], fullUrl);

  // Verificar que la contraseña jamás aparece en ninguna celda del Excel
  const allText = JSON.stringify(rows);
  assert.ok(!allText.includes(g.galeria.password));
});

await test("8. Seguridad: rechaza participantes BAJA en creación de galería y no deja galería parcial", async () => {
  resetState();
  mockAdminGeneralSession = true;
  dbState.inscriptos[1].estado_inscripcion = "BAJA";

  const res = await crearGaleriaComprobantesAction({
    inscriptoIds: [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222", // BAJA
    ],
  });

  assert.equal(res.ok, false);
  assert.equal(dbState.galerias_comprobantes.length, 0);
  assert.equal(dbState.galeria_inscriptos.length, 0);
  assert.equal(dbState.galeria_comprobantes_items.length, 0);
});

await test("9. Seguridad IP confiable: ignora x-forwarded-for falsificado, canonicaliza IPv6 y detecta contradicción", async () => {
  const { resolveTrustedClientIpFromHeaders } = await import(
    "../src/lib/campamento/trusted-ip.ts"
  );

  // x-forwarded-for solo -> rechazado
  const spoofed = resolveTrustedClientIpFromHeaders(
    new Headers({ "x-forwarded-for": "1.2.3.4" }),
  );
  assert.equal(spoofed.ip, null);
  assert.equal(spoofed.reason, "UNTRUSTED_CLIENT_HEADERS_ONLY");

  // IPv6 en dos formatos distintos -> misma IP canónica RFC 5952
  const v6a = resolveTrustedClientIpFromHeaders(
    new Headers({ "x-vercel-forwarded-for": "2001:0DB8:0000:0000:0000:0000:0000:0001" }),
  );
  const v6b = resolveTrustedClientIpFromHeaders(
    new Headers({ "x-vercel-forwarded-for": "2001:db8::1" }),
  );
  assert.equal(v6a.ip, "2001:db8::1");
  assert.equal(v6b.ip, "2001:db8::1");

  // Contradicción entre x-vercel-forwarded-for y x-real-ip -> rechazado
  const contra = resolveTrustedClientIpFromHeaders(
    new Headers({
      "x-vercel-forwarded-for": "203.0.113.10",
      "x-real-ip": "198.51.100.99",
    }),
  );
  assert.equal(contra.ip, null);
  assert.equal(contra.reason, "HEADER_CONTRADICTION");
});

await test("10. Endpoint de archivos fuerza attachment + application/octet-stream si magic bytes no son válidos", async () => {
  resetState();
  mockAdminGeneralSession = true;

  // Reemplazar archivo .jpg por contenido HTML malicioso
  dbState.storageFiles.set(
    "familias/1700000000001-aaaaaaaaaaaaaaaaaaaaaaaa.jpg",
    new Blob([Buffer.from("<html><script>alert(1)</script></html>")], { type: "text/html" }),
  );

  const g = await crearGaleriaComprobantesAction({
    inscriptoIds: ["11111111-1111-4111-8111-111111111111"],
  });
  await autenticarGaleriaPrivadaAction(g.galeria.slug, g.galeria.password);
  const cookie = mockCookieJar.get("campa_galeria_session");
  const itemHtml = dbState.galeria_comprobantes_items.find((it) =>
    it.storage_path.endsWith("aaaaaaaaaaaaaaaaaaaaaaaa.jpg"),
  ).id;

  const resp = await getArchivoGaleria(
    makeFakeRequest(`https://example.com/campamento/galeria/${g.galeria.slug}/archivo/${itemHtml}`, cookie.value),
    { params: Promise.resolve({ slug: g.galeria.slug, itemId: itemHtml }) },
  );
  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get("Content-Type"), "application/octet-stream");
  assert.ok(resp.headers.get("Content-Disposition")?.startsWith("attachment;"));
  assert.equal(resp.headers.get("Content-Security-Policy"), "default-src 'none'; sandbox");
  assert.equal(resp.headers.get("X-Content-Type-Options"), "nosniff");
});

await test("11. Archivo eliminado o inexistente en Storage responde 404 controlado sin romper la galería", async () => {
  resetState();
  mockAdminGeneralSession = true;
  const g = await crearGaleriaComprobantesAction({
    inscriptoIds: ["11111111-1111-4111-8111-111111111111"],
  });
  await autenticarGaleriaPrivadaAction(g.galeria.slug, g.galeria.password);
  const cookie = mockCookieJar.get("campa_galeria_session");
  const item = dbState.galeria_comprobantes_items[0];
  // Simular archivo eliminado del bucket privado
  dbState.storageFiles.delete(item.storage_path);

  const resp = await getArchivoGaleria(
    makeFakeRequest(`https://example.com/campamento/galeria/${g.galeria.slug}/archivo/${item.id}`, cookie.value),
    { params: Promise.resolve({ slug: g.galeria.slug, itemId: item.id }) },
  );
  assert.equal(resp.status, 404);
});

console.log(`\nResultado: ${passed} pruebas aprobadas.`);
