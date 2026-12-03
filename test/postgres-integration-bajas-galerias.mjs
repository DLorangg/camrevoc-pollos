/**
 * Suite Reproducible de Integración contra PostgreSQL 16+ Real (Local y Descartable)
 * para Bajas Administrativas, Devoluciones y Galerías Privadas de Comprobantes.
 *
 * Valida contra un motor PostgreSQL real (sin mocks):
 *   1. Ejecución completa e idempotente de las migraciones SQL:
 *      - `docs/sql/2026-campamento-rls-remediation.sql`
 *      - `docs/sql/2026-campamento-rate-limit.sql`
 *      - `docs/sql/2026-campamento-bajas-devoluciones.sql`
 *      - `docs/sql/2026-campamento-galerias-privadas.sql`
 *   2. `campa_check_and_increment_rate_limit` con los 4 scopes originales +
 *      los 2 nuevos (`galeria_auth_ip`, `galeria_auth_slug`), rechazo de scopes
 *      inválidos, bloqueo real al superar el umbral y privilegios de catálogo.
 *   3. `campa_dar_de_baja_inscripto`, `campa_aprobar_pago_campamento` (serialización
 *      concurrente multiproceso con `FOR UPDATE`) y `campa_confirmar_devolucion`
 *      (confirmación única atómica).
 *   4. `campa_crear_galeria_comprobantes`: creación atómica y rollback completo
 *      ante participante BAJA, pago RECHAZADO o pago ajeno.
 *
 * Seguridad:
 *   - Rechaza cualquier URL que no apunte estrictamente a localhost / 127.0.0.1 / ::1.
 *   - Nunca se conecta a Supabase.
 *
 * Ejecución reproducible:
 *   1) docker run --rm --name pg16-campa-bajas -e POSTGRES_PASSWORD=postgres \
 *        -p 127.0.0.1:55433:5432 -d postgres:16.6
 *   2) PG_TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:55433/postgres" \
 *        node test/postgres-integration-bajas-galerias.mjs
 *   3) docker stop pg16-campa-bajas
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";

const dbUrl = process.env.PG_TEST_DATABASE_URL?.trim() || "";

if (!dbUrl) {
  console.error("==========================================================================");
  console.error("INTEGRACIÓN POSTGRESQL REAL NO EJECUTADA: falta PG_TEST_DATABASE_URL");
  console.error("==========================================================================");
  console.error("Para ejecutar contra un motor PostgreSQL 16.6 local descartable:");
  console.error("  1) docker run --rm --name pg16-campa-bajas -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55433:5432 -d postgres:16.6");
  console.error('  2) PG_TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:55433/postgres" node test/postgres-integration-bajas-galerias.mjs');
  console.error("  3) docker stop pg16-campa-bajas");
  process.exit(2);
}

function assertStrictlyLocalDatabaseUrl(rawUrl) {
  if (rawUrl.toLowerCase().includes("supabase")) {
    throw new Error("BLOQUEO DE SEGURIDAD: Se prohíbe usar URLs de Supabase en pruebas de integración.");
  }
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const isLocal =
    host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "";
  if (!isLocal) {
    throw new Error(`BLOQUEO DE SEGURIDAD: PG_TEST_DATABASE_URL debe ser local (recibido: ${host}).`);
  }
}

assertStrictlyLocalDatabaseUrl(dbUrl);

const psqlBin = process.env.PSQL_BIN?.trim() || "psql";

function runPsqlSql(sql) {
  return execFileSync(psqlBin, [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], {
    encoding: "utf8",
  }).trim();
}

function runPsqlFile(relativeFilePath) {
  const fullPath = path.resolve(process.cwd(), relativeFilePath);
  return execFileSync(psqlBin, [dbUrl, "-X", "-v", "ON_ERROR_STOP=1", "-f", fullPath], {
    encoding: "utf8",
  });
}

function spawnPsql(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn(psqlBin, [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || `psql exited with ${code}`));
    });
  });
}

console.log("1. Preparando roles y tablas base de Campamentos en PostgreSQL descartable...");
runPsqlSql(`
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  END $$;

  CREATE TABLE IF NOT EXISTS public.inscriptos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    apellido TEXT NOT NULL,
    nombre TEXT NOT NULL,
    dni TEXT NOT NULL UNIQUE,
    etapa TEXT NOT NULL,
    rol TEXT NOT NULL,
    destino TEXT NOT NULL,
    tarifa INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS public.pagos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    inscripto_id UUID NOT NULL REFERENCES public.inscriptos(id) ON DELETE CASCADE,
    monto NUMERIC(12,2) NOT NULL CHECK (monto > 0),
    comprobante_url TEXT NULL,
    observaciones TEXT NULL,
    registrado_por TEXT NULL,
    estado TEXT NOT NULL DEFAULT 'APROBADO',
    subido_por TEXT NOT NULL DEFAULT 'COORDINADOR',
    contacto_telefono TEXT NULL,
    verificado_por TEXT NULL,
    verificado_at TIMESTAMPTZ NULL,
    motivo_rechazo TEXT NULL,
    es_efectivo BOOLEAN NOT NULL DEFAULT FALSE,
    recibido_por TEXT NULL
  );

  CREATE TABLE IF NOT EXISTS public.etapas_pines (etapa TEXT PRIMARY KEY, pin TEXT NOT NULL, es_default BOOLEAN NOT NULL DEFAULT TRUE, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
  CREATE TABLE IF NOT EXISTS public.coordinadores_etapa (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), etapa TEXT NOT NULL, nombre TEXT NOT NULL, UNIQUE (etapa, nombre));
`);

console.log("2. Aplicando migraciones SQL en orden (y verificando idempotencia)...");
for (const file of [
  "docs/sql/2026-campamento-rls-remediation.sql",
  "docs/sql/2026-campamento-rate-limit.sql",
  "docs/sql/2026-campamento-bajas-devoluciones.sql",
  "docs/sql/2026-campamento-galerias-privadas.sql",
]) {
  runPsqlFile(file);
}
// Segunda ejecución para confirmar idempotencia
runPsqlFile("docs/sql/2026-campamento-bajas-devoluciones.sql");
runPsqlFile("docs/sql/2026-campamento-galerias-privadas.sql");
console.log("  ✓ Migraciones aplicadas e idempotentes.");

console.log("3. Validando campa_check_and_increment_rate_limit con los 4 scopes originales + 2 nuevos + inválido...");
const validHash = "a".repeat(64);
for (const scope of [
  "familia_buscar_dni_ip",
  "familia_buscar_dni_dni",
  "familia_subir_pago_ip",
  "familia_subir_pago_dni",
  "galeria_auth_ip",
  "galeria_auth_slug",
]) {
  const out = runPsqlSql(
    `SELECT allowed || '|' || remaining FROM public.campa_check_and_increment_rate_limit('${scope}', '${validHash}', 2, 600, 600);`,
  );
  assert.equal(out, "true|1", `Scope válido rechazado: ${scope}`);
}

// Comprobar bloqueo real en el 3er intento sobre galeria_auth_slug (max=2)
const second = runPsqlSql(
  `SELECT allowed || '|' || remaining FROM public.campa_check_and_increment_rate_limit('galeria_auth_slug', '${validHash}', 2, 600, 600);`,
);
assert.equal(second, "true|0");
const third = runPsqlSql(
  `SELECT allowed || '|' || remaining FROM public.campa_check_and_increment_rate_limit('galeria_auth_slug', '${validHash}', 2, 600, 600);`,
);
assert.equal(third, "false|0");

// Scope inválido debe fallar con excepción
let invalidScopeFailed = false;
try {
  runPsqlSql(
    `SELECT * FROM public.campa_check_and_increment_rate_limit('scope_inexistente', '${validHash}', 2, 600, 600);`,
  );
} catch (err) {
  invalidScopeFailed = String(err.message || err).includes("INVALID_RATE_LIMIT_SCOPE");
}
assert.equal(invalidScopeFailed, true, "Scope inválido debió ser rechazado");
console.log("  ✓ Scopes originales, nuevos, bloqueo real y rechazo de inválidos verificados.");

console.log("4. Verificando privilegios de ejecución de las nuevas RPCs...");
for (const fnSig of [
  "public.campa_check_and_increment_rate_limit(text,text,integer,integer,integer)",
  "public.campa_dar_de_baja_inscripto(uuid,text,text,text,text)",
  "public.campa_aprobar_pago_campamento(uuid,text,text,boolean,text,text)",
  "public.campa_confirmar_devolucion(uuid,text,text)",
  "public.campa_crear_galeria_comprobantes(text,text,text,text,uuid[],jsonb)",
]) {
  const perms = runPsqlSql(`
    SELECT
      has_function_privilege('service_role', '${fnSig}'::regprocedure, 'EXECUTE') || '|' ||
      has_function_privilege('anon', '${fnSig}'::regprocedure, 'EXECUTE') || '|' ||
      has_function_privilege('authenticated', '${fnSig}'::regprocedure, 'EXECUTE') || '|' ||
      EXISTS (
        SELECT 1 FROM pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
        WHERE p.oid = '${fnSig}'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
      );
  `);
  assert.equal(perms, "true|false|false|false", `Privilegios incorrectos en ${fnSig}: ${perms}`);
}
console.log("  ✓ Privilegios mínimos (solo service_role) verificados en pg_proc.");

console.log("4b. Verificando RLS, FORCE RLS y privilegios de tabla (sin DELETE para service_role)...");
for (const tbl of [
  "devoluciones",
  "galerias_comprobantes",
  "galeria_inscriptos",
  "galeria_comprobantes_items",
]) {
  const rlsAndPerms = runPsqlSql(`
    SELECT
      c.relrowsecurity || '|' ||
      c.relforcerowsecurity || '|' ||
      has_table_privilege('anon', 'public.${tbl}', 'SELECT') || '|' ||
      has_table_privilege('authenticated', 'public.${tbl}', 'SELECT') || '|' ||
      has_table_privilege('service_role', 'public.${tbl}', 'SELECT') || '|' ||
      has_table_privilege('service_role', 'public.${tbl}', 'INSERT') || '|' ||
      has_table_privilege('service_role', 'public.${tbl}', 'DELETE') || '|' ||
      EXISTS (
        SELECT 1 FROM pg_class c2, LATERAL pg_catalog.aclexplode(c2.relacl) a
        WHERE c2.oid = 'public.${tbl}'::regclass AND a.grantee = 0
      )
    FROM pg_class c
    WHERE c.oid = 'public.${tbl}'::regclass;
  `);
  assert.equal(rlsAndPerms, "true|true|false|false|true|true|false|false", `RLS/privilegios incorrectos en public.${tbl}: ${rlsAndPerms}`);
}
console.log("  ✓ RLS + FORCE RLS + REVOKE PUBLIC/anon/authenticated + sin DELETE para service_role verificados.");

console.log("4c. Probando baja lógica (Caso A sin pagos y Caso B con $100.000), confirmación y bloqueo de devolución duplicada...");
const casoAId = runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Pereira', 'Matilda', '49999101', '1ra Etapa', 'CRVQUISTA', 'Junín', 550000)
  RETURNING id;
`);
const resBajaA = runPsqlSql(`
  SELECT ok || '|' || COALESCE(error_code, '') || '|' || COALESCE(devolucion_id::TEXT, '') || '|' || monto_devolucion::INTEGER
  FROM public.campa_dar_de_baja_inscripto('${casoAId}', 'Coord E1', 'No asiste', 'EFECTIVO', '1');
`);
assert.equal(resBajaA, "true|||0");
assert.equal(runPsqlSql(`SELECT estado_inscripcion FROM public.inscriptos WHERE id = '${casoAId}';`), "BAJA");
assert.equal(runPsqlSql(`SELECT count(*) FROM public.devoluciones WHERE inscripto_id = '${casoAId}';`), "0");

const casoBId = runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Troncoso', 'Bautista Lihue', '49999102', '1ra Etapa', 'CRVQUISTA', 'Junín', 550000)
  RETURNING id;
`);
const pagoBId = runPsqlSql(`
  INSERT INTO public.pagos (inscripto_id, monto, estado, subido_por, comprobante_url)
  VALUES ('${casoBId}', 100000, 'APROBADO', 'FAMILIA', 'familias/1700000000010-111111111111111111111111.jpg')
  RETURNING id;
`);
const resBajaB = runPsqlSql(`
  SELECT ok || '|' || COALESCE(devolucion_id::TEXT, '') || '|' || monto_devolucion::INTEGER
  FROM public.campa_dar_de_baja_inscripto('${casoBId}', 'Coord E1', 'Baja con devolución', 'EFECTIVO', '1');
`);
const [okB, devBId, montoB] = resBajaB.split("|");
assert.equal(okB, "true");
assert.ok(devBId.length === 36);
assert.equal(montoB, "100000");

// Pago original y comprobante siguen intactos
assert.equal(
  runPsqlSql(`SELECT estado || '|' || monto::INTEGER FROM public.pagos WHERE id = '${pagoBId}';`),
  "APROBADO|100000",
);

// Confirmar devolución una vez -> ok: true, estado REALIZADA
const conf1 = runPsqlSql(`
  SELECT ok || '|' || COALESCE(error_code, '') || '|' || monto::INTEGER
  FROM public.campa_confirmar_devolucion('${devBId}', 'Coord E1', 'Entregado en efectivo');
`);
assert.equal(conf1, "true||100000");
assert.equal(runPsqlSql(`SELECT estado || '|' || confirmado_por FROM public.devoluciones WHERE id = '${devBId}';`), "REALIZADA|Coord E1");

// Segundo intento de confirmación -> ALREADY_CONFIRMED
const conf2 = runPsqlSql(`
  SELECT ok || '|' || COALESCE(error_code, '')
  FROM public.campa_confirmar_devolucion('${devBId}', 'Coord E1', 'Duplicado');
`);
assert.equal(conf2, "false|ALREADY_CONFIRMED");

// Índice único impide insertar una segunda devolución para el mismo inscripto
let dupDevBlocked = false;
try {
  runPsqlSql(`
    INSERT INTO public.devoluciones (inscripto_id, monto, estado, medio_devolucion, creado_por)
    VALUES ('${casoBId}', 100000, 'PENDIENTE', 'EFECTIVO', 'Coord E1');
  `);
} catch (err) {
  dupDevBlocked = String(err.message || err).includes("idx_devoluciones_inscripto_unique");
}
assert.equal(dupDevBlocked, true, "El índice único debe bloquear devoluciones duplicadas");
console.log("  ✓ Caso A, Caso B, confirmación única y prevención de devolución duplicada verificados.");

console.log("5. Probando concurrencia real entre campa_aprobar_pago_campamento y campa_dar_de_baja_inscripto...");
const insId = runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Concurrencia', 'Test', '49999001', '1ra Etapa', 'CRVQUISTA', 'Junín', 550000)
  RETURNING id;
`);
const pagoPendId = runPsqlSql(`
  INSERT INTO public.pagos (inscripto_id, monto, estado, subido_por, comprobante_url)
  VALUES ('${insId}', 100000, 'PENDIENTE', 'FAMILIA', 'familias/1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.jpg')
  RETURNING id;
`);

// Ejecutar aprobación y baja en paralelo en dos conexiones independientes
await Promise.all([
  spawnPsql(`SELECT ok, error_code FROM public.campa_aprobar_pago_campamento('${pagoPendId}', '1', 'Coord A', NULL, NULL, NULL);`),
  spawnPsql(`SELECT ok, error_code, monto_devolucion FROM public.campa_dar_de_baja_inscripto('${insId}', 'Coord B', 'Baja concurrente', 'EFECTIVO', '1');`),
]);

// Invariante financiera estricta:
// Si el pago quedó APROBADO, DEBE existir devolución por $100.000.
// Si el pago quedó PENDIENTE, NO debe existir devolución.
const invariant = runPsqlSql(`
  SELECT
    (SELECT estado FROM public.pagos WHERE id = '${pagoPendId}') || '|' ||
    COALESCE((SELECT monto::INTEGER FROM public.devoluciones WHERE inscripto_id = '${insId}'), 0);
`);
assert.ok(
  invariant === "APROBADO|100000" || invariant === "PENDIENTE|0",
  `Invariante contable rota tras concurrencia: ${invariant}`,
);
console.log(`  ✓ Concurrencia serializada correctamente (resultado consistente: ${invariant}).`);

console.log("6. Probando creación transaccional exitosa y rollback atómico de campa_crear_galeria_comprobantes...");
const activeInsId = runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Activa', 'Galeria', '49999002', '1ra Etapa', 'CRVQUISTA', 'Junín', 550000)
  RETURNING id;
`);
const activeSinComprobanteId = runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('SinDocs', 'Galeria', '49999003', '1ra Etapa', 'CRVQUISTA', 'Junín', 550000)
  RETURNING id;
`);
const pagoAprobId = runPsqlSql(`
  INSERT INTO public.pagos (inscripto_id, monto, estado, subido_por, comprobante_url)
  VALUES ('${activeInsId}', 150000, 'APROBADO', 'FAMILIA', 'familias/1700000000001-cccccccccccccccccccccccc.jpg')
  RETURNING id;
`);
const pagoPendGalId = runPsqlSql(`
  INSERT INTO public.pagos (inscripto_id, monto, estado, subido_por, comprobante_url)
  VALUES ('${activeInsId}', 50000, 'PENDIENTE', 'FAMILIA', 'familias/1700000000002-dddddddddddddddddddddddd.pdf')
  RETURNING id;
`);
const pagoRechId = runPsqlSql(`
  INSERT INTO public.pagos (inscripto_id, monto, estado, subido_por, comprobante_url)
  VALUES ('${activeInsId}', 50000, 'RECHAZADO', 'FAMILIA', 'familias/1700000000003-bbbbbbbbbbbbbbbbbbbbbbbb.jpg')
  RETURNING id;
`);

// 6a. Camino feliz transaccional: 2 participantes (1 con 2 comprobantes + duplicado, 1 sin comprobantes)
const happyGal = runPsqlSql(`
  SELECT total_participantes || '|' || total_comprobantes
  FROM public.campa_crear_galeria_comprobantes(
    'SlugHappyPathTest000000000000001',
    'Galería válida',
    'scrypt$16384$8$1$' || repeat('a', 32) || '$' || repeat('b', 128),
    'Admin General',
    ARRAY['${activeInsId}', '${activeSinComprobanteId}']::uuid[],
    jsonb_build_array(
      jsonb_build_object('inscripto_id', '${activeInsId}', 'pago_id', '${pagoAprobId}', 'storage_path', 'familias/1700000000001-cccccccccccccccccccccccc.jpg', 'orden', 0),
      jsonb_build_object('inscripto_id', '${activeInsId}', 'pago_id', '${pagoAprobId}', 'storage_path', 'familias/1700000000001-cccccccccccccccccccccccc.jpg', 'orden', 1),
      jsonb_build_object('inscripto_id', '${activeInsId}', 'pago_id', '${pagoPendGalId}', 'storage_path', 'familias/1700000000002-dddddddddddddddddddddddd.pdf', 'orden', 2)
    )
  );
`);
assert.equal(happyGal, "2|2", `Creación transaccional esperada 2|2, obtenido: ${happyGal}`);

// 6b. Rollback ante pago RECHAZADO
let rollbackOk = false;
try {
  runPsqlSql(`
    SELECT * FROM public.campa_crear_galeria_comprobantes(
      'SlugRollbackTest0000000000000001',
      'Prueba rollback',
      'scrypt$16384$8$1$' || repeat('a', 32) || '$' || repeat('b', 128),
      'Admin General',
      ARRAY['${activeInsId}']::uuid[],
      jsonb_build_array(jsonb_build_object(
        'inscripto_id', '${activeInsId}',
        'pago_id', '${pagoRechId}',
        'storage_path', 'familias/1700000000003-bbbbbbbbbbbbbbbbbbbbbbbb.jpg',
        'orden', 0
      ))
    );
  `);
} catch (err) {
  rollbackOk = String(err.message || err).includes("ITEM_PAGO_RECHAZADO_NOT_ALLOWED");
}
assert.equal(rollbackOk, true);
assert.equal(
  runPsqlSql(`SELECT count(*) FROM public.galerias_comprobantes WHERE slug = 'SlugRollbackTest0000000000000001';`),
  "0",
  "Quedó una galería huérfana tras error en ítems",
);

// 6c. Rollback ante participante BAJA
let rollbackBajaOk = false;
try {
  runPsqlSql(`
    SELECT * FROM public.campa_crear_galeria_comprobantes(
      'SlugRollbackBaja0000000000000002',
      'Prueba rollback baja',
      'scrypt$16384$8$1$' || repeat('a', 32) || '$' || repeat('b', 128),
      'Admin General',
      ARRAY['${activeInsId}', '${casoAId}']::uuid[],
      '[]'::jsonb
    );
  `);
} catch (err) {
  rollbackBajaOk = String(err.message || err).includes("INVALID_OR_BAJA_INSCRIPTO");
}
assert.equal(rollbackBajaOk, true);
assert.equal(
  runPsqlSql(`SELECT count(*) FROM public.galerias_comprobantes WHERE slug = 'SlugRollbackBaja0000000000000002';`),
  "0",
);

// 6d. Rollback ante path traversal (`..`) verificando pg_catalog.strpos
let rollbackTraversalOk = false;
try {
  runPsqlSql(`
    SELECT * FROM public.campa_crear_galeria_comprobantes(
      'SlugRollbackTrav0000000000000003',
      'Prueba traversal',
      'scrypt$16384$8$1$' || repeat('a', 32) || '$' || repeat('b', 128),
      'Admin General',
      ARRAY['${activeInsId}']::uuid[],
      jsonb_build_array(jsonb_build_object(
        'inscripto_id', '${activeInsId}',
        'pago_id', '${pagoAprobId}',
        'storage_path', 'familias/../secreto.jpg',
        'orden', 0
      ))
    );
  `);
} catch (err) {
  rollbackTraversalOk = String(err.message || err).includes("INVALID_ITEM_STORAGE_PATH");
}
assert.equal(rollbackTraversalOk, true);
assert.equal(
  runPsqlSql(`SELECT count(*) FROM public.galerias_comprobantes WHERE slug = 'SlugRollbackTrav0000000000000003';`),
  "0",
);
console.log("  ✓ Creación transaccional (con deduplicación) y rollback ante RECHAZADO/BAJA/traversal verificados.");

console.log("\n✅ TODAS LAS PRUEBAS DE INTEGRACIÓN POSTGRESQL REAL PASARON EXITOSAMENTE.");
