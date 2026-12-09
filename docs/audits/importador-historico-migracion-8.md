# Auditoría Técnica Independiente — Migración 8 (`2026-campamento-identidad-importador.sql`)

- **Repositorio:** `DLorangg/camrevoc-pollos`
- **Rama auditada:** `feat/ravioles-importador-historico` (base `origin/main` `a32bdce`)
- **Fecha de ejecución:** `2026-12-07` / `2026-12-08` (Ronda 1 de auditoría + Ronda 2 post-fix `H-M8-01` + Ronda 3 de cierre técnico: `C4` permanente y endurecimiento concurrente de `campa_registrar_movimiento_saldo`)
- **Alcance:** Migración 8 (`docs/sql/2026-campamento-identidad-importador.sql`), RPCs `public.campa_registrar_movimiento_saldo`, `public.campa_importar_lote_saldos` y `public.campa_importar_ravioles_historico_atomico`, trigger `public.campa_sync_inscripto_persona`, seguridad de catálogo y regresiones completas.
- **Integridad de producción:** durante las Rondas 1–3 de auditoría hubo cero contacto con producción; tras la aprobación técnica y la validación del respaldo lógico pre-migración, la Migración 8 fue ejecutada con autorización explícita en `camrevoc-campa` el `2026-12-08` y verificada sin drift (ver Sección 11). Migraciones 1–7 intactas, `STOCK_MAXIMO_POLLOS = 302` intacto, acreditación histórica pendiente (`saldos_movimientos = 0`).

---

## 1. Estado Inicial y Archivos Revisados

### Estado Git verificado al inicio
- **Rama activa:** `feat/ravioles-importador-historico` (`HEAD = a32bdce`, en línea con `origin/main`).
- **Stashes:** ninguno (`git stash list` vacío).
- **Working tree previo a esta auditoría:** 13 archivos locales sin commitear (8 modificados + 5 nuevos), preservados íntegramente.
- **Integridad de Pollos:** `STOCK_MAXIMO_POLLOS = 302` confirmado en `src/config/constants.ts:42`.

### Archivos revisados
- **SQL y migraciones:**
  - `docs/sql/2026-campamento-saldos-favor.sql` (Migración 6 — definición original de `personas`, `saldos_movimientos`, `trg_inscriptos_sync_persona`, `campa_registrar_movimiento_saldo` y `campa_importar_lote_saldos`).
  - `docs/sql/2026-ravioles-pedidos.sql` (Migración 7 — compatibilidad con flujo online de Ravioles).
  - `docs/sql/2026-campamento-identidad-importador.sql` (Migración 8 — objeto de esta auditoría).
- **Código de aplicación del importador:**
  - `src/types/campamento.ts`
  - `src/lib/campamento/saldos.ts`
  - `src/app/ravioles/actions/importador-historico-actions.ts`
  - `src/components/ravioles/admin/ImportadorHistoricoModal.tsx`
  - `src/components/ravioles/admin/RaviolesAdminDashboard.tsx`
- **Pruebas permanentes actualizadas en la rama:**
  - `test/postgres-integration-importador-historico.mjs` *(11 bloques ejecutados contra PostgreSQL 17.6 descartable: cadena completa de 8 migraciones + guard de prerrequisitos + re-ejecución idempotente, catálogo de seguridad de las 4 funciones y RLS/FORCE RLS en 3 tablas, importación histórica con múltiples movimientos por persona, idempotencia parcial y completa, inscripción posterior, trigger `UPDATE`/`INSERT`, rollback atómico, concurrencia inversa + `H-08` + `H-M8-01`, **bloque 9 `C4` permanente en 2 conexiones concurrentes con 2 DNIs nuevos y barrera determinista `Lock|transactionid`**, **bloque 10 completo de `campa_registrar_movimiento_saldo` en concurrencia real misma/distinta persona + TOCTOU + rollback**, y no-regresión con pedidos online de Ravioles)*.
  - `test/ravioles-importador-historico.mjs` *(8 casos unitarios/Server Actions con mocks en memoria)*.

---

## 2. Evidencia de la Versión de PostgreSQL Utilizada

Todas las pruebas SQL se ejecutaron en vivo contra contenedores Docker efímeros (`--rm`, destruidos automáticamente al finalizar) estrictamente en `127.0.0.1` (`PG_TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:<puerto>/postgres"`), verificando rechazo explícito ante cualquier URL no local o que contenga `supabase`:

```text
PG_VERSION=PostgreSQL 17.6 (Debian 17.6-2.pgdg13+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit
```

---

## 3. Migraciones Aplicadas en el Entorno Descartable (Orden Exacto)

Se recrearon roles (`anon`, `authenticated`, `service_role`), esquema `storage` (`storage.buckets` + `storage.objects` con RLS habilitado y bucket privado `comprobantes-campa`) y tablas base (`inscriptos`, `pagos`, `etapas_pines`, `coordinadores_etapa`), aplicando en orden estricto las 8 migraciones:

1. `docs/sql/2026-campamento-rls-remediation.sql` — **PASS**
2. `docs/sql/2026-campamento-rate-limit.sql` — **PASS**
3. `docs/sql/2026-campamento-storage-hardening.sql` — **PASS**
4. `docs/sql/2026-campamento-bajas-devoluciones.sql` — **PASS**
5. `docs/sql/2026-campamento-galerias-privadas.sql` — **PASS**
6. `docs/sql/2026-campamento-saldos-favor.sql` — **PASS**
7. `docs/sql/2026-ravioles-pedidos.sql` — **PASS**
8. `docs/sql/2026-campamento-identidad-importador.sql` — **PASS** *(incluyendo guard de prerrequisitos antes de Migración 6 y re-ejecución idempotente posterior)*

---

## 4. Contrato Comprobado de `public.campa_importar_lote_saldos`

Inspeccionado en `docs/sql/2026-campamento-saldos-favor.sql` (Migración 6, líneas 550–670 — **no modificada**), endurecido vía `CREATE OR REPLACE FUNCTION` en `docs/sql/2026-campamento-identidad-importador.sql` (Migración 8) y comprobado en PostgreSQL 17.6:

- **Firma (sin cambios):** `public.campa_importar_lote_saldos(p_items JSONB, p_responsable TEXT, p_batch_id TEXT)`
- **Atributos de seguridad:** `SECURITY DEFINER`, `SET search_path = pg_catalog`, `OWNER TO postgres`, `EXECUTE` revocado de `PUBLIC`/`anon`/`authenticated` y concedido exclusivamente a `service_role`.
- **Qué acepta:**
  - `p_responsable`: `TEXT` trimmed de `2..120` chars (`INVALID_RESPONSABLE`).
  - `p_batch_id`: `TEXT` trimmed de `4..120` chars (`INVALID_BATCH_ID`).
  - `p_items`: arreglo JSONB no vacío de `1..500` elementos (`EMPTY_IMPORT_ITEMS`, `TOO_MANY_IMPORT_ITEMS`), cada uno con `persona_id` (UUID existente en `public.personas`), `importe` (`BIGINT` `1..100000000`), `concepto` (`2..240` chars), `categoria` (`VENTA_RAVIOLES | CAMPAMENTO | DEVOLUCION | BUZOS | OTRO`), `referencia_origen` (opcional), `idempotency_key` (`8..160` chars) y `metadata` (JSONB al que se anexa `batch_id`).
- **Qué devuelve (`RETURNS TABLE`):**
  - `procesados INTEGER`, `acreditados INTEGER`, `omitidos_duplicados INTEGER`, `total_acreditado BIGINT`.
- **Cómo maneja bloqueos, idempotencia y errores (tras endurecimiento `H-M8-01` en Migración 8):**
  - Por cada ítem bloquea `public.personas` con `FOR UPDATE` (reentrante para múltiples ítems de la misma persona en un lote) e inserta en `public.saldos_movimientos` con `ON CONFLICT (idempotency_key) DO NOTHING`.
  - Si `FOUND` incrementa `acreditados` y `total_acreditado`.
  - Si `NOT FOUND`, consulta `SELECT m.persona_id FROM public.saldos_movimientos AS m WHERE m.idempotency_key = v_idem`:
    - Si `NOT FOUND` o `m.persona_id IS DISTINCT FROM v_persona_id`, lanza `RAISE EXCEPTION 'IDEMPOTENCY_KEY_PERSONA_MISMATCH' USING ERRCODE = '22023'`, provocando rollback completo de toda la transacción (cubre colisión previa, colisión intra-lote y carrera concurrente TOCTOU).
    - Solo si pertenece al mismo `v_persona_id` incrementa `omitidos_duplicados`.
  - Ante cualquier error (`PERSONA_NOT_FOUND`, `INVALID_IMPORTE`, `IDEMPOTENCY_KEY_PERSONA_MISMATCH`, etc.) propaga la excepción y revierte toda la transacción.

---

## 5. Resultados Individuales de las Pruebas Obligatorias (PostgreSQL 17.6)

| ID | Caso probado | Estado | Evidencia real en PostgreSQL 17.6 |
|---|---|---|---|
| **A1–A2** | `campa_importar_lote_saldos`: múltiples movimientos misma persona (`p1`) + distinta persona (`p2`) | **PASS** | Retorno `3\|3\|0\|22500` (`procesados=3, acreditados=3, omitidos=0, total=22500`). |
| **A3–A4** | `campa_importar_lote_saldos`: repetición parcial con misma clave + 1 movimiento nuevo | **PASS** | Retorno `2\|1\|1\|3000`; saldo acumulado de `p1` = `15500` (0 duplicados). |
| **A5–A6** | `campa_importar_lote_saldos`: error intermedio (`PERSONA_NOT_FOUND`) propaga y revierte | **PASS** | Excepción `PERSONA_NOT_FOUND`; `0` movimientos residuales tras rollback. |
| **B1–B2–B3** | Identidades: reutiliza existente, crea nueva sin `inscriptos`, `CREAR_PERSONA` sobre DNI existente no sobrescribe ni duplica | **PASS** | Retorno `3\|1\|2\|3\|0\|12000`; `p2` conservó `BaseDos\|Luis\|2da Etapa`; `inscriptos` para DNI nuevo = `0`. |
| **B4–B5** | DNI inválido (`123`) y `persona_id`/`dni` contradictorios | **PASS** | Rechazados con `INVALID_DNI` y `PERSONA_DNI_MISMATCH`. |
| **B6 / C1** | Concurrencia real: 2 conexiones paralelas mismo DNI nuevo, misma clave, mismo importe | **PASS** | Conn 1: `1\|1\|0\|1\|0\|17500`, Conn 2: `1\|0\|1\|0\|1\|0`; BD final: `1` persona, `1` movimiento (`$17.500`), `0` deadlocks. |
| **C2** | Reutilizar misma `idempotency_key` ya confirmada en BD para otro DNI | **PASS** | Rechazado con `IDEMPOTENCY_KEY_PERSONA_MISMATCH`. |
| **C3** | Misma `idempotency_key` dentro del MISMO lote para DOS DNIs distintos *(re-verificado tras fix `H-M8-01`)* | **PASS** | Rechazado con `IDEMPOTENCY_KEY_PERSONA_MISMATCH`; rollback total verificado (`movs=0`). |
| **C4 (permanente — Bloque 9)** | Concurrencia real en 2 conexiones: 2 DNIs **nuevos** (`48999101` y `48999102`) con misma `idempotency_key` | **PASS** | **Esperado:** 1 acredita (`$11.000`), la otra rechaza con `IDEMPOTENCY_KEY_PERSONA_MISMATCH` sin `23505` y revierte totalmente el DNI perdedor.<br>**Ejecutado:** barrera `pg_stat_activity` confirmó `wait=Lock\|transactionid`; Conn A `READY\|1\|1\|0\|1\|0\|11000`; Conn B rechazada con `IDEMPOTENCY_KEY_PERSONA_MISMATCH`; BD final: `1` movimiento (`$11.000`, `48999101`), `48999102` en `personas = 0`, `inscriptos = 0`. |
| **B-INDIV-1 (Bloque 10.1)** | `campa_registrar_movimiento_saldo`: misma clave y misma persona en 2 conexiones concurrentes | **PASS** | **Esperado:** 1 acredita (`already_existed=f`), 1 retorna replay (`already_existed=t`, mismo `movimiento_id`), `1` movimiento.<br>**Ejecutado:** `wait=Lock\|transactionid`; Conn A `t\|\|f\|<id>\|S+4500`, Conn B `t\|\|t\|<same_id>\|S+4500`; BD final: `1\|4500`. |
| **B-INDIV-2 (Bloque 10.2–10.3)** | `campa_registrar_movimiento_saldo`: repetición idempotente válida (misma persona) y clave preexistente de otra persona | **PASS** | **Esperado:** misma persona devuelve `already_existed=t`; otra persona devuelve `f\|IDEMPOTENCY_KEY_PERSONA_MISMATCH`.<br>**Ejecutado:** misma persona `t\|\|t\|<same_id>\|S+4500`; otra persona `f\|IDEMPOTENCY_KEY_PERSONA_MISMATCH\|f\|\|<saldoP2>`. |
| **B-INDIV-3 (Bloque 10.4)** | `campa_registrar_movimiento_saldo`: misma clave y personas **diferentes** en 2 conexiones concurrentes (TOCTOU) | **PASS** | **Esperado:** sin `23505` sin tratar, sin bloqueos globales; 1 acredita y la perdedora devuelve `f\|IDEMPOTENCY_KEY_PERSONA_MISMATCH` sin alterar saldo ni escribir filas.<br>**Ejecutado:** `wait=Lock\|transactionid`; Conn A acreditó `$6.000` a `P1`; Conn B retornó `f\|IDEMPOTENCY_KEY_PERSONA_MISMATCH\|f\|\|<saldoP2>` (exit 0 sin `23505`); BD final: `1\|6000\|P1`, saldo de `P2` intacto. |
| **B-INDIV-4 (Bloque 10.5)** | `campa_registrar_movimiento_saldo`: carrera cross-persona donde Conn A hace `ROLLBACK` | **PASS** | **Esperado:** Conn B se desbloquea, acredita `$3.200` a `P2`, y `P1` no conserva cambios parciales.<br>**Ejecutado:** `wait=Lock\|transactionid`; tras `ROLLBACK` de Conn A, Conn B devolvió `t\|\|f\|<id>\|<saldoP2+3200>`; BD final: `1\|3200\|P2`, saldo de `P1` intacto. |
| **D1** | Atomicidad: crear persona nueva (`47111001`) y provocar error en ítem posterior (`PERSONA_DNI_MISMATCH`) | **PASS** | Rollback completo: `0` personas creadas (`47111001`) y `0` movimientos acreditados. |
| **E1–E7** | Trigger de identidad: `INSERT` sobre persona existente (sin etapa → completa; con etapa → preserva), `INSERT` DNI nuevo con puntos/guiones/espacios, `UPDATE` normal y de formato DNI, bloqueo de cambio de `persona_id` y de cambio de `dni` | **PASS** | `45.000-010 ` reutilizó `persona_id`, guardó `Vegano\|Sin lácteos` en `inscriptos`, completó `etapa_referencia='5ta Etapa'`; `46000099` preservó `etapa_referencia='3ra Etapa'`; ` 47.222-333 ` normalizó a `47222333`; `UPDATE persona_id` → `INSCRIPTO_PERSONA_REASSIGNMENT_BLOCKED`; `UPDATE dni` a otro DNI → `INSCRIPTO_DNI_CHANGE_REQUIRES_RECONCILIATION`. |
| **SEC-CATALOG** | Catálogo PostgreSQL: `SECURITY DEFINER`, `search_path=pg_catalog`, `OWNER=postgres`, ACLs y RLS/FORCE RLS | **PASS** | Las 4 funciones cumplen `owner=postgres`, `prosecdef=true`, `search_path=pg_catalog`, `EXECUTE=false` para `PUBLIC`/`anon`/`authenticated`; `RLS=t` y `FORCE RLS=t` intactos en `inscriptos`, `personas` y `saldos_movimientos`. |

---

## 6. Resultado de Concurrencia e Idempotencia

- **Concurrencia mismo DNI + misma clave (`C1` y bloque 8 de `test/postgres-integration-importador-historico.mjs`):** **PASS**. Dos conexiones paralelas intentando crear la misma persona nueva y acreditar la misma clave (y también 3 DNIs en orden inverso) terminan con exactamente `1` persona por DNI, `1` movimiento por clave, suma exacta de saldos y cero deadlocks gracias al `ORDER BY dni, idempotency_key` y a `ON CONFLICT (dni) DO NOTHING`.
- **Reuso cross-DNI de clave ya confirmada (`C2` y `H-08` en `campa_registrar_movimiento_saldo`):** **PASS**. Rechaza con `IDEMPOTENCY_KEY_PERSONA_MISMATCH`.
- **Reuso cross-DNI intra-lote (`C3`) y concurrencia real cross-DNI con 2 DNIs nuevos (`C4` permanente en bloque 9):** **PASS** (barrera determinista confirmada con `wait=Lock|transactionid`; 1 movimiento acreditado, DNI perdedor revertido por completo).
- **Concurrencia real en RPC individual `campa_registrar_movimiento_saldo` (bloque 10):** **PASS** (`same-wait=Lock|transactionid`, `cross-wait=Lock|transactionid`, `rb-wait=Lock|transactionid`). Mediante `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING RETURNING id INTO v_nuevo_id` seguido de re-consulta del titular definitivo, PostgreSQL coordina únicamente claves en conflicto sobre el índice único (sin bloqueos globales ni subtransacciones implícitas), evitando `23505` sin tratar y garantizando `IDEMPOTENCY_KEY_PERSONA_MISMATCH` consistente en carreras cross-persona.

---

## 7. Resultado de Atomicidad y Rollback

- **PASS:** tanto en `campa_importar_lote_saldos` (`A5–A6`) como en `campa_importar_ravioles_historico_atomico` (`D1` y bloque 7 de la suite existente), provocar un error después de haber insertado una identidad nueva en `public.personas` revierte completamente la transacción en PostgreSQL: `0` personas creadas, `0` créditos acreditados y `0` registros residuales.

---

## 8. Resultado de Seguridad

- **`SECURITY DEFINER`, `OWNER` y `search_path`:** **PASS**. `campa_sync_inscripto_persona`, `campa_registrar_movimiento_saldo`, `campa_importar_lote_saldos` y `campa_importar_ravioles_historico_atomico` tienen `OWNER = postgres`, `SECURITY DEFINER` y `SET search_path = pg_catalog`.
- **Privilegios mínimos (`EXECUTE`):** **PASS**. Ninguna expone `EXECUTE` a `PUBLIC`, `anon` ni `authenticated`; las RPCs invocables conceden `EXECUTE` únicamente a `service_role`.
- **RLS y permisos de tablas:** **PASS**. `inscriptos`, `personas` y `saldos_movimientos` conservan `ENABLE` y `FORCE ROW LEVEL SECURITY`.
- **Manipulación de `persona_id` / DNI:** **PASS** (`PERSONA_DNI_MISMATCH` en `EXISTENTE`; resolución estricta por `dni` en `CREAR_PERSONA`).
- **Prevención absoluta de reutilización cross-identidad de `idempotency_key`:** **PASS**. Cubierta en movimiento individual (`campa_registrar_movimiento_saldo`), lote directo (`campa_importar_lote_saldos`) y lote atómico (`campa_importar_ravioles_historico_atomico`) para filas previas, intra-lote y bajo concurrencia real.

---

## 9. Resultado de Regresión

| Suite / Verificación | Estado | Detalle |
|---|---|---|
| `node test/postgres-integration-importador-historico.mjs` (`postgres:17.6`) | **PASS** | `11/11` bloques *(incluye `H-M8-01`, `C4` permanente en 2 conexiones concurrentes y bloque 10 completo de `campa_registrar_movimiento_saldo`)* |
| `node test/postgres-integration-ravioles.mjs` (`postgres:17.6`) | **PASS** | `9/9` bloques |
| `node test/ravioles-importador-historico.mjs` | **PASS** | `8/8` casos |
| `node test/ravioles.mjs` | **PASS** | `14/14` casos |
| `node test/bajas-devoluciones.mjs` | **PASS** | `6/6` casos |
| `node test/galerias-privadas.mjs` | **PASS** | `11/11` casos |
| `node test/security-comprobantes-privados.mjs` | **PASS** | `8/8` casos |
| `node test/campamento-filtros-rol-etapa.mjs` | **PASS** | `10/10` casos |
| `node test/security-fase-2-campamentos.mjs` | **PASS** | Todos los bloques |
| `node test/audit-stock-pollos.mjs` | **PASS** | `9/9` casos — **`STOCK_MAXIMO_POLLOS = 302` intacto** |
| `eslint` (archivos afectados + `test/postgres-integration-importador-historico.mjs`) | **PASS** | `0` errores, `0` warnings |
| `tsc --noEmit` | **PASS** | `0` errores |
| `next build` (Next.js 16.3.5 Turbopack) | **PASS** | Exit `0` |

---

## 10. Hallazgos, Correcciones Aplicadas y Riesgos Residuales

### Hallazgo Cerrado — `[H-M8-01 · MEDIO-ALTO · RESUELTO]` Colisión cross-DNI de `idempotency_key` intra-lote y ventana concurrente (TOCTOU)

- **Problema detectado en Ronda 1 (`FAIL` inicial en `C3`):**
  - En la versión inicial de Migración 8, `campa_importar_ravioles_historico_atomico` validaba `IDEMPOTENCY_KEY_PERSONA_MISMATCH` únicamente antes de llamar a `campa_importar_lote_saldos`, y `campa_importar_lote_saldos` hacía `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING` sin verificar si la fila conflictiva pertenecía al mismo `persona_id`.
  - Esto permitía que dos ítems con la misma `idempotency_key` para distintos DNIs en un mismo lote (o en dos transacciones concurrentes) acreditaran al primero y omitieran silenciosamente al segundo como `omitidos_duplicados`.
- **Corrección autorizada y aplicada (únicamente en Migración 8 — Migraciones 1–7 intactas):**
  1. Se agregó `CREATE OR REPLACE FUNCTION public.campa_importar_lote_saldos(JSONB, TEXT, TEXT)` en `docs/sql/2026-campamento-identidad-importador.sql` (conservando firma, `OWNER = postgres`, `SECURITY DEFINER`, `search_path = pg_catalog` y privilegios estrictos para `service_role`): ante `NOT FOUND` en `ON CONFLICT (idempotency_key) DO NOTHING`, verifica el `persona_id` de la fila existente en `public.saldos_movimientos` y lanza `IDEMPOTENCY_KEY_PERSONA_MISMATCH` (`22023`) si `NOT FOUND` o si `persona_id IS DISTINCT FROM v_persona_id`.
  2. Se incorporaron pruebas de regresión permanentes en `test/postgres-integration-importador-historico.mjs` (bloque 8) para colisión cross-DNI intra-lote con verificación de rollback total y llamada directa a `campa_importar_lote_saldos`.
- **Verificación en Ronda 2 (PostgreSQL 17.6):** `C3-SAME-BATCH-CROSS-DNI` (**PASS**, `movs=0`), `C4-CONCURRENT-CROSS-DNI` (**PASS**, 1 acreditado / 1 rechazado con `IDEMPOTENCY_KEY_PERSONA_MISMATCH`), `SEC-CATALOG` (**PASS**) y suite `postgres-integration-importador-historico.mjs` (**PASS 9/9**).

### Hallazgo Cerrado — `[H-M8-02 · MEDIO · RESUELTO]` Ventana TOCTOU con `23505` sin tratar en `public.campa_registrar_movimiento_saldo`

- **Problema original (Pendiente B):**
  - Dos transacciones concurrentes que llamaban a `public.campa_registrar_movimiento_saldo` con **personas diferentes** y la **misma `idempotency_key`** adquirían locks de fila sobre personas distintas, superaban simultáneamente el `SELECT` previo (`NOT FOUND`) y competían en el `INSERT` contra la restricción única `saldos_movimientos_idempotency_key_key`, produciendo un error crudo `23505` (`unique_violation`) en lugar del error de negocio `IDEMPOTENCY_KEY_PERSONA_MISMATCH`.
- **Corrección implementada (únicamente en Migración 8 — Migración 6 intacta):**
  - Se reemplazó el `INSERT` directo por `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING RETURNING id INTO v_nuevo_id` (sin bloqueos globales ni subtransacciones implícitas `EXCEPTION WHEN`).
  - Cuando `v_nuevo_id IS NULL` (PostgreSQL ya esperó a que la transacción ganadora confirmara), se re-consulta el titular definitivo en `public.saldos_movimientos`: si `NOT FOUND` o `v_existing_persona_id IS DISTINCT FROM p_persona_id`, retorna `(FALSE, 'IDEMPOTENCY_KEY_PERSONA_MISMATCH', FALSE, NULL, v_saldo_actual)` sin realizar escrituras parciales; si pertenece a la misma persona, recalcula `v_saldo_actual` y retorna replay idempotente `(TRUE, NULL, TRUE, v_existing_id, v_saldo_actual)`.
- **Verificación en Ronda 3 (PostgreSQL 17.6):** bloque 10 permanente en `test/postgres-integration-importador-historico.mjs` (10.1 misma persona concurrente, 10.2 replay válido, 10.3 clave previa de otra persona, 10.4 distinta persona concurrente TOCTOU sin `23505`, 10.5 rollback de transacción competidora) — **100% PASS** con bloqueos reales `Lock|transactionid` observados en `pg_stat_activity`.

### Pendiente A Cerrado — Regresión Permanente `C4` en `test/postgres-integration-importador-historico.mjs`
- Incorporado como **Bloque 9** en `test/postgres-integration-importador-historico.mjs` con 2 conexiones PostgreSQL independientes y barrera determinista (`pg_stat_activity` verifica `Lock|transactionid`): Transacción A crea DNI nuevo `48999101` y acredita `$11.000`; Transacción B intenta crear DNI nuevo `48999102` con la misma `idempotency_key`, es rechazada con `IDEMPOTENCY_KEY_PERSONA_MISMATCH` y hace rollback total (`personas` para `48999102` = `0`, `saldos_movimientos` = `1|$11.000`).

### Riesgos Residuales Conocidos (No bloqueantes, documentados por diseño)
- **Corrección futura de typo en `inscriptos.dni`:** El trigger endurecido bloquea deliberadamente `UPDATE public.inscriptos SET dni = <otro_dni>` cuando `OLD.persona_id IS NOT NULL` (`INSCRIPTO_DNI_CHANGE_REQUIRES_RECONCILIATION`) para evitar duplicar identidades o perder saldos. Si en el futuro surgiera la necesidad de corregir un DNI erróneo en una inscripción ya vinculada, deberá hacerse mediante una RPC administrativa de conciliación dedicada.
- **Nivel de aislamiento no estándar (`REPEATABLE READ` / `SERIALIZABLE`):** Ante una colisión concurrente bajo `REPEATABLE READ`, si la transacción competidora confirmó después del inicio del snapshot, la re-consulta post-`ON CONFLICT DO NOTHING` puede retornar `NOT FOUND`; tanto `campa_importar_lote_saldos` como `campa_registrar_movimiento_saldo` fallan en modo cerrado (`IDEMPOTENCY_KEY_PERSONA_MISMATCH`), evitando duplicaciones o falsos replays.

---

## Dictamen Final

**`APROBADA PARA REVISIÓN DE EJECUCIÓN EN PRODUCCIÓN`**

Tras cerrar tanto **`H-M8-01`** (`campa_importar_lote_saldos`) como **`H-M8-02`** (`campa_registrar_movimiento_saldo`) únicamente en Migración 8 (sin alterar Migraciones 1–7) e incorporar **`C4`** y las pruebas de concurrencia real en 2 conexiones como regresiones permanentes en `test/postgres-integration-importador-historico.mjs`, se ejecutó en vivo la batería completa sobre **PostgreSQL 17.6** descartable (`127.0.0.1`):
- `test/postgres-integration-importador-historico.mjs`: **PASS (11/11 bloques)**
- `test/postgres-integration-ravioles.mjs`: **PASS (9/9 bloques)**
- Suites Node.js (8/8, incluyendo `STOCK_MAXIMO_POLLOS = 302`): **PASS**
- ESLint, `tsc --noEmit` y `next build`: **PASS**

> La auditoría técnica local concluyó con dictamen `APROBADA PARA REVISIÓN DE EJECUCIÓN EN PRODUCCIÓN` (`12/12` bloques de auditoría independiente + `11/11` bloques de regresión permanente en PostgreSQL 17.6). La ejecución controlada posterior y su verificación en producción se documentan en la Sección 11.

---

## 11. Respaldo Pre-Migración y Ejecución Verificada en Producción (`2026-12-08`)

1. **Respaldo lógico pre-migración validado (`camrevoc-campa`, Plan Free, PostgreSQL `17.6.1.166`):**
   - Exportado fuera del repositorio en `C:\backups\camrevoc-campa\pre-m8-2026-12-08` (`01-public-schema-y-datos-completo.dump`, `02-esquema-public-y-permisos.sql`, `03-tablas-afectadas-datos.sql` y `SHA256SUMS.txt` verificado `3/3`).
   - Restaurado y validado localmente en PostgreSQL 17.6 descartable en dos bases aisladas: **Base A** (`01` en orden `pre-data` → `data` → `post-data` con FKs activas) y **Base B** (`02` + `ravioles_campanias` desde `01` + `03`), reproduciendo `D1-ACL`, `D2`, `D5A`/`D5B`, `D6` (`pgcrypto 1.3`, `uuid-ossp 1.1`, `plpgsql 1.0`), `H1` (`188 / 188 / 0 / 0 / 2 / 2`) y los **5/5 hashes SHA-256 `H2`** de filas completas en `UTC`.
   - La advertencia de `pg_dump --data-only` sobre FK circular en `saldos_movimientos` fue investigada y confirmada benigna (FK autorreferencial `saldos_movimientos_reversion_de_id_fkey`).
2. **Ejecución autorizada de Migración 8 en `camrevoc-campa` (`bsqwvekgxyrdhyutpdlr`):**
   - Script ejecutado íntegro sin modificaciones en una única transacción (`BEGIN; ... COMMIT;`): `docs/sql/2026-campamento-identidad-importador.sql` (`805` líneas, SHA-256 `8A28B614D8664C3DADAD79D82A066314D180D3DB865A54B179B4DB58AE8F69D8`).
   - Resultado PostgreSQL: commit limpio sin errores.
3. **Verificación post-ejecución en producción:**
   - **4/4 funciones activas** (`campa_sync_inscripto_persona`, `campa_registrar_movimiento_saldo`, `campa_importar_lote_saldos`, `campa_importar_ravioles_historico_atomico`): todas con `owner = postgres`, `security_definer = true`, `search_path = pg_catalog`, `exec_public = false`, `exec_anon = false`, `exec_authenticated = false`, `exec_service_role = true` y endurecimientos **`H-M8-01`** y **`H-M8-02`** activos. *(En `campa_sync_inscripto_persona()`, `exec_service_role = true` es residual heredado de `pg_default_acl` de Supabase en `public`, comprobado en catálogo y no explotable por ser `RETURNS TRIGGER`).*
   - **5/5 triggers activos (`O`)**, con `trg_inscriptos_sync_persona` actualizado a `BEFORE INSERT OR UPDATE OF dni, persona_id`.
   - **6/6 tablas críticas** con `RLS + FORCE RLS` y `0` políticas permisivas; **12 scopes** de rate limit intactos.
   - **`H1` y `H2` post-ejecución idénticos bit a bit a la línea base:** `personas=188`, `inscriptos=188`, `saldos_movimientos=0`, `saldo_neto=0`, `ravioles_pedidos=2`, `ravioles_pedidos_eventos=2` y 5/5 hashes SHA-256 `H2` inalterados.
4. **Estado operativo vigente:**
   - **Migración 8:** **APLICADA Y VERIFICADA EN PRODUCCIÓN (`camrevoc-campa`)**.
   - **Importador web (`/ravioles/admin`):** implementado y validado localmente en `feat/ravioles-importador-historico`; **pendiente de publicación (commit/PR/deploy)**.
   - **Acreditación histórica de saldos de Ravioles:** **PENDIENTE** (`saldos_movimientos = 0`).
