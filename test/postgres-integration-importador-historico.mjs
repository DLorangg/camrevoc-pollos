/**
 * Suite Reproducible de Integración contra PostgreSQL 17.6 Real (Local y Descartable)
 * para la Migración 8 (`docs/sql/2026-campamento-identidad-importador.sql`) y la cadena
 * completa de las 8 migraciones en `camrevoc-campa`.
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
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("close", (code) => {
      resolve({ ok: code === 0, code, out: stdout.trim(), error: stderr.trim() });
    });
    child.stdin.write(fullSql);
    child.stdin.end();
  });
}

/**
 * Ejecuta una carrera concurrente 100% determinista con DOS conexiones PostgreSQL reales:
 *  1. Conexión A abre `BEGIN;`, ejecuta `sqlA` (dejando su inserción sin commitear) y emite un marcador `READY|...`.
 *  2. Al recibir `READY|`, se lanza Conexión B (`appNameB`) con `sqlB` en paralelo.
 *  3. Se espera a que `pg_stat_activity` confirme que Conexión B está bloqueada en `wait_event_type = 'Lock'`
 *     (demostrando que superó la validación previa en ventana TOCTOU y colisionó en el lock/índice único).
 *  4. Se envía `finalActionA` (`COMMIT` o `ROLLBACK`) a Conexión A y se recolectan ambos resultados.
 */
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
  childA.stderr.on("data", (chunk) => {
    errA += chunk.toString();
  });

  childA.stdin.write(`BEGIN;\nSET LOCAL ROLE service_role;\n${sqlA}\n`);

  let readyLine;
  try {
    readyLine = await Promise.race([
      readyPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout esperando READY| en Conexión A. stderr=${errA}`)), 8000)),
    ]);

    const promiseB = runPsqlSqlAsync(sqlB, { role: "service_role", appName: appNameB });

    // Confirmar en pg_stat_activity que Conexión B llegó al bloqueo de PostgreSQL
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
      `Se esperaba observar a Conexión B (${appNameB}) esperando en Lock (TOCTOU real), obtenido: '${observedWaitEvent}'`,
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

console.log("==========================================================================");
console.log("INTEGRACIÓN POSTGRESQL 17.6 REAL — MIGRACIÓN 8 (IDENTIDAD E IMPORTADOR)");
console.log("==========================================================================\n");

const pgVer = runPsqlSql("SHOW server_version;").out;
console.log(`Motor PostgreSQL local descartable: ${pgVer}\n`);

// 1. Preparar roles, tablas base, Storage mock, probar guard y aplicar las 8 migraciones
console.log("1. Aplicando cadena completa de 8 migraciones y probando guard de prerrequisitos...");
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

  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES ('Gomez', 'Lucia', '41000001', '4ta Etapa', 'ANIMADOR', 'Regina', 200000);
`);

// Migración 8 debe abortar antes de Migración 6
const guardFail = runPsqlFile("docs/sql/2026-campamento-identidad-importador.sql", { allowError: true });
assert.equal(guardFail.ok, false);
assert.match(guardFail.error, /MIGRACION_8_PREREQUISITE_MISSING/);

// Aplicar migraciones 1..8 en orden oficial
runPsqlFile("docs/sql/2026-campamento-rls-remediation.sql");
runPsqlFile("docs/sql/2026-campamento-rate-limit.sql");
runPsqlFile("docs/sql/2026-campamento-storage-hardening.sql");
runPsqlFile("docs/sql/2026-campamento-bajas-devoluciones.sql");
runPsqlFile("docs/sql/2026-campamento-galerias-privadas.sql");
runPsqlFile("docs/sql/2026-campamento-saldos-favor.sql");
runPsqlFile("docs/sql/2026-ravioles-pedidos.sql");
runPsqlFile("docs/sql/2026-campamento-identidad-importador.sql");
// Re-ejecución idempotente de Migración 8
runPsqlFile("docs/sql/2026-campamento-identidad-importador.sql");
console.log("   ✔ Cadena completa de 8 migraciones aplicada, guard y re-ejecución idempotente verificados.");

// 2. Verificar privilegios, SECURITY DEFINER, search_path, OWNER y RLS en catálogo
console.log("2. Verificando privilegios de catálogo (SECURITY DEFINER, search_path=pg_catalog, OWNER=postgres, RLS)...");
const securityFns = [
  { sig: "public.campa_sync_inscripto_persona()", expectServiceRoleExec: false },
  { sig: "public.campa_registrar_movimiento_saldo(uuid,text,bigint,text,text,text,text,text,jsonb)", expectServiceRoleExec: true },
  { sig: "public.campa_importar_lote_saldos(jsonb,text,text)", expectServiceRoleExec: true },
  { sig: "public.campa_importar_ravioles_historico_atomico(jsonb,text,text)", expectServiceRoleExec: true },
];
for (const fn of securityFns) {
  const row = runPsqlSql(`
    SELECT
      pg_get_userbyid(p.proowner),
      p.prosecdef,
      COALESCE(array_to_string(p.proconfig, ','), ''),
      has_function_privilege('public', p.oid, 'EXECUTE'),
      has_function_privilege('anon', p.oid, 'EXECUTE'),
      has_function_privilege('authenticated', p.oid, 'EXECUTE'),
      has_function_privilege('service_role', p.oid, 'EXECUTE')
    FROM pg_proc p
    WHERE p.oid = '${fn.sig}'::regprocedure;
  `).out;
  const [owner, secdef, cfg, pubE, anonE, authE, srE] = row.split("|");
  assert.equal(owner, "postgres", `OWNER inválido en ${fn.sig}: ${owner}`);
  assert.equal(secdef, "t", `SECURITY DEFINER faltante en ${fn.sig}`);
  assert.ok(cfg.includes("search_path=pg_catalog"), `search_path inseguro en ${fn.sig}: ${cfg}`);
  assert.equal(pubE, "f", `PUBLIC no debe tener EXECUTE en ${fn.sig}`);
  assert.equal(anonE, "f", `anon no debe tener EXECUTE en ${fn.sig}`);
  assert.equal(authE, "f", `authenticated no debe tener EXECUTE en ${fn.sig}`);
  assert.equal(srE, fn.expectServiceRoleExec ? "t" : "f", `EXECUTE service_role inesperado en ${fn.sig}: ${srE}`);
}
for (const tbl of ["inscriptos", "personas", "saldos_movimientos"]) {
  const rls = runPsqlSql(
    `SELECT c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = '${tbl}';`,
  ).out;
  assert.equal(rls, "t|t", `RLS/FORCE RLS debe estar activo en public.${tbl}: ${rls}`);
}
console.log("   ✔ Hardening de catálogo verificado en las 4 funciones y RLS/FORCE RLS en 3 tablas.");

// 3. Importación histórica con alta de persona inexistente + múltiples movimientos para la misma persona
console.log("3. Probando importación histórica (alta en personas SIN inscriptos + múltiples movimientos por persona)...");
const personaExistenteId = runPsqlSql("SELECT id FROM public.personas WHERE dni = '41000001';").out;
assert.ok(personaExistenteId.length === 36);

const lote1 = JSON.stringify([
  {
    modo: "EXISTENTE",
    persona_id: personaExistenteId,
    dni: "41000001",
    apellido: null,
    nombre: null,
    etapa_referencia: null,
    importe: 14000,
    concepto: "Ganancia histórica venta de ravioles (2026-05)",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:41000001:aaaa1111",
    idempotency_key: "ravioles-hist:2026-05:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    metadata: { registro_id: "reg:aaaa1111", ocurrencia_canonica: 1 },
  },
  {
    modo: "CREAR_PERSONA",
    persona_id: null,
    dni: "45111222",
    apellido: "Salazar",
    nombre: "Martin",
    etapa_referencia: null,
    importe: 12000,
    concepto: "Ganancia histórica venta de ravioles (2026-05)",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:45111222:bbbb1111",
    idempotency_key: "ravioles-hist:2026-05:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    metadata: { registro_id: "reg:bbbb1111", ocurrencia_canonica: 1 },
  },
  {
    modo: "CREAR_PERSONA",
    persona_id: null,
    dni: "45111222",
    apellido: "Salazar",
    nombre: "Martin",
    etapa_referencia: null,
    importe: 24500,
    concepto: "Ganancia histórica venta de ravioles (2026-05)",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:45111222:cccc2222",
    idempotency_key: "ravioles-hist:2026-05:cccccccccccccccccccccccccccccccccccccccc",
    metadata: { registro_id: "reg:cccc2222", ocurrencia_canonica: 1 },
  },
]);

const res1 = runPsqlSql(
  `SELECT procesados, personas_creadas, personas_reutilizadas, acreditados, omitidos_duplicados, total_acreditado
   FROM public.campa_importar_ravioles_historico_atomico('${lote1}'::jsonb, 'Sol C.', 'batch-hist-001');`,
  { role: "service_role" },
).out;
assert.equal(res1, "3|1|1|3|0|50500");

const personaNuevaId = runPsqlSql("SELECT id FROM public.personas WHERE dni = '45111222';").out;
assert.ok(personaNuevaId.length === 36);
assert.equal(runPsqlSql("SELECT count(*) FROM public.inscriptos WHERE dni = '45111222';").out, "0");
assert.equal(
  runPsqlSql(`SELECT count(*), sum(importe) FROM public.saldos_movimientos WHERE persona_id = '${personaNuevaId}';`).out,
  "2|36500",
);
console.log("   ✔ 1 identidad creada (0 inscriptos), 2 movimientos independientes acreditados en mismo lote ($36.500).");

// 4. Idempotencia parcial y repetición completa (incluyendo múltiples movimientos de misma persona)
console.log("4. Verificando idempotencia parcial y completa en campa_importar_lote_saldos...");
const loteParcial = JSON.stringify([
  {
    modo: "CREAR_PERSONA",
    persona_id: null,
    dni: "45111222",
    apellido: "Salazar",
    nombre: "Martin",
    etapa_referencia: null,
    importe: 12000,
    concepto: "Ganancia histórica venta de ravioles (2026-05)",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:45111222:bbbb1111",
    idempotency_key: "ravioles-hist:2026-05:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    metadata: { registro_id: "reg:bbbb1111" },
  },
  {
    modo: "CREAR_PERSONA",
    persona_id: null,
    dni: "45111222",
    apellido: "Salazar",
    nombre: "Martin",
    etapa_referencia: null,
    importe: 7000,
    concepto: "Ganancia histórica venta de ravioles (2026-05)",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:45111222:dddd3333",
    idempotency_key: "ravioles-hist:2026-05:dddddddddddddddddddddddddddddddddddddddd",
    metadata: { registro_id: "reg:dddd3333" },
  },
]);
const resParcial = runPsqlSql(
  `SELECT procesados, personas_creadas, personas_reutilizadas, acreditados, omitidos_duplicados, total_acreditado
   FROM public.campa_importar_ravioles_historico_atomico('${loteParcial}'::jsonb, 'Sol C.', 'batch-hist-002');`,
  { role: "service_role" },
).out;
assert.equal(resParcial, "2|0|1|1|1|7000");

// Repetir lote 1 entero -> 0 creadas, 0 acreditados, 3 duplicados omitidos
const resReplay = runPsqlSql(
  `SELECT procesados, personas_creadas, personas_reutilizadas, acreditados, omitidos_duplicados, total_acreditado
   FROM public.campa_importar_ravioles_historico_atomico('${lote1}'::jsonb, 'Sol C.', 'batch-hist-003');`,
  { role: "service_role" },
).out;
assert.equal(resReplay, "3|0|2|0|3|0");
assert.equal(runPsqlSql("SELECT count(*) FROM public.personas WHERE dni = '45111222';").out, "1");
console.log("   ✔ Idempotencia parcial (1 acreditado / 1 omitido) y total (0 acreditados / 3 omitidos) verificadas.");

// 5. Inscripción posterior al campamento del animador creado por Ravioles
console.log("5. Probando inscripción posterior al campamento reutilizando persona_id e historial económico...");
runPsqlSql(
  `INSERT INTO public.inscriptos
     (apellido, nombre, dni, etapa, rol, destino, tarifa, regimen_alimentario, detalle_alimentario)
   VALUES
     ('Salazar', 'Martin Alejandro', '45111222', '5ta Etapa', 'ANIMADOR', 'Regina', 200000, 'Celíaco', 'Sin TACC');`,
  { role: "service_role" },
);

const postInscripcion = runPsqlSql(`
  SELECT
    i.persona_id::text,
    i.tarifa,
    i.regimen_alimentario,
    i.detalle_alimentario,
    p.apellido,
    p.nombre,
    p.etapa_referencia,
    (SELECT count(*) FROM public.personas WHERE dni = '45111222'),
    (SELECT sum(CASE WHEN tipo='CREDITO' THEN importe ELSE -importe END) FROM public.saldos_movimientos WHERE persona_id = p.id)
  FROM public.inscriptos i
  JOIN public.personas p ON p.id = i.persona_id
  WHERE i.dni = '45111222';
`).out;
assert.equal(
  postInscripcion,
  `${personaNuevaId}|200000|Celíaco|Sin TACC|Salazar|Martin|5ta Etapa|1|43500`,
);
console.log("   ✔ Inscripción posterior reutilizó el mismo persona_id UUID, completó etapa_referencia NULL, guardó datos completos y preservó $43.500.");

// 6. Trigger endurecido en UPDATE (protección contra duplicados y reasignación silenciosa)
console.log("6. Verificando trigger endurecido en UPDATE de inscriptos (edición normal, formato DNI y bloqueos)...");
// Edición de datos no-DNI -> OK y conserva persona_id
runPsqlSql(`UPDATE public.inscriptos SET detalle_alimentario = 'Sin TACC verificado' WHERE dni = '45111222';`);
assert.equal(runPsqlSql("SELECT persona_id FROM public.inscriptos WHERE dni = '45111222';").out, personaNuevaId);

// Normalización de formato del mismo DNI -> OK y conserva persona_id
runPsqlSql(`UPDATE public.inscriptos SET dni = '45.111.222' WHERE dni = '45111222';`);
assert.equal(runPsqlSql("SELECT persona_id FROM public.inscriptos WHERE dni = '45.111.222';").out, personaNuevaId);
runPsqlSql(`UPDATE public.inscriptos SET dni = '45111222' WHERE dni = '45.111.222';`);

// Cambio a otro DNI distinto -> BLOQUEADO
const badDniUpdate = runPsqlSql(
  `UPDATE public.inscriptos SET dni = '49999888' WHERE dni = '45111222';`,
  { allowError: true },
);
assert.equal(badDniUpdate.ok, false);
assert.match(badDniUpdate.error, /INSCRIPTO_DNI_CHANGE_REQUIRES_RECONCILIATION/);
assert.equal(runPsqlSql("SELECT count(*) FROM public.personas WHERE dni = '49999888';").out, "0");

// Reasignación directa de persona_id -> BLOQUEADO
const badReassign = runPsqlSql(
  `UPDATE public.inscriptos SET persona_id = '${personaExistenteId}' WHERE dni = '45111222';`,
  { allowError: true },
);
assert.equal(badReassign.ok, false);
assert.match(badReassign.error, /INSCRIPTO_PERSONA_REASSIGNMENT_BLOCKED/);

// INSERT con persona_id incompatible con el DNI -> BLOQUEADO
const badInsertMismatch = runPsqlSql(
  `INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa, persona_id)
   VALUES ('Otro', 'Caso', '48000999', '1ra Etapa', 'ANIMADOR', 'Junín', 550000, '${personaExistenteId}');`,
  { allowError: true },
);
assert.equal(badInsertMismatch.ok, false);
assert.match(badInsertMismatch.error, /INSCRIPTO_PERSONA_DNI_MISMATCH/);
console.log("   ✔ Trigger endurecido preserva identidad ante ediciones válidas y bloquea cambios silenciosos de DNI/persona_id.");

// 7. Atomicidad (rollback completo ante error en un ítem del lote)
console.log("7. Probando rollback atómico completo ante fallo en un ítem del lote...");
const loteRollback = JSON.stringify([
  {
    modo: "CREAR_PERSONA",
    persona_id: null,
    dni: "47000111",
    apellido: "Rollback",
    nombre: "Uno",
    etapa_referencia: "2da Etapa",
    importe: 5000,
    concepto: "Ganancia histórica venta de ravioles (2026-05)",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:47000111:rb000001",
    idempotency_key: "ravioles-hist:2026-05:rb11111111111111111111111111111111111111",
    metadata: {},
  },
  {
    modo: "EXISTENTE",
    persona_id: personaExistenteId,
    dni: "47000222", // Mismatch deliberado: personaExistenteId tiene DNI 41000001
    apellido: null,
    nombre: null,
    etapa_referencia: null,
    importe: 5000,
    concepto: "Ganancia histórica venta de ravioles (2026-05)",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:47000222:rb000002",
    idempotency_key: "ravioles-hist:2026-05:rb22222222222222222222222222222222222222",
    metadata: {},
  },
]);
const rbRes = runPsqlSql(
  `SELECT * FROM public.campa_importar_ravioles_historico_atomico('${loteRollback}'::jsonb, 'Sol C.', 'batch-rb-001');`,
  { role: "service_role", allowError: true },
);
assert.equal(rbRes.ok, false);
assert.match(rbRes.error, /PERSONA_DNI_MISMATCH/);
assert.equal(runPsqlSql("SELECT count(*) FROM public.personas WHERE dni = '47000111';").out, "0");
assert.equal(
  runPsqlSql("SELECT count(*) FROM public.saldos_movimientos WHERE idempotency_key LIKE 'ravioles-hist:2026-05:rb%';").out,
  "0",
);
console.log("   ✔ Rollback atómico verificado: 0 personas creadas y 0 créditos ante error en el lote.");

// 8. Concurrencia real con 2 conexiones paralelas + H-08
console.log("8. Probando concurrencia real (2 conexiones paralelas en orden inverso) y guard H-08...");
const concItemsA = [
  {
    modo: "CREAR_PERSONA",
    persona_id: null,
    dni: "48111001",
    apellido: "Conc",
    nombre: "Uno",
    etapa_referencia: "1ra Etapa",
    importe: 10000,
    concepto: "Ganancia histórica venta de ravioles (2026-05)",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:48111001:cc000001",
    idempotency_key: "ravioles-hist:2026-05:conc111111111111111111111111111111111111",
    metadata: {},
  },
  {
    modo: "CREAR_PERSONA",
    persona_id: null,
    dni: "48111002",
    apellido: "Conc",
    nombre: "Dos",
    etapa_referencia: "2da Etapa",
    importe: 20000,
    concepto: "Ganancia histórica venta de ravioles (2026-05)",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:48111002:cc000002",
    idempotency_key: "ravioles-hist:2026-05:conc222222222222222222222222222222222222",
    metadata: {},
  },
  {
    modo: "CREAR_PERSONA",
    persona_id: null,
    dni: "48111003",
    apellido: "Conc",
    nombre: "Tres",
    etapa_referencia: "3ra Etapa",
    importe: 30000,
    concepto: "Ganancia histórica venta de ravioles (2026-05)",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:48111003:cc000003",
    idempotency_key: "ravioles-hist:2026-05:conc333333333333333333333333333333333333",
    metadata: {},
  },
];
const concItemsB = [...concItemsA].reverse();

const [c1, c2] = await Promise.all([
  runPsqlSqlAsync(
    `SELECT procesados, personas_creadas, personas_reutilizadas, acreditados, omitidos_duplicados, total_acreditado
     FROM public.campa_importar_ravioles_historico_atomico('${JSON.stringify(concItemsA)}'::jsonb, 'Op A', 'batch-conc-a');`,
    { role: "service_role" },
  ),
  runPsqlSqlAsync(
    `SELECT procesados, personas_creadas, personas_reutilizadas, acreditados, omitidos_duplicados, total_acreditado
     FROM public.campa_importar_ravioles_historico_atomico('${JSON.stringify(concItemsB)}'::jsonb, 'Op B', 'batch-conc-b');`,
    { role: "service_role" },
  ),
]);
assert.equal(c1.ok, true, `Conn 1 falló: ${c1.error}`);
assert.equal(c2.ok, true, `Conn 2 falló: ${c2.error}`);

const parseRow = (s) => s.split("|").map(Number);
const rA = parseRow(c1.out);
const rB = parseRow(c2.out);
assert.equal(rA[3] + rB[3], 3, "Deben acreditarse exactamente 3 créditos en total");
assert.equal(rA[4] + rB[4], 3, "Deben omitirse exactamente 3 duplicados en total");
assert.equal(rA[5] + rB[5], 60000, "Total acreditado combinado debe ser exactamente $60.000");
assert.equal(
  runPsqlSql("SELECT count(*) FROM public.personas WHERE dni IN ('48111001','48111002','48111003');").out,
  "3",
);
assert.equal(
  runPsqlSql("SELECT count(*) FROM public.saldos_movimientos WHERE idempotency_key LIKE 'ravioles-hist:2026-05:conc%';").out,
  "3",
);

// Guard H-08: colisión de idempotency_key con otro persona_id en movimiento individual
const h08 = runPsqlSql(
  `SELECT ok, error_code FROM public.campa_registrar_movimiento_saldo(
     '${personaExistenteId}'::uuid,
     'CREDITO',
     5000,
     'Prueba colisión',
     'VENTA_RAVIOLES',
     'Sol C.',
     'ravioles-hist:2026-05:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
     'ref-test',
     '{}'::jsonb
   );`,
  { role: "service_role" },
).out;
assert.equal(h08, "f|IDEMPOTENCY_KEY_PERSONA_MISMATCH");

// Guard H-M8-01: colisión cross-DNI con la misma idempotency_key dentro del mismo lote
// (debe abortar con IDEMPOTENCY_KEY_PERSONA_MISMATCH y hacer rollback completo)
const loteCrossDniMismoLote = JSON.stringify([
  {
    modo: "CREAR_PERSONA",
    persona_id: null,
    dni: "48999001",
    apellido: "Cross",
    nombre: "Uno",
    etapa_referencia: "1ra Etapa",
    importe: 5000,
    concepto: "Colisión cross-DNI intra-lote 1",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:48999001:hm801a",
    idempotency_key: "ravioles-hist:2026-05:hm801samebatch1111111111111111111111",
    metadata: {},
  },
  {
    modo: "CREAR_PERSONA",
    persona_id: null,
    dni: "48999002",
    apellido: "Cross",
    nombre: "Dos",
    etapa_referencia: "2da Etapa",
    importe: 5000,
    concepto: "Colisión cross-DNI intra-lote 2",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:48999002:hm801b",
    idempotency_key: "ravioles-hist:2026-05:hm801samebatch1111111111111111111111",
    metadata: {},
  },
]);
const crossSameBatch = runPsqlSql(
  `SELECT * FROM public.campa_importar_ravioles_historico_atomico('${loteCrossDniMismoLote}'::jsonb, 'Sol C.', 'batch-hm801-1');`,
  { role: "service_role", allowError: true },
);
assert.equal(crossSameBatch.ok, false, "Colisión cross-DNI intra-lote debe ser rechazada");
assert.match(crossSameBatch.error, /IDEMPOTENCY_KEY_PERSONA_MISMATCH/);
assert.equal(
  runPsqlSql("SELECT count(*) FROM public.personas WHERE dni IN ('48999001','48999002');").out,
  "0",
  "Rollback total: ninguna persona debe persistir tras colisión cross-DNI intra-lote",
);
assert.equal(
  runPsqlSql("SELECT count(*) FROM public.saldos_movimientos WHERE idempotency_key LIKE 'ravioles-hist:2026-05:hm801%';").out,
  "0",
  "Rollback total: ningún movimiento debe persistir tras colisión cross-DNI intra-lote",
);

// Guard H-M8-01 en llamada directa a campa_importar_lote_saldos (clave existente de otra persona)
const loteDirectoCross = JSON.stringify([
  {
    persona_id: personaExistenteId,
    importe: 5000,
    concepto: "Colisión directa cross-persona",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ref-hm801-directo",
    idempotency_key: "ravioles-hist:2026-05:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    metadata: {},
  },
]);
const crossDirecto = runPsqlSql(
  `SELECT * FROM public.campa_importar_lote_saldos('${loteDirectoCross}'::jsonb, 'Sol C.', 'batch-hm801-2');`,
  { role: "service_role", allowError: true },
);
assert.equal(crossDirecto.ok, false, "campa_importar_lote_saldos directo debe rechazar clave de otra persona");
assert.match(crossDirecto.error, /IDEMPOTENCY_KEY_PERSONA_MISMATCH/);

console.log("   ✔ Concurrencia paralela (0 deadlocks, 3 personas únicas, 3 créditos exactos), H-08 y H-M8-01 verificados.");

// 9. Pendiente A (C4 permanente): concurrencia real cross-DNI con 2 DNIs nuevos y misma idempotency_key
console.log("9. Probando C4 permanente: concurrencia real 2 conexiones (2 DNIs nuevos + misma idempotency_key)...");
const c4Key = "ravioles-hist:2026-05:c4conccross11111111111111111111111111";
const c4ItemA = JSON.stringify([
  {
    modo: "CREAR_PERSONA",
    persona_id: null,
    dni: "48999101",
    apellido: "Carrera",
    nombre: "Ganadora",
    etapa_referencia: "4ta Etapa",
    importe: 11000,
    concepto: "C4 concurrencia cross-DNI A",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:48999101:c4a",
    idempotency_key: c4Key,
    metadata: { prueba: "C4-A" },
  },
]);
const c4ItemB = JSON.stringify([
  {
    modo: "CREAR_PERSONA",
    persona_id: null,
    dni: "48999102",
    apellido: "Carrera",
    nombre: "Perdedora",
    etapa_referencia: "5ta Etapa",
    importe: 11000,
    concepto: "C4 concurrencia cross-DNI B",
    categoria: "VENTA_RAVIOLES",
    referencia_origen: "ravioles-hist:2026-05:dni:48999102:c4b",
    idempotency_key: c4Key,
    metadata: { prueba: "C4-B" },
  },
]);

const c4Race = await runDeterministicConcurrentRace({
  sqlA: `SELECT 'READY|' || procesados || '|' || personas_creadas || '|' || personas_reutilizadas || '|' || acreditados || '|' || omitidos_duplicados || '|' || total_acreditado
         FROM public.campa_importar_ravioles_historico_atomico('${c4ItemA}'::jsonb, 'Op C4 A', 'batch-c4-a');`,
  sqlB: `SELECT procesados, personas_creadas, personas_reutilizadas, acreditados, omitidos_duplicados, total_acreditado
         FROM public.campa_importar_ravioles_historico_atomico('${c4ItemB}'::jsonb, 'Op C4 B', 'batch-c4-b');`,
  appNameB: "pgtest_c4_conn_b",
  finalActionA: "COMMIT",
});
assert.equal(c4Race.resA.ok, true, `C4 Conn A debió confirmar: ${c4Race.resA.error}`);
assert.equal(c4Race.readyLine, "READY|1|1|0|1|0|11000");
assert.equal(c4Race.resB.ok, false, "C4 Conn B debió rechazarse por colisión cross-DNI");
assert.match(c4Race.resB.error, /IDEMPOTENCY_KEY_PERSONA_MISMATCH/);
assert.doesNotMatch(c4Race.resB.error, /23505|duplicate key value/);

// Verificar estado final en PostgreSQL: 1 movimiento, 1 persona (ganadora), rollback total de perdedora
assert.equal(
  runPsqlSql(`SELECT count(*), sum(importe) FROM public.saldos_movimientos WHERE idempotency_key = '${c4Key}';`).out,
  "1|11000",
  "C4: debe existir exactamente 1 movimiento por $11.000",
);
assert.equal(
  runPsqlSql(
    `SELECT p.dni FROM public.saldos_movimientos m JOIN public.personas p ON p.id = m.persona_id WHERE m.idempotency_key = '${c4Key}';`,
  ).out,
  "48999101",
  "C4: el movimiento debe pertenecer exclusivamente al DNI ganador",
);
assert.equal(runPsqlSql("SELECT count(*) FROM public.personas WHERE dni = '48999101';").out, "1");
assert.equal(
  runPsqlSql("SELECT count(*) FROM public.personas WHERE dni = '48999102';").out,
  "0",
  "C4: el DNI perdedor debe haberse revertido completamente (rollback total)",
);
assert.equal(runPsqlSql("SELECT count(*) FROM public.inscriptos WHERE dni IN ('48999101','48999102');").out, "0");
console.log(`   ✔ C4 verificado (wait=${c4Race.observedWaitEvent}): 1 movimiento ($11.000 para 48999101), Conn B rechazada con IDEMPOTENCY_KEY_PERSONA_MISMATCH y rollback total de 48999102.`);

// 10. Pendiente B: concurrencia real, idempotencia y rollback en RPC individual campa_registrar_movimiento_saldo
console.log("10. Probando RPC individual campa_registrar_movimiento_saldo (concurrencia misma/distinta persona, TOCTOU, repetición, rollback)...");
const saldoP1Antes = Number(
  runPsqlSql(
    `SELECT COALESCE(sum(CASE WHEN tipo='CREDITO' THEN importe ELSE -importe END), 0) FROM public.saldos_movimientos WHERE persona_id = '${personaExistenteId}';`,
  ).out,
);
const saldoP2Antes = Number(
  runPsqlSql(
    `SELECT COALESCE(sum(CASE WHEN tipo='CREDITO' THEN importe ELSE -importe END), 0) FROM public.saldos_movimientos WHERE persona_id = '${personaNuevaId}';`,
  ).out,
);

// 10.1 Misma clave y misma persona en llamadas concurrentes reales
const keyIndivSame = "indiv-conc-same-00000001";
const raceSame = await runDeterministicConcurrentRace({
  sqlA: `SELECT 'READY', ok, COALESCE(error_code, ''), already_existed, COALESCE(movimiento_id::text, ''), nuevo_saldo
         FROM public.campa_registrar_movimiento_saldo('${personaExistenteId}'::uuid, 'CREDITO', 4500, 'Indiv conc misma persona A', 'VENTA_RAVIOLES', 'Op A', '${keyIndivSame}', 'ref-ind-same', '{}'::jsonb);`,
  sqlB: `SELECT ok, COALESCE(error_code, ''), already_existed, COALESCE(movimiento_id::text, ''), nuevo_saldo
         FROM public.campa_registrar_movimiento_saldo('${personaExistenteId}'::uuid, 'CREDITO', 4500, 'Indiv conc misma persona B', 'VENTA_RAVIOLES', 'Op B', '${keyIndivSame}', 'ref-ind-same', '{}'::jsonb);`,
  appNameB: "pgtest_indiv_same_b",
  finalActionA: "COMMIT",
});
assert.equal(raceSame.resA.ok, true, `10.1 Conn A falló: ${raceSame.resA.error}`);
assert.equal(raceSame.resB.ok, true, `10.1 Conn B falló: ${raceSame.resB.error}`);
const [, sameOkA, sameErrA, sameExA, sameMovIdA, sameSaldoA] = raceSame.readyLine.split("|");
const [sameOkB, sameErrB, sameExB, sameMovIdB, sameSaldoB] = raceSame.resB.out.split("|");
assert.equal(sameOkA, "t");
assert.equal(sameErrA, "");
assert.equal(sameExA, "f");
assert.equal(Number(sameSaldoA), saldoP1Antes + 4500);
assert.equal(sameOkB, "t");
assert.equal(sameErrB, "");
assert.equal(sameExB, "t", "10.1 Conn B debe devolver already_existed=t sin duplicar");
assert.equal(sameMovIdB, sameMovIdA, "10.1 Conn B debe devolver el mismo movimiento_id");
assert.equal(Number(sameSaldoB), saldoP1Antes + 4500);
assert.equal(
  runPsqlSql(`SELECT count(*), sum(importe) FROM public.saldos_movimientos WHERE idempotency_key = '${keyIndivSame}';`).out,
  "1|4500",
);

// 10.2 Repetición idempotente válida (secuencial) para la misma persona
const replaySame = runPsqlSql(
  `SELECT ok, COALESCE(error_code, ''), already_existed, COALESCE(movimiento_id::text, ''), nuevo_saldo
   FROM public.campa_registrar_movimiento_saldo('${personaExistenteId}'::uuid, 'CREDITO', 4500, 'Indiv replay misma persona', 'VENTA_RAVIOLES', 'Op C', '${keyIndivSame}', 'ref-ind-same', '{}'::jsonb);`,
  { role: "service_role" },
).out;
assert.equal(replaySame, `t||t|${sameMovIdA}|${saldoP1Antes + 4500}`);

// 10.3 Clave previamente registrada para otra persona
const crossPreExist = runPsqlSql(
  `SELECT ok, COALESCE(error_code, ''), already_existed, COALESCE(movimiento_id::text, ''), nuevo_saldo
   FROM public.campa_registrar_movimiento_saldo('${personaNuevaId}'::uuid, 'CREDITO', 4500, 'Indiv preexistente cross', 'VENTA_RAVIOLES', 'Op D', '${keyIndivSame}', 'ref-ind-cross-pre', '{}'::jsonb);`,
  { role: "service_role" },
).out;
assert.equal(crossPreExist, `f|IDEMPOTENCY_KEY_PERSONA_MISMATCH|f||${saldoP2Antes}`);

// 10.4 Misma clave y personas DIFERENTES en llamadas concurrentes reales (ventana TOCTOU)
const keyIndivCross = "indiv-conc-cross-0000001";
const saldoP1TrasSame = saldoP1Antes + 4500;
const raceCross = await runDeterministicConcurrentRace({
  sqlA: `SELECT 'READY', ok, COALESCE(error_code, ''), already_existed, COALESCE(movimiento_id::text, ''), nuevo_saldo
         FROM public.campa_registrar_movimiento_saldo('${personaExistenteId}'::uuid, 'CREDITO', 6000, 'Indiv conc cross P1', 'VENTA_RAVIOLES', 'Op A', '${keyIndivCross}', 'ref-ind-cross', '{}'::jsonb);`,
  sqlB: `SELECT ok, COALESCE(error_code, ''), already_existed, COALESCE(movimiento_id::text, ''), nuevo_saldo
         FROM public.campa_registrar_movimiento_saldo('${personaNuevaId}'::uuid, 'CREDITO', 6000, 'Indiv conc cross P2', 'VENTA_RAVIOLES', 'Op B', '${keyIndivCross}', 'ref-ind-cross', '{}'::jsonb);`,
  appNameB: "pgtest_indiv_cross_b",
  finalActionA: "COMMIT",
});
assert.equal(raceCross.resA.ok, true, `10.4 Conn A falló: ${raceCross.resA.error}`);
assert.equal(raceCross.resB.ok, true, `10.4 Conn B no debe lanzar error SQL 23505 sin tratar: ${raceCross.resB.error}`);
const [, crossOkA, crossErrA, crossExA, crossMovIdA, crossSaldoA] = raceCross.readyLine.split("|");
assert.equal(crossOkA, "t");
assert.equal(crossErrA, "");
assert.equal(crossExA, "f");
assert.ok(crossMovIdA.length === 36);
assert.equal(Number(crossSaldoA), saldoP1TrasSame + 6000);
assert.equal(
  raceCross.resB.out,
  `f|IDEMPOTENCY_KEY_PERSONA_MISMATCH|f||${saldoP2Antes}`,
  "10.4 Conn B debe devolver error de negocio IDEMPOTENCY_KEY_PERSONA_MISMATCH sin 23505",
);
assert.equal(
  runPsqlSql(`SELECT count(*), sum(importe), min(persona_id::text) FROM public.saldos_movimientos WHERE idempotency_key = '${keyIndivCross}';`).out,
  `1|6000|${personaExistenteId}`,
);
assert.equal(
  Number(
    runPsqlSql(
      `SELECT COALESCE(sum(CASE WHEN tipo='CREDITO' THEN importe ELSE -importe END), 0) FROM public.saldos_movimientos WHERE persona_id = '${personaNuevaId}';`,
    ).out,
  ),
  saldoP2Antes,
  "10.4 El saldo de P2 no debe alterarse ante colisión concurrente",
);

// 10.5 Misma clave y personas diferentes cuando Conn A hace ROLLBACK -> Conn B acredita limpiamente
const keyIndivCrossRb = "indiv-conc-cross-rb00001";
const raceCrossRb = await runDeterministicConcurrentRace({
  sqlA: `SELECT 'READY', ok, COALESCE(error_code, ''), already_existed, nuevo_saldo
         FROM public.campa_registrar_movimiento_saldo('${personaExistenteId}'::uuid, 'CREDITO', 3200, 'Indiv cross rollback A', 'VENTA_RAVIOLES', 'Op A', '${keyIndivCrossRb}', 'ref-ind-rb', '{}'::jsonb);`,
  sqlB: `SELECT ok, COALESCE(error_code, ''), already_existed, COALESCE(movimiento_id::text, ''), nuevo_saldo
         FROM public.campa_registrar_movimiento_saldo('${personaNuevaId}'::uuid, 'CREDITO', 3200, 'Indiv cross rollback B', 'VENTA_RAVIOLES', 'Op B', '${keyIndivCrossRb}', 'ref-ind-rb', '{}'::jsonb);`,
  appNameB: "pgtest_indiv_cross_rb_b",
  finalActionA: "ROLLBACK",
});
assert.equal(raceCrossRb.resA.ok, true);
assert.equal(raceCrossRb.resB.ok, true, `10.5 Conn B debió acreditar tras rollback de A: ${raceCrossRb.resB.error}`);
const [rbOkB, rbErrB, rbExB, rbMovIdB, rbSaldoB] = raceCrossRb.resB.out.split("|");
assert.equal(rbOkB, "t");
assert.equal(rbErrB, "");
assert.equal(rbExB, "f");
assert.ok(rbMovIdB.length === 36);
assert.equal(Number(rbSaldoB), saldoP2Antes + 3200);
assert.equal(
  runPsqlSql(`SELECT count(*), sum(importe), min(persona_id::text) FROM public.saldos_movimientos WHERE idempotency_key = '${keyIndivCrossRb}';`).out,
  `1|3200|${personaNuevaId}`,
);
// Confirmar que P1 no recibió el movimiento revertido
assert.equal(
  Number(
    runPsqlSql(
      `SELECT COALESCE(sum(CASE WHEN tipo='CREDITO' THEN importe ELSE -importe END), 0) FROM public.saldos_movimientos WHERE persona_id = '${personaExistenteId}';`,
    ).out,
  ),
  saldoP1TrasSame + 6000,
);
console.log(
  `   ✔ RPC individual verificada (same-wait=${raceSame.observedWaitEvent}, cross-wait=${raceCross.observedWaitEvent}, rb-wait=${raceCrossRb.observedWaitEvent}): 0 duplicados, 0 errores 23505 sin tratar, saldos exactos.`,
);

// 11. No-regresión con flujo online de Ravioles (Migración 7) sobre persona creada por importación histórica
console.log("11. Verificando integración con pedidos online de Ravioles sobre persona creada por importación histórica...");
const pedOnlineId = runPsqlSql(
  `SELECT pedido_id FROM public.rav_registrar_pedido(
     '1111111111111111111111111111111111111111111111111111111111111111', '2026-12', '45111222', '${personaNuevaId}'::uuid,
     'Salazar', 'Martin', NULL,
     1, 1, 'ravioles/1796655600000-aaaaaaaaaaaaaaaaaaaaaaaa.jpg',
     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 12345, 'image/jpeg'
   );`,
  { role: "service_role" },
).out;
assert.ok(pedOnlineId.length === 36);
const aprOnline = runPsqlSql(
  `SELECT ok, nuevo_saldo FROM public.rav_aprobar_pedido('${pedOnlineId}'::uuid, 'Sol C.');`,
  { role: "service_role" },
).out;
// $43.500 históricos + $3.200 (10.5) + 2 cajas * $3.500 ($7.000) = $53.700
assert.equal(aprOnline, `t|${saldoP2Antes + 3200 + 7000}`);
console.log(`   ✔ Pedido online de Ravioles sumó $7.000 sobre el saldo previo ($${saldoP2Antes + 3200} -> $${saldoP2Antes + 3200 + 7000}) bajo el mismo persona_id.`);

console.log("\n==========================================================================");
console.log("RESULTADO FINAL: TODOS LOS BLOQUES POSTGRESQL 17.6 REAL PASARON (11/11 PASS)");
console.log("==========================================================================");
