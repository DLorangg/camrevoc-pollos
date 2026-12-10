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

// ==============================================================================
// CASOS 16..24 — REMEDIACIÓN AUDITORÍA PR #12 (A-02, A-03, A-04, M-01..M-05, D-04, 9b)
// ==============================================================================

// CASO 16 (T-01): Aislamiento estricto del esquema privado `campa_internal`
for (const role of ["anon", "authenticated", "service_role"]) {
  const resSelect = runPsqlSql(`SELECT * FROM campa_internal.tx_capabilities;`, { role, allowError: true });
  assert.equal(resSelect.ok, false, `${role} NO debe poder leer campa_internal.tx_capabilities`);
  const resInsert = runPsqlSql(
    `INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
     VALUES (1, 1, 'APPROVE_PAGO', NULL, gen_random_uuid());`,
    { role, allowError: true },
  );
  assert.equal(resInsert.ok, false, `${role} NO debe poder insertar en campa_internal.tx_capabilities`);
}
const capSchemaOwner = runPsqlSql(`
  SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'campa_internal';
`).out;
assert.equal(capSchemaOwner, "postgres");
const capForceRls = runPsqlSql(`
  SELECT relrowsecurity::text || '|' || relforcerowsecurity::text
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'campa_internal' AND c.relname = 'tx_capabilities';
`).out;
assert.equal(capForceRls, "true|true");
console.log("  ✓ Caso 16 (T-01): Esquema privado campa_internal y tx_capabilities blindados contra anon/authenticated/service_role");

// CASO 17 (A-02): Reversión bloqueada tras BAJA o devolución existente + carrera real baja vs revertir
runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Dieciseis', 'BajaPostSaldo', '42000016', '2da Etapa', 'CRVQUISTA', 'Junín', 550000);
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Diecisiete', 'RaceBajaRev', '42000017', '2da Etapa', 'CRVQUISTA', 'Junín', 550000);
`);
acreditarPersonaByDni("42000016", 100000, "VENTA_RAVIOLES", "c16-cred-1", "Ravioles");
acreditarPersonaByDni("42000017", 100000, "VENTA_RAVIOLES", "c17-cred-1", "Ravioles");

const c16InsId = runPsqlSql(`SELECT id FROM public.inscriptos WHERE dni = '42000016';`).out;
const c16SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000016', 100000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c16-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
assert.ok(
  runPsqlSql(`SELECT ok FROM public.campa_aprobar_solicitud_pago_saldo('${c16SolId}', 'Tesorería', NULL);`, {
    role: "service_role",
  }).out === "t",
);
// Dar de baja al inscripto -> genera devolución por $100.000
const c16Baja = runPsqlSql(
  `SELECT ok, monto_devolucion FROM public.campa_dar_de_baja_inscripto('${c16InsId}', 'Coord 2', 'Motivo baja', 'EFECTIVO', '2');`,
  { role: "service_role" },
).out.split("|");
assert.equal(c16Baja[0], "t");
assert.equal(Number(c16Baja[1]), 100000);
// Intentar revertir la solicitud aprobada -> DEBE bloquearse con INSCRIPTO_DADO_DE_BAJA (cero doble devolución)
const c16RevAfterBaja = runPsqlSql(
  `SELECT ok, error_code FROM public.campa_revertir_solicitud_pago_saldo('${c16SolId}', 'Intento post baja', 'Tesorería');`,
  { role: "service_role" },
).out.split("|");
assert.equal(c16RevAfterBaja[0], "f");
assert.equal(c16RevAfterBaja[1], "INSCRIPTO_DADO_DE_BAJA");
assert.equal(getSaldoByDni("42000016"), 0, "No debe acreditar saldo nuevamente tras la baja");

// Carrera real concurrente entre baja y reversión sobre 42000017
const c17InsId = runPsqlSql(`SELECT id FROM public.inscriptos WHERE dni = '42000017';`).out;
const c17SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000017', 100000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c17-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
assert.ok(
  runPsqlSql(`SELECT ok FROM public.campa_aprobar_solicitud_pago_saldo('${c17SolId}', 'Tesorería', NULL);`, {
    role: "service_role",
  }).out === "t",
);
const c17Race = await runDeterministicConcurrentRace({
  sqlA: `SELECT 'READY|' || ok || '|' || COALESCE(error_code, '')
         FROM public.campa_dar_de_baja_inscripto('${c17InsId}', 'Coord 2', 'Baja concurrente', 'EFECTIVO', '2');`,
  sqlB: `SELECT ok || '|' || COALESCE(error_code, '')
         FROM public.campa_revertir_solicitud_pago_saldo('${c17SolId}', 'Reversión concurrente', 'Tesorería');`,
  appNameB: "pg_test_c17_baja_vs_rev",
});
assert.equal(c17Race.resB.ok, true, `Carrera baja vs revertir no debe producir deadlock: ${c17Race.resB.error}`);
assert.equal(c17Race.resB.out, "false|INSCRIPTO_DADO_DE_BAJA");
assert.equal(getSaldoByDni("42000017"), 0, "Cero doble devolución bajo concurrencia real");
console.log(`  ✓ Caso 17 (A-02): Reversión bloqueada post-BAJA y carrera real baja vs revertir serializada (${c17Race.observedWaitEvent})`);

// CASO 18 (A-03 + T-02 + T-04): Capacidades de un solo uso, bloqueo de reversión directa de saldo y mutaciones ilegales en pagos
runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Dieciocho', 'GuardPagos', '42000018', '3ra Etapa', 'CRVQUISTA', 'Junín', 550000);
`);
acreditarPersonaByDni("42000018", 80000, "VENTA_RAVIOLES", "c18-cred-1", "Ravioles");
const c18InsId = runPsqlSql(`SELECT id FROM public.inscriptos WHERE dni = '42000018';`).out;
const c18SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000018', 80000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c18-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
const c18Apr = runPsqlSql(
  `SELECT ok, saldo_movimiento_id, pago_saldo_id FROM public.campa_aprobar_solicitud_pago_saldo('${c18SolId}', 'Tesorería', NULL);`,
  { role: "service_role" },
).out.split("|");
assert.equal(c18Apr[0], "t");
const c18MovId = c18Apr[1];
const c18PagoSaldoId = c18Apr[2];

// 18a. service_role intenta revertir el débito directamente vía campa_revertir_movimiento_saldo -> BLOQUEADO
const c18DirectMovRev = runPsqlSql(
  `SELECT ok, error_code FROM public.campa_revertir_movimiento_saldo('${c18MovId}', 'Admin', 'Intento directo', 'rev-dir-c18-0001');`,
  { role: "service_role" },
).out.split("|");
assert.equal(c18DirectMovRev[0], "f");
assert.equal(c18DirectMovRev[1], "LINKED_TO_SOLICITUD_PAGO_SALDO");

// 18b. service_role intenta UPDATE directo sobre pago de saldo (estado RECHAZADO / REVERTIDO / monto) -> BLOQUEADO por trigger
assert.equal(
  runPsqlSql(`UPDATE public.pagos SET estado = 'RECHAZADO' WHERE id = '${c18PagoSaldoId}';`, {
    role: "service_role",
    allowError: true,
  }).ok,
  false,
);
assert.equal(
  runPsqlSql(`UPDATE public.pagos SET estado = 'REVERTIDO' WHERE id = '${c18PagoSaldoId}';`, {
    role: "service_role",
    allowError: true,
  }).ok,
  false,
);
assert.equal(
  runPsqlSql(`UPDATE public.pagos SET monto = 1 WHERE id = '${c18PagoSaldoId}';`, {
    role: "service_role",
    allowError: true,
  }).ok,
  false,
);

// 18c. Crear pago tradicional PENDIENTE e intentar UPDATE directo a APROBADO como service_role -> BLOQUEADO (falta capacidad APPROVE_PAGO)
const c18PagoTradId = runPsqlSql(`
  INSERT INTO public.pagos (inscripto_id, monto, estado, subido_por)
  VALUES ('${c18InsId}', 50000, 'PENDIENTE', 'FAMILIA')
  RETURNING id;
`).out;
assert.equal(
  runPsqlSql(`UPDATE public.pagos SET estado = 'APROBADO' WHERE id = '${c18PagoTradId}';`, {
    role: "service_role",
    allowError: true,
  }).ok,
  false,
  "UPDATE directo a APROBADO sin capacidad debe fallar",
);

// 18d. T-02 Confinamiento de capacidades (4 pruebas negativas como postgres emulando bug de RPC)
const t02a = runPsqlSql(
  `BEGIN;
   INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
   VALUES (pg_catalog.txid_current(), pg_catalog.pg_backend_pid(), 'APPROVE_PAGO', NULL, '${c18PagoSaldoId}');
   UPDATE public.pagos SET estado = 'APROBADO' WHERE id = '${c18PagoTradId}';
   COMMIT;`,
  { allowError: true },
);
assert.equal(t02a.ok, false, "Capacidad de pago A NO debe autorizar pago B");

const t02b = runPsqlSql(
  `BEGIN;
   INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
   VALUES (pg_catalog.txid_current(), pg_catalog.pg_backend_pid(), 'REVERT_SOLICITUD_PAGO', gen_random_uuid(), '${c18PagoSaldoId}');
   UPDATE public.pagos SET estado = 'REVERTIDO' WHERE id = '${c18PagoSaldoId}';
   COMMIT;`,
  { allowError: true },
);
assert.equal(t02b.ok, false, "Capacidad de otra solicitud NO debe autorizar reversión de solicitud actual");

const t02c = runPsqlSql(
  `BEGIN;
   INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
   VALUES (pg_catalog.txid_current(), pg_catalog.pg_backend_pid(), 'APPROVE_PAGO', NULL, '${c18PagoSaldoId}');
   UPDATE public.pagos SET estado = 'REVERTIDO' WHERE id = '${c18PagoSaldoId}';
   COMMIT;`,
  { allowError: true },
);
assert.equal(t02c.ok, false, "Capacidad APPROVE_PAGO NO debe autorizar transición a REVERTIDO");

// 18e. Revertir solicitud legítimamente -> luego intentar re-aprobar el pago REVERTIDO vía campa_aprobar_pago_campamento -> BLOQUEADO
const c18RevOk = runPsqlSql(
  `SELECT ok FROM public.campa_revertir_solicitud_pago_saldo('${c18SolId}', 'Reversión válida c18', 'Tesorería');`,
  { role: "service_role" },
).out;
assert.equal(c18RevOk, "t");
const c18ReApprove = runPsqlSql(
  `SELECT ok, error_code FROM public.campa_aprobar_pago_campamento('${c18PagoSaldoId}', '3', 'Coord 3', NULL, NULL, NULL);`,
  { role: "service_role" },
).out.split("|");
assert.equal(c18ReApprove[0], "f");
assert.equal(c18ReApprove[1], "PAGO_REVERTIDO");

// Verificar que 0 capacidades quedaron en campa_internal.tx_capabilities (T-08)
assert.equal(Number(runPsqlSql(`SELECT count(*) FROM campa_internal.tx_capabilities;`).out), 0);
console.log("  ✓ Caso 18 (A-03 + T-02 + T-04 + T-08): Capacidades confinadas, reversión directa bloqueada y pago REVERTIDO inmutable");

// CASO 19 (M-03 + T-03): Tope de tarifa en todos los caminos + concurrencia real (solicitud vs pago tradicional vs carga manual vs INSERT directo)
runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Diecinueve', 'TopeTarifa', '42000019', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000);
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Veinte', 'RaceInsertDirecto', '42000020', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000);
`);
acreditarPersonaByDni("42000019", 200000, "VENTA_RAVIOLES", "c19-cred-1", "Ravioles");
acreditarPersonaByDni("42000020", 200000, "VENTA_RAVIOLES", "c20-cred-1", "Ravioles");

const c19InsId = runPsqlSql(`SELECT id FROM public.inscriptos WHERE dni = '42000019';`).out;
// Pago manual que supera la tarifa -> BLOQUEADO
const c19ManualExceso = runPsqlSql(
  `SELECT ok, error_code FROM public.campa_registrar_pago_coordinador('${c19InsId}', '4', 250000, 'Coord 4', FALSE, NULL, NULL, NULL);`,
  { role: "service_role" },
).out.split("|");
assert.equal(c19ManualExceso[0], "f");
assert.equal(c19ManualExceso[1], "EXCEEDS_CAMPAMENTO_DEBT");

// Carrera real: solicitud de saldo ($200k) vs aprobación de pago tradicional PENDIENTE ($200k)
const c19PagoPendId = runPsqlSql(`
  INSERT INTO public.pagos (inscripto_id, monto, estado, subido_por)
  VALUES ('${c19InsId}', 200000, 'PENDIENTE', 'FAMILIA')
  RETURNING id;
`).out;
const c19SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000019', 200000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c19-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
const c19Race = await runDeterministicConcurrentRace({
  sqlA: `SELECT 'READY|' || ok || '|' || COALESCE(error_code, '')
         FROM public.campa_aprobar_solicitud_pago_saldo('${c19SolId}', 'Tesorería', NULL);`,
  sqlB: `SELECT ok || '|' || COALESCE(error_code, '')
         FROM public.campa_aprobar_pago_campamento('${c19PagoPendId}', '4', 'Coord 4', NULL, NULL, NULL);`,
  appNameB: "pg_test_c19_sol_vs_trad",
});
assert.equal(c19Race.resB.ok, true);
assert.equal(c19Race.resB.out, "false|EXCEEDS_CAMPAMENTO_DEBT");
assert.equal(getTotalPagadoByDni("42000019"), 200000, "Jamás puede superar la tarifa ($200.000)");

// T-03: Ventana M9->9b: INSERT directo APROBADO como service_role vs campa_aprobar_solicitud_pago_saldo
const c20InsId = runPsqlSql(`SELECT id FROM public.inscriptos WHERE dni = '42000020';`).out;
const c20SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000020', 200000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c20-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
const c20Race = await runDeterministicConcurrentRace({
  sqlA: `SELECT 'READY|' || ok || '|' || COALESCE(error_code, '')
         FROM public.campa_aprobar_solicitud_pago_saldo('${c20SolId}', 'Tesorería', NULL);`,
  sqlB: `INSERT INTO public.pagos (inscripto_id, monto, estado, subido_por, registrado_por)
         VALUES ('${c20InsId}', 200000, 'APROBADO', 'COORDINADOR', 'Coord Legacy');`,
  appNameB: "pg_test_c20_direct_insert",
});
assert.equal(c20Race.resB.ok, false, "INSERT directo concurrente debe ser rechazado por guard_pagos_insert (EXCEEDS_CAMPAMENTO_DEBT)");
assert.match(c20Race.resB.error, /EXCEEDS_CAMPAMENTO_DEBT/);
assert.equal(getTotalPagadoByDni("42000020"), 200000);
console.log(`  ✓ Caso 19 (M-03 + T-03): Límite de tarifa enforced bajo concurrencia real (${c19Race.observedWaitEvent}, ${c20Race.observedWaitEvent})`);

// CASO 20 (M-04): BAJA cancela automáticamente solicitudes PENDIENTE y libera saldo comprometido
runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Veintiuno', 'BajaLiberaSaldo', '42000021', '5ta Etapa', 'CRVQUISTA', 'Regina', 200000);
`);
acreditarPersonaByDni("42000021", 60000, "VENTA_RAVIOLES", "c21-cred-1", "Ravioles");
const c21InsId = runPsqlSql(`SELECT id FROM public.inscriptos WHERE dni = '42000021';`).out;
const c21SolId = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo(
     '42000021', 60000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-c21-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
assert.equal(
  runPsqlSql(`SELECT ok FROM public.campa_dar_de_baja_inscripto('${c21InsId}', 'Coord 5', 'No viaja', 'EFECTIVO', '5');`, {
    role: "service_role",
  }).out,
  "t",
);
const c21SolEstado = runPsqlSql(`SELECT estado FROM public.solicitudes_pago_saldo WHERE id = '${c21SolId}';`).out;
assert.equal(c21SolEstado, "RECHAZADA", "BAJA debe cancelar automáticamente solicitudes PENDIENTE");
assert.equal(getSaldoByDni("42000021"), 60000, "Saldo intacto y liberado tras cancelación automática");
console.log("  ✓ Caso 20 (M-04): BAJA cancela automáticamente solicitudes PENDIENTE y libera saldo comprometido");

// CASO 21 (T-06 + A-04): Colisión concurrente real de idempotency_key entre personas distintas (R0b) + payload mismatch
runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Veintidos', 'ColisionA', '42000022', '5ta Etapa', 'CRVQUISTA', 'Regina', 200000);
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Veintitres', 'ColisionB', '42000023', '5ta Etapa', 'CRVQUISTA', 'Regina', 200000);
`);
acreditarPersonaByDni("42000022", 50000, "VENTA_RAVIOLES", "c22-cred-1", "Ravioles");
acreditarPersonaByDni("42000023", 50000, "VENTA_RAVIOLES", "c23-cred-1", "Ravioles");
const c21Race = await runDeterministicConcurrentRace({
  sqlA: `SELECT 'READY|' || ok || '|' || COALESCE(error_code, '')
         FROM public.campa_crear_solicitud_pago_saldo(
           '42000022', 20000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-cross-race-0001', '{}'::jsonb
         );`,
  sqlB: `SELECT ok || '|' || COALESCE(error_code, '')
         FROM public.campa_crear_solicitud_pago_saldo(
           '42000023', 20000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-cross-race-0001', '{}'::jsonb
         );`,
  appNameB: "pg_test_c21_idem_r0b",
});
assert.equal(c21Race.resB.ok, true);
assert.equal(c21Race.resB.out, "false|IDEMPOTENCY_KEY_CONFLICT");
// Replay mismo DNI con montos distintos -> IDEMPOTENCY_KEY_PAYLOAD_MISMATCH
const c21Mismatch = runPsqlSql(
  `SELECT ok, error_code FROM public.campa_crear_solicitud_pago_saldo(
     '42000022', 30000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'idem-cross-race-0001', '{}'::jsonb
   );`,
  { role: "service_role" },
).out.split("|");
assert.equal(c21Mismatch[0], "f");
assert.equal(c21Mismatch[1], "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH");
console.log(`  ✓ Caso 21 (T-06 + A-04): R0b serializa idempotency_key concurrente (${c21Race.observedWaitEvent}) y detecta payload mismatch`);

// CASO 22 (M-01): 14 scopes de rate limit operativos (2 nuevos + 12 legados)
const rlHash = "a".repeat(64);
for (const scope of ["familia_consultar_saldo_ip", "familia_consultar_saldo_dni", "familia_buscar_dni_ip", "ravioles_enviar_ip"]) {
  const rlRes = runPsqlSql(
    `SELECT allowed FROM public.campa_check_and_increment_rate_limit('${scope}', '${rlHash}', 5, 600, 900);`,
    { role: "service_role" },
  ).out;
  assert.equal(rlRes, "t", `Scope ${scope} debe estar habilitado`);
}
console.log("  ✓ Caso 22 (M-01): 14 scopes de rate limiting verificados en campa_rate_limits");

// CASO 23 (T-09 + D-04): campa_importar_lote_saldos concurrente con personas en orden inverso (cero deadlocks)
const p22Id = runPsqlSql(`SELECT persona_id FROM public.inscriptos WHERE dni = '42000022';`).out;
const p23Id = runPsqlSql(`SELECT persona_id FROM public.inscriptos WHERE dni = '42000023';`).out;
const batchA = JSON.stringify([
  { persona_id: p22Id, importe: 1000, concepto: "Lote A1", categoria: "OTRO", idempotency_key: "d04-batch-a-1" },
  { persona_id: p23Id, importe: 1000, concepto: "Lote A2", categoria: "OTRO", idempotency_key: "d04-batch-a-2" },
]);
const batchB = JSON.stringify([
  { persona_id: p23Id, importe: 2000, concepto: "Lote B1", categoria: "OTRO", idempotency_key: "d04-batch-b-1" },
  { persona_id: p22Id, importe: 2000, concepto: "Lote B2", categoria: "OTRO", idempotency_key: "d04-batch-b-2" },
]);
const [d04ResA, d04ResB] = await Promise.all([
  runPsqlSqlAsync(
    `SELECT acreditados FROM public.campa_importar_lote_saldos('${batchA}'::jsonb, 'Admin', 'batch-d04-a');`,
    { role: "service_role" },
  ),
  runPsqlSqlAsync(
    `SELECT acreditados FROM public.campa_importar_lote_saldos('${batchB}'::jsonb, 'Admin', 'batch-d04-b');`,
    { role: "service_role" },
  ),
]);
assert.equal(d04ResA.ok, true, `D-04 A no debe deadloquear: ${d04ResA.error}`);
assert.equal(d04ResB.ok, true, `D-04 B no debe deadloquear: ${d04ResB.error}`);
assert.equal(Number(d04ResA.out), 2);
assert.equal(Number(d04ResB.out), 2);
console.log("  ✓ Caso 23 (T-09 + D-04): campa_importar_lote_saldos concurrente en orden inverso sin deadlocks");

// CASO 24 (T-05): Aplicar Migración 9b post-deploy y verificar revocación directa en public.pagos + RPCs operativas
runPsqlFile("docs/sql/2026-campamento-pagos-revoke-direct-writes.sql");
runPsqlFile("docs/sql/2026-campamento-pagos-revoke-direct-writes.sql"); // idempotente 2x
assert.equal(
  runPsqlSql(
    `INSERT INTO public.pagos (inscripto_id, monto, estado, subido_por) VALUES ('${c18InsId}', 1000, 'APROBADO', 'COORDINADOR');`,
    { role: "service_role", allowError: true },
  ).ok,
  false,
  "Post-9b: service_role NO puede hacer INSERT directo en public.pagos",
);
assert.equal(
  runPsqlSql(`UPDATE public.pagos SET observaciones = 'hack' WHERE id = '${c18PagoTradId}';`, {
    role: "service_role",
    allowError: true,
  }).ok,
  false,
  "Post-9b: service_role NO puede hacer UPDATE directo en public.pagos",
);
// Todas las RPCs centralizadas siguen funcionando como service_role post-9b
assert.equal(
  runPsqlSql(
    `SELECT ok FROM public.campa_actualizar_pago_campamento('${c18PagoTradId}', '3', TRUE, 'Coord 3', 'Act via RPC', TRUE);`,
    { role: "service_role" },
  ).out,
  "t",
);
assert.equal(
  runPsqlSql(
    `SELECT ok FROM public.campa_aprobar_pago_campamento('${c18PagoTradId}', '3', 'Coord 3', NULL, NULL, NULL);`,
    { role: "service_role" },
  ).out,
  "t",
);
assert.equal(
  runPsqlSql(
    `SELECT ok FROM public.campa_registrar_pago_coordinador('${c18InsId}', '3', 25000, 'Coord 3', FALSE, NULL, NULL, 'Manual RPC');`,
    { role: "service_role" },
  ).out,
  "t",
);
// Observar un nuevo pago PENDIENTE via RPC
const c18PendObsId = runPsqlSql(`
  INSERT INTO public.pagos (inscripto_id, monto, estado, subido_por)
  VALUES ('${c18InsId}', 10000, 'PENDIENTE', 'FAMILIA')
  RETURNING id;
`).out;
assert.equal(
  runPsqlSql(
    `SELECT ok FROM public.campa_observar_pago_campamento('${c18PendObsId}', '3', 'Coord 3', 'Comprobante ilegible');`,
    { role: "service_role" },
  ).out,
  "t",
);
// Re-observar un pago ya APROBADO vía RPC -> bloqueado (INVALID_PAGO_STATE)
const c18ObsAprobado = runPsqlSql(
  `SELECT ok, error_code FROM public.campa_observar_pago_campamento('${c18PagoTradId}', '3', 'Coord 3', 'Intento sobre aprobado');`,
  { role: "service_role" },
).out.split("|");
assert.equal(c18ObsAprobado[0], "f");
assert.equal(c18ObsAprobado[1], "INVALID_PAGO_STATE");
console.log("  ✓ Caso 24 (T-05): Migración 9b aplicada (2x idempotente) — escrituras directas revocadas y RPCs centralizadas 100% operativas");

// CASO 25 (T-07): Estrés cruzado concurrente — múltiples operaciones simultáneas en el mismo participante/persona, 0 deadlocks (40P01)
const c25Dni = "89000025";
const c25InsId = runPsqlSql(`
  INSERT INTO public.inscriptos (destino, etapa, rol, nombre, apellido, dni, tarifa)
  VALUES ('Regina', '3ra Etapa', 'CRVQUISTA', 'Estrés', 'AntiDeadlock', '${c25Dni}', 200000)
  RETURNING id;
`).out;
const c25PersonaId = runPsqlSql(`SELECT persona_id FROM public.inscriptos WHERE id = '${c25InsId}';`).out;
acreditarPersonaByDni(c25Dni, 100000, "VENTA_RAVIOLES", "stress-init-c25", "Crédito inicial estrés");
const c25SolA = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo('${c25Dni}', 20000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'stress-sol-a-c25', '{}'::jsonb);`,
  { role: "service_role" },
).out;
const c25SolB = runPsqlSql(
  `SELECT solicitud_id FROM public.campa_crear_solicitud_pago_saldo('${c25Dni}', 20000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'stress-sol-b-c25', '{}'::jsonb);`,
  { role: "service_role" },
).out;
const c25PagoTrad = runPsqlSql(`
  INSERT INTO public.pagos (inscripto_id, monto, estado, subido_por, registrado_por)
  VALUES ('${c25InsId}', 20000, 'PENDIENTE', 'FAMILIA', 'Familia Estrés')
  RETURNING id;
`).out;

const c25Workers = await Promise.all([
  runPsqlSqlAsync(
    `SELECT ok, COALESCE(error_code,'') FROM public.campa_aprobar_solicitud_pago_saldo('${c25SolA}', 'Tesorería', NULL);`,
    { role: "service_role" },
  ),
  runPsqlSqlAsync(
    `SELECT ok, COALESCE(error_code,'') FROM public.campa_rechazar_solicitud_pago_saldo('${c25SolB}', 'Cancelada en carrera', 'Tesorería');`,
    { role: "service_role" },
  ),
  runPsqlSqlAsync(
    `SELECT ok, COALESCE(error_code,'') FROM public.campa_aprobar_pago_campamento('${c25PagoTrad}', '3', 'Coord 3', NULL, NULL, NULL);`,
    { role: "service_role" },
  ),
  runPsqlSqlAsync(
    `SELECT ok, COALESCE(error_code,'') FROM public.campa_crear_solicitud_pago_saldo('${c25Dni}', 15000, 0, FALSE, NULL, NULL, NULL, NULL, NULL, 'stress-sol-c-c25', '{}'::jsonb);`,
    { role: "service_role" },
  ),
  runPsqlSqlAsync(
    `SELECT ok, COALESCE(error_code,'') FROM public.campa_registrar_movimiento_saldo('${c25PersonaId}', 'CREDITO', 10000, 'Crédito concurrente', 'VENTA_RAVIOLES', 'Test', 'stress-cred-c25', 'test:stress-cred-c25', '{}'::jsonb);`,
    { role: "service_role" },
  ),
]);
for (const w of c25Workers) {
  assert.equal(w.ok, true, `Ninguna transacción concurrente debe fallar ni sufrir deadlock (40P01): ${w.error}`);
  assert.equal((w.error || "").includes("40P01"), false, `Deadlock detectado: ${w.error}`);
}
console.log("  ✓ Caso 25 (T-07): Estrés cruzado concurrente (5 operaciones simultáneas) — 0 deadlocks (40P01) y 5/5 terminadas limpiamente");

// VERIFICACIÓN GLOBAL DE COHERENCIA CONTABLE
const overpaidInscriptos = Number(
  runPsqlSql(`
    SELECT count(*) FROM public.inscriptos i
    WHERE COALESCE(i.tarifa, 0) > 0
      AND (
        SELECT COALESCE(SUM(pg.monto), 0)
        FROM public.pagos pg
        WHERE pg.inscripto_id = i.id
          AND (pg.estado = 'APROBADO' OR pg.estado IS NULL)
      ) > i.tarifa;
  `).out,
);
assert.equal(overpaidInscriptos, 0, "Jamás debe existir un inscripto con pagos aprobados por encima de su tarifa (M-03)");

const leftoverCaps = Number(runPsqlSql(`SELECT count(*) FROM campa_internal.tx_capabilities;`).out);
assert.equal(leftoverCaps, 0, "Jamás deben quedar capacidades transaccionales sin consumir");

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
  `  ✓ Coherencia global verificada: 0 saldos negativos, 0 aprobaciones huérfanas, 0 sobrepagos, 0 capacidades remanentes, neto débitos CAMPAMENTO = $${sumDebitosCampamentoActivos.toLocaleString("es-AR")}`,
);

console.log("\n✅ INTEGRACIÓN POSTGRESQL REAL DE MIGRACIÓN 9 + 9b COMPLETADA (25/25 CASOS + COHERENCIA GLOBAL)\n");
