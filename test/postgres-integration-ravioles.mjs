/**
 * Suite Reproducible de Integración contra PostgreSQL 16+ Real (Local y Descartable)
 * para el Módulo Ravioles (`docs/sql/2026-ravioles-pedidos.sql`) y la cadena completa
 * de las 7 migraciones en `camrevoc-campa`.
 *
 * Seguridad:
 *   - Rechaza cualquier URL que no apunte estrictamente a localhost / 127.0.0.1 / ::1.
 *   - Nunca se conecta a Supabase ni modifica datos reales.
 *   - Usa exclusivamente datos sintéticos (cero PII real).
 *
 * Ejecución reproducible:
 *   1) docker run --rm --name pg16-ravioles-test -e POSTGRES_PASSWORD=postgres \
 *        -p 127.0.0.1:55435:5432 -d postgres:16.6
 *   2) PG_TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:55435/postgres" \
 *        node test/postgres-integration-ravioles.mjs
 *      (En Windows sin `psql` local, opcionalmente pasar PG_TEST_DOCKER_CONTAINER=pg16-ravioles-test)
 *   3) docker stop pg16-ravioles-test
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const dbUrl = process.env.PG_TEST_DATABASE_URL?.trim() || "";
const dockerContainer = process.env.PG_TEST_DOCKER_CONTAINER?.trim() || "";

if (!dbUrl) {
  console.error("==========================================================================");
  console.error("INTEGRACIÓN POSTGRESQL REAL NO EJECUTADA: falta PG_TEST_DATABASE_URL");
  console.error("==========================================================================");
  console.error("Para ejecutar contra un motor PostgreSQL 16.6 local descartable:");
  console.error("  1) docker run --rm --name pg16-ravioles-test -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55435:5432 -d postgres:16.6");
  console.error('  2) PG_TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:55435/postgres" node test/postgres-integration-ravioles.mjs');
  console.error("  3) docker stop pg16-ravioles-test");
  process.exit(2);
}

function assertStrictlyLocalDatabaseUrl(rawUrl) {
  if (rawUrl.toLowerCase().includes("supabase")) {
    throw new Error("BLOQUEO DE SEGURIDAD: Se prohíbe usar URLs de Supabase.");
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
  if (dockerContainer) {
    return execFileSync(
      "docker",
      ["exec", "-i", dockerContainer, "psql", "-U", "postgres", "-d", "postgres", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At"],
      { input: sql, encoding: "utf8" },
    ).trim();
  }
  return execFileSync(psqlBin, [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], {
    encoding: "utf8",
  }).trim();
}

function runAsServiceRole(sql) {
  return runPsqlSql(`BEGIN;\nSET LOCAL ROLE service_role;\n${sql}\nCOMMIT;`);
}

function runPsqlSqlExpectError(sql) {
  try {
    if (dockerContainer) {
      execFileSync(
        "docker",
        ["exec", "-i", dockerContainer, "psql", "-U", "postgres", "-d", "postgres", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At"],
        { input: sql, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
      );
    } else {
      execFileSync(psqlBin, [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
  } catch (err) {
    return String(err.stderr || err.message || "");
  }
  throw new Error(`Se esperaba un error SQL pero la consulta tuvo éxito: ${sql.slice(0, 120)}`);
}

function runAsServiceRoleExpectError(sql) {
  return runPsqlSqlExpectError(`BEGIN;\nSET LOCAL ROLE service_role;\n${sql}\nCOMMIT;`);
}

function runPsqlFile(relativeFilePath) {
  const fullPath = path.resolve(process.cwd(), relativeFilePath);
  if (dockerContainer) {
    const content = fs.readFileSync(fullPath, "utf8");
    return execFileSync(
      "docker",
      ["exec", "-i", dockerContainer, "psql", "-U", "postgres", "-d", "postgres", "-X", "-v", "ON_ERROR_STOP=1"],
      { input: content, encoding: "utf8" },
    );
  }
  return execFileSync(psqlBin, [dbUrl, "-X", "-v", "ON_ERROR_STOP=1", "-f", fullPath], {
    encoding: "utf8",
  });
}

function runPsqlFileExpectError(relativeFilePath) {
  const fullPath = path.resolve(process.cwd(), relativeFilePath);
  try {
    if (dockerContainer) {
      const content = fs.readFileSync(fullPath, "utf8");
      execFileSync(
        "docker",
        ["exec", "-i", dockerContainer, "psql", "-U", "postgres", "-d", "postgres", "-X", "-v", "ON_ERROR_STOP=1"],
        { input: content, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
      );
    } else {
      execFileSync(psqlBin, [dbUrl, "-X", "-v", "ON_ERROR_STOP=1", "-f", fullPath], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
  } catch (err) {
    return String(err.stderr || err.message || "");
  }
  throw new Error(`Se esperaba fallo al ejecutar ${relativeFilePath}, pero tuvo éxito.`);
}

function spawnPsql(sql) {
  return new Promise((resolve) => {
    const child = dockerContainer
      ? spawn(
          "docker",
          ["exec", "-i", dockerContainer, "psql", "-U", "postgres", "-d", "postgres", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At"],
          { stdio: ["pipe", "pipe", "pipe"] },
        )
      : spawn(psqlBin, [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], {
          stdio: ["ignore", "pipe", "pipe"],
        });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      resolve({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() });
    });

    if (dockerContainer) {
      child.stdin.write(sql);
      child.stdin.end();
    }
  });
}

const HASH_A = "a".repeat(64);
const HASH_0 = "0".repeat(64);
const HASH_1 = "1".repeat(64);
const HASH_2 = "2".repeat(64);
const HASH_3 = "3".repeat(64);
const HASH_4 = "4".repeat(64);
const HASH_5 = "5".repeat(64);
const HASH_6 = "6".repeat(64);
const HASH_7 = "7".repeat(64);
const HASH_8 = "8".repeat(64);
const HASH_9 = "9".repeat(64);

async function main() {
  console.log("==========================================================================");
  console.log("INTEGRACIÓN POSTGRESQL 16 REAL — MÓDULO RAVIOLES + CADENA DE 7 MIGRACIONES");
  console.log("==========================================================================\n");

  const pgVersion = runPsqlSql("SHOW server_version;");
  console.log(`Motor PostgreSQL local descartable: ${pgVersion}\n`);

  // ── BLOQUE 1: Esquema base, guards de prerrequisitos y cadena de 7 migraciones ──
  console.log("1. Preparando roles, tablas base, storage.buckets y probando guards de prerrequisitos...");
  runPsqlSql(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $$;

    CREATE EXTENSION IF NOT EXISTS pgcrypto;

    CREATE SCHEMA IF NOT EXISTS storage;
    CREATE TABLE IF NOT EXISTS storage.buckets (
      id TEXT PRIMARY KEY,
      public BOOLEAN NOT NULL DEFAULT TRUE,
      file_size_limit BIGINT NULL,
      allowed_mime_types TEXT[] NULL
    );
    CREATE TABLE IF NOT EXISTS storage.objects (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id TEXT REFERENCES storage.buckets(id),
      name TEXT
    );
    ALTER TABLE storage.objects DISABLE ROW LEVEL SECURITY;
    INSERT INTO storage.buckets (id, public, file_size_limit, allowed_mime_types)
    VALUES ('comprobantes-campa', TRUE, NULL, NULL)
    ON CONFLICT (id) DO UPDATE
      SET public = TRUE, file_size_limit = NULL, allowed_mime_types = NULL;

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
      comprobante_url TEXT,
      observaciones TEXT,
      registrado_por TEXT,
      estado TEXT NOT NULL DEFAULT 'PENDIENTE',
      subido_por TEXT NOT NULL DEFAULT 'COORDINADOR',
      contacto_telefono TEXT,
      verificado_por TEXT,
      verificado_at TIMESTAMPTZ,
      motivo_rechazo TEXT,
      es_efectivo BOOLEAN NOT NULL DEFAULT FALSE,
      recibido_por TEXT
    );

    CREATE TABLE IF NOT EXISTS public.etapas_pines (
      etapa TEXT PRIMARY KEY,
      pin TEXT NOT NULL,
      es_default BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS public.coordinadores_etapa (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      etapa TEXT NOT NULL,
      nombre TEXT NOT NULL,
      UNIQUE (etapa, nombre)
    );

    INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa) VALUES
      ('Sosa', 'Camila', '41000001', '4ta Etapa', 'ANIMADOR', 'Regina', 200000),
      ('Ríos', 'Tomás',  '41000002', '5ta Etapa', 'ANIMADOR', 'Regina', 200000),
      ('Vega', 'Elena',  '41000003', '3ra Etapa', 'ANIMADOR', 'Junín',  550000)
    ON CONFLICT (dni) DO NOTHING;
  `);

  // Migraciones 1 y 2
  runPsqlFile("docs/sql/2026-campamento-rls-remediation.sql");
  runPsqlFile("docs/sql/2026-campamento-rate-limit.sql");

  // Guard: falla si falta galerias-privadas.sql
  assert.match(
    runPsqlFileExpectError("docs/sql/2026-ravioles-pedidos.sql"),
    /2026-campamento-galerias-privadas\.sql/,
    "Debe exigir galerias-privadas antes de ravioles",
  );

  // Migraciones 4, 5 y 6 (antes de storage-hardening para probar guards de storage)
  runPsqlFile("docs/sql/2026-campamento-bajas-devoluciones.sql");
  runPsqlFile("docs/sql/2026-campamento-galerias-privadas.sql");
  runPsqlFile("docs/sql/2026-campamento-saldos-favor.sql");

  // Guard de storage: falla si comprobantes-campa sigue public = TRUE
  assert.match(
    runPsqlFileExpectError("docs/sql/2026-ravioles-pedidos.sql"),
    /2026-campamento-storage-hardening\.sql/,
    "Debe abortar si comprobantes-campa sigue público",
  );

  // Guard de storage: casos incompatibles de allowed_mime_types
  runPsqlSql("UPDATE storage.buckets SET public = FALSE, file_size_limit = 10485760, allowed_mime_types = NULL WHERE id = 'comprobantes-campa';");
  assert.match(runPsqlFileExpectError("docs/sql/2026-ravioles-pedidos.sql"), /storage-hardening/, "Debe rechazar allowed_mime_types NULL");

  runPsqlSql("UPDATE storage.buckets SET allowed_mime_types = ARRAY['image/jpeg','image/png','image/webp']::TEXT[] WHERE id = 'comprobantes-campa';");
  assert.match(runPsqlFileExpectError("docs/sql/2026-ravioles-pedidos.sql"), /storage-hardening/, "Debe rechazar si falta PDF");

  runPsqlSql("UPDATE storage.buckets SET allowed_mime_types = ARRAY['image/jpeg','image/png','image/webp','application/pdf','image/svg+xml']::TEXT[] WHERE id = 'comprobantes-campa';");
  assert.match(runPsqlFileExpectError("docs/sql/2026-ravioles-pedidos.sql"), /storage-hardening/, "Debe rechazar MIME extra incompatible");

  runPsqlSql("UPDATE storage.buckets SET allowed_mime_types = ARRAY['image/jpeg','image/png','image/webp','text/html']::TEXT[] WHERE id = 'comprobantes-campa';");
  assert.match(runPsqlFileExpectError("docs/sql/2026-ravioles-pedidos.sql"), /storage-hardening/, "Debe rechazar text/html");

  runPsqlSql("UPDATE storage.buckets SET allowed_mime_types = ARRAY['image/jpeg','image/jpeg','image/png','image/webp']::TEXT[] WHERE id = 'comprobantes-campa';");
  assert.match(runPsqlFileExpectError("docs/sql/2026-ravioles-pedidos.sql"), /storage-hardening/, "Debe rechazar duplicados en allowed_mime_types");

  // Aplicar migración 3 real (`storage-hardening.sql`) y probar guards de RLS y políticas sobre storage.objects
  runPsqlSql("UPDATE storage.buckets SET public = TRUE, file_size_limit = NULL, allowed_mime_types = NULL WHERE id = 'comprobantes-campa';");
  runPsqlFile("docs/sql/2026-campamento-storage-hardening.sql");

  // Guard de storage.objects: falla si RLS está deshabilitado
  assert.match(
    runPsqlFileExpectError("docs/sql/2026-ravioles-pedidos.sql"),
    /PRERREQUISITO_STORAGE_RLS/,
    "Debe abortar si storage.objects no tiene RLS habilitado",
  );
  runPsqlSql("ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;");

  // Guard de storage.objects: falla si existe política permisiva para anon en comprobantes-campa
  runPsqlSql("CREATE POLICY test_anon_select_comp ON storage.objects FOR SELECT TO anon USING (bucket_id = 'comprobantes-campa');");
  assert.match(
    runPsqlFileExpectError("docs/sql/2026-ravioles-pedidos.sql"),
    /PRERREQUISITO_STORAGE_POLICIES/,
    "Debe abortar ante política SELECT para anon en comprobantes-campa",
  );
  runPsqlSql("DROP POLICY test_anon_select_comp ON storage.objects;");

  // Guard de storage.objects: falla si existe política INSERT para authenticated en comprobantes-campa
  runPsqlSql("CREATE POLICY test_auth_insert_comp ON storage.objects FOR INSERT TO authenticated WITH CHECK (bucket_id = 'comprobantes-campa');");
  assert.match(
    runPsqlFileExpectError("docs/sql/2026-ravioles-pedidos.sql"),
    /PRERREQUISITO_STORAGE_POLICIES/,
    "Debe abortar ante política INSERT para authenticated en comprobantes-campa",
  );
  runPsqlSql("DROP POLICY test_auth_insert_comp ON storage.objects;");

  // Guard de storage.objects: falla si existe política wildcard para PUBLIC sin filtro de bucket_id
  runPsqlSql("CREATE POLICY test_public_wildcard_delete ON storage.objects FOR DELETE TO PUBLIC USING (true);");
  assert.match(
    runPsqlFileExpectError("docs/sql/2026-ravioles-pedidos.sql"),
    /PRERREQUISITO_STORAGE_POLICIES/,
    "Debe abortar ante política wildcard sin filtro de bucket_id",
  );
  runPsqlSql("DROP POLICY test_public_wildcard_delete ON storage.objects;");

  // Política restringida estrictamente a otro bucket no debe bloquear
  runPsqlSql("CREATE POLICY test_other_bucket ON storage.objects FOR SELECT TO anon USING (bucket_id = 'public-assets');");
  runPsqlFile("docs/sql/2026-ravioles-pedidos.sql");
  console.log("   ✔ Cadena completa de 7 migraciones aplicada y guards de prerrequisitos/MIME/storage.objects verificados.\n");

  // ── BLOQUE 2: Idempotencia y verificación estricta de campaña 2026-12 ────────
  console.log("2. Verificando idempotencia de migración y guard de discrepancias en campaña 2026-12...");
  runPsqlFile("docs/sql/2026-ravioles-pedidos.sql");

  const mutations = [
    ["precio_caja = 8000", "precio distinto"],
    ["credito_caja = 4000", "crédito distinto"],
    ["cierre_at = '2026-12-15 23:59:59-03'::timestamptz", "cierre distinto"],
    ["entrega_fecha = DATE '2026-12-20'", "entrega distinta"],
    ["activa = FALSE", "estado inactivo"],
  ];

  for (const [setClause, label] of mutations) {
    runPsqlSql(`UPDATE public.ravioles_campanias SET ${setClause} WHERE codigo = '2026-12';`);
    assert.match(
      runPsqlFileExpectError("docs/sql/2026-ravioles-pedidos.sql"),
      /CAMPANIA_2026_12_MISMATCH/,
      `Debe abortar ante ${label}`,
    );
    const restored = runPsqlSql(`
      UPDATE public.ravioles_campanias
      SET precio_caja = 7000, credito_caja = 3500,
          cierre_at = '2026-12-14 23:59:59-03'::timestamptz,
          entrega_fecha = DATE '2026-12-19', activa = TRUE
      WHERE codigo = '2026-12'
      RETURNING codigo;
    `);
    assert.equal(restored, "2026-12");
  }

  // Verificar que los 4 MIMEs exactos en otro orden siguen pasando
  runPsqlSql("UPDATE storage.buckets SET allowed_mime_types = ARRAY['application/pdf','image/webp','image/png','image/jpeg']::TEXT[] WHERE id = 'comprobantes-campa';");
  runPsqlFile("docs/sql/2026-ravioles-pedidos.sql");
  console.log("   ✔ Campaña 2026-12 protegida contra discrepancias y re-ejecución idempotente verificada.\n");

  // ── BLOQUE 3: Los 12 scopes de rate limiting ─────────────────────────────────
  console.log("3. Verificando los 12 scopes de rate limiting (4 familias + 2 galerías + 4 ravioles públicos + 2 login admin) como service_role...");
  const all12Scopes = [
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
  ];

  for (const scope of all12Scopes) {
    assert.equal(
      runAsServiceRole(`SELECT allowed, remaining FROM public.campa_check_and_increment_rate_limit('${scope}', '${HASH_A}', 2, 600, 900);`),
      "t|1",
      `Scope ${scope} intento 1`,
    );
    assert.equal(
      runAsServiceRole(`SELECT allowed, remaining FROM public.campa_check_and_increment_rate_limit('${scope}', '${HASH_A}', 2, 600, 900);`),
      "t|0",
      `Scope ${scope} intento 2`,
    );
    assert.equal(
      runAsServiceRole(`SELECT allowed FROM public.campa_check_and_increment_rate_limit('${scope}', '${HASH_A}', 2, 600, 900);`),
      "f",
      `Scope ${scope} intento 3 debe bloquear`,
    );
  }

  assert.match(
    runAsServiceRoleExpectError(`SELECT * FROM public.campa_check_and_increment_rate_limit('scope_invalido', '${HASH_A}', 5, 600, 900);`),
    /INVALID_RATE_LIMIT_SCOPE/,
  );
  assert.equal(runAsServiceRole("SELECT public.campa_cleanup_expired_rate_limits(50);"), "0");
  console.log("   ✔ Los 12 scopes funcionan, bloquean al superar umbral y rechazan scopes inválidos.\n");

  // ── BLOQUE 4: Privilegios de catálogo, RLS y ownership ───────────────────────
  console.log("4. Verificando privilegios reales de catálogo (RLS, PUBLIC, anon, authenticated, service_role)...");
  for (const tbl of ["ravioles_campanias", "ravioles_pedidos", "ravioles_pedidos_eventos"]) {
    const rls = runPsqlSql(`
      SELECT c.relrowsecurity, c.relforcerowsecurity, pg_catalog.pg_get_userbyid(c.relowner)
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = '${tbl}';
    `);
    assert.equal(rls, "t|t|postgres", `RLS/owner inválido en ${tbl}`);

    const privs = runPsqlSql(`
      SELECT
        has_table_privilege('anon', 'public.${tbl}', 'SELECT'),
        has_table_privilege('authenticated', 'public.${tbl}', 'SELECT'),
        has_table_privilege('service_role', 'public.${tbl}', 'SELECT'),
        has_table_privilege('service_role', 'public.${tbl}', 'INSERT'),
        has_table_privilege('service_role', 'public.${tbl}', 'UPDATE'),
        has_table_privilege('service_role', 'public.${tbl}', 'DELETE');
    `);
    assert.equal(privs, "f|f|t|f|f|f", `Privilegios de tabla incorrectos en ${tbl}: ${privs}`);
  }

  const rpcSigs = [
    "public.campa_check_and_increment_rate_limit(text,text,integer,integer,integer)",
    "public.rav_registrar_pedido(text,text,text,uuid,text,text,text,integer,integer,text,text,integer,text)",
    "public.rav_resolver_identidad(uuid,text,uuid,boolean,text,text,text,text)",
    "public.rav_corregir_identidad_excepcion(uuid,text,uuid,text)",
    "public.rav_aprobar_pedido(uuid,text)",
    "public.rav_rechazar_pedido(uuid,text,text)",
    "public.rav_revertir_aprobacion(uuid,text,text)",
    "public.rav_registrar_retiro(uuid,boolean,text,text)",
  ];
  for (const sig of rpcSigs) {
    const meta = runPsqlSql(`
      SELECT
        p.prosecdef,
        pg_catalog.pg_get_userbyid(p.proowner),
        COALESCE(array_to_string(p.proconfig, ','), ''),
        has_function_privilege('anon', p.oid, 'EXECUTE'),
        has_function_privilege('authenticated', p.oid, 'EXECUTE'),
        has_function_privilege('service_role', p.oid, 'EXECUTE'),
        EXISTS (
          SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl, ARRAY[]::aclitem[])) a
          WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
        )
      FROM pg_catalog.pg_proc p
      WHERE p.oid = '${sig}'::regprocedure;
    `);
    assert.equal(meta, "t|postgres|search_path=pg_catalog|f|f|t|f", `Seguridad RPC inválida en ${sig}: ${meta}`);
  }
  console.log("   ✔ RLS forzado, tablas solo SELECT para service_role y 8 RPCs blindadas verificadas.\n");

  // ── BLOQUE 5: Registro de pedidos, precios desde DB, cierre e inmutabilidad ──
  console.log("5. Probando registro de pedidos, tarifas desde DB, cierre, duplicados e inmutabilidad...");
  const persona1 = runPsqlSql("SELECT id FROM public.personas WHERE dni = '41000001';");
  const persona2 = runPsqlSql("SELECT id FROM public.personas WHERE dni = '41000002';");
  const persona3 = runPsqlSql("SELECT id FROM public.personas WHERE dni = '41000003';");
  assert.ok(persona1 && persona2 && persona3, "Deben existir las 3 personas creadas por backfill");

  // Campañas sintéticas para probar cierre cerrado/inactivo
  runPsqlSql(`
    INSERT INTO public.ravioles_campanias (codigo, nombre, precio_caja, credito_caja, cierre_at, entrega_fecha, activa) VALUES
      ('test-closed', 'Campaña Test Cerrada',  7000, 3500, now() - INTERVAL '1 hour', CURRENT_DATE + 5,  TRUE),
      ('test-off',    'Campaña Test Inactiva', 7000, 3500, now() + INTERVAL '7 days', CURRENT_DATE + 12, FALSE);
  `);

  assert.equal(
    runAsServiceRole(`
      SELECT ok, error_code FROM public.rav_registrar_pedido(
        '${HASH_0}', 'test-closed', '41000001', '${persona1}', 'Sosa', 'Camila', '4ta Etapa',
        2, 1, 'ravioles/1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.jpg', '${HASH_0}', 1024, 'image/jpeg'
      );
    `),
    "f|VENTA_CERRADA",
  );

  assert.equal(
    runAsServiceRole(`
      SELECT ok, error_code FROM public.rav_registrar_pedido(
        '${HASH_0}', 'test-off', '41000001', '${persona1}', 'Sosa', 'Camila', '4ta Etapa',
        2, 1, 'ravioles/1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.jpg', '${HASH_0}', 1024, 'image/jpeg'
      );
    `),
    "f|CAMPANIA_NO_ACTIVA",
  );

  // Pedido principal sobre campaña oficial 2026-12: 3 pollo + 4 verdura = 7 cajas -> $49.000 / $24.500
  // Se envía p_etapa = '1ra Etapa' desde el cliente para verificar que se IGNORA y prevalece personas.etapa_referencia ('4ta Etapa')
  const reg1 = runAsServiceRole(`
    SELECT ok, COALESCE(error_code,''), already_existed, pedido_id, precio_caja, credito_caja, importe_total, credito_total
    FROM public.rav_registrar_pedido(
      '${HASH_1}', '2026-12', '41000001', '${persona1}', 'Ignorado', 'Ignorado', '1ra Etapa',
      3, 4, 'ravioles/1700000000001-aaaaaaaaaaaaaaaaaaaaaaaa.jpg', '${HASH_1}', 2048, 'image/jpeg'
    );
  `).split("|");
  assert.equal(reg1[0], "t");
  assert.equal(reg1[2], "f");
  const pedido1 = reg1[3];
  assert.equal(reg1[4], "7000");
  assert.equal(reg1[5], "3500");
  assert.equal(reg1[6], "49000");
  assert.equal(reg1[7], "24500");

  assert.equal(
    runPsqlSql(`SELECT identidad_estado, apellido, nombre, COALESCE(etapa,'NULL'), estado_pago, estado_retiro FROM public.ravioles_pedidos WHERE id = '${pedido1}';`),
    "COINCIDENCIA_DECLARADA|Sosa|Camila|4ta Etapa|PENDIENTE|PENDIENTE",
    "La etapa del pedido debe provenir exclusivamente de personas.etapa_referencia, ignorando p_etapa del cliente",
  );
  assert.equal(runPsqlSql("SELECT count(*) FROM public.saldos_movimientos;"), "0");

  // Persona existente en padrón con etapa_referencia NULL: nunca debe aceptar p_etapa enviada por el cliente
  const personaSinEtapa = runPsqlSql(`
    INSERT INTO public.personas (dni, apellido, nombre, etapa_referencia)
    VALUES ('41000004', 'Méndez', 'Lucía', NULL)
    RETURNING id;
  `);
  const pedidoSinEtapa = runAsServiceRole(`
    SELECT pedido_id FROM public.rav_registrar_pedido(
      '${HASH_7}', '2026-12', '41000004', '${personaSinEtapa}', 'Ignorado', 'Ignorado', '7ma Etapa',
      1, 0, 'ravioles/1700000000007-111111111111111111111111.jpg', '${HASH_7}', 1024, 'image/jpeg'
    );
  `);
  assert.equal(
    runPsqlSql(`SELECT COALESCE(etapa, 'NULL') FROM public.ravioles_pedidos WHERE id = '${pedidoSinEtapa}';`),
    "NULL",
    "Si etapa_referencia es NULL en padrón, no debe aceptar ni priorizar p_etapa del cliente",
  );

  // Idempotencia por envio_key y conflicto de payload
  assert.equal(
    runAsServiceRole(`
      SELECT ok, already_existed, pedido_id FROM public.rav_registrar_pedido(
        '${HASH_1}', '2026-12', '41000001', '${persona1}', 'Sosa', 'Camila', '4ta Etapa',
        3, 4, 'ravioles/1700000000001-aaaaaaaaaaaaaaaaaaaaaaaa.jpg', '${HASH_1}', 2048, 'image/jpeg'
      );
    `),
    `t|t|${pedido1}`,
  );
  assert.equal(
    runAsServiceRole(`
      SELECT ok, error_code FROM public.rav_registrar_pedido(
        '${HASH_1}', '2026-12', '41000001', '${persona1}', 'Sosa', 'Camila', '4ta Etapa',
        9, 4, 'ravioles/1700000000001-aaaaaaaaaaaaaaaaaaaaaaaa.jpg', '${HASH_1}', 2048, 'image/jpeg'
      );
    `),
    "f|ENVIO_KEY_CONFLICT",
  );

  // Comprobante duplicado y persona con DNI distinto
  assert.equal(
    runAsServiceRole(`
      SELECT ok, error_code FROM public.rav_registrar_pedido(
        '${HASH_2}', '2026-12', '41000002', '${persona2}', 'Ríos', 'Tomás', '5ta Etapa',
        1, 0, 'ravioles/1700000000002-bbbbbbbbbbbbbbbbbbbbbbbb.jpg', '${HASH_1}', 2048, 'image/jpeg'
      );
    `),
    "f|COMPROBANTE_DUPLICADO",
  );
  assert.equal(
    runAsServiceRole(`
      SELECT ok, error_code FROM public.rav_registrar_pedido(
        '${HASH_2}', '2026-12', '41000002', '${persona1}', 'Ríos', 'Tomás', '5ta Etapa',
        1, 0, 'ravioles/1700000000002-bbbbbbbbbbbbbbbbbbbbbbbb.jpg', '${HASH_2}', 2048, 'image/jpeg'
      );
    `),
    "f|PERSONA_DNI_MISMATCH",
  );

  // Triggers de inmutabilidad
  assert.match(runPsqlSqlExpectError(`DELETE FROM public.ravioles_pedidos WHERE id = '${pedido1}';`), /RAVIOLES_PEDIDOS_NO_DELETE/);
  assert.match(runPsqlSqlExpectError(`UPDATE public.ravioles_pedidos SET precio_caja = 1 WHERE id = '${pedido1}';`), /RAVIOLES_PEDIDOS_SNAPSHOT_IMMUTABLE/);
  assert.match(runPsqlSqlExpectError(`UPDATE public.ravioles_pedidos SET dni = '41999999' WHERE id = '${pedido1}';`), /RAVIOLES_PEDIDOS_SNAPSHOT_IMMUTABLE/);
  assert.match(runPsqlSqlExpectError(`UPDATE public.ravioles_pedidos_eventos SET responsable = 'otro';`), /RAVIOLES_EVENTOS_IMMUTABLE/);
  assert.match(runPsqlSqlExpectError(`DELETE FROM public.ravioles_pedidos_eventos;`), /RAVIOLES_EVENTOS_IMMUTABLE/);
  console.log("   ✔ Registro, precios desde DB ($7.000/$3.500), cierre, deduplicación e inmutabilidad verificados.\n");

  // ── BLOQUE 6: Identidad (rav_resolver_identidad) y Excepción Auditada ────────
  console.log("6. Probando integridad de identidad, alta/vinculación estricta y excepción administrativa...");
  const pedido2 = runAsServiceRole(`
    SELECT pedido_id FROM public.rav_registrar_pedido(
      '${HASH_2}', '2026-12', '42000001', NULL, 'Ledesma', 'Bruno', '6ta Etapa',
      2, 0, 'ravioles/1700000000002-bbbbbbbbbbbbbbbbbbbbbbbb.png', '${HASH_2}', 1500, 'image/png'
    );
  `);
  assert.ok(pedido2);

  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_aprobar_pedido('${pedido2}', 'Admin Test');`), "f|IDENTIDAD_NO_VERIFICADA");
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_resolver_identidad('${pedido2}', 'Admin Test', '${persona1}', FALSE, NULL, NULL, NULL, NULL);`), "f|PERSONA_DNI_MISMATCH");
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_resolver_identidad('${pedido2}', 'Admin Test', NULL, TRUE, '42000099', 'Ledesma', 'Bruno', '6ta Etapa');`), "f|DNI_MISMATCH");

  const p2Res = runAsServiceRole(`SELECT ok, persona_id FROM public.rav_resolver_identidad('${pedido2}', 'Admin Test', NULL, TRUE, '42000001', 'Ledesma', 'Bruno', '6ta Etapa');`).split("|");
  assert.equal(p2Res[0], "t");
  const personaNueva = p2Res[1];
  assert.equal(runPsqlSql(`SELECT identidad_estado, identidad_verificada_por FROM public.ravioles_pedidos WHERE id = '${pedido2}';`), "VERIFICADA_ADMIN|Admin Test");

  // Bloqueo de reasignación silenciosa
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_resolver_identidad('${pedido2}', 'Admin Test', '${persona1}', FALSE, NULL, NULL, NULL, NULL);`), "f|IDENTIDAD_YA_RESUELTA");
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_resolver_identidad('${pedido1}', 'Admin Test', '${persona2}', FALSE, NULL, NULL, NULL, NULL);`), "f|IDENTIDAD_YA_RESUELTA");

  // Pedido 3: alta duplicada rechazada + vinculación exacta aceptada
  const pedido3 = runAsServiceRole(`
    SELECT pedido_id FROM public.rav_registrar_pedido(
      '${HASH_3}', '2026-12', '42000001', NULL, 'Ledesma', 'Bruno', '6ta Etapa',
      1, 1, 'ravioles/1700000000003-cccccccccccccccccccccccc.pdf', '${HASH_3}', 3000, 'application/pdf'
    );
  `);
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_resolver_identidad('${pedido3}', 'Admin Test', NULL, TRUE, '42000001', 'Ledesma', 'Bruno', '6ta Etapa');`), "f|PERSONA_YA_EXISTE");
  assert.equal(runAsServiceRole(`SELECT ok, persona_id FROM public.rav_resolver_identidad('${pedido3}', 'Admin Test', '${personaNueva}', FALSE, NULL, NULL, NULL, NULL);`), `t|${personaNueva}`);

  // Pedido 4: excepción administrativa auditada (typo de DNI)
  const pedido4 = runAsServiceRole(`
    SELECT pedido_id FROM public.rav_registrar_pedido(
      '${HASH_4}', '2026-12', '41000099', NULL, 'Ríos', 'Tomás', '5ta Etapa',
      2, 2, 'ravioles/1700000000004-dddddddddddddddddddddddd.webp', '${HASH_4}', 2500, 'image/webp'
    );
  `);
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_corregir_identidad_excepcion('${pedido4}', 'Admin Test', '${persona2}', 'corto');`), "f|INVALID_MOTIVO");
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_corregir_identidad_excepcion('${pedido1}', 'Admin Test', '${persona2}', 'Motivo suficientemente largo de prueba');`), "f|IDENTIDAD_YA_RESUELTA");

  const pedido5 = runAsServiceRole(`
    SELECT pedido_id FROM public.rav_registrar_pedido(
      '${HASH_5}', '2026-12', '41000003', NULL, 'Vega', 'Elena', '3ra Etapa',
      1, 0, 'ravioles/1700000000005-eeeeeeeeeeeeeeeeeeeeeeee.jpg', '${HASH_5}', 1200, 'image/jpeg'
    );
  `);
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_corregir_identidad_excepcion('${pedido5}', 'Admin Test', '${persona3}', 'Intento de excepción innecesaria con mismo DNI');`), "f|USE_STANDARD_LINK");
  assert.equal(runAsServiceRole(`SELECT ok, persona_id FROM public.rav_corregir_identidad_excepcion('${pedido4}', 'Admin Test', '${persona2}', 'Error de tipeo en últimos dos dígitos verificado con comprobante');`), `t|${persona2}`);

  assert.equal(
    runPsqlSql(`SELECT dni, identidad_estado, identidad_verificada_por, (identidad_excepcion_motivo IS NOT NULL) FROM public.ravioles_pedidos WHERE id = '${pedido4}';`),
    "41000099|EXCEPCION_ADMIN|Admin Test|t",
  );
  assert.equal(runPsqlSql(`SELECT count(*) FROM public.ravioles_pedidos_eventos WHERE pedido_id = '${pedido4}' AND tipo = 'IDENTIDAD_EXCEPCION_ADMIN';`), "1");

  // Defensa en profundidad en rav_aprobar_pedido: si personas.dni diverge, bloquea acreditación
  runPsqlSql(`UPDATE public.personas SET dni = '41888888' WHERE id = '${persona1}';`);
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_aprobar_pedido('${pedido1}', 'Admin Test');`), "f|PERSONA_DNI_MISMATCH");
  runPsqlSql(`UPDATE public.personas SET dni = '41000001' WHERE id = '${persona1}';`);
  console.log("   ✔ Integridad de identidad, vinculación/alta estricta, excepción auditada y defensa en aprobación verificadas.\n");

  // ── BLOQUE 7: Doble aprobación concurrente real (2 conexiones paralelas) ─────
  console.log("7. Probando doble aprobación concurrente real con 2 conexiones PostgreSQL en paralelo...");
  const approveSql = `
    BEGIN;
    SET LOCAL ROLE service_role;
    SELECT ok, COALESCE(error_code,''), already_approved, COALESCE(movimiento_id::text,''), credito
    FROM public.rav_aprobar_pedido('${pedido1}', 'Admin Concurrencia');
    COMMIT;
  `;
  const [c1, c2] = await Promise.all([spawnPsql(approveSql), spawnPsql(approveSql)]);
  assert.equal(c1.ok, true, `Conexión 1 falló: ${c1.stderr}`);
  assert.equal(c2.ok, true, `Conexión 2 falló: ${c2.stderr}`);
  const r1 = c1.stdout.split("\n").pop().split("|");
  const r2 = c2.stdout.split("\n").pop().split("|");
  assert.equal(r1[0], "t");
  assert.equal(r2[0], "t");
  assert.equal(r1[3], r2[3], "Ambas conexiones deben devolver exactamente el mismo movimiento_id");
  assert.equal(r1[4], "24500");
  assert.equal(r2[4], "24500");
  assert.deepEqual([r1[2], r2[2]].sort(), ["f", "t"], "Exactamente una acredita (f) y la otra es idempotente (t)");

  assert.equal(runPsqlSql(`SELECT count(*), COALESCE(sum(importe),0) FROM public.saldos_movimientos WHERE persona_id = '${persona1}';`), "1|24500");
  assert.equal(runAsServiceRole(`SELECT ok, already_approved, credito, nuevo_saldo FROM public.rav_aprobar_pedido('${pedido4}', 'Admin Test');`), "t|f|14000|14000");

  assert.match(
    runPsqlSqlExpectError(`UPDATE public.ravioles_pedidos SET persona_id = '${persona2}' WHERE id = '${pedido1}';`),
    /RAVIOLES_PEDIDOS_APROBADO_IMMUTABLE/,
  );
  console.log("   ✔ Doble aprobación concurrente: 1 único crédito de $24.500 y protección post-aprobación verificados.\n");

  // ── BLOQUE 8: Rechazo, Reversión compensatoria, Retiro y no-regresión ────────
  console.log("8. Probando rechazo, reversión compensatoria, retiro y no-regresión de módulos previos...");
  assert.equal(runAsServiceRole(`SELECT ok, already_rejected FROM public.rav_rechazar_pedido('${pedido5}', 'Admin Test', 'Comprobante ilegible');`), "t|f");
  assert.equal(runAsServiceRole(`SELECT ok, already_rejected FROM public.rav_rechazar_pedido('${pedido5}', 'Admin Test', 'Comprobante ilegible');`), "t|t");
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_aprobar_pedido('${pedido5}', 'Admin Test');`), "f|ESTADO_INVALIDO");
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_rechazar_pedido('${pedido1}', 'Admin Test', 'No corresponde');`), "f|ESTADO_INVALIDO");
  assert.equal(runPsqlSql(`SELECT count(*) FROM public.saldos_movimientos WHERE persona_id = '${persona3}';`), "0");

  const pedido5Retry = runAsServiceRole(`
    SELECT ok, pedido_id FROM public.rav_registrar_pedido(
      '${HASH_6}', '2026-12', '41000003', '${persona3}', 'Vega', 'Elena', '3ra Etapa',
      1, 0, 'ravioles/1700000000006-ffffffffffffffffffffffff.jpg', '${HASH_5}', 1200, 'image/jpeg'
    );
  `).split("|");
  assert.equal(pedido5Retry[0], "t", "Debe permitir reintentar el comprobante tras un rechazo");

  // Retiro
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_registrar_retiro('${pedido2}', TRUE, 'Mesa Retiro', NULL);`), "f|PAGO_NO_APROBADO");
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_registrar_retiro('${pedido5}', TRUE, 'Mesa Retiro', NULL);`), "f|PAGO_NO_APROBADO");
  assert.match(
    runPsqlSqlExpectError(`UPDATE public.ravioles_pedidos SET estado_retiro = 'RETIRADO', retirado_at = now(), retiro_registrado_por = 'X' WHERE id = '${pedido2}';`),
    /ravioles_pedidos_retiro_pago_coherente/,
  );
  assert.equal(runAsServiceRole(`SELECT ok, sin_cambios FROM public.rav_registrar_retiro('${pedido1}', TRUE, 'Mesa Retiro', 'Retiró en mano');`), "t|f");
  assert.equal(runAsServiceRole(`SELECT ok, sin_cambios FROM public.rav_registrar_retiro('${pedido1}', TRUE, 'Mesa Retiro', 'Duplicado');`), "t|t");

  // Reversión bloqueada mientras el pedido figure como RETIRADO (evita estado REVERTIDO + RETIRADO inconsistente)
  assert.equal(
    runAsServiceRole(`SELECT ok, error_code FROM public.rav_revertir_aprobacion('${pedido1}', 'Admin Test', 'Intento con retiro activo');`),
    "f|RETIRO_YA_REGISTRADO",
    "Debe bloquear reversión directa mientras estado_retiro sea RETIRADO",
  );

  // Al anular retiro, ya puede continuar el flujo de reversión
  assert.equal(runAsServiceRole(`SELECT ok, sin_cambios FROM public.rav_registrar_retiro('${pedido1}', FALSE, 'Mesa Retiro', 'Error de marca');`), "t|f");

  // Reversión: saldo insuficiente -> bloquea; saldo suficiente -> movimiento compensatorio; repetida -> idempotente
  runAsServiceRole(`SELECT * FROM public.campa_registrar_movimiento_saldo('${persona1}', 'DEBITO', 10000, 'Uso parcial en campamento', 'CAMPAMENTO', 'Tesoreria', 'test:debito:parcial:1');`);
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_revertir_aprobacion('${pedido1}', 'Admin Test', 'Comprobante anulado por banco');`), "f|SALDO_INSUFFICIENT_BALANCE_FOR_REVERSAL");

  runAsServiceRole(`SELECT * FROM public.campa_registrar_movimiento_saldo('${persona1}', 'CREDITO', 10000, 'Ajuste devolución prueba', 'OTRO', 'Tesoreria', 'test:credito:ajuste:1');`);
  const rev1 = runAsServiceRole(`SELECT ok, already_reverted, COALESCE(reversion_movimiento_id::text,''), nuevo_saldo FROM public.rav_revertir_aprobacion('${pedido1}', 'Admin Test', 'Comprobante anulado por banco');`).split("|");
  assert.equal(rev1[0], "t");
  assert.equal(rev1[1], "f");
  assert.equal(rev1[2].length, 36);
  assert.equal(rev1[3], "0");

  assert.equal(runAsServiceRole(`SELECT ok, already_reverted FROM public.rav_revertir_aprobacion('${pedido1}', 'Admin Test', 'Reintento');`), "t|t");
  assert.equal(runAsServiceRole(`SELECT ok, error_code FROM public.rav_registrar_retiro('${pedido1}', TRUE, 'Mesa Retiro', NULL);`), "f|PAGO_NO_APROBADO");

  // Sincronización cuando el movimiento ya fue revertido directamente desde el panel de Saldos (pedido4)
  const mov4 = runPsqlSql(`SELECT movimiento_saldo_id FROM public.ravioles_pedidos WHERE id = '${pedido4}';`);
  const directRev = runAsServiceRole(`SELECT ok, movimiento_id FROM public.campa_revertir_movimiento_saldo('${mov4}', 'Tesoreria Saldos', 'Reversión directa desde panel saldos', 'rev:${mov4}');`).split("|");
  assert.equal(directRev[0], "t");
  const syncRev4 = runAsServiceRole(`SELECT ok, already_reverted, reversion_movimiento_id FROM public.rav_revertir_aprobacion('${pedido4}', 'Admin Ravioles', 'Sincronizar reversión');`).split("|");
  assert.equal(syncRev4[0], "t");
  assert.equal(syncRev4[1], "f");
  assert.equal(syncRev4[2], directRev[1], "Debe enlazar el movimiento compensatorio existente sin crear otro");
  assert.equal(runPsqlSql(`SELECT count(*) FROM public.saldos_movimientos WHERE persona_id = '${persona2}';`), "2");

  // ── BLOQUE 9: Concurrencia real en aprobación vs rechazo, doble reversión y doble retiro ──
  console.log("9. Probando concurrencia real (aprobación vs rechazo, doble reversión, doble retiro y consistencia de bitácora)...");

  // 9A. Concurrencia aprobación vs rechazo sobre un mismo pedido PENDIENTE (pedidoSinEtapa)
  const [raceAppr, raceRej] = await Promise.all([
    spawnPsql(`BEGIN; SET LOCAL ROLE service_role; SELECT ok, COALESCE(error_code,'') FROM public.rav_aprobar_pedido('${pedidoSinEtapa}', 'Admin Race A'); COMMIT;`),
    spawnPsql(`BEGIN; SET LOCAL ROLE service_role; SELECT ok, COALESCE(error_code,'') FROM public.rav_rechazar_pedido('${pedidoSinEtapa}', 'Admin Race B', 'Rechazo concurrente'); COMMIT;`),
  ]);
  assert.equal(raceAppr.ok, true);
  assert.equal(raceRej.ok, true);
  const resAppr = raceAppr.stdout.split("\n").pop().split("|");
  const resRej = raceRej.stdout.split("\n").pop().split("|");
  assert.deepEqual([resAppr[0], resRej[0]].sort(), ["f", "t"], "Solo una operación (aprobar o rechazar) debe ganar");
  const finalRaceEstado = runPsqlSql(`SELECT estado_pago FROM public.ravioles_pedidos WHERE id = '${pedidoSinEtapa}';`);
  const raceMovCount = Number(runPsqlSql(`SELECT count(*) FROM public.saldos_movimientos WHERE persona_id = '${personaSinEtapa}';`));
  if (finalRaceEstado === "APROBADO") {
    assert.equal(raceMovCount, 1);
  } else {
    assert.equal(finalRaceEstado, "RECHAZADO");
    assert.equal(raceMovCount, 0);
  }

  // 9B. Concurrencia doble retiro + doble reversión sobre un pedido recién aprobado (pedido2)
  assert.equal(runAsServiceRole(`SELECT ok FROM public.rav_aprobar_pedido('${pedido2}', 'Admin Test');`), "t");
  const retiroSql = `BEGIN; SET LOCAL ROLE service_role; SELECT ok, sin_cambios FROM public.rav_registrar_retiro('${pedido2}', TRUE, 'Mesa Paralela', 'Entrega'); COMMIT;`;
  const [retA, retB] = await Promise.all([spawnPsql(retiroSql), spawnPsql(retiroSql)]);
  assert.equal(retA.ok && retB.ok, true);
  const retAOut = retA.stdout.split("\n").pop().split("|");
  const retBOut = retB.stdout.split("\n").pop().split("|");
  assert.deepEqual([retAOut[1], retBOut[1]].sort(), ["f", "t"], "Doble retiro concurrente: exactamente 1 cambio y 1 sin_cambios");
  assert.equal(runPsqlSql(`SELECT count(*) FROM public.ravioles_pedidos_eventos WHERE pedido_id = '${pedido2}' AND tipo = 'RETIRO_CONFIRMADO';`), "1");

  // Deshacer retiro y probar doble reversión concurrente en paralelo
  assert.equal(runAsServiceRole(`SELECT ok FROM public.rav_registrar_retiro('${pedido2}', FALSE, 'Mesa Paralela', 'Deshacer para reversión');`), "t");
  const revSql = `BEGIN; SET LOCAL ROLE service_role; SELECT ok, already_reverted, COALESCE(reversion_movimiento_id::text,'') FROM public.rav_revertir_aprobacion('${pedido2}', 'Admin Rev Paralela', 'Reversión concurrente'); COMMIT;`;
  const [revA, revB] = await Promise.all([spawnPsql(revSql), spawnPsql(revSql)]);
  assert.equal(revA.ok && revB.ok, true);
  const revAOut = revA.stdout.split("\n").pop().split("|");
  const revBOut = revB.stdout.split("\n").pop().split("|");
  assert.equal(revAOut[0], "t");
  assert.equal(revBOut[0], "t");
  assert.equal(revAOut[2], revBOut[2], "Ambas reversiones concurrentes deben devolver el mismo movimiento compensatorio");
  assert.deepEqual([revAOut[1], revBOut[1]].sort(), ["f", "t"], "Exactamente 1 revierte y 1 es idempotente");
  assert.equal(runPsqlSql(`SELECT count(*) FROM public.ravioles_pedidos_eventos WHERE pedido_id = '${pedido2}' AND tipo = 'REVERTIDO';`), "1");

  // 9C. Concurrencia revertir vs retirar sobre pedido3 (aprobado): mutuamente excluyentes
  assert.equal(runAsServiceRole(`SELECT ok FROM public.rav_aprobar_pedido('${pedido3}', 'Admin Test');`), "t");
  const [raceRev3, raceRet3] = await Promise.all([
    spawnPsql(`BEGIN; SET LOCAL ROLE service_role; SELECT ok, COALESCE(error_code,'') FROM public.rav_revertir_aprobacion('${pedido3}', 'Admin Rev3', 'Reversión paralela'); COMMIT;`),
    spawnPsql(`BEGIN; SET LOCAL ROLE service_role; SELECT ok, COALESCE(error_code,'') FROM public.rav_registrar_retiro('${pedido3}', TRUE, 'Mesa Ret3', 'Entrega paralela'); COMMIT;`),
  ]);
  assert.equal(raceRev3.ok && raceRet3.ok, true);
  const state3 = runPsqlSql(`SELECT estado_pago, estado_retiro FROM public.ravioles_pedidos WHERE id = '${pedido3}';`);
  assert.ok(
    state3 === "REVERTIDO|PENDIENTE" || state3 === "APROBADO|RETIRADO",
    `Estado inconsistente tras carrera revertir vs retirar: ${state3}`,
  );
  console.log("   ✔ Concurrencia aprobación/rechazo, doble retiro, doble reversión y exclusión reversión/retiro verificadas.\n");

  // No-regresión de funciones existentes en la misma BD (Bajas y Galerías Privadas)
  const ins3 = runPsqlSql("SELECT id FROM public.inscriptos WHERE dni = '41000003';");
  assert.equal(runAsServiceRole(`SELECT ok FROM public.campa_dar_de_baja_inscripto('${ins3}', 'Coord 3ra', 'Prueba no-regresión', 'EFECTIVO', '3');`), "t");
  const ins1 = runPsqlSql("SELECT id FROM public.inscriptos WHERE dni = '41000001';");
  assert.equal(
    runAsServiceRole(`
      SELECT galeria_id IS NOT NULL FROM public.campa_crear_galeria_comprobantes(
        'slug_prueba_no_regresion_12345678',
        'Galería No Regresión',
        'scrypt$salt$hash',
        'Admin General',
        ARRAY['${ins1}'::uuid],
        '[]'::jsonb
      );
    `),
    "t",
  );

  console.log("   ✔ Rechazo, reversión compensatoria, sincronización, retiro y no-regresión verificados.\n");
  console.log("==========================================================================");
  console.log("RESULTADO FINAL: TODOS LOS BLOQUES POSTGRESQL 16 REAL PASARON (9/9 PASS)");
  console.log("==========================================================================");
}

main().catch((err) => {
  console.error("\n❌ FALLÓ LA SUITE DE INTEGRACIÓN POSTGRESQL RAVIOLES:");
  console.error(err);
  process.exit(1);
});
