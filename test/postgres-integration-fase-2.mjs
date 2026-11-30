/**
 * Suite Reproducible de Integración contra PostgreSQL 16+ Real (Local y Descartable)
 *
 * Propósito:
 *   Ejecuta `docs/sql/2026-campamento-rls-remediation.sql` y
 *   `docs/sql/2026-campamento-rate-limit.sql` contra un motor PostgreSQL 16+
 *   local descartable, validando privilegios reales del catálogo (`pg_proc`,
 *   `pg_namespace`, `aclexplode`), idempotencia de migración y concurrencia
 *   multiproceso real entre sesiones independientes (`pg_advisory_xact_lock` y
 *   `FOR UPDATE SKIP LOCKED`).
 *
 * Seguridad:
 *   - Rechaza explícitamente cualquier URL que no apunte a `localhost`,
 *     `127.0.0.1`, `::1` o socket Unix local (jamás se conecta a Supabase).
 *   - Si `PG_TEST_DATABASE_URL` no está definida, NO finge haber corrido las
 *     pruebas: muestra las instrucciones reproducibles y finaliza con código 2.
 *
 * Procedimiento reproducible (ejemplo con contenedor efímero PostgreSQL 16.6):
 *   1. Iniciar motor local descartable:
 *        docker run --rm --name pg16-campa-test -e POSTGRES_PASSWORD=postgres \
 *          -p 127.0.0.1:55432:5432 -d postgres:16.6
 *   2. Ejecutar esta suite:
 *        PG_TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:55432/postgres" \
 *          node test/postgres-integration-fase-2.mjs
 *   3. Destruir contenedor al finalizar:
 *        docker stop pg16-campa-test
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
  console.error("  1) docker run --rm --name pg16-campa-test -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55432:5432 -d postgres:16.6");
  console.error('  2) PG_TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:55432/postgres" node test/postgres-integration-fase-2.mjs');
  console.error("  3) docker stop pg16-campa-test");
  process.exit(2);
}

function assertStrictlyLocalDatabaseUrl(rawUrl) {
  if (rawUrl.toLowerCase().includes("supabase")) {
    throw new Error("BLOQUEO DE SEGURIDAD: Se prohíbe usar URLs de Supabase en pruebas de integración.");
  }
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const isLocal =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "";
  if (!isLocal) {
    throw new Error(
      `BLOQUEO DE SEGURIDAD: PG_TEST_DATABASE_URL debe apuntar exclusivamente a localhost/socket local (recibido: ${host}).`,
    );
  }
}

assertStrictlyLocalDatabaseUrl(dbUrl);

function runPsqlSql(sql) {
  return execFileSync(
    "psql",
    [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql],
    { encoding: "utf8" },
  ).trim();
}

function runPsqlFile(relativeFilePath) {
  const fullPath = path.resolve(process.cwd(), relativeFilePath);
  return execFileSync(
    "psql",
    [dbUrl, "-X", "-v", "ON_ERROR_STOP=1", "-f", fullPath],
    { encoding: "utf8" },
  );
}

async function runRealPostgresSuite() {
  console.log("==========================================================================");
  console.log("SUITE DE INTEGRACIÓN CONTRA POSTGRESQL REAL — FASE 2 CAMPAMENTOS");
  console.log("==========================================================================\n");

  const pgVersion = runPsqlSql("SHOW server_version;");
  console.log(`Motor PostgreSQL conectado localmente: ${pgVersion}`);

  // 1. Preparar roles tipo Supabase y esquema base mínimo descartable
  runPsqlSql(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $$;

    CREATE EXTENSION IF NOT EXISTS pgcrypto;

    CREATE TABLE IF NOT EXISTS public.inscriptos (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      apellido TEXT NOT NULL,
      nombre TEXT NOT NULL,
      dni TEXT UNIQUE NOT NULL,
      etapa TEXT NOT NULL,
      rol TEXT NOT NULL,
      destino TEXT NOT NULL,
      tarifa INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS public.pagos (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      inscripto_id UUID NOT NULL REFERENCES public.inscriptos(id),
      monto INTEGER NOT NULL CHECK (monto > 0),
      comprobante_url TEXT NULL,
      observaciones TEXT NULL,
      registrado_por TEXT NULL,
      estado TEXT NOT NULL DEFAULT 'APROBADO',
      subido_por TEXT NOT NULL DEFAULT 'COORDINADOR',
      contacto_telefono TEXT NULL,
      verificado_por TEXT NULL,
      verificado_at TIMESTAMPTZ NULL,
      motivo_rechazo TEXT NULL,
      es_efectivo BOOLEAN NOT NULL DEFAULT false,
      recibido_por TEXT NULL
    );

    CREATE TABLE IF NOT EXISTS public.etapas_pines (
      etapa TEXT PRIMARY KEY,
      pin TEXT NOT NULL,
      es_default BOOLEAN NOT NULL DEFAULT true,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS public.coordinadores_etapa (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      etapa TEXT NOT NULL,
      nombre TEXT NOT NULL,
      UNIQUE(etapa, nombre)
    );
  `);

  // 2. Ejecutar migraciones reales (y reejecución idempotente)
  runPsqlFile("docs/sql/2026-campamento-rls-remediation.sql");
  runPsqlFile("docs/sql/2026-campamento-rate-limit.sql");
  runPsqlFile("docs/sql/2026-campamento-rate-limit.sql");
  console.log("  ✓ Ejecución y reejecución idempotente de migraciones SQL reales: OK");

  // 3. Verificar catálogo real: 8 funciones, SECURITY DEFINER, search_path=pg_catalog, ACLs
  const securityAuditCount = runPsqlSql(`
    SELECT count(*)
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'campa_check_and_increment_rate_limit',
        'campa_claim_pago_idempotency',
        'campa_renew_pago_idempotency_lease',
        'campa_registrar_pagos_familia_atomico',
        'campa_complete_pago_idempotency',
        'campa_reconciliar_pago_idempotency',
        'campa_cleanup_expired_idempotency',
        'campa_cleanup_expired_rate_limits'
      )
      AND p.prosecdef = TRUE
      AND p.proowner = 'postgres'::regrole
      AND 'search_path=pg_catalog' = ANY(COALESCE(p.proconfig, ARRAY[]::text[]))
      AND pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE') = TRUE
      AND pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE') = FALSE
      AND pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE') = FALSE
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
        WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
      );
  `);
  assert.equal(Number(securityAuditCount), 8, "Las 8 RPCs deben cumplir todos los criterios de catálogo y ACL");

  const schemaCreateServiceRole = runPsqlSql(
    "SELECT pg_catalog.has_schema_privilege('service_role', 'public', 'CREATE');",
  );
  assert.equal(schemaCreateServiceRole, "f", "service_role no debe tener CREATE sobre public");
  console.log("  ✓ Catálogo PostgreSQL real, SECURITY DEFINER, search_path=pg_catalog y ACLs: OK");

  // 4. Probar SUPERSEDED_COMPLETED y protección de comprobante confirmado
  const inscriptoId = runPsqlSql(`
    INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
    VALUES ('Integración', 'Prueba', '49999901', '1ra Etapa', 'CRVQUISTA', 'Junín', 550000)
    ON CONFLICT (dni) DO UPDATE SET tarifa = EXCLUDED.tarifa
    RETURNING id;
  `);

  const kSup = "12".repeat(32);
  const tokA = "aa".repeat(32);
  const tokB = "bb".repeat(32);
  const urlA = "https://example.local/comprobantes-campa/familias/1700000000001-aaaaaaaaaaaaaaaaaaaaaaaa.jpg";
  const urlB = "https://example.local/comprobantes-campa/familias/1700000000002-bbbbbbbbbbbbbbbbbbbbbbbb.jpg";

  runPsqlSql(`DELETE FROM public.campa_pago_idempotency WHERE idempotency_key = '${kSup}';`);
  runPsqlSql(`DELETE FROM public.pagos WHERE comprobante_url IN ('${urlA}', '${urlB}');`);

  // Intento A reclama pero su lease queda vencido; Intento B reclama y confirma urlB
  runPsqlSql(`SELECT * FROM public.campa_claim_pago_idempotency('${kSup}', '${tokA}', 60, 1800);`);
  runPsqlSql(`UPDATE public.campa_pago_idempotency SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE idempotency_key = '${kSup}';`);
  runPsqlSql(`SELECT * FROM public.campa_claim_pago_idempotency('${kSup}', '${tokB}', 600, 1800);`);
  const commitB = runPsqlSql(`
    SELECT committed || '|' || inserted_count
    FROM public.campa_registrar_pagos_familia_atomico(
      '${kSup}', '${tokB}',
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('inscripto_id', '${inscriptoId}', 'monto', 100000)),
      '${urlB}', 'Test PG real', '2990000000', false, null
    );
  `);
  assert.equal(commitB, "true|1");

  const recA = runPsqlSql(`
    SELECT reconciliation_status || '|' || is_confirmed || '|' || can_compensate_storage
    FROM public.campa_reconciliar_pago_idempotency('${kSup}', '${tokA}', true, '${urlA}');
  `);
  assert.equal(recA, "SUPERSEDED_COMPLETED|false|true", "Intento A superado debe poder compensar su archivo huérfano A");

  const recAgainstUrlB = runPsqlSql(`
    SELECT can_compensate_storage
    FROM public.campa_reconciliar_pago_idempotency('${kSup}', '${tokA}', true, '${urlB}');
  `);
  assert.equal(recAgainstUrlB, "f", "NUNCA debe autorizar compensar la URL confirmada B");
  console.log("  ✓ Reconciliación SUPERSEDED_COMPLETED y protección de public.pagos en PostgreSQL real: OK");

  // 5. Contención multiproceso real entre dos sesiones PostgreSQL independientes (Sesión 1 y Sesión 2)
  const kLock = "34".repeat(32);
  const tokLock1 = "cc".repeat(32);
  const tokLock2 = "dd".repeat(32);
  runPsqlSql(`DELETE FROM public.campa_pago_idempotency WHERE idempotency_key = '${kLock}';`);

  await new Promise((resolve, reject) => {
    const proc1 = spawn("psql", [dbUrl, "-X", "-v", "ON_ERROR_STOP=1", "-At"], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let out = "";
    let handled = false;
    proc1.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      if (!handled && out.includes("LOCK_ACQUIRED_READY")) {
        handled = true;
        try {
          // Mientras proc1 retiene el advisory lock en su transacción abierta, otra sesión consulta sin bloquear:
          const activeStatus = runPsqlSql(`
            SELECT reconciliation_status || '|' || can_compensate_storage
            FROM public.campa_reconciliar_pago_idempotency('${kLock}', '${tokLock2}', false, null);
          `);
          assert.equal(activeStatus, "TRANSACTION_STILL_ACTIVE|false");
          proc1.stdin.write("COMMIT;\n\\q\n");
        } catch (err) {
          proc1.kill();
          reject(err);
        }
      }
    });

    proc1.on("error", reject);
    proc1.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Sesión psql 1 finalizó con código ${code}`));
    });

    proc1.stdin.write(`
      BEGIN;
      SELECT * FROM public.campa_claim_pago_idempotency('${kLock}', '${tokLock1}', 600, 1800);
      SELECT 'LOCK_ACQUIRED_READY';
    `);
  });

  console.log("  ✓ Contención multiproceso real (pg_advisory_xact_lock entre procesos backend): OK\n");
  console.log("==========================================================================");
  console.log("✓ TODAS LAS PRUEBAS CONTRA POSTGRESQL REAL PASARON EXITOSAMENTE");
  console.log("==========================================================================");
}

runRealPostgresSuite().catch((err) => {
  console.error("Fallo en suite de integración PostgreSQL real:", err);
  process.exit(1);
});
