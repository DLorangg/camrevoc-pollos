/**
 * Suite Reproducible de Integración contra PostgreSQL Real (Local y Descartable)
 * para la Migración 9 (`docs/sql/2026-campamento-pagos-con-saldo.sql`) ejecutada
 * al final de la cadena completa de las 9 migraciones en `camrevoc-campa`.
 *
 * Cubre los 15 casos obligatorios de FASE 6 + seguridad RLS/REVOKE/anti-DELETE
 * + carrera concurrente real verificada en `pg_stat_activity` + rollback atómico real
 * + coherencia global del libro mayor.
 *
 * Seguridad:
 *   - Rechaza cualquier URL que no apunte estrictamente a localhost / 127.0.0.1 / ::1.
 *   - Nunca se conecta a Supabase ni modifica datos reales.
 *   - Usa exclusivamente datos sintéticos (cero PII real).
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const dbUrl = process.env.PG_TEST_DATABASE_URL?.trim() || "";
const dockerContainer = process.env.PG_TEST_DOCKER_CONTAINER?.trim() || "";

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
const parsedUrl = new URL(dbUrl);
const dbUser = decodeURIComponent(parsedUrl.username || "postgres");
const dbName = decodeURIComponent((parsedUrl.pathname || "/postgres").replace(/^\//, "") || "postgres");
const projectRoot = process.cwd();

function runPsqlSql(sql, { role = null, allowError = false } = {}) {
  const fullSql = role ? `SET ROLE ${role};\n${sql}` : sql;
  try {
    const out = dockerContainer
      ? execFileSync(
          "docker",
          ["exec", "-i", dockerContainer, "psql", "-U", dbUser, "-d", dbName, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At"],
          { input: fullSql, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
        )
      : execFileSync(
          "psql",
          [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At"],
          { input: fullSql, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
        );
    return { ok: true, out: out.trim() };
  } catch (err) {
    const stderr = (err.stderr || err.message || "").toString();
    if (allowError) return { ok: false, error: stderr };
    throw new Error(`Error SQL: ${stderr}`);
  }
}

function runPsqlFile(relPath, { allowError = false } = {}) {
  const absPath = path.resolve(projectRoot, relPath);
  const content = fs.readFileSync(absPath, "utf8");
  return runPsqlSql(content, { allowError });
}

function runPsqlSqlAsync(sql, { role = null, appName = null } = {}) {
  const prefix = [
    appName ? `SET application_name = '${appName}';` : "",
    role ? `SET ROLE ${role};` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const fullSql = prefix ? `${prefix}\n${sql}` : sql;
  return new Promise((resolve) => {
    const child = dockerContainer
      ? spawn("docker", [
          "exec",
          "-i",
          dockerContainer,
          "psql",
          "-U",
          dbUser,
          "-d",
          dbName,
          "-X",
          "-q",
          "-v",
          "ON_ERROR_STOP=1",
          "-At",
        ])
      : spawn("psql", [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At"]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      resolve({ ok: code === 0, code, out: stdout.trim(), error: stderr.trim() });
    });
    child.stdin.write(fullSql);
    child.stdin.end();
  });
}

async function runDeterministicConcurrentRace({ sqlA, sqlB, appNameB, finalActionA = "COMMIT" }) {
  const childA = dockerContainer
    ? spawn("docker", [
        "exec",
        "-i",
        dockerContainer,
        "psql",
        "-U",
        dbUser,
        "-d",
        dbName,
        "-X",
        "-q",
        "-v",
        "ON_ERROR_STOP=1",
        "-At",
      ])
    : spawn("psql", [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At"]);

  let outA = "";
  let errA = "";
  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  const doneA = new Promise((res) => {
    childA.on("close", (code) => {
      if (!outA.includes("READY|")) {
        readyReject(new Error(`Conexión A cerró antes de READY| (code=${code}): ${errA}`));
      }
      res({ ok: code === 0, code, out: outA.trim(), error: errA.trim() });
    });
  });

  childA.stdout.on("data", (chunk) => {
    outA += chunk.toString();
    const lines = outA.split(/\r?\n/);
    const readyLine = lines.find((l) => l.startsWith("READY|"));
    if (readyLine) readyResolve(readyLine);
  });
  childA.stderr.on("data", (chunk) => (errA += chunk.toString()));

  childA.stdin.write(`BEGIN;\nSET LOCAL ROLE service_role;\n${sqlA}\n`);

  let readyLine;
  try {
    readyLine = await Promise.race([
      readyPromise,
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error(`Timeout esperando READY| en Conexión A. stderr=${errA}`)), 8000),
      ),
    ]);

    const promiseB = runPsqlSqlAsync(sqlB, { role: "service_role", appName: appNameB });

    let observedWaitEvent = "";
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const waitInfo = runPsqlSql(
        `SELECT COALESCE(wait_event_type, '') || '|' || COALESCE(wait_event, '')
         FROM pg_stat_activity
         WHERE application_name = '${appNameB}' AND state = 'active'
         LIMIT 1;`,
      ).out;
      if (waitInfo.startsWith("Lock|")) {
        observedWaitEvent = waitInfo;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(
      observedWaitEvent.startsWith("Lock|"),
      `Se esperaba observar a Conexión B (${appNameB}) esperando en Lock, obtenido: '${observedWaitEvent}'`,
    );

    childA.stdin.write(`${finalActionA};\n`);
    childA.stdin.end();

    const [resA, resB] = await Promise.all([doneA, promiseB]);
    return { readyLine, observedWaitEvent, resA, resB };
  } catch (err) {
    try {
      childA.stdin.write("ROLLBACK;\n");
      childA.stdin.end();
    } catch {
      // ignore
    }
    throw err;
  }
}

function getSaldoByDni(dni) {
  return Number(
    runPsqlSql(`
      SELECT COALESCE(SUM(CASE WHEN m.tipo = 'CREDITO' THEN m.importe ELSE -m.importe END), 0)
      FROM public.saldos_movimientos m
      JOIN public.personas p ON p.id = m.persona_id
      WHERE p.dni = '${dni}';
    `).out,
  );
}

function getTotalPagadoByDni(dni) {
  return Number(
    runPsqlSql(`
      SELECT COALESCE(SUM(pg.monto), 0)
      FROM public.pagos pg
      JOIN public.inscriptos i ON i.id = pg.inscripto_id
      WHERE i.dni = '${dni}' AND (pg.estado = 'APROBADO' OR pg.estado IS NULL);
    `).out,
  );
}

function acreditarPersonaByDni(dni, importe, categoria, idemKey, concepto = "Crédito test") {
  const out = runPsqlSql(
    `SELECT ok, error_code, nuevo_saldo FROM public.campa_registrar_movimiento_saldo(
       (SELECT id FROM public.personas WHERE dni = '${dni}'),
       'CREDITO',
       ${importe},
       '${concepto}',
       '${categoria}',
       'Tesorería',
       '${idemKey}',
       'test:${idemKey}',
       '{}'::jsonb
     );`,
    { role: "service_role" },
  ).out;
  assert.ok(out.startsWith("t|"), `Falló acreditación para ${dni}: ${out}`);
}

console.log("==========================================================================");
console.log("INTEGRACIÓN POSTGRESQL REAL — MIGRACIÓN 9 (PAGOS CON SALDO A FAVOR)");
console.log("==========================================================================\n");

const pgVer = runPsqlSql("SHOW server_version;").out;
console.log(`Motor PostgreSQL local descartable: ${pgVer}\n`);

// 0. Bootstrap + Migraciones 1..9 + Guard + Idempotencia
console.log("0. Aplicando cadena completa de 9 migraciones y validando guard + RLS...");
runPsqlSql(`
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  END $$;

  CREATE SCHEMA IF NOT EXISTS storage;
  CREATE TABLE IF NOT EXISTS storage.buckets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    public BOOLEAN NOT NULL DEFAULT FALSE,
    file_size_limit BIGINT,
    allowed_mime_types TEXT[]
  );
  CREATE TABLE IF NOT EXISTS storage.objects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    bucket_id TEXT NOT NULL,
    name TEXT NOT NULL
  );
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  VALUES ('comprobantes-campa', 'comprobantes-campa', FALSE, 10485760, ARRAY['image/jpeg','image/png','image/webp','application/pdf'])
  ON CONFLICT (id) DO NOTHING;

  CREATE TABLE IF NOT EXISTS public.inscriptos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    apellido TEXT NOT NULL,
    nombre TEXT NOT NULL,
    dni TEXT NOT NULL UNIQUE,
    etapa TEXT NOT NULL,
    rol TEXT NOT NULL DEFAULT 'CRVQUISTA',
    destino TEXT NOT NULL,
    tarifa INTEGER NOT NULL,
    dificultad_pago BOOLEAN NOT NULL DEFAULT FALSE,
    regimen_alimentario TEXT NOT NULL DEFAULT 'Omnívoro',
    detalle_alimentario TEXT,
    quiere_aportar BOOLEAN NOT NULL DEFAULT FALSE,
    contacto_donacion TEXT
  );
  CREATE TABLE IF NOT EXISTS public.pagos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    inscripto_id UUID NOT NULL REFERENCES public.inscriptos(id) ON DELETE CASCADE,
    monto INTEGER NOT NULL,
    comprobante_url TEXT,
    observaciones TEXT,
    registrado_por TEXT,
    estado TEXT NOT NULL DEFAULT 'PENDIENTE',
    subido_por TEXT NOT NULL DEFAULT 'FAMILIA',
    motivo_rechazo TEXT,
    verificado_por TEXT,
    verificado_at TIMESTAMPTZ,
    contacto_telefono TEXT,
    es_efectivo BOOLEAN NOT NULL DEFAULT FALSE,
    recibido_por TEXT
  );
  CREATE TABLE IF NOT EXISTS public.etapas_pines (
    etapa TEXT PRIMARY KEY,
    pin TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS public.coordinadores_etapa (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    etapa TEXT NOT NULL,
    nombre TEXT NOT NULL,
    UNIQUE(etapa, nombre)
  );
`);

// Guard de Migración 9 antes de Migración 8 debe abortar
const guardFail = runPsqlFile("docs/sql/2026-campamento-pagos-con-saldo.sql", { allowError: true });
assert.equal(guardFail.ok, false);
assert.match(guardFail.error, /MIGRACION_9_PREREQUISITE_MISSING/);

// Aplicar migraciones 1..9 en orden oficial
runPsqlFile("docs/sql/2026-campamento-rls-remediation.sql");
runPsqlFile("docs/sql/2026-campamento-rate-limit.sql");
runPsqlFile("docs/sql/2026-campamento-storage-hardening.sql");
runPsqlFile("docs/sql/2026-campamento-bajas-devoluciones.sql");
runPsqlFile("docs/sql/2026-campamento-galerias-privadas.sql");
runPsqlFile("docs/sql/2026-campamento-saldos-favor.sql");
runPsqlFile("docs/sql/2026-ravioles-pedidos.sql");
runPsqlFile("docs/sql/2026-campamento-identidad-importador.sql");
runPsqlFile("docs/sql/2026-campamento-pagos-con-saldo.sql");
// Re-ejecución idempotente de Migración 9
runPsqlFile("docs/sql/2026-campamento-pagos-con-saldo.sql");

// Verificar RLS + REVOKE para anon/authenticated y prohibición de escritura directa incluso para service_role
const anonFail = runPsqlSql("SELECT count(*) FROM public.solicitudes_pago_saldo;", {
  role: "anon",
  allowError: true,
});
assert.equal(anonFail.ok, false);
const authFail = runPsqlSql("SELECT count(*) FROM public.solicitudes_pago_saldo;", {
  role: "authenticated",
  allowError: true,
});
assert.equal(authFail.ok, false);
const directInsertFail = runPsqlSql(
  `INSERT INTO public.solicitudes_pago_saldo (inscripto_id, persona_id, destino, etapa, tarifa_snapshot, deuda_snapshot, monto_saldo, idempotency_key)
   VALUES (gen_random_uuid(), gen_random_uuid(), 'Regina', '4ta Etapa', 200000, 200000, 1000, 'direct-fail');`,
  { role: "service_role", allowError: true },
);
assert.equal(directInsertFail.ok, false);
console.log("  ✓ Cadena 1..9 aplicada e idempotente + RLS/REVOKE verificados");

// Sembrar inscriptos sintéticos para los 15 casos
runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa) VALUES
    ('Uno', 'SaldoTotal', '42000001', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000),
    ('Dos', 'ParcialComp', '42000002', '1ra Etapa', 'CRVQUISTA', 'Junín', 150000),
    ('Tres', 'SinSaldo', '42000003', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000),
    ('Cuatro', 'Insuficiente', '42000004', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000),
    ('Cinco', 'CambioInterin', '42000005', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000),
    ('Seis', 'Duplicada', '42000006', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000),
    ('Siete', 'DobleAprob', '42000007', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000),
    ('Ocho', 'Concurrente', '42000008', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000),
    ('Nueve', 'Rechazada', '42000009', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000),
    ('Diez', 'RollbackTx', '42000010', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000),
    ('Once', 'Reversion', '42000011', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000),
    ('Quince', 'MultiCredito', '42000015', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000);
`);

// CASO 1: Persona con saldo suficiente para pagar todo (sin comprobante)
acreditarPersonaByDni("42000001", 250000, "VENTA_RAVIOLES", "c1-cred-0001");
const c1Sol = runPsqlSql(
  `SELECT ok, error_code, already_existed, solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000001', 200000, 0, FALSE, NULL, NULL, NULL, '2991110001', 'Pago total con saldo', 'idem-c1-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out.split("|");
assert.equal(c1Sol[0], "t");
assert.equal(getSaldoByDni("42000001"), 250000, "No debe debitar antes de aprobación");
assert.equal(getTotalPagadoByDni("42000001"), 0, "No debe registrar pago antes de aprobación");

const c1Apr = runPsqlSql(
  `SELECT ok, error_code, saldo_movimiento_id, pago_saldo_id, pago_complemento_id, nuevo_saldo
   FROM public.campa_aprobar_solicitud_pago_saldo('${c1Sol[3]}', 'Tesorería', 'Aprobado total');`,
  { role: "service_role" },
).out.split("|");
assert.equal(c1Apr[0], "t");
assert.equal(Number(c1Apr[5]), 50000);
assert.equal(c1Apr[4], ""); // sin complemento
assert.equal(getSaldoByDni("42000001"), 50000);
assert.equal(getTotalPagadoByDni("42000001"), 200000);
console.log("  ✓ Caso 1: Persona con saldo suficiente paga el 100% sin comprobante (atómico)");

// CASO 2: Persona con saldo parcial ($35.000) y transferencia complementaria ($115.000) sobre $150.000
acreditarPersonaByDni("42000002", 35000, "VENTA_RAVIOLES", "c2-cred-0001");
// Validar que sin comprobante cuando hay complemento rechaza COMPROBANTE_REQUIRED
const c2SinComp = runPsqlSql(
  `SELECT ok, error_code FROM public.campa_crear_solicitud_pago_saldo(
     '42000002', 35000, 115000, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c2-fail-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out.split("|");
assert.equal(c2SinComp[0], "f");
assert.equal(c2SinComp[1], "COMPROBANTE_REQUIRED");

const c2Sol = runPsqlSql(
  `SELECT ok, error_code, already_existed, solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000002', 35000, 115000, FALSE, NULL, 'familias/1700000000000-abcdef0123456789abcdef01.pdf',
     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '2991110002', 'Parcial + transf', 'idem-c2-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out.split("|");
assert.equal(c2Sol[0], "t");
const c2Apr = runPsqlSql(
  `SELECT ok, error_code, saldo_movimiento_id, pago_saldo_id, pago_complemento_id, nuevo_saldo
   FROM public.campa_aprobar_solicitud_pago_saldo('${c2Sol[3]}', 'Tesorería', 'Comprobante OK');`,
  { role: "service_role" },
).out.split("|");
assert.equal(c2Apr[0], "t");
assert.ok(c2Apr[3] && c2Apr[4], "Debe crear pago_saldo_id y pago_complemento_id");
assert.equal(Number(c2Apr[5]), 0);
assert.equal(getSaldoByDni("42000002"), 0);
assert.equal(getTotalPagadoByDni("42000002"), 150000);
console.log("  ✓ Caso 2: Saldo parcial ($35.000) + transferencia ($115.000) = $150.000 atómico");

// CASO 3: Persona sin saldo
const c3Sol = runPsqlSql(
  `SELECT ok, error_code FROM public.campa_crear_solicitud_pago_saldo(
     '42000003', 10000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c3-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out.split("|");
assert.equal(c3Sol[0], "f");
assert.equal(c3Sol[1], "NO_SALDO_DISPONIBLE");
console.log("  ✓ Caso 3: Persona sin saldo rechazada con NO_SALDO_DISPONIBLE");

// CASO 4: Saldo insuficiente
acreditarPersonaByDni("42000004", 20000, "VENTA_RAVIOLES", "c4-cred-0001");
const c4Sol = runPsqlSql(
  `SELECT ok, error_code, saldo_disponible FROM public.campa_crear_solicitud_pago_saldo(
     '42000004', 25000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c4-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out.split("|");
assert.equal(c4Sol[0], "f");
assert.equal(c4Sol[1], "INSUFFICIENT_BALANCE");
assert.equal(Number(c4Sol[2]), 20000);
console.log("  ✓ Caso 4: Saldo insuficiente rechazado con INSUFFICIENT_BALANCE");

// CASO 5: Saldo que cambia entre solicitud y aprobación
acreditarPersonaByDni("42000005", 50000, "VENTA_RAVIOLES", "c5-cred-0001");
const c5Sol = runPsqlSql(
  `SELECT ok, solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000005', 50000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c5-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out.split("|");
assert.equal(c5Sol[0], "t");
// Se debita $20.000 manualmente en el interín (ej: compra de buzos) -> saldo baja a $30.000
const c5Deb = runPsqlSql(
  `SELECT ok FROM public.campa_registrar_movimiento_saldo(
     (SELECT id FROM public.personas WHERE dni = '42000005'),
     'DEBITO', 20000, 'Buzo', 'BUZOS', 'Tesorería', 'c5-buzo-0001', NULL, '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
assert.equal(c5Deb, "t");
// Ahora la aprobación de los $50.000 DEBE fallar sin tocar nada
const c5Apr = runPsqlSql(
  `SELECT ok, error_code, nuevo_saldo FROM public.campa_aprobar_solicitud_pago_saldo('${c5Sol[1]}', 'Tesorería', NULL);`,
  { role: "service_role" },
).out.split("|");
assert.equal(c5Apr[0], "f");
assert.equal(c5Apr[1], "INSUFFICIENT_BALANCE");
assert.equal(Number(c5Apr[2]), 30000);
assert.equal(getSaldoByDni("42000005"), 30000);
assert.equal(getTotalPagadoByDni("42000005"), 0);
console.log("  ✓ Caso 5: Saldo modificado entre solicitud y aprobación rechazado en vivo");

// CASO 6: Solicitud duplicada (idempotencia + conflicto cross-persona)
acreditarPersonaByDni("42000006", 40000, "VENTA_RAVIOLES", "c6-cred-0001");
const c6a = runPsqlSql(
  `SELECT ok, already_existed, solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000006', 40000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c6-dup-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out.split("|");
assert.equal(c6a[0], "t");
assert.equal(c6a[1], "f");
const c6b = runPsqlSql(
  `SELECT ok, already_existed, solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000006', 40000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c6-dup-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out.split("|");
assert.equal(c6b[0], "t");
assert.equal(c6b[1], "t");
assert.equal(c6b[2], c6a[2]);
// Misma clave de idempotencia para otro inscripto -> IDEMPOTENCY_KEY_CONFLICT
const c6Cross = runPsqlSql(
  `SELECT ok, error_code FROM public.campa_crear_solicitud_pago_saldo(
     '42000004', 10000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c6-dup-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out.split("|");
assert.equal(c6Cross[0], "f");
assert.equal(c6Cross[1], "IDEMPOTENCY_KEY_CONFLICT");
console.log("  ✓ Caso 6: Solicitud duplicada idempotente y bloqueo de colisión cross-inscripto");

// CASO 7: Doble aprobación (secuencial y concurrente)
acreditarPersonaByDni("42000007", 80000, "VENTA_RAVIOLES", "c7-cred-0001");
const c7SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000007', 40000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c7-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
const c7Race = await runDeterministicConcurrentRace({
  sqlA: `
    SELECT 'READY|' || ok || '|' || COALESCE(error_code, '') || '|' || COALESCE(nuevo_saldo::TEXT, '')
    FROM public.campa_aprobar_solicitud_pago_saldo('${c7SolId}', 'AdminA', NULL);
  `,
  sqlB: `
    SELECT ok || '|' || COALESCE(error_code, '') || '|' || COALESCE(nuevo_saldo::TEXT, '')
    FROM public.campa_aprobar_solicitud_pago_saldo('${c7SolId}', 'AdminB', NULL);
  `,
  appNameB: "race_doble_aprobacion_m9",
});
assert.ok(
  c7Race.readyLine.startsWith("READY|true|"),
  `Esperado READY|true|, recibido: ${c7Race.readyLine}`,
);
assert.ok(
  c7Race.resB.out.startsWith("false|ALREADY_APPROVED|"),
  `Esperado false|ALREADY_APPROVED|, recibido: ${c7Race.resB.out}`,
);
assert.equal(getSaldoByDni("42000007"), 40000, "Solo debe haberse debitado UNA vez");
assert.equal(getTotalPagadoByDni("42000007"), 40000, "Solo debe haberse pagado UNA vez");
console.log(`  ✓ Caso 7: Doble aprobación concurrente bloqueada (${c7Race.observedWaitEvent}) sin doble débito`);

// CASO 8: Dos solicitudes concurrentes sobre el mismo saldo (creación concurrente + aprobación concurrente)
acreditarPersonaByDni("42000008", 60000, "VENTA_RAVIOLES", "c8-cred-0001");
const c8RaceCreate = await runDeterministicConcurrentRace({
  sqlA: `
    SELECT 'READY|' || ok || '|' || COALESCE(error_code, '') || '|' || COALESCE(solicitud_id::TEXT, '')
    FROM public.campa_crear_solicitud_pago_saldo(
      '42000008', 40000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c8-race-A', '{}'::jsonb
    );
  `,
  sqlB: `
    SELECT ok || '|' || COALESCE(error_code, '') || '|' || COALESCE(saldo_disponible::TEXT, '')
    FROM public.campa_crear_solicitud_pago_saldo(
      '42000008', 40000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c8-race-B', '{}'::jsonb
    );
  `,
  appNameB: "race_crear_dos_solicitudes_m9",
});
assert.ok(
  c8RaceCreate.readyLine.startsWith("READY|true|"),
  `Esperado READY|true|, recibido: ${c8RaceCreate.readyLine}`,
);
assert.ok(
  c8RaceCreate.resB.out.startsWith("false|INSUFFICIENT_BALANCE|20000"),
  `Esperado false|INSUFFICIENT_BALANCE|20000, recibido: ${c8RaceCreate.resB.out}`,
);
// Además probar 2 solicitudes válidas ($40k + $20k = $60k sobre $60k) y un débito que deja $50k -> 2 aprobaciones concurrentes: solo UNA pasa!
const c8SolAId = c8RaceCreate.readyLine.split("|")[3];
const c8SolBId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000008', 20000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c8-valid-B', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
// Reducir saldo real a $50.000 ($40k + $20k = $60k > $50k -> en carrera concurrente de aprobación solo una puede pasar)
runPsqlSql(
  `SELECT public.campa_registrar_movimiento_saldo(
     (SELECT id FROM public.personas WHERE dni = '42000008'),
     'DEBITO', 10000, 'Ajuste previo', 'OTRO', 'Tesorería', 'c8-adj-0001', NULL, '{}'::jsonb
   );`,
  { role: "service_role" },
);
const c8RaceApprove = await runDeterministicConcurrentRace({
  sqlA: `
    SELECT 'READY|' || ok || '|' || COALESCE(error_code, '') || '|' || COALESCE(nuevo_saldo::TEXT, '')
    FROM public.campa_aprobar_solicitud_pago_saldo('${c8SolAId}', 'AdminA', NULL);
  `,
  sqlB: `
    SELECT ok || '|' || COALESCE(error_code, '') || '|' || COALESCE(nuevo_saldo::TEXT, '')
    FROM public.campa_aprobar_solicitud_pago_saldo('${c8SolBId}', 'AdminB', NULL);
  `,
  appNameB: "race_aprobar_dos_solicitudes_m9",
});
assert.ok(
  c8RaceApprove.readyLine.startsWith("READY|true||10000"),
  `Esperado READY|true||10000, recibido: ${c8RaceApprove.readyLine}`,
);
assert.ok(
  c8RaceApprove.resB.out.startsWith("false|INSUFFICIENT_BALANCE|10000"),
  `Esperado false|INSUFFICIENT_BALANCE|10000, recibido: ${c8RaceApprove.resB.out}`,
);
assert.equal(getSaldoByDni("42000008"), 10000, "Saldo jamás puede quedar negativo");
console.log(`  ✓ Caso 8: Dos solicitudes concurrentes serializadas en creación y aprobación (${c8RaceApprove.observedWaitEvent})`);

// CASO 9: Solicitud rechazada (sin impacto contable y libera saldo comprometido)
acreditarPersonaByDni("42000009", 45000, "VENTA_RAVIOLES", "c9-cred-0001");
const c9SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000009', 45000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c9-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
const c9Rej = runPsqlSql(
  `SELECT ok, error_code FROM public.campa_rechazar_solicitud_pago_saldo('${c9SolId}', 'Solicitado por error de la familia', 'Tesorería');`,
  { role: "service_role" },
).out.split("|");
assert.equal(c9Rej[0], "t");
assert.equal(getSaldoByDni("42000009"), 45000);
assert.equal(getTotalPagadoByDni("42000009"), 0);
// Al rechazarse, el saldo queda nuevamente disponible para una nueva solicitud
const c9NewSol = runPsqlSql(
  `SELECT ok FROM public.campa_crear_solicitud_pago_saldo(
     '42000009', 45000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c9-0002', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
assert.equal(c9NewSol, "t");
console.log("  ✓ Caso 9: Solicitud rechazada sin impacto contable y liberando saldo comprometido");

// CASO 10: Error durante la transacción (trigger temporal que fuerza error al insertar en `public.pagos`)
acreditarPersonaByDni("42000010", 70000, "VENTA_RAVIOLES", "c10-cred-0001");
const c10SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000010', 70000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c10-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
runPsqlSql(`
  CREATE OR REPLACE FUNCTION public._test_fail_pagos_c10() RETURNS TRIGGER LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.monto = 70000 THEN
      RAISE EXCEPTION 'SIMULATED_PAGOS_INSERT_FAILURE_C10';
    END IF;
    RETURN NEW;
  END;
  $$;
  CREATE TRIGGER _trg_test_fail_pagos_c10 BEFORE INSERT ON public.pagos FOR EACH ROW EXECUTE FUNCTION public._test_fail_pagos_c10();
`);
const c10Fail = runPsqlSql(
  `SELECT * FROM public.campa_aprobar_solicitud_pago_saldo('${c10SolId}', 'Tesorería', NULL);`,
  { role: "service_role", allowError: true },
);
assert.equal(c10Fail.ok, false);
assert.match(c10Fail.error, /SIMULATED_PAGOS_INSERT_FAILURE_C10/);
runPsqlSql(`
  DROP TRIGGER IF EXISTS _trg_test_fail_pagos_c10 ON public.pagos;
  DROP FUNCTION IF EXISTS public._test_fail_pagos_c10();
`);
// Verificar ROLLBACK TOTAL: 0 débitos en saldos_movimientos, 0 pagos, solicitud sigue PENDIENTE
assert.equal(getSaldoByDni("42000010"), 70000, "El débito en saldos_movimientos DEBE haberse revertido");
assert.equal(getTotalPagadoByDni("42000010"), 0, "No debe quedar ningún pago");
const c10State = runPsqlSql(`SELECT estado FROM public.solicitudes_pago_saldo WHERE id = '${c10SolId}';`).out;
assert.equal(c10State, "PENDIENTE");
console.log("  ✓ Caso 10: Fallo intermedio en INSERT pagos hace ROLLBACK TOTAL (0 débito sin pago)");

// CASO 11: Reversión de un pago aprobado (movimiento compensatorio, sin eliminar históricos)
acreditarPersonaByDni("42000011", 60000, "VENTA_RAVIOLES", "c11-cred-0001");
const c11SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000011', 60000, 40000, FALSE, NULL, 'familias/1700000000011-abcdef0123456789abcdef11.pdf',
     'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', NULL, NULL, 'idem-c11-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
const c11Apr = runPsqlSql(
  `SELECT ok, saldo_movimiento_id, pago_saldo_id, pago_complemento_id
   FROM public.campa_aprobar_solicitud_pago_saldo('${c11SolId}', 'Tesorería', NULL);`,
  { role: "service_role" },
).out.split("|");
assert.equal(c11Apr[0], "t");
assert.equal(getSaldoByDni("42000011"), 0);
assert.equal(getTotalPagadoByDni("42000011"), 100000);

const c11Rev = runPsqlSql(
  `SELECT ok, error_code, reversion_movimiento_id, nuevo_saldo
   FROM public.campa_revertir_solicitud_pago_saldo('${c11SolId}', 'Error de imputación', 'Tesorería');`,
  { role: "service_role" },
).out.split("|");
assert.equal(c11Rev[0], "t");
assert.equal(Number(c11Rev[3]), 60000);
assert.equal(getSaldoByDni("42000011"), 60000);
assert.equal(getTotalPagadoByDni("42000011"), 0);
// Verificar que NO se borró el movimiento original ni los pagos (3 movimientos: CREDITO inicial, DEBITO, CREDITO compensatorio)
const c11MovCount = Number(
  runPsqlSql(`
    SELECT count(*) FROM public.saldos_movimientos m
    JOIN public.personas p ON p.id = m.persona_id WHERE p.dni = '42000011';
  `).out,
);
assert.equal(c11MovCount, 3, "Los movimientos históricos nunca se eliminan");
const c11PagosRevCount = Number(
  runPsqlSql(`
    SELECT count(*) FROM public.pagos pg
    JOIN public.inscriptos i ON i.id = pg.inscripto_id
    WHERE i.dni = '42000011' AND pg.estado = 'REVERTIDO';
  `).out,
);
assert.equal(c11PagosRevCount, 2, "Ambos pagos asociados deben figurar REVERTIDO sin borrado físico");
// Doble reversión -> ALREADY_REVERSED
const c11Rev2 = runPsqlSql(
  `SELECT ok, error_code FROM public.campa_revertir_solicitud_pago_saldo('${c11SolId}', 'Segunda vez', 'Tesorería');`,
  { role: "service_role" },
).out.split("|");
assert.equal(c11Rev2[0], "f");
assert.equal(c11Rev2[1], "ALREADY_REVERSED");
// Trigger anti-DELETE sobre solicitudes_pago_saldo
const c11DelFail = runPsqlSql(
  `DELETE FROM public.solicitudes_pago_saldo WHERE id = '${c11SolId}';`,
  { allowError: true },
);
assert.equal(c11DelFail.ok, false);
assert.match(c11DelFail.error, /SOLICITUDES_PAGO_SALDO_NO_DELETE/);
console.log("  ✓ Caso 11: Reversión compensatoria atómica + pagos REVERTIDO + anti-DELETE verificados");

// CASO 12: Inscripto vinculado a una identidad preexistente
runPsqlSql(`
  INSERT INTO public.personas (dni, apellido, nombre, etapa_referencia)
  VALUES ('42000012', 'Doce', 'Preexistente', '2da Etapa');
`);
const c12PersonaIdAntes = runPsqlSql(`SELECT id FROM public.personas WHERE dni = '42000012';`).out;
acreditarPersonaByDni("42000012", 90000, "VENTA_RAVIOLES", "c12-cred-0001");
// Ahora se inscribe al campamento -> trigger reutiliza el mismo persona_id
runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Doce', 'Preexistente', '42000012', '2da Etapa', 'ANIMADOR', 'Regina', 200000);
`);
const c12LinkedId = runPsqlSql(`SELECT persona_id FROM public.inscriptos WHERE dni = '42000012';`).out;
assert.equal(c12LinkedId, c12PersonaIdAntes);
const c12SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000012', 90000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c12-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
const c12Apr = runPsqlSql(
  `SELECT ok, nuevo_saldo FROM public.campa_aprobar_solicitud_pago_saldo('${c12SolId}', 'Tesorería', NULL);`,
  { role: "service_role" },
).out.split("|");
assert.equal(c12Apr[0], "t");
assert.equal(Number(c12Apr[1]), 0);
assert.equal(getTotalPagadoByDni("42000012"), 90000);
console.log("  ✓ Caso 12: Inscripto vinculado a identidad preexistente conserva y aplica su saldo");

// CASO 13: Persona creada mediante el importador histórico (Migración 8) que se inscribe posteriormente
const c13Import = runPsqlSql(
  `SELECT personas_creadas, acreditados, total_acreditado
   FROM public.campa_importar_ravioles_historico_atomico(
     jsonb_build_array(
       jsonb_build_object(
         'modo', 'CREAR_PERSONA',
         'dni', '42000013',
         'apellido', 'Trece',
         'nombre', 'Historico',
         'etapa_referencia', '3ra Etapa',
         'importe', 55000,
         'concepto', 'Ganancia histórica Ravioles Mayo 2026',
         'referencia_origen', 'ravioles-hist:2026-05:dni:42000013:11223344',
         'idempotency_key', 'ravioles-hist:2026-05:testc13000000000000000000000000000000001',
         'metadata', '{}'::jsonb
       )
     ),
     'Tesorería',
     'batch-c13'
   );`,
  { role: "service_role" },
).out.split("|");
assert.equal(Number(c13Import[0]), 1);
assert.equal(Number(c13Import[1]), 1);
const c13PersonaId = runPsqlSql(`SELECT id FROM public.personas WHERE dni = '42000013';`).out;
// Verificar 0 inscripciones ficticias
assert.equal(Number(runPsqlSql(`SELECT count(*) FROM public.inscriptos WHERE dni = '42000013';`).out), 0);
// Posteriormente se inscribe al campamento
runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Trece', 'Historico', '42000013', '3ra Etapa', 'ANIMADOR', 'Junín', 550000);
`);
assert.equal(
  runPsqlSql(`SELECT persona_id FROM public.inscriptos WHERE dni = '42000013';`).out,
  c13PersonaId,
  "Debe reutilizar exactamente el persona_id creado por el importador histórico",
);
const c13SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000013', 55000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c13-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
const c13Apr = runPsqlSql(
  `SELECT ok, nuevo_saldo FROM public.campa_aprobar_solicitud_pago_saldo('${c13SolId}', 'Tesorería', NULL);`,
  { role: "service_role" },
).out.split("|");
assert.equal(c13Apr[0], "t");
assert.equal(Number(c13Apr[1]), 0);
assert.equal(getTotalPagadoByDni("42000013"), 55000);
console.log("  ✓ Caso 13: Persona creada por importador histórico (M8) se inscribe después y aplica su saldo");

// CASO 14: Compatibilidad con créditos provenientes del módulo Ravioles (rav_registrar_pedido -> rav_aprobar_pedido)
runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Catorce', 'RaviolesWeb', '42000014', '6ta Etapa', 'ANIMADOR', 'Junín', 550000);
`);
const c14PersonaId = runPsqlSql(`SELECT persona_id FROM public.inscriptos WHERE dni = '42000014';`).out;
const c14Ped = runPsqlSql(
  `SELECT ok, pedido_id FROM public.rav_registrar_pedido(
     'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd14',
     '2026-12',
     '42000014',
     '${c14PersonaId}',
     'Catorce',
     'RaviolesWeb',
     '6ta Etapa',
     4,
     2,
     'ravioles/1700000000014-abcdef0123456789abcdef14.pdf',
     'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
     2048,
     'application/pdf'
   );`,
  { role: "service_role" },
).out.split("|");
assert.equal(c14Ped[0], "t");
const c14PedApr = runPsqlSql(
  `SELECT ok, nuevo_saldo FROM public.rav_aprobar_pedido('${c14Ped[1]}', 'Tesorería');`,
  { role: "service_role" },
).out.split("|");
assert.equal(c14PedApr[0], "t");
assert.equal(Number(c14PedApr[1]), 21000); // 6 cajas * $3.500 = $21.000
// Aplicar esos $21.000 generados por Ravioles Web al campamento
const c14SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000014', 21000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c14-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
const c14SolApr = runPsqlSql(
  `SELECT ok, nuevo_saldo FROM public.campa_aprobar_solicitud_pago_saldo('${c14SolId}', 'Tesorería', NULL);`,
  { role: "service_role" },
).out.split("|");
assert.equal(c14SolApr[0], "t");
assert.equal(Number(c14SolApr[1]), 0);
assert.equal(getTotalPagadoByDni("42000014"), 21000);
console.log("  ✓ Caso 14: Compatibilidad end-to-end con créditos del módulo Ravioles (6 cajas = $21.000)");

// CASO 15: Compatibilidad con devoluciones y otros créditos combinados
acreditarPersonaByDni("42000015", 15000, "DEVOLUCION", "c15-dev-0001", "Devolución a saldo");
acreditarPersonaByDni("42000015", 10000, "OTRO", "c15-otro-0001", "Crédito por actividad");
acreditarPersonaByDni("42000015", 12000, "VENTA_RAVIOLES", "c15-rav-0001", "Venta ravioles");
assert.equal(getSaldoByDni("42000015"), 37000);
const c15SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000015', 37000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c15-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
const c15Apr = runPsqlSql(
  `SELECT ok, nuevo_saldo FROM public.campa_aprobar_solicitud_pago_saldo('${c15SolId}', 'Tesorería', NULL);`,
  { role: "service_role" },
).out.split("|");
assert.equal(c15Apr[0], "t");
assert.equal(Number(c15Apr[1]), 0);
assert.equal(getTotalPagadoByDni("42000015"), 37000);
console.log("  ✓ Caso 15: Compatibilidad con créditos DEVOLUCION + OTRO + VENTA_RAVIOLES ($37.000)");

// VERIFICACIÓN GLOBAL DE COHERENCIA CONTABLE
const negativeBalances = Number(
  runPsqlSql(`
    SELECT count(*) FROM (
      SELECT persona_id, SUM(CASE WHEN tipo = 'CREDITO' THEN importe ELSE -importe END) AS saldo
      FROM public.saldos_movimientos
      GROUP BY persona_id
      HAVING SUM(CASE WHEN tipo = 'CREDITO' THEN importe ELSE -importe END) < 0
    ) t;
  `).out,
);
assert.equal(negativeBalances, 0, "Jamás debe existir una persona con saldo negativo");

const incoherentApproved = Number(
  runPsqlSql(`
    SELECT count(*) FROM public.solicitudes_pago_saldo s
    WHERE s.estado = 'APROBADA'
      AND (
        s.saldo_movimiento_id IS NULL
        OR s.pago_saldo_id IS NULL
        OR (s.monto_complemento > 0 AND s.pago_complemento_id IS NULL)
      );
  `).out,
);
assert.equal(incoherentApproved, 0, "Todas las solicitudes APROBADA deben tener débito y pago vinculados");

const sumSolicitudesAprobadas = Number(
  runPsqlSql(`SELECT COALESCE(SUM(monto_saldo), 0) FROM public.solicitudes_pago_saldo WHERE estado = 'APROBADA';`).out,
);
const sumDebitosCampamentoActivos = Number(
  runPsqlSql(`
    SELECT COALESCE(SUM(CASE WHEN tipo = 'DEBITO' THEN importe ELSE -importe END), 0)
    FROM public.saldos_movimientos
    WHERE categoria = 'CAMPAMENTO';
  `).out,
);
assert.equal(
  sumSolicitudesAprobadas,
  sumDebitosCampamentoActivos,
  `Coherencia global: solicitudes aprobadas (${sumSolicitudesAprobadas}) === neto débitos CAMPAMENTO (${sumDebitosCampamentoActivos})`,
);
console.log(
  `  ✓ Coherencia global verificada: 0 saldos negativos, 0 aprobaciones huérfanas, neto débitos CAMPAMENTO = $${sumDebitosCampamentoActivos.toLocaleString("es-AR")}`,
);

console.log("\n✅ INTEGRACIÓN POSTGRESQL REAL DE MIGRACIÓN 9 COMPLETADA (15/15 CASOS + COHERENCIA GLOBAL)\n");
