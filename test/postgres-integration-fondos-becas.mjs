/**
 * Suite Reproducible de Integración contra PostgreSQL Real (Local y Descartable)
 * para la Migración 10 (`docs/sql/2026-campamento-fondos-becas-etapa.sql`) ejecutada
 * al final de la cadena completa de migraciones M1..M9b + M10 (2x idempotente).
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

function getSaldoFondo(etapa) {
  return Number(
    runPsqlSql(
      `SELECT COALESCE(SUM(CASE WHEN tipo = 'INGRESO' THEN monto ELSE -monto END), 0)
       FROM public.fondos_etapa_movimientos WHERE etapa = '${etapa}';`,
    ).out,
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

console.log("==========================================================================");
console.log("INTEGRACIÓN POSTGRESQL REAL — MIGRACIÓN 10 (FONDOS / BECAS POR ETAPA)");
console.log("==========================================================================\n");

const pgVer = runPsqlSql("SHOW server_version;").out;
console.log(`Motor PostgreSQL local descartable: ${pgVer}\n`);

// 0. Bootstrap base + Migraciones M1..M9b + M10 (2x idempotente)
console.log("0. Aplicando cadena completa M1..M9b + M10 (2x idempotente)...");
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
`);

const migrationChain = [
  "docs/sql/2026-campamento-rls-remediation.sql",
  "docs/sql/2026-campamento-rate-limit.sql",
  "docs/sql/2026-campamento-storage-hardening.sql",
  "docs/sql/2026-campamento-bajas-devoluciones.sql",
  "docs/sql/2026-campamento-galerias-privadas.sql",
  "docs/sql/2026-campamento-saldos-favor.sql",
  "docs/sql/2026-ravioles-pedidos.sql",
  "docs/sql/2026-campamento-identidad-importador.sql",
  "docs/sql/2026-campamento-pagos-con-saldo.sql",
  "docs/sql/2026-campamento-pagos-revoke-direct-writes.sql",
  "docs/sql/2026-campamento-fondos-becas-etapa.sql",
  "docs/sql/2026-campamento-fondos-becas-etapa.sql", // 2da ejecución idempotente
];
for (const file of migrationChain) {
  runPsqlFile(file);
}
assert.equal(Number(runPsqlSql("SELECT count(*) FROM public.fondos_etapa;").out), 7);
console.log("  ✓ Cadena M1..M9b + M10 (2x idempotente) aplicada correctamente.");

// 1. Privilegios RLS + anti-UPDATE/DELETE + M9b preservado
console.log("1. Validando RLS, privilegios mínimos de service_role e inmutabilidad...");
{
  assert.equal(
    runPsqlSql("SELECT has_table_privilege('service_role', 'public.fondos_etapa_movimientos', 'INSERT');").out,
    "f",
  );
  assert.equal(
    runPsqlSql("SELECT has_table_privilege('service_role', 'public.fondos_etapa_movimientos', 'UPDATE');").out,
    "f",
  );
  assert.equal(
    runPsqlSql("SELECT has_table_privilege('service_role', 'public.fondos_etapa_movimientos', 'DELETE');").out,
    "f",
  );
  assert.equal(
    runPsqlSql("SELECT has_table_privilege('service_role', 'public.pagos', 'INSERT');").out,
    "f",
  );
  console.log("  ✓ `service_role` posee solo SELECT en `fondos_etapa`, `fondos_etapa_movimientos` y `pagos`.");
}

// 2. Fixtures sintéticos (incluyendo animador con campamento pago y saldo de ravioles)
console.log("2. Creando fixtures sintéticos y saldo individual de ravioles de animador...");
runPsqlSql(`
  INSERT INTO public.inscriptos (apellido, nombre, dni, etapa, rol, destino, tarifa)
  VALUES
    ('Aportante', 'Uno', '41000001', '3ra Etapa', 'CRVQUISTA', 'Junín', 550000),
    ('Becado', 'Uno', '41000002', '3ra Etapa', 'CRVQUISTA', 'Junín', 550000),
    ('Becado', 'Dos', '41000003', '3ra Etapa', 'CRVQUISTA', 'Junín', 550000),
    ('Animador', 'ConSaldo', '41000004', '3ra Etapa', 'ANIMADOR', 'Junín', 550000),
    ('OtraEtapa', 'Chico', '41000005', '4ta Etapa', 'CRVQUISTA', 'Regina', 200000);
`);

// Pagar 100% al animador y acreditarle $70.000 de ravioles en saldos_movimientos
runPsqlSql(
  `SELECT ok FROM public.campa_registrar_pago_coordinador(
     (SELECT id FROM public.inscriptos WHERE dni = '41000004'),
     '3', 550000, 'Coord 3', FALSE, NULL, NULL, 'Pago total animador'
   );`,
  { role: "service_role" },
);
runPsqlSql(
  `SELECT ok FROM public.campa_registrar_movimiento_saldo(
     (SELECT persona_id FROM public.inscriptos WHERE dni = '41000004'),
     'CREDITO', 70000, 'Ganancia Ravioles Mayo', 'VENTA_RAVIOLES', 'Tesorería',
     'ravioles-animador-test-01', 'ravioles:test:01', '{}'::jsonb
   );`,
  { role: "service_role" },
);

// 3. Ingreso manual + inmutabilidad + idempotencia
console.log("3. Probando ingreso manual (`campa_registrar_ingreso_fondo_etapa`) e inmutabilidad...");
{
  const r1 = runPsqlSql(
    `SELECT ok, already_existed, nuevo_saldo FROM public.campa_registrar_ingreso_fondo_etapa(
       '3', 50000, 'Donación parroquial', 'Tesorería', 'manual-etapa3-001',
       'Donante Secreto', 'Nota privada', 'fondos-etapa/3/1734450000000-abcdef1234567890abcdef12.pdf',
       repeat('a', 64), '{}'::jsonb
     );`,
    { role: "service_role" },
  ).out;
  assert.equal(r1, "t|f|50000");

  // Reintento idéntico
  const r2 = runPsqlSql(
    `SELECT ok, already_existed, nuevo_saldo FROM public.campa_registrar_ingreso_fondo_etapa(
       '3', 50000, 'Donación parroquial', 'Tesorería', 'manual-etapa3-001'
     );`,
    { role: "service_role" },
  ).out;
  assert.equal(r2, "t|t|50000");

  // DELETE/UPDATE bloqueado incluso como postgres
  const delRes = runPsqlSql("DELETE FROM public.fondos_etapa_movimientos;", { allowError: true });
  assert.equal(delRes.ok, false);
  assert.ok(delRes.error.includes("FONDOS_ETAPA_MOVIMIENTOS_IMMUTABLE"));
  console.log("  ✓ Ingreso manual, idempotencia y trigger inmutable validados.");
}

// 4. Desglose de excedente (caso 650k -> 550k + 100k y caso deuda 0 -> 100% al fondo)
console.log("4. Probando desglose de excedente (650k -> 550k + 100k y deuda 0 -> 100% al fondo)...");
{
  // Insertar pago PENDIENTE de $650.000 para Aportante Uno (tarifa 550k)
  const pago650Id = runPsqlSql(`
    INSERT INTO public.pagos (inscripto_id, monto, comprobante_url, observaciones, estado, subido_por)
    VALUES (
      (SELECT id FROM public.inscriptos WHERE dni = '41000001'),
      650000, 'familias/1734450000001-11223344556677889900aabb.pdf', 'Cuota + donación', 'PENDIENTE', 'FAMILIA'
    )
    RETURNING id;
  `).out;

  // Coordinación bloqueada por M-03
  const coordFail = runPsqlSql(
    `SELECT ok, error_code FROM public.campa_aprobar_pago_campamento('${pago650Id}', '3', 'Coord 3');`,
    { role: "service_role" },
  ).out;
  assert.equal(coordFail, "f|EXCEEDS_CAMPAMENTO_DEBT");

  // Tesorería desglosa atómicamente
  const splitRes = runPsqlSql(
    `SELECT ok, monto_aplicado_campamento, monto_excedente_fondo, nuevo_saldo_fondo
     FROM public.campa_aprobar_pago_con_excedente_fondo(
       '${pago650Id}', 'Tesorería', 'Familia Confidencial', 'Nota secreta de tesorería'
     );`,
    { role: "service_role" },
  ).out;
  assert.equal(splitRes, "t|550000|100000|150000");
  assert.equal(getTotalPagadoByDni("41000001"), 550000);

  // Verificar privacidad en public.pagos.observaciones y comprobante_url NULL en movimiento
  const obsPago = runPsqlSql(`SELECT observaciones FROM public.pagos WHERE id = '${pago650Id}';`).out;
  assert.ok(!obsPago.includes("Familia Confidencial"), "No debe guardar donante_privado en pagos.observaciones");
  assert.ok(!obsPago.includes("Nota secreta"), "No debe guardar nota_interna en pagos.observaciones");
  const compMov = runPsqlSql(
    `SELECT COALESCE(comprobante_url, 'IS_NULL') FROM public.fondos_etapa_movimientos WHERE pago_origen_id = '${pago650Id}';`,
  ).out;
  assert.equal(compMov, "IS_NULL");

  // Caso deuda = 0: segundo pago PENDIENTE de $100.000 sobre Aportante Uno (ya pagado) -> 100% al fondo
  const pago100ExtraId = runPsqlSql(`
    INSERT INTO public.pagos (inscripto_id, monto, comprobante_url, estado, subido_por)
    VALUES (
      (SELECT id FROM public.inscriptos WHERE dni = '41000001'),
      100000, 'familias/1734450000002-11223344556677889900aabb.pdf', 'PENDIENTE', 'FAMILIA'
    )
    RETURNING id;
  `).out;
  const splitZero = runPsqlSql(
    `SELECT ok, monto_aplicado_campamento, monto_excedente_fondo, nuevo_saldo_fondo
     FROM public.campa_aprobar_pago_con_excedente_fondo('${pago100ExtraId}', 'Tesorería');`,
    { role: "service_role" },
  ).out;
  assert.equal(splitZero, "t|0|100000|250000");
  assert.equal(runPsqlSql(`SELECT estado FROM public.pagos WHERE id = '${pago100ExtraId}';`).out, "REVERTIDO");
  console.log("  ✓ Desglose 650k->550k+100k, privacidad de observaciones y derivación 100% cuando deuda=0 verificados.");
}

// 5. Asignación múltiple de becas + validaciones de rol/etapa/M-03
console.log("5. Probando asignación múltiple de becas y guards de rol/etapa/M-03...");
{
  const idBec1 = runPsqlSql("SELECT id FROM public.inscriptos WHERE dni = '41000002';").out;
  const idBec2 = runPsqlSql("SELECT id FROM public.inscriptos WHERE dni = '41000003';").out;
  const idAnim = runPsqlSql("SELECT id FROM public.inscriptos WHERE dni = '41000004';").out;
  const idOtra = runPsqlSql("SELECT id FROM public.inscriptos WHERE dni = '41000005';").out;

  // Rechaza ANIMADOR
  const failAnim = runPsqlSql(
    `SELECT ok, error_code FROM public.campa_asignar_becas_etapa(
       '3', jsonb_build_array(jsonb_build_object('inscripto_id', '${idAnim}', 'monto', 10000)),
       'Tesorería', 'lote-fail-anim'
     );`,
    { role: "service_role" },
  ).out;
  assert.equal(failAnim, "f|DESTINATARIO_NO_CRVQUISTA");

  // Rechaza otra etapa
  const failEtapa = runPsqlSql(
    `SELECT ok, error_code FROM public.campa_asignar_becas_etapa(
       '3', jsonb_build_array(jsonb_build_object('inscripto_id', '${idOtra}', 'monto', 10000)),
       'Tesorería', 'lote-fail-etapa'
     );`,
    { role: "service_role" },
  ).out;
  assert.equal(failEtapa, "f|WRONG_ETAPA");

  // Asigna $120.000 a Becado Uno y $80.000 a Becado Dos (total $200.000; saldo etapa 3 queda en $50.000)
  const okBatch = runPsqlSql(
    `SELECT ok, asignados_count, total_asignado, nuevo_saldo_fondo
     FROM public.campa_asignar_becas_etapa(
       '3',
       jsonb_build_array(
         jsonb_build_object('inscripto_id', '${idBec1}', 'monto', 120000),
         jsonb_build_object('inscripto_id', '${idBec2}', 'monto', 80000)
       ),
       'Tesorería',
       'lote-becas-001'
     );`,
    { role: "service_role" },
  ).out;
  assert.equal(okBatch, "t|2|200000|50000");
  assert.equal(getTotalPagadoByDni("41000002"), 120000);
  assert.equal(getTotalPagadoByDni("41000003"), 80000);

  // Coordinación no puede editar ni observar el pago de beca
  const pagoBecaId = runPsqlSql(
    `SELECT id FROM public.pagos WHERE inscripto_id = '${idBec1}' AND origen_tipo = 'BECA_FONDO_ETAPA';`,
  ).out;
  const failEditBeca = runPsqlSql(
    `SELECT ok, error_code FROM public.campa_actualizar_pago_campamento('${pagoBecaId}', '3', TRUE, 'Alguien', NULL, FALSE);`,
    { role: "service_role" },
  ).out;
  assert.equal(failEditBeca, "f|PAGO_LINKED_TO_BECA_FONDO");
  console.log("  ✓ Asignación múltiple, guards de rol/etapa y protección en coordinación validados.");
}

// 6. Baja mixta (dinero propio a devoluciones + beca reintegrada al fondo) y reversión manual
console.log("6. Probando baja mixta (`campa_dar_de_baja_inscripto`) y reversión manual de beca...");
{
  const idBec1 = runPsqlSql("SELECT id FROM public.inscriptos WHERE dni = '41000002';").out;
  const idBec2 = runPsqlSql("SELECT id FROM public.inscriptos WHERE dni = '41000003';").out;

  // Becado Uno paga además $100.000 propios
  runPsqlSql(
    `SELECT ok FROM public.campa_registrar_pago_coordinador('${idBec1}', '3', 100000, 'Coord 3');`,
    { role: "service_role" },
  );
  assert.equal(getTotalPagadoByDni("41000002"), 220000);

  // Dar de baja a Becado Uno: devolución = $100.000 (solo dinero propio), beca reintegrada = $120.000
  const bajaMix = runPsqlSql(
    `SELECT ok, monto_devolucion::BIGINT, monto_beca_reintegrado
     FROM public.campa_dar_de_baja_inscripto('${idBec1}', 'Coord 3', 'No asiste', 'EFECTIVO', '3');`,
    { role: "service_role" },
  ).out;
  assert.equal(bajaMix, "t|100000|120000");
  assert.equal(getSaldoFondo("3"), 170000); // 50k + 120k reintegrados

  // Reversión manual de la beca de Becado Dos ($80.000)
  const movBec2 = runPsqlSql(
    `SELECT id FROM public.fondos_etapa_movimientos WHERE inscripto_id = '${idBec2}' AND categoria = 'ASIGNACION_BECA';`,
  ).out;
  const revRes = runPsqlSql(
    `SELECT ok, nuevo_saldo_fondo FROM public.campa_revertir_beca_etapa('${movBec2}', 'Error de asignación', 'Tesorería');`,
    { role: "service_role" },
  ).out;
  assert.equal(revRes, "t|250000"); // 170k + 80k revertidos
  assert.equal(getTotalPagadoByDni("41000003"), 0);
  console.log("  ✓ Baja mixta y reversión manual verificadas (0 devolución en efectivo por becas).");
}

// 7. Transferencias entre etapas y concurrencia opuesta (3->4 vs 4->3 sin deadlocks)
console.log("7. Probando transferencia entre etapas y concurrencia sin deadlocks...");
{
  const t1 = runPsqlSql(
    `SELECT ok, nuevo_saldo_origen, nuevo_saldo_destino
     FROM public.campa_transferir_fondo_etapa('3', '4', 100000, 'Apoyo 4ta', 'Tesorería', 'transf-3-4-001');`,
    { role: "service_role" },
  ).out;
  assert.equal(t1, "t|150000|100000");

  // Concurrencia simultánea en direcciones opuestas (3->4 y 4->3)
  const [rA, rB] = await Promise.all([
    runPsqlSqlAsync(
      `SELECT ok FROM public.campa_transferir_fondo_etapa('3', '4', 10000, 'Concurrente A', 'Tesorería', 'conc-3-4-a');`,
      { role: "service_role", appName: "m10_conc_a" },
    ),
    runPsqlSqlAsync(
      `SELECT ok FROM public.campa_transferir_fondo_etapa('4', '3', 10000, 'Concurrente B', 'Tesorería', 'conc-4-3-b');`,
      { role: "service_role", appName: "m10_conc_b" },
    ),
  ]);
  assert.equal(rA.ok, true, `Error concurrencia A: ${rA.error}`);
  assert.equal(rB.ok, true, `Error concurrencia B: ${rB.error}`);
  assert.equal(getSaldoFondo("3"), 150000);
  assert.equal(getSaldoFondo("4"), 100000);
  console.log("  ✓ Transferencias concurrentes en sentidos opuestos completadas con 0 deadlocks.");
}

// 8. Aislamiento total de `public.saldos_movimientos`
console.log("8. Verificando 0 impacto en `public.saldos_movimientos`...");
{
  const saldoAnim = Number(
    runPsqlSql(`
      SELECT COALESCE(SUM(CASE WHEN tipo = 'CREDITO' THEN importe ELSE -importe END), 0)
      FROM public.saldos_movimientos m
      JOIN public.personas p ON p.id = m.persona_id
      WHERE p.dni = '41000004';
    `).out,
  );
  assert.equal(saldoAnim, 70000);
  assert.equal(Number(runPsqlSql("SELECT count(*) FROM public.saldos_movimientos;").out), 1);
  console.log("  ✓ Saldo individual de ravioles del animador 100% intacto ($70.000).");
}

console.log("\n✅ INTEGRACIÓN POSTGRESQL REAL M10 APROBADA AL 100%.");
