# Módulo Ravioles — Venta de Ravioles La Superiora (CAMREVOC)

El módulo **Ravioles** reemplaza el Google Forms histórico por un sistema integrado dentro de la web de **CAMREVOC (Casa Salesiana Don Bosco Neuquén)**, conectado directamente a la entidad canónica `public.personas` y al libro mayor inmutable `public.saldos_movimientos` en el proyecto Supabase `camrevoc-campa`.

> **Nota de estado:** Implementado y validado (pruebas unitarias + PostgreSQL 17.6 local descartable). Las migraciones 6 ([`docs/sql/2026-campamento-saldos-favor.sql`](../sql/2026-campamento-saldos-favor.sql)), 7 ([`docs/sql/2026-ravioles-pedidos.sql`](../sql/2026-ravioles-pedidos.sql)) y 8 ([`docs/sql/2026-campamento-identidad-importador.sql`](../sql/2026-campamento-identidad-importador.sql), SHA-256 `8A28B614D8664C3DADAD79D82A066314D180D3DB865A54B179B4DB58AE8F69D8`, con respaldos pre-migración validados y endurecimientos `H-M8-01`/`H-M8-02` verificados) **ya fueron aplicadas y verificadas en `camrevoc-campa`**. El importador histórico web en `/ravioles/admin` aún requiere completar su publicación (commit/PR/deploy), la acreditación histórica de saldos sigue pendiente (`saldos_movimientos = 0`) y el enlace público en la landing institucional (`src/app/page.tsx`) permanece deshabilitado hasta autorización explícita de difusión.

---

## 1. Rutas de la Aplicación

| Ruta | Acceso | Propósito |
|---|---|---|
| `/ravioles` | Público (cierre automático 14/12/2026) | Consulta de identidad por DNI, carga de cajas (pollo/verdura), datos de pago Personal Pay, subida privada de comprobante y confirmación final. |
| `/ravioles/admin/login` | Público (acceso admin) | Login reutilizando `CAMPAMENTO_ADMIN_GENERAL_PASSWORD` (`campa_admin_general_session`). |
| `/ravioles/admin` | Protegido (Admin General) | Dashboard con métricas, revisión de pedidos, verificación/excepción de identidad, visor temporal de comprobantes, aprobación con acreditación atómica, rechazo, reversión compensatoria, listado operativo de retiro (19/12) e historial de saldos. |

---

## 2. Arquitectura y Archivos Clave

- **Configuración comercial:** `src/config/ravioles.ts`
- **Tipos:** `src/types/ravioles.ts`
- **Dominio puro y seguridad:**
  - `src/lib/ravioles/domain.ts` (cálculos, validaciones de cantidades, detección de manipulación de precios, métricas, filtros y agrupación de retiro)
  - `src/lib/ravioles/comprobante-storage.ts` (validación estricta de prefijo `ravioles/`, extensión, MIME, magic bytes y límite 10 MB)
  - `src/lib/ravioles/tokens.ts` (tokens HMAC-SHA256 con `CAMPAMENTO_SESSION_SECRET`, idempotencia `envio_key`, hashes de rate limit)
- **Server Actions:**
  - `src/app/ravioles/actions/public-actions.ts` (`buscarAnimadorRaviolesPorDni`, `prepararSubidaComprobanteRavioles`, `confirmarPedidoRavioles`, `cancelarSubidaComprobanteRavioles`)
  - `src/app/ravioles/actions/admin-actions.ts` (`loginAdminRaviolesAction`, `obtenerDashboardRaviolesAction`, `obtenerUrlComprobanteRaviolesAction`, `resolverIdentidadPedidoRaviolesAction`, `corregirIdentidadExcepcionRaviolesAction`, `aprobarPedidoRaviolesAction`, `rechazarPedidoRaviolesAction`, `revertirAprobacionRaviolesAction`, `registrarRetiroRaviolesAction`)
  - `src/app/ravioles/actions/importador-historico-actions.ts` (`previsualizarImportacionHistoricaRaviolesAction`, `confirmarImportacionHistoricaRaviolesAction`)
- **Componentes UI:**
  - `src/components/ravioles/RaviolesOrderForm.tsx`
  - `src/components/ravioles/admin/RaviolesAdminDashboard.tsx`
  - `src/components/ravioles/admin/RaviolesAdminLoginForm.tsx`
  - `src/components/ravioles/admin/RaviolesRetiroSection.tsx`
  - `src/components/ravioles/admin/ResolverIdentidadModal.tsx`
  - `src/components/ravioles/admin/PedidoDetalleModal.tsx`
  - `src/components/ravioles/admin/ImportadorHistoricoModal.tsx`
- **SQL y pruebas:**
  - `docs/sql/2026-campamento-saldos-favor.sql` (Migración 6, aplicada en `camrevoc-campa`)
  - `docs/sql/2026-ravioles-pedidos.sql` (Migración 7, aplicada en `camrevoc-campa`)
  - `docs/sql/2026-campamento-identidad-importador.sql` (Migración 8, aplicada y verificada en `camrevoc-campa`; SHA-256 `8A28B614D8664C3DADAD79D82A066314D180D3DB865A54B179B4DB58AE8F69D8`)
  - `test/ravioles.mjs`
  - `test/postgres-integration-ravioles.mjs`
  - `test/ravioles-importador-historico.mjs`
  - `test/postgres-integration-importador-historico.mjs`

---

## 3. Variables de Entorno Requeridas (Servidor / Vercel)

El módulo opera exclusivamente contra el proyecto Supabase `camrevoc-campa` (sin cliente público en navegador) y requiere las siguientes variables configuradas en Production y Preview:

| Variable | Uso | Obligatoria |
|---|---|---|
| `NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL` | URL del proyecto `camrevoc-campa` y validación de origen de URLs firmadas de Storage. | Sí |
| `CAMPAMENTO_SUPABASE_SERVICE_ROLE_KEY` | Clave `service_role` exclusiva de servidor para `camrevoc-campa` (nunca expuesta al cliente). | Sí |
| `CAMPAMENTO_SESSION_SECRET` | Secreto criptográfico (`>= 32` caracteres) para tokens HMAC-SHA256 de identidad/subida y hashes de rate limiting público y de login admin. | Sí |
| `CAMPAMENTO_ADMIN_GENERAL_PASSWORD` | Contraseña de acceso para `/ravioles/admin` (cookie `campa_admin_general_session`). | Sí |
| `CAMPAMENTO_REQUIRE_TRUSTED_IP` | En producción (`true`) exige IP confiable en modo fail-closed para el rate limiting. | Recomendada (`true`) |
