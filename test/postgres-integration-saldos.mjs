/**
 * Suite Reproducible de Integración contra PostgreSQL 16+ Real (Local y Descartable)
 * para Identidad (`public.personas`), Saldos a Favor (`public.saldos_movimientos`)
 * e Importación de Lotes (`docs/sql/2026-campamento-saldos-favor.sql`).
 *
 * Seguridad:
 *   - Rechaza cualquier URL que no apunte estrictamente a localhost / 127.0.0.1 / ::1.
 *   - Nunca se conecta a Supabase.
 *   - Usa exclusivamente datos sintéticos (cero PII real).
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";

const dbUrl = process.env.PG_TEST_DATABASE_URL?.trim() || "";

if (!dbUrl) {
  console.error("INTEGRACIÓN POSTGRESQL REAL NO EJECUTADA: falta PG_TEST_DATABASE_URL");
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
  return execFileSync(psqlBin, [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], {
    encoding: "utf8",
  }).trim();
}

function runPsqlSqlExpectError(sql) {
  try {
    execFileSync(psqlBin, [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    return String(err.stderr || err.message || "");
  }
  throw new Error(`Se esperaba un error SQL pero la consulta tuvo éxito: ${sql}`);
}

function runPsqlFile(relativeFilePath) {
  const fullPath = path.resolve(process.cwd(), relativeFilePath);
  return execFileSync(psqlBin, [dbUrl, "-X", "-v", "ON_ERROR_STOP=1", "-f", fullPath], {
    encoding: "utf8",
  });
}

function spawnPsql(sql) {
  return new Promise((resolve) => {
    const child = spawn(psqlBin, [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      resolve({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

console.log("==========================================================================");
console.log("INTEGRACIÓN POSTGRESQL 16 REAL — SALDOS A FAVOR E IMPORTACIÓN");
console.log("==========================================================================\n");

console.log("1. Preparando roles, tablas base e inscriptos de prueba (incluyendo DNI ambiguo y malformado)...");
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
    comprobante_url TEXT,
    observaciones TEXT,
    registrado_por TEXT,
    estado TEXT NOT NULL DEFAULT 'PENDIENTE'
  );

  CREATE TABLE IF NOT EXISTS public.etapas_pines (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    etapa TEXT NOT NULL UNIQUE,
    pin TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS public.coordinadores_etapa (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    etapa TEXT NOT NULL,
    nombre TEXT NOT NULL
  );

  -- Caso A: DNI válido único
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Pérez', 'Sofía', '40000001', '4ta Etapa', 'CRVQUISTA', 'Regina', 550000)
  ON CONFLICT (dni) DO NOTHING;

  -- Caso B: DNIs ambiguos (dos filas con distinto formato que normalizan al mismo DNI 40000099)
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES
    ('AmbiguoUno', 'Test', '40.000.099', '1ra Etapa', 'CRVQUISTA', 'Junín', 550000),
    ('AmbiguoDos', 'Test', '40000099', '2da Etapa', 'CRVQUISTA', 'Junín', 550000)
  ON CONFLICT (dni) DO NOTHING;

  -- Caso C: DNI malformado (notación científica)
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Cientifico', 'Test', '4.000001E+7', '3ra Etapa', 'CRVQUISTA', 'Junín', 550000)
  ON CONFLICT (dni) DO NOTHING;
`);

console.log("2. Aplicando migraciones base + 2026-campamento-saldos-favor.sql (y re-ejecución idempotente)...");
runPsqlFile("docs/sql/2026-campamento-rls-remediation.sql");
runPsqlFile("docs/sql/2026-campamento-bajas-devoluciones.sql");
runPsqlFile("docs/sql/2026-campamento-saldos-favor.sql");
// Segunda ejecución para confirmar idempotencia total
runPsqlFile("docs/sql/2026-campamento-saldos-favor.sql");
console.log("  ✓ Migración aplicada e idempotente.");

console.log("3. Verificando backfill seguro (únicos vinculados, ambiguos y malformados en NULL) y trigger sin sobrescritura...");
const backfillOk = runPsqlSql(`
  SELECT p.dni || '|' || (i.persona_id = p.id)::text
  FROM public.inscriptos i
  JOIN public.personas p ON p.id = i.persona_id
  WHERE i.dni = '40000001';
`);
assert.equal(backfillOk, "40000001|true");

// Ambiguos y malformados deben quedar con persona_id NULL y sin persona creada
const ambiguosCheck = runPsqlSql(`
  SELECT
    (SELECT count(*) FROM public.inscriptos WHERE dni IN ('40.000.099', '40000099', '4.000001E+7') AND persona_id IS NULL)::text || '|' ||
    (SELECT count(*) FROM public.personas WHERE dni IN ('40000099', '40000017'))::text;
`);
assert.equal(ambiguosCheck, "3|0");

// Nueva inserción crea persona nueva con DNI normalizado
const triggerNew = runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Gómez', 'Mateo', '40.000.002', '5ta Etapa', 'ANIMADOR', 'Regina', 450000);
  SELECT p.dni || '|' || p.apellido || '|' || p.nombre || '|' || (i.persona_id = p.id)::text
  FROM public.inscriptos i
  JOIN public.personas p ON p.id = i.persona_id
  WHERE i.dni = '40.000.002';
`);
assert.equal(triggerNew, "40000002|Gómez|Mateo|true");

// Trigger NO debe sobrescribir datos personales de una persona ya existente
const triggerNoOverwrite = runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('OtroApellidoDistinto', 'OtroNombre', '40.000.001', '7ma Etapa', 'ANIMADOR', 'Junín', 450000);
  SELECT p.apellido || '|' || p.nombre || '|' || COALESCE(p.etapa_referencia, '') || '|' ||
    (SELECT count(*) FROM public.personas WHERE dni = '40000001')::text
  FROM public.personas p
  WHERE p.dni = '40000001';
`);
assert.equal(triggerNoOverwrite, "Pérez|Sofía|4ta Etapa|1");
console.log("  ✓ Backfill seguro, exclusión de ambiguos/malformados y no-sobrescritura verificados.");

console.log("4. Verificando RLS, FORCE RLS y privilegios estrictos de tabla y RPC...");
const rlsStatus = runPsqlSql(`
  SELECT relname || ':' || relrowsecurity::text || ':' || relforcerowsecurity::text
  FROM pg_class
  WHERE relname IN ('personas', 'saldos_movimientos')
  ORDER BY relname;
`);
assert.equal(rlsStatus, "personas:true:true\nsaldos_movimientos:true:true");

const privsCheck = runPsqlSql(`
  SELECT
    has_table_privilege('anon', 'public.personas', 'SELECT')::text || '|' ||
    has_table_privilege('authenticated', 'public.personas', 'SELECT')::text || '|' ||
    has_table_privilege('anon', 'public.saldos_movimientos', 'SELECT')::text || '|' ||
    has_table_privilege('authenticated', 'public.saldos_movimientos', 'SELECT')::text || '|' ||
    has_table_privilege('service_role', 'public.personas', 'DELETE')::text || '|' ||
    has_table_privilege('service_role', 'public.saldos_movimientos', 'UPDATE')::text || '|' ||
    has_table_privilege('service_role', 'public.saldos_movimientos', 'DELETE')::text || '|' ||
    has_table_privilege('service_role', 'public.saldos_movimientos', 'INSERT')::text;
`);
assert.equal(privsCheck, "false|false|false|false|false|false|false|true");

const rpcPrivs = runPsqlSql(`
  SELECT proname || ':' || prosecdef::text || ':' ||
    COALESCE(array_to_string(proconfig, ','), '') || ':' ||
    has_function_privilege('anon', oid, 'EXECUTE')::text || ':' ||
    has_function_privilege('authenticated', oid, 'EXECUTE')::text || ':' ||
    has_function_privilege('service_role', oid, 'EXECUTE')::text
  FROM pg_proc
  WHERE proname IN (
    'campa_registrar_movimiento_saldo',
    'campa_revertir_movimiento_saldo',
    'campa_importar_lote_saldos'
  )
  ORDER BY proname;
`);
assert.equal(
  rpcPrivs,
  [
    "campa_importar_lote_saldos:true:search_path=pg_catalog:false:false:true",
    "campa_registrar_movimiento_saldo:true:search_path=pg_catalog:false:false:true",
    "campa_revertir_movimiento_saldo:true:search_path=pg_catalog:false:false:true",
  ].join("\n"),
);
console.log("  ✓ RLS, FORCE RLS y hardening de privilegios verificados.");

console.log("5. Verificando créditos, débitos, saldo insuficiente, idempotencia e inmutabilidad física...");
const persona1Id = runPsqlSql(`SELECT id FROM public.personas WHERE dni = '40000001';`);
const persona2Id = runPsqlSql(`SELECT id FROM public.personas WHERE dni = '40000002';`);

const cred1 = runPsqlSql(`
  SELECT ok::text || '|' || COALESCE(error_code, '') || '|' || already_existed::text || '|' || movimiento_id || '|' || nuevo_saldo
  FROM public.campa_registrar_movimiento_saldo(
    '${persona1Id}'::uuid, 'CREDITO', 25000, 'Ganancia ravioles', 'VENTA_RAVIOLES', 'Admin', 'idem-key-0001', 'ref-1', '{}'::jsonb
  );
`);
const [ok1, err1, existed1, mov1Id, saldo1] = cred1.split("|");
assert.equal(ok1, "true");
assert.equal(err1, "");
assert.equal(existed1, "false");
assert.equal(saldo1, "25000");

// Idempotencia: repetir misma idempotency_key no duplica
const cred1Dup = runPsqlSql(`
  SELECT ok::text || '|' || already_existed::text || '|' || movimiento_id || '|' || nuevo_saldo
  FROM public.campa_registrar_movimiento_saldo(
    '${persona1Id}'::uuid, 'CREDITO', 25000, 'Ganancia ravioles', 'VENTA_RAVIOLES', 'Admin', 'idem-key-0001', 'ref-1', '{}'::jsonb
  );
`);
assert.equal(cred1Dup, `true|true|${mov1Id}|25000`);

// Inmutabilidad: intentar UPDATE o DELETE en saldos_movimientos falla incluso como postgres
const errUpd = runPsqlSqlExpectError(
  `UPDATE public.saldos_movimientos SET importe = 1 WHERE id = '${mov1Id}'::uuid;`,
);
assert.match(errUpd, /SALDOS_MOVIMIENTOS_IMMUTABLE/i);
const errDel = runPsqlSqlExpectError(
  `DELETE FROM public.saldos_movimientos WHERE id = '${mov1Id}'::uuid;`,
);
assert.match(errDel, /SALDOS_MOVIMIENTOS_IMMUTABLE/i);

// Débito válido y débito mayor al saldo rechazado
const debOk = runPsqlSql(`
  SELECT ok::text || '|' || nuevo_saldo FROM public.campa_registrar_movimiento_saldo(
    '${persona1Id}'::uuid, 'DEBITO', 5000, 'Uso parcial', 'CAMPAMENTO', 'Admin', 'idem-key-0002', NULL, '{}'::jsonb
  );
`);
assert.equal(debOk, "true|20000");

const debInsuf = runPsqlSql(`
  SELECT ok::text || '|' || COALESCE(error_code, '') || '|' || nuevo_saldo FROM public.campa_registrar_movimiento_saldo(
    '${persona1Id}'::uuid, 'DEBITO', 20001, 'Exceso', 'CAMPAMENTO', 'Admin', 'idem-key-0003', NULL, '{}'::jsonb
  );
`);
assert.equal(debInsuf, "false|INSUFFICIENT_BALANCE|20000");
console.log("  ✓ Créditos, débitos, idempotencia e inmutabilidad verificados.");

console.log("6. Verificando concurrencia real (2 conexiones intentando debitar $15.000 sobre $20.000)...");
const [c1, c2] = await Promise.all([
  spawnPsql(`
    SELECT ok::text || '|' || COALESCE(error_code, '') || '|' || nuevo_saldo
    FROM public.campa_registrar_movimiento_saldo(
      '${persona1Id}'::uuid, 'DEBITO', 15000, 'Débito concurrente A', 'CAMPAMENTO', 'Admin', 'idem-conc-0001', NULL, '{}'::jsonb
    );
  `),
  spawnPsql(`
    SELECT ok::text || '|' || COALESCE(error_code, '') || '|' || nuevo_saldo
    FROM public.campa_registrar_movimiento_saldo(
      '${persona1Id}'::uuid, 'DEBITO', 15000, 'Débito concurrente B', 'CAMPAMENTO', 'Admin', 'idem-conc-0002', NULL, '{}'::jsonb
    );
  `),
]);
assert.equal(c1.ok, true);
assert.equal(c2.ok, true);
const results = [c1.stdout, c2.stdout].sort();
assert.deepEqual(results, ["false|INSUFFICIENT_BALANCE|5000", "true||5000"]);
console.log("  ✓ Serialización FOR UPDATE bajo concurrencia real verificada (saldo final = 5000, nunca negativo).");

console.log("7. Verificando reversión compensatoria, trazabilidad y bloqueos...");
// Saldo actual persona1 es 5000, intentar revertir crédito de 25000 -> debe fallar
const revInsuf = runPsqlSql(`
  SELECT ok::text || '|' || COALESCE(error_code, '') || '|' || nuevo_saldo
  FROM public.campa_revertir_movimiento_saldo('${mov1Id}'::uuid, 'Admin', 'Error de prueba', 'rev-key-0001');
`);
assert.equal(revInsuf, "false|INSUFFICIENT_BALANCE_FOR_REVERSAL|5000");

// Revertir el débito de 15000 que tuvo éxito -> saldo vuelve a 20000
const deb15Id = runPsqlSql(`
  SELECT id FROM public.saldos_movimientos
  WHERE persona_id = '${persona1Id}'::uuid AND tipo = 'DEBITO' AND importe = 15000
  LIMIT 1;
`);
const revOk = runPsqlSql(`
  SELECT ok::text || '|' || movimiento_id || '|' || nuevo_saldo
  FROM public.campa_revertir_movimiento_saldo('${deb15Id}'::uuid, 'Admin', 'Anulación de uso', 'rev-key-0002');
`);
const [revOkFlag, revId, saldoPostRev] = revOk.split("|");
assert.equal(revOkFlag, "true");
assert.equal(saldoPostRev, "20000");

// Trazabilidad: verificar reversion_de_id y metadata en el movimiento compensatorio
const traceCheck = runPsqlSql(`
  SELECT tipo || '|' || importe::text || '|' || (reversion_de_id = '${deb15Id}'::uuid)::text || '|' || (metadata ->> 'reversion_motivo')
  FROM public.saldos_movimientos
  WHERE id = '${revId}'::uuid;
`);
assert.equal(traceCheck, "CREDITO|15000|true|Anulación de uso");

// Doble reversión del mismo movimiento -> ALREADY_REVERSED
const doubleRev = runPsqlSql(`
  SELECT ok::text || '|' || COALESCE(error_code, '')
  FROM public.campa_revertir_movimiento_saldo('${deb15Id}'::uuid, 'Admin', 'Otro intento', 'rev-key-0003');
`);
assert.equal(doubleRev, "false|ALREADY_REVERSED");

// Revertir una reversión -> CANNOT_REVERT_REVERSAL
const revOfRev = runPsqlSql(`
  SELECT ok::text || '|' || COALESCE(error_code, '')
  FROM public.campa_revertir_movimiento_saldo('${revId}'::uuid, 'Admin', 'Revertir reversión', 'rev-key-0004');
`);
assert.equal(revOfRev, "false|CANNOT_REVERT_REVERSAL");
console.log("  ✓ Reversión compensatoria, trazabilidad y bloqueos verificados.");

console.log("8. Verificando importación en lote (rollback completo ante error + idempotencia en re-importación)...");
const badBatchJson = JSON.stringify([
  {
    persona_id: persona2Id,
    importe: 10000,
    concepto: "Ravioles fila 1",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles:2026-05:1",
    idempotency_key: "ravioles:2026-05:batch-fail:1",
    metadata: {},
  },
  {
    persona_id: "00000000-0000-4000-8000-000000000000", // Inexistente -> dispara rollback
    importe: 5000,
    concepto: "Ravioles fila 2 inválida",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles:2026-05:2",
    idempotency_key: "ravioles:2026-05:batch-fail:2",
    metadata: {},
  },
]);
const errBatch = runPsqlSqlExpectError(`
  SELECT * FROM public.campa_importar_lote_saldos('${badBatchJson}'::jsonb, 'Admin', 'batch-fail-01');
`);
assert.match(errBatch, /PERSONA_NOT_FOUND/);

// Confirmar que la fila 1 NO quedó insertada (rollback completo)
const countAfterRollback = runPsqlSql(`
  SELECT count(*) FROM public.saldos_movimientos WHERE persona_id = '${persona2Id}'::uuid;
`);
assert.equal(countAfterRollback, "0");

// Lote válido
const goodBatchJson = JSON.stringify([
  {
    persona_id: persona2Id,
    importe: 12200,
    concepto: "Ganancia venta de ravioles",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles:2026-05:hash1",
    idempotency_key: "ravioles:2026-05:40000002:hash1",
    metadata: { fila: 2 },
  },
]);
const batch1 = runPsqlSql(`
  SELECT procesados || '|' || acreditados || '|' || omitidos_duplicados || '|' || total_acreditado
  FROM public.campa_importar_lote_saldos('${goodBatchJson}'::jsonb, 'Admin', 'batch-ok-01');
`);
assert.equal(batch1, "1|1|0|12200");

// Re-importación idempotente del mismo lote
const batch2 = runPsqlSql(`
  SELECT procesados || '|' || acreditados || '|' || omitidos_duplicados || '|' || total_acreditado
  FROM public.campa_importar_lote_saldos('${goodBatchJson}'::jsonb, 'Admin', 'batch-ok-02');
`);
assert.equal(batch2, "1|0|1|0");
console.log("  ✓ Rollback transaccional e idempotencia de lote verificados.");

console.log("9. Aplicando Migración 8 y verificando [H-08] detección de IDEMPOTENCY_KEY_PERSONA_MISMATCH entre personas distintas...");
runPsqlFile("docs/sql/2026-campamento-identidad-importador.sql");
// Intentar reutilizar 'idem-key-0001' (perteneciente a persona1) para persona2 -> IDEMPOTENCY_KEY_PERSONA_MISMATCH
const conflictSingle = runPsqlSql(`
  SELECT ok::text || '|' || COALESCE(error_code, '') || '|' || already_existed::text || '|' || nuevo_saldo
  FROM public.campa_registrar_movimiento_saldo(
    '${persona2Id}'::uuid, 'CREDITO', 1000, 'Colisión intencional', 'OTRO', 'Admin', 'idem-key-0001', NULL, '{}'::jsonb
  );
`);
assert.equal(conflictSingle, "false|IDEMPOTENCY_KEY_PERSONA_MISMATCH|false|12200");

// En lote: un ítem nuevo válido + un ítem con idempotency_key perteneciente a otra persona -> rollback total
const conflictBatchJson = JSON.stringify([
  {
    persona_id: persona2Id,
    importe: 5000,
    concepto: "Ítem válido que debe revertirse por rollback",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles:2026-05:conflict-1",
    idempotency_key: "ravioles:2026-05:conflict-new-ok",
    metadata: {},
  },
  {
    persona_id: persona2Id,
    importe: 25000,
    concepto: "Colisión con clave de persona1",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles:2026-05:conflict-2",
    idempotency_key: "idem-key-0001",
    metadata: {},
  },
]);
const errConflictBatch = runPsqlSqlExpectError(`
  SELECT * FROM public.campa_importar_lote_saldos('${conflictBatchJson}'::jsonb, 'Admin', 'batch-conflict-01');
`);
assert.match(errConflictBatch, /IDEMPOTENCY_KEY_PERSONA_MISMATCH/);

// Confirmar que el ítem 1 NO quedó insertado (saldo de persona2 sigue siendo 12200)
const saldoP2AfterConflict = runPsqlSql(`
  SELECT COALESCE(SUM(CASE WHEN tipo = 'CREDITO' THEN importe ELSE -importe END), 0)
  FROM public.saldos_movimientos WHERE persona_id = '${persona2Id}'::uuid;
`);
assert.equal(saldoP2AfterConflict, "12200");
console.log("  ✓ IDEMPOTENCY_KEY_PERSONA_MISMATCH verificado en movimiento individual y rollback de lote.");

console.log("\n✅ TODAS LAS PRUEBAS DE INTEGRACIÓN POSTGRESQL 16 REAL (SALDOS) PASARON.\n");
