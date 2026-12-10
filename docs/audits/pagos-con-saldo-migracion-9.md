# Auditoría Técnica — Integración de Saldos a Favor en Pagos de Campamentos (Migración 9)

- **Fecha:** 2026-12-10
- **Rama:** `feat/bajas-devoluciones-galerias-privadas` (sincronizada con `main` `5514998`)
- **Migración SQL:** `docs/sql/2026-campamento-pagos-con-saldo.sql`
- **SHA-256:** `84477644f52edba0a29cefc5413a2e3f7148416815c229ca067adb14f4665e8b`
- **Estado en Producción:** **NO APLICADA** (script listo, idempotente y verificado en PostgreSQL 17.6 local descartable; requiere autorización explícita para ejecución manual en `camrevoc-campa`).

---

## 1. Alcance y Estabilización Previa (Fase 1)

1. Se integró `main` (`5514998`, incluyendo Ravioles, importador histórico v2 y Migración 8) sobre `feat/bajas-devoluciones-galerias-privadas` sin perder archivos de `stash@{0}`, `stash@{1}` ni `private-data/`.
2. Se retiró el antiguo importador CSV v1 (`ImportadorRaviolesModal.tsx` y sus 3 Server Actions v1 en `saldos-actions.ts`) de `/campamento/admin-general`, eliminando implementaciones duplicadas/contradictorias con el importador histórico v2 vigente de `/ravioles/admin` (ADR-25) y resolviendo los 7 errores previos de TypeScript.
3. Se preservaron intactos los contratos v2 de `src/lib/campamento/saldos.ts` y `src/types/campamento.ts` utilizados por el módulo de Ravioles.

---

## 2. Arquitectura Contable y de Seguridad (Migración 9)

### Privacidad en `/campamento/pagos`
- `buscarInscriptoPorDni` permanece inalterado con su DTO allowlist exacto de 12 claves (verificado por `test/security-fase-2-campamentos.mjs`). Una consulta basada únicamente en DNI **no** expone saldos a favor.
- `consultarDisponibilidadSaldoCampamento({ dni, pagoToken })` exige un `pagoToken` HMAC-SHA256 válido tras confirmar al participante y devuelve exclusivamente `saldoAplicableMaximo = min(saldoDisponibleNetoDePendientes, deudaActualCampamento)`, sin exponer `persona_id`, historial del libro mayor ni saldos excedentes por encima de la deuda.

### Esquema, RLS y Anti-Borrado
- Tabla `public.solicitudes_pago_saldo` con `ENABLE` + `FORCE ROW LEVEL SECURITY`, `REVOKE ALL` para `PUBLIC`/`anon`/`authenticated`, `GRANT SELECT` exclusivo para `service_role` (cero escritura directa) y trigger `trg_solicitudes_pago_saldo_no_delete` bloqueando `DELETE` incluso para superusuarios.
- Constraint `pagos_estado_check` actualizada de forma idempotente para admitir `'REVERTIDO'` (preservando filas legadas `estado IS NULL`).
- Invariantes físicos (`CHECK`) que garantizan:
  - `monto_complemento = 0` ↔ `comprobante_url IS NULL`, `es_efectivo = FALSE`, `recibido_por IS NULL`.
  - `monto_complemento > 0` → `comprobante_url IS NOT NULL`.
  - `estado = 'APROBADA'` → `saldo_movimiento_id`, `pago_saldo_id` (y `pago_complemento_id` si corresponde) obligatorios.
  - `estado = 'RECHAZADA'` → `motivo_rechazo` obligatorio y cero vínculos contables.
  - `estado = 'REVERTIDA'` → `reversion_movimiento_id` y `motivo_reversion` obligatorios.

### Transacciones Atómicas y Concurrencia (`SECURITY DEFINER`, `search_path = pg_catalog`)
- Orden de bloqueo determinista (libre de deadlocks): `solicitudes_pago_saldo FOR UPDATE` → `inscriptos FOR SHARE` → `personas FOR UPDATE`.
- `campa_crear_solicitud_pago_saldo`: idempotente por `idempotency_key`, valida `saldo_actual - saldo_comprometido_pendiente` y `deuda_actual`, crea solicitud `PENDIENTE` sin debitar saldo ni insertar pagos.
- `campa_aprobar_solicitud_pago_saldo`: previene doble aprobación (`ALREADY_APPROVED`), revalida saldo disponible en vivo (`INSUFFICIENT_BALANCE`) y deuda (`EXCEEDS_CAMPAMENTO_DEBT`), delega débito en `campa_registrar_movimiento_saldo` (`CAMPAMENTO`), inserta `pagos` (`APROBADO`) y pasa la solicitud a `APROBADA` en una sola transacción (rollback total ante cualquier fallo).
- `campa_rechazar_solicitud_pago_saldo`: rechaza solicitud `PENDIENTE` sin impacto contable.
- `campa_revertir_solicitud_pago_saldo`: genera `CREDITO` compensatorio vía `campa_revertir_movimiento_saldo` (sin eliminar movimientos históricos), marca los pagos vinculados como `REVERTIDO` y pasa la solicitud a `REVERTIDA`. Además, `revertirMovimientoSaldoAction` bloquea la reversión aislada de débitos generados por solicitudes aprobadas.

---

## 3. Verificación en PostgreSQL 17.6 Real y Suites de Regresión

Todas las pruebas se ejecutaron sobre un clúster PostgreSQL 17.6 local y descartable (cero conexión a producción, cero PII real):

1. `test/postgres-integration-pagos-con-saldo.mjs` (cadena completa de 9 migraciones + idempotencia + RLS): **15/15 casos + coherencia global PASS** (incluye carrera concurrente real verificada con `Lock|transactionid` en `pg_stat_activity` y rollback total ante fallo inducido en `INSERT INTO public.pagos`).
2. `test/postgres-integration-importador-historico.mjs`: **11/11 PASS**.
3. `test/postgres-integration-ravioles.mjs`: **PASS**.
4. `test/postgres-integration-bajas-galerias.mjs`: **PASS**.
5. `test/postgres-integration-saldos.mjs`: **PASS** (actualizado paso 9 para encadenar Migración 8 y verificar `IDEMPOTENCY_KEY_PERSONA_MISMATCH`).
6. Suites unitarias y de seguridad: `pagos-con-saldo.mjs` (6/6), `saldos-favor.mjs` (12/12), `ravioles.mjs`, `ravioles-importador-historico.mjs` (8/8), `bajas-devoluciones.mjs` (6/6), `galerias-privadas.mjs` (11/11), `security-fase-2-campamentos.mjs`, `security-comprobantes-privados.mjs` (8/8), `campamento-filtros-rol-etapa.mjs` (10/10): **100% PASS**.
7. `npx tsc --noEmit`: **0 errores**.
8. `npm run build`: **Compilación y generación de producción exitosas**.
9. ESLint en los 17 archivos modificados/creados: **0 errores, 0 warnings** (persiste únicamente 1 error preexistente en `AdminGeneralDashboard.tsx:193` del módulo de exportación Excel de `main`, no tocado para respetar alteración mínima).

---

## 4. Procedimiento Seguro de Despliegue (Cuando Sea Autorizado)

1. Revisar cambios con `git status` / `git diff` y realizar commits limpios en la rama `feat/bajas-devoluciones-galerias-privadas` (verificando que `private-data/` permanezca excluido).
2. Hacer `git push` y validar la vista previa (Preview) en Vercel.
3. Realizar respaldo lógico previo de `camrevoc-campa` en Supabase.
4. Verificar la huella SHA-256 de `docs/sql/2026-campamento-pagos-con-saldo.sql` (`84477644f52edba0a29cefc5413a2e3f7148416815c229ca067adb14f4665e8b`) y ejecutarla manualmente en el SQL Editor de `camrevoc-campa` (las Migraciones 1–8 ya están aplicadas).
5. Verificar en `camrevoc-campa` que `public.solicitudes_pago_saldo` exista con `rowsecurity = true`, `forcerowsecurity = true`, 4 RPCs con `GRANT EXECUTE` exclusivo a `service_role`, y 0 alteraciones en `saldos_movimientos` históricos (`33` movimientos, `\$1.448.750`).
6. Hacer merge controlado a `main` y desplegar a producción.
