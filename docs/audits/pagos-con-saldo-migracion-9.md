# Auditoría Técnica — Integración de Saldos a Favor en Pagos de Campamentos (Migración 9 + 9b)

- **Fecha:** 2026-12-10
- **Rama:** `feat/bajas-devoluciones-galerias-privadas` (PR #12 sobre `main` `5514998`)
- **Migración 9:** `docs/sql/2026-campamento-pagos-con-saldo.sql`
  - **SHA-256:** `d2543829e7f9fb856877f721147c0c01c138f915e4884a6dd3f5f9d557e6ec6e`
- **Migración 9b (post-despliegue):** `docs/sql/2026-campamento-pagos-revoke-direct-writes.sql`
  - **SHA-256:** `c947832ea2c7a38c4f1e7833de2bda44bcfceca3bcf659b96e57c370b646290e`
- **Estado en Producción:** **NO APLICADAS** (scripts listos, idempotentes y verificados en PostgreSQL 17.6 local descartable y en dry-run sobre snapshot de esquema productivo sin PII; aislamiento de Preview **C-01 completado**; requieren autorización explícita antes de ejecutarse en `camrevoc-campa`).

---

## 1. Alcance, Estabilización y Cierre de Hallazgos (PR #12)

1. Se integró `main` (`5514998`, incluyendo Ravioles, importador histórico v2 y Migración 8) sobre `feat/bajas-devoluciones-galerias-privadas` sin perder archivos de `stash@{0}`, `stash@{1}` ni `private-data/`, y preservando las Migraciones 1–8 con **0 líneas de diferencia** respecto a `main`.
2. Se retiró el antiguo importador CSV v1 (`ImportadorRaviolesModal.tsx` y sus 3 Server Actions v1 en `saldos-actions.ts`) de `/campamento/admin-general`, eliminando duplicidad con `/ravioles/admin` (ADR-25).
3. Se resolvieron todos los hallazgos técnicos de las 3 rondas de auditoría dentro de alcance:
   - **Altos:** `A-01` (reconciliación conservadora de comprobantes ante reintentos y timeouts post-`COMMIT`), `A-02` (bloqueo de reversión tras `BAJA` o devolución existente), `A-03` (capacidades transaccionales confinadas en esquema privado `campa_internal`, triggers de `public.pagos` sin inversión de locks, fail-closed en `revertirMovimientoSaldoAction` y centralización de escrituras de `public.pagos`), `A-04` (claves de idempotencia derivadas en servidor por DNI+modalidad + `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`).
   - **Medios:** `M-01` (rate limiting de 14 scopes en `consultarDisponibilidadSaldoCampamento` con degradación pre-M9), `M-02` (desempate determinista por `id DESC`), `M-03` (tope de tarifa serializado en todos los caminos de pago incluyendo ventana M9 → M9b), `M-04` (cancelación automática de solicitudes `PENDIENTE` al ejecutar `BAJA`), `M-05` (índice y detección de `comprobante_sha256` duplicado en Admin General).
   - **Bajos:** `B-01` (deuda sincronizada con disponibilidad de saldo en UI), `B-02` (motivo visible en pagos `REVERTIDO`), `B-03` (ocultar botón «Revertir» en débitos vinculados a solicitudes desde `SaldoPersonaPanel`).
   - **Fuera de alcance explícito:** `B-05` (`AdminGeneralDashboard.tsx:193` preexistente y `responsable` autodeclarado H-09).
   - **Infraestructura Vercel (`C-01` — COMPLETADO):** todas las variables de ambos proyectos Supabase (`camrevoc-campa` y `camrevoc-pollos`), secretos de sesión, contraseñas administrativas y Resend quedaron restringidas exclusivamente a `Production` (sin acceso de Preview a producción ni tercer proyecto Supabase), y se eliminaron los 12 deployments Preview `Ready` históricos preservando intacto `Current Production`.

---

## 2. Arquitectura Contable y de Seguridad (Migración 9 + 9b)

### Privacidad y Rate Limiting en `/campamento/pagos`
- `buscarInscriptoPorDni` permanece inalterado con su DTO allowlist exacto de 12 claves (verificado por `test/security-fase-2-campamentos.mjs`).
- `consultarDisponibilidadSaldoCampamento({ dni, pagoToken })` exige `pagoToken` HMAC-SHA256 válido, aplica rate limiting persistente (`familia_consultar_saldo_ip` y `familia_consultar_saldo_dni`, con degradación segura a `migracionPendiente: true` si la BD aún tiene 12 scopes) y devuelve exclusivamente `saldoAplicableMaximo = min(saldoDisponibleNetoDePendientes, deudaActualCampamento)`.

### Esquema Privado, Triggers y Centralización de `public.pagos`
- Esquema privado `campa_internal` (`OWNER TO postgres`, `REVOKE ALL` para `PUBLIC`/`anon`/`authenticated`/`service_role`) con tabla `campa_internal.tx_capabilities` (`ENABLE` + `FORCE ROW LEVEL SECURITY`) para capacidades de un solo uso vinculadas a `(pg_current_xact_id(), pg_backend_pid(), action, solicitud_id, target_id)`.
- Triggers `campa_internal.guard_pagos_insert()` (`BEFORE INSERT`, serializa tarifa en `inscriptos FOR UPDATE`) y `campa_internal.guard_pagos_update()` (`BEFORE UPDATE`, **sin bloquear jamás `inscriptos`**, consume capacidades de un solo uso para `APPROVE_PAGO` y `REVERT_SOLICITUD_PAGO`, protege `monto`/`inscripto_id` e inmutabilidad de `REVERTIDO`).
- Centralización completa de `public.pagos`: todas las Server Actions de coordinación (`registrarPagoCampamento`, `actualizarPagoCampamento`, `observarPagoCampamento`, `aprobarPagoCampamento`) invocan RPCs `SECURITY DEFINER` (`campa_registrar_pago_coordinador`, `campa_actualizar_pago_campamento`, `campa_observar_pago_campamento`, `campa_aprobar_pago_campamento`).
- Migración 9b (`docs/sql/2026-campamento-pagos-revoke-direct-writes.sql`) revoca `INSERT`/`UPDATE`/`DELETE` directos de `service_role` sobre `public.pagos` tras el despliegue del código nuevo.

### Orden Monótono de Locks (DAG Libre de Deadlocks)
`R0 (advisory lock de idempotencia)` → `R1 (inscriptos)` → `R2 (solicitudes_pago_saldo)` → `R3 (personas)` → `R4 (pagos / devoluciones)` → `R5 (saldos_movimientos / campa_internal.tx_capabilities)`.
Además, `campa_importar_lote_saldos` ordena los ítems por `persona_id ASC, idempotency_key ASC` (D-04), manteniendo `H-08`.

---

## 3. Verificación Real Ejecutada (PostgreSQL 17.6 Local + Suites Node.js + Build)

Todas las pruebas se ejecutaron localmente sobre fixtures sintéticos y un clúster PostgreSQL 17.6 local descartable (cero conexión a producción, cero PII real):

1. `test/postgres-integration-pagos-con-saldo.mjs` (Migraciones 1–9 + 9b, 2x idempotencia, RLS, concurrencia real, capacidades negativas, estrés cruzado anti-deadlock): **25/25 casos + coherencia global PASS** (`0` saldos negativos, `0` sobrepagos, `0` capacidades remanentes, `0` deadlocks `40P01`).
2. `test/postgres-integration-importador-historico.mjs`: **11/11 PASS**.
3. `test/postgres-integration-ravioles.mjs`: **PASS**.
4. `test/postgres-integration-bajas-galerias.mjs`: **PASS**.
5. `test/postgres-integration-saldos.mjs`: **PASS**.
6. `test/postgres-integration-fase-2.mjs`: **PASS**.
7. Dry-run sobre snapshot de esquema productivo (`01-esquema-public-y-migraciones-1-8.sql`, sin PII) → Migración 9 (2x) → Migración 9b (2x): **PASS** (`1|11|false,false,false,true`).
8. Suites Node.js (10/10): `pagos-con-saldo.mjs` (11/11), `saldos-favor.mjs` (12/12), `ravioles.mjs` (14/14), `ravioles-importador-historico.mjs` (8/8), `bajas-devoluciones.mjs` (6/6), `galerias-privadas.mjs` (11/11), `security-fase-1-campamentos.mjs` (PASS), `security-fase-2-campamentos.mjs` (PASS), `security-comprobantes-privados.mjs` (8/8), `campamento-filtros-rol-etapa.mjs` (10/10).
9. `npx tsc --noEmit`: **0 errores**.
10. ESLint focalizado en los 9 archivos TS/TSX modificados: **0 errores, 0 warnings** (`AdminGeneralDashboard.tsx:193` permanece fuera de alcance por `B-05`).
11. `npm run build`: **Compilación y generación de producción exitosas**.

---

## 4. Procedimiento Seguro de Despliegue (En Orden)

1. **Aislamiento `C-01` en Vercel (COMPLETADO):** Preview sin variables de Supabase ni credenciales productivas y 12 deployments Preview `Ready` históricos eliminados (`Current Production` intacto).
2. **Confirmar respaldo pre-M9 vigente** y verificar `SHA-256` de `docs/sql/2026-campamento-pagos-con-saldo.sql` (`d2543829e7f9fb856877f721147c0c01c138f915e4884a6dd3f5f9d557e6ec6e`).
3. **Aplicar Migración 9** manualmente en el SQL Editor de `camrevoc-campa` (compatible con el código vigente durante el rollout; `service_role` aún conserva `INSERT`/`UPDATE` en `public.pagos` protegidos por `guard_pagos_insert`/`guard_pagos_update`).
4. **Verificar catálogo post-M9** (`campa_internal`, 11 RPCs, 14 scopes, 0 drift en `33` movimientos históricos de Ravioles por `\$1.448.750`).
5. **Revisar commit, hacer push, aprobar y mergear PR #12 a `main`**, desplegando a producción en Vercel y verificando smoke tests de lectura/operación.
6. **Verificar `SHA-256` de Migración 9b** (`c947832ea2c7a38c4f1e7833de2bda44bcfceca3bcf659b96e57c370b646290e`) y **aplicar `docs/sql/2026-campamento-pagos-revoke-direct-writes.sql`** en `camrevoc-campa` para cerrar definitivamente las escrituras directas sobre `public.pagos`.
