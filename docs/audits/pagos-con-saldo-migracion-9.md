# Auditoría Técnica — Integración de Saldos a Favor en Pagos de Campamentos (Migración 9 + 9b)

- **Fecha:** 2026-12-10
- **Rama / Integración:** PR #12 integrado en `main` (`b367e19632426dff85fe1b8031125943e8f6ce59`)
- **Migración 9:** `docs/sql/2026-campamento-pagos-con-saldo.sql`
  - **SHA-256:** `d2543829e7f9fb856877f721147c0c01c138f915e4884a6dd3f5f9d557e6ec6e`
  - **Estado en Producción (`camrevoc-campa`, `bsqwvekgxyrdhyutpdlr`):** **APLICADA Y VALIDADA EN PRODUCCIÓN** el `10/12/2026` (`POSTCHECK_OK`, PostgreSQL `17.6`).
- **Migración 9b (post-despliegue):** `docs/sql/2026-campamento-pagos-revoke-direct-writes.sql`
  - **SHA-256:** `c947832ea2c7a38c4f1e7833de2bda44bcfceca3bcf659b96e57c370b646290e`
  - **Estado en Producción (`camrevoc-campa`, `bsqwvekgxyrdhyutpdlr`):** **APLICADA Y VALIDADA EN PRODUCCIÓN** el `10/12/2026` (`POSTCHECK_M9B_OK`, PostgreSQL `17.6`).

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

## 4. Ejecución y Validación de Migración 9 en Producción (`10/12/2026`)

- **Proyecto:** `camrevoc-campa` (`bsqwvekgxyrdhyutpdlr`) · **Motor:** PostgreSQL `17.6`
- **Archivo ejecutado:** `docs/sql/2026-campamento-pagos-con-saldo.sql` (`SHA-256`: `d2543829e7f9fb856877f721147c0c01c138f915e4884a6dd3f5f9d557e6ec6e`)
- **Resultado del post-check:** **`POSTCHECK_OK`**
  - Esquema privado `campa_internal` creado (sin `USAGE` para `service_role`) y tabla `campa_internal.tx_capabilities` con `RLS + FORCE ROW LEVEL SECURITY`.
  - Tabla `public.solicitudes_pago_saldo` creada con `RLS + FORCE ROW LEVEL SECURITY`.
  - **11 RPC** verificadas con firma exacta.
  - **2 triggers** de protección instalados sobre `public.pagos` (`trg_pagos_guard_insert`, `trg_pagos_guard_update`).
  - **14 scopes** de rate limiting verificados en `campa_rate_limits_scope_check`.
  - Permisos de `service_role` sobre `public.pagos`: **`SELECT`, `INSERT` y `UPDATE` permitidos; `DELETE` revocado** (compatibilidad de ventana hasta aplicar M9b post-despliegue).

### Línea Base de Producción Confirmada Después de M9

| Tabla / indicador | Valor |
|---|---:|
| `personas` | 194 |
| `inscriptos` | 191 |
| `pagos` | 49 |
| `devoluciones` | 0 |
| `saldos_movimientos` | 34 |
| `neto_saldos` | 1.462.750 |
| `ravioles_pedidos` | 2 |

### Respaldo Previo a Migración 9

Antes de ejecutar Migración 9 en `camrevoc-campa` (plan `Free`, sin backups administrados en Supabase) se generaron dos capas locales con permisos restrictivos:
1. **Respaldo lógico local completo** (esquema de Migraciones 1–8 y exportación de las 15 tablas) con checksums SHA-256 verificados (`OK`).
2. **Dump nativo PostgreSQL en formato `CUSTOM`** (`04-camrevoc-campa-pre-m9.dump`, `SHA-256`: `161cb348b0cb584c7a481b05a95d662773edb6a7917085baf07187e4d1764cf4`) generado con `pg_dump` 18.7 vía Session Pooler. **Alcance de verificación:** únicamente se verificó la legibilidad de su catálogo mediante `pg_restore --list` (no fue restaurado ni probado en un entorno de restauración).

---

## 5. Ejecución de Migración 9b y Validación Funcional Final (`10/12/2026`)

### Migración 9b en Producción
- **Proyecto:** `camrevoc-campa` (`bsqwvekgxyrdhyutpdlr`) · **Motor:** PostgreSQL `17.6`
- **Archivo ejecutado:** `docs/sql/2026-campamento-pagos-revoke-direct-writes.sql` (`SHA-256`: `c947832ea2c7a38c4f1e7833de2bda44bcfceca3bcf659b96e57c370b646290e`)
- **Respaldo previo a M9b:** dump nativo PostgreSQL en formato `CUSTOM` (`01-camrevoc-campa-pre-m9b.dump`, checksum verificado y catálogo validado con `pg_restore --list`).
- **Resultado del post-check:** **`POSTCHECK_M9B_OK`**
  - `service_role` sobre `public.pagos`: **únicamente `SELECT`** (`INSERT`, `UPDATE` y `DELETE` revocados definitivamente).
  - **11 RPC** verificadas con firma exacta.
  - **2 triggers** de protección habilitados en modo normal (`tgenabled IN ('O', 'A')`).
  - `RLS + FORCE ROW LEVEL SECURITY` verificados en `campa_internal.tx_capabilities` y `public.solicitudes_pago_saldo` (`service_role` sin `USAGE` en `campa_internal`).
  - **`0` drift** respecto a la línea base (`personas=194`, `inscriptos=191`, `pagos=49`, `devoluciones=0`, `saldos_movimientos=34`, `neto_saldos=1.462.750`, `ravioles_pedidos=2`).

### Validación Funcional Posterior en Production (`https://camrevoc.com.ar`)
- **Deployment activo:** `EsVEtWcmu5zZXGvkvsLSZGoqng1o` (`Ready`, `main` · `b367e19`).
- **Smoke tests GET:** **10/10 rutas** (`/pollos`, `/pollos/admin`, `/buzos`, `/buzos/admin`, `/convivencia`, `/convivencia/admin`, `/campamento/pagos`, `/campamento/admin-general`, `/ravioles`, `/ravioles/admin`) operativas con HTTP `200` y redirecciones limpias a `/login`.
- **Galerías privadas:** protegidas; acceso sin sesión al endpoint de archivo privado rechazado con HTTP `401` (`{"error":"No autorizado."}`).
- **Paneles autenticados (solo lectura):** `/campamento/admin-general` (`Saldos a favor (34)` `\$ 1.462.750`, `Solicitudes Saldo (0)`, `Galerías (2)`) y `/ravioles/admin` (`Pedidos (2)`, `Historial de Saldos (34)`) sin errores.
- **Runtime Logs de Vercel (`dpl_EsVEtWcmu5zZXGvkvsLSZGoqng1o`):** **`0` errores `5xx`**, **`0` errores PostgreSQL** (`42501`, `permission denied`, `PGRST125`).
- **Alcance de pruebas de escritura:** las escrituras funcionales **no** se ejecutaron en producción para preservar la integridad contable y evitar registros permanentes en el libro mayor inmutable; las pruebas automatizadas locales (`10/10` suites Node.js y `6/6` suites PostgreSQL `17.6` real con concurrencia, capacidades negativas y M9+M9b) sí fueron ejecutadas y aprobadas al 100%.

---

## 6. Estado Final de Despliegue (Completado)

1. **C-01 Preview isolation:** **COMPLETADO**.
2. **Migración 9 (`2026-campamento-pagos-con-saldo.sql`):** **APLICADA Y VALIDADA EN PRODUCCIÓN** (`POSTCHECK_OK`).
3. **PR #12:** **INTEGRADO EN `main`** (`b367e19632426dff85fe1b8031125943e8f6ce59`).
4. **Deploy de Production:** **COMPLETADO Y `Ready`** (`EsVEtWcmu5zZXGvkvsLSZGoqng1o`).
5. **Smoke tests y corrección de `NEXT_PUBLIC_SUPABASE_URL`:** **COMPLETADOS** (`10/10` rutas + `0` errores en Runtime Logs).
6. **Migración 9b (`docs/sql/2026-campamento-pagos-revoke-direct-writes.sql`):** **APLICADA Y VALIDADA EN PRODUCCIÓN** (`POSTCHECK_M9B_OK`, `SHA-256`: `c947832ea2c7a38c4f1e7833de2bda44bcfceca3bcf659b96e57c370b646290e`).
