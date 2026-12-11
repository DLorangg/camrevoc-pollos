# CAMREVOC — Estado del Proyecto y Continuidad (2026-12-11)

> **Documento canónico de continuidad vigente.**  
> Reemplaza a [`ESTADO_PROYECTO_2026-12-03.md`](./ESTADO_PROYECTO_2026-12-03.md) (registro histórico superado).  
> **Nota de privacidad:** Este documento no contiene DNIs, nombres propios de participantes, archivos CSV privados ni valores de secretos.

---

## A. Identificación del Proyecto

- **Repositorio:** `DLorangg/camrevoc-pollos`
- **Dominio de producción:** `https://camrevoc.com.ar`
- **Plataforma y propósito:** Plataforma web unificada de gestión comunitaria, pastoral y administrativa para **CAMREVOC (Campamentos Recreativos Vocacionales)**, perteneciente a la **Casa Salesiana Don Bosco de Neuquén, Argentina**. Centraliza inscripciones, recaudación, auditoría de pagos, saldos a favor individuales, votaciones y eventos comunitarios.

### Stack Tecnológico Real

Contrastado con `package.json` y el código fuente en `src/`:

- **Framework:** Next.js `16.3.5` (App Router, sin `basePath` global).
- **UI y servidor:** React `19.2.8` (Server Components y Server Actions `"use server"`).
- **Lenguaje:** TypeScript `5`.
- **Estilos:** Tailwind CSS `v4` (`@tailwindcss/postcss`).
- **Control perimetral:** `src/proxy.ts` (convención oficial de Next.js 16; actualmente protege `/pollos/admin` y `/pollos/admin/:path*`).
- **Bases de datos y Storage:** Supabase PostgreSQL `17.6` y Supabase Storage mediante `@supabase/supabase-js` (`^2.116.0`) y `@supabase/ssr` (`^0.12.7`).
- **Emails transaccionales:** Resend (`^6.28.1`).
- **Exportación y utilidades:** `xlsx` (`^0.18.5`) para planillas Excel, `qrcode` / `qrcode.react` para vales QR, `nanoid` (`^6.0.1`) y `lucide-react`.

### Módulos Existentes y Rutas Principales

Contrastado directamente con `src/app/`:

| Módulo | Rutas principales | Proyecto Supabase | Notas vigentes |
|---|---|---|---|
| **Portal institucional (Hub)** | `/` | — | Enlaza a Campamentos, Gran Pollada, Convivencia Familiar, CamReQuiz (externo) y Buzos 2027. El enlace público a `/ravioles` aún no está habilitado en `/`. |
| **Gran Pollada Solidaria** | `/pollos`, `/pollos/vale/[codigo]`, `/pollos/admin`, `/pollos/admin/login` | `camrevoc-pollos` | Preventa con comprobante obligatorio (transferencia o efectivo), vales QR con canje público sin login (ADR-05) y cierre automático por stock. |
| **Campamentos 2027** | `/campamento/inscripcion`, `/campamento/pagos`, `/campamento/coordinacion`, `/campamento/etapa/[etapa]`, `/campamento/admin-general`, `/campamento/admin-general/login`, `/campamento/galeria/[slug]`, `/campamento/galeria/[slug]/archivo/[itemId]` | `camrevoc-campa` | Inscripciones (Junín y Regina), pagos familiares, coordinación por etapa, Tesorería / Admin General, bajas/devoluciones, galerías privadas, saldos a favor y pagos con saldo. |
| **Venta de Ravioles** | `/ravioles`, `/ravioles/admin`, `/ravioles/admin/login` | `camrevoc-campa` | Venta *La Superiora* integrada a `personas` y `saldos_movimientos`, gestión de retiro e importador histórico de ganancias v2 en `/ravioles/admin`. |
| **Buzos 2027** | `/buzos`, `/buzos/admin`, `/buzos/admin/login` | `camrevoc-pollos` | Votación única por DNI del diseño colectivo para animadores y coordinadores. |
| **Convivencia Familiar 2026** | `/convivencia`, `/convivencia/admin`, `/convivencia/admin/login` | `camrevoc-pollos` | Inscripción familiar sin pagos online (pago informado en efectivo el día del evento). |

---

## B. Arquitectura e Infraestructura

### Separación de Proyectos Supabase

El sistema utiliza **dos proyectos Supabase independientes** para aislar dominios de negocio y respetar cuotas del plan gratuito. Nunca deben mezclarse sus clientes ni sus tablas:

1. **`camrevoc-pollos`**
   - **Project ID:** `kytrptdeiqstcxvavfat`
   - **Módulos:** Gran Pollada (`pedidos`, `vales`, bucket público `comprobantes`), Buzos 2027 (`buzos_votos`) y Convivencia Familiar 2026 (`convivencia_inscripciones`, `convivencia_integrantes`, RPC `convivencia_registrar_inscripcion`).
   - **Acceso:** Cliente browser anónimo (`src/lib/supabase/client.ts`) únicamente para subida de comprobantes de Pollos; cliente servidor con `service_role` (`src/lib/supabase/server.ts` y `src/lib/supabase/convivencia.ts`) para Server Actions.

2. **`camrevoc-campa`**
   - **Project ID:** `bsqwvekgxyrdhyutpdlr`
   - **Módulos:** Campamentos 2027 y Venta de Ravioles. Comparten de forma transaccional `public.personas`, el libro mayor inmutable `public.saldos_movimientos`, `public.campa_rate_limits` y el bucket privado `comprobantes-campa` (con prefijos aislados `familias/`, `[1-7]/` y `ravioles/`).
   - **Acceso:** Exclusivamente en servidor mediante `createCampamentoClient()` (`src/lib/supabase/campamento.ts`) con `CAMPAMENTO_SUPABASE_SERVICE_ROLE_KEY`. No existe cliente browser anónimo; las subidas familiares y de Ravioles se realizan mediante URLs firmadas efímeras de un solo uso autorizadas en servidor y verificadas tras la subida (tamaño, magic bytes y SHA-256).

### Hosting, Dominio y Correo

- **Vercel:** Despliegue productivo del monolito Next.js conectado al dominio **`camrevoc.com.ar`**.
  - **Aislamiento de entornos (C-01 completado):** Todas las variables de ambos proyectos Supabase, secretos de sesión, contraseñas administrativas y Resend están restringidas exclusivamente al entorno `Production` (sin acceso desde deployments Preview hacia la base productiva).
- **Resend:** Envío de correos transaccionales desde `CamReVoc <pollada@camrevoc.com.ar>` (dominio verificado `camrevoc.com.ar`), disparado al aprobar pedidos en la Gran Pollada (`src/lib/email/send-ticket.ts`). Campamentos no envía emails automáticos.

### Variables de Entorno (solo nombres, nunca valores)

| Grupo | Variables de entorno |
|---|---|
| **Supabase `camrevoc-pollos`** | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` |
| **Supabase `camrevoc-campa`** | `NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL`, `CAMPAMENTO_SUPABASE_SERVICE_ROLE_KEY` |
| **Seguridad y sesiones (`camrevoc-campa`)** | `CAMPAMENTO_SESSION_SECRET`, `CAMPAMENTO_ADMIN_GENERAL_PASSWORD`, `CAMPAMENTO_REQUIRE_TRUSTED_IP` |
| **Administración (`camrevoc-pollos`)** | `ADMIN_PASSWORD`, `BUZOS_ADMIN_PASSWORD`, `CONVIVENCIA_ADMIN_PASSWORD` |
| **Correo y URL pública** | `RESEND_API_KEY`, `NEXT_PUBLIC_APP_URL` |
| **Runtime (plataforma)** | `NODE_ENV`, `VERCEL` |

> **Regla crítica:** Nunca importar clientes `service_role` en Client Components (`"use client"`) ni exponer valores de `.env.local`.

---

## C. Estado Real de Producción

Es obligatorio distinguir entre el **código desplegado verificado** y el **último commit documental** en `main`:

- **PR integrado en `main`:** PR #12 (`feat/bajas-devoluciones-galerias-privadas`).
- **Commit de integración del código funcional:** `b367e19632426dff85fe1b8031125943e8f6ce59` (`b367e19`).
- **Último commit documental conocido en `main`:** `505c43210e10cc1f75927a75b7a994dd3e6aa97c` (`505c432` — registro de Migración 9b y cierre de validación funcional).
- **Deployment de producción verificado en Vercel (`camrevoc.com.ar`):**
  - **ID:** `EsVEtWcmu5zZXGvkvsLSZGoqng1o`
  - **Commit desplegado:** `b367e19`
  - **Estado:** `Ready`
  - **Aclaración explícita:** No se afirma que el deployment activo corresponda a `505c432` porque no se verificó un redeploy posterior; sin embargo, `505c432` fue estrictamente documental y no modificó código funcional respecto de `b367e19`.

### Resultados de la Validación Final en Producción (`10/12/2026`)

Según el informe de auditoría [`docs/audits/pagos-con-saldo-migracion-9.md`](../audits/pagos-con-saldo-migracion-9.md):

- **Smoke tests GET:** **10/10 rutas** aprobadas con HTTP `200` y redirecciones limpias a `/login` (`/pollos`, `/pollos/admin`, `/buzos`, `/buzos/admin`, `/convivencia`, `/convivencia/admin`, `/campamento/pagos`, `/campamento/admin-general`, `/ravioles`, `/ravioles/admin`).
- **Galerías privadas:** Protegidas; el acceso sin autenticación al endpoint de archivo privado devuelve HTTP `401` (`{"error":"No autorizado."}`).
- **Paneles autenticados (solo lectura):** `/campamento/admin-general` y `/ravioles/admin` verificados sin errores.
- **Runtime Logs de Vercel (`dpl_EsVEtWcmu5zZXGvkvsLSZGoqng1o`):** `0` errores `5xx` y `0` errores PostgreSQL (`42501`, `permission denied`, `PGRST125`).
- **Alcance deliberado de pruebas:** No se ejecutaron escrituras funcionales reales en producción para preservar la integridad contable y evitar asientos permanentes en el libro mayor inmutable. Las escrituras, concurrencia real y casos negativos fueron validados localmente (`10/10` suites Node.js y `6/6` suites PostgreSQL `17.6` real).
- **Línea base productiva confirmada (`camrevoc-campa`, `0` drift post-M9b):** `personas=194`, `inscriptos=191`, `pagos=49`, `devoluciones=0`, `saldos_movimientos=34`, `neto_saldos=1.462.750`, `ravioles_pedidos=2`.

---

## D. Migraciones y Estado de Base de Datos

> **Advertencia operativa:** Las Migraciones 1 a 9b en `camrevoc-campa` **ya están aplicadas y validadas en producción**. **NO están pendientes** y **NO deben volver a ejecutarse** sin autorización humana explícita.

### Cadena de Migraciones en `camrevoc-campa` (`bsqwvekgxyrdhyutpdlr`, PostgreSQL `17.6`)

| # | Archivo SQL | Estado en producción | Referencia / Verificación |
|---|---|---|---|
| 1 | `docs/sql/2026-campamento-rls-remediation.sql` | **Aplicada** | Cadena prerrequisito M1–M7 validada en auditorías M8 y M9. |
| 2 | `docs/sql/2026-campamento-rate-limit.sql` | **Aplicada** | Rate limiting y control de idempotencia de pagos familiares. |
| 3 | `docs/sql/2026-campamento-storage-hardening.sql` | **Aplicada** | Bucket `comprobantes-campa` privado (`public = false`), tope `10 MB`, MIME cerrado. |
| 4 | `docs/sql/2026-campamento-bajas-devoluciones.sql` | **Aplicada** | Bajas lógicas y tabla `public.devoluciones` con RPCs atómicas. |
| 5 | `docs/sql/2026-campamento-galerias-privadas.sql` | **Aplicada** | Galerías privadas con `scrypt`, `session_version` y rate limiting. |
| 6 | `docs/sql/2026-campamento-saldos-favor.sql` | **Aplicada** | `public.personas`, libro mayor inmutable `public.saldos_movimientos` y 3 RPCs. |
| 7 | `docs/sql/2026-ravioles-pedidos.sql` | **Aplicada** | Tablas y 7 RPCs de Ravioles, 12 scopes de rate limiting y campaña `2026-12`. |
| 8 | `docs/sql/2026-campamento-identidad-importador.sql` | **Aplicada y verificada (`08/12/2026`)** | SHA-256 `8A28B614D8664C3DADAD79D82A066314D180D3DB865A54B179B4DB58AE8F69D8`. Acreditación histórica de mayo 2026 ejecutada y auditada. Ver [`docs/audits/importador-historico-migracion-8.md`](../audits/importador-historico-migracion-8.md). |
| 9 | `docs/sql/2026-campamento-pagos-con-saldo.sql` | **Aplicada y validada (`10/12/2026`)** | SHA-256 `d2543829e7f9fb856877f721147c0c01c138f915e4884a6dd3f5f9d557e6ec6e`. Resultado: **`POSTCHECK_OK`**. |
| 9b | `docs/sql/2026-campamento-pagos-revoke-direct-writes.sql` | **Aplicada y validada (`10/12/2026`)** | SHA-256 `c947832ea2c7a38c4f1e7833de2bda44bcfceca3bcf659b96e57c370b646290e`. Resultado: **`POSTCHECK_M9B_OK`**. |

### Endurecimientos Verificados en Producción (M9 + M9b)

Registrados en [`docs/audits/pagos-con-saldo-migracion-9.md`](../audits/pagos-con-saldo-migracion-9.md):

- **Esquema privado y RLS:** Esquema `campa_internal` (`OWNER TO postgres`, sin `USAGE` para `service_role`) con `campa_internal.tx_capabilities` y tabla `public.solicitudes_pago_saldo`, ambas con **`RLS + FORCE ROW LEVEL SECURITY`**.
- **RPCs centralizadas:** **11 RPCs** verificadas con firma exacta (`SECURITY DEFINER`, `SET search_path = pg_catalog`, `GRANT EXECUTE` exclusivo a `service_role`) cubriendo solicitudes de saldo, escrituras de `public.pagos`, bajas y saldos.
- **Triggers en `public.pagos`:** **2 triggers** activos (`trg_pagos_guard_insert` y `trg_pagos_guard_update`) habilitados en modo normal (`tgenabled IN ('O', 'A')`), serializando tope de tarifa y exigiendo capacidades de un solo uso para transiciones críticas sin inversión de locks.
- **Rate limiting:** **14 scopes** verificados en `campa_rate_limits_scope_check`.
- **Revocación de escrituras directas (M9b):** `service_role` posee únicamente **`SELECT`** sobre `public.pagos`; `INSERT`, `UPDATE` y `DELETE` directos están revocados definitivamente.

> **Nota sobre documentación histórica de migraciones:** Algunas secciones anteriores de `docs/database.md`, `docs/decisions.md` y `docs/campamentos/README.md` todavía mencionan M1–M5 o M9/M9b como «pendientes de ejecución manual». Esas notas quedaron superadas por los informes de auditoría de M8 y M9/M9b y por este documento.

### Estado Documentado de Scripts SQL en `camrevoc-pollos` (`kytrptdeiqstcxvavfat`)

- `docs/buzos/schema.sql`, `docs/convivencia/schema.sql` y `docs/sql/2026-cierre-stock-pollos.sql` existen en el repositorio. En esta tarea documental no se consultó directamente Supabase `camrevoc-pollos`, por lo que antes de realizar cambios sobre ese proyecto se debe verificar su estado real con autorización.

---

## E. Funcionalidad Relevante de Campamentos (y Vínculo con Ravioles)

Resumen funcional alineado con `docs/campamentos/` y `docs/ravioles/`:

- **Inscripción y consulta familiar:** `/campamento/inscripcion` registra participantes por DNI único asignando destino y tarifa plana (Junín `\$550.000`, Regina `\$200.000`). En `/campamento/pagos`, las familias consultan su estado por DNI con DTO público allowlist de 12 campos (sin exponer datos médicos, vulnerabilidad ni UUIDs internos), protegidas por rate limiting en PostgreSQL y capability token `pagoToken` (HMAC-SHA256).
- **Pagos y comprobantes:** Soporta pagos en cuotas, transferencia bancaria o efectivo (con `recibido_por` y foto de recibo obligatorios) y pagos compartidos hasta 6 hermanos en una operación atómica. Los archivos (JPG/PNG/WEBP/PDF ≤ 10 MB) se suben mediante URL firmada efímera al bucket privado `comprobantes-campa` con verificación servidor de tamaño, magic bytes y SHA-256.
- **Coordinación por etapa (`/campamento/coordinacion` → `/campamento/etapa/[etapa]`):** Panel protegido por PIN por etapa (`campa_etapa_session` HMAC). Permite auditar pagos pendientes (aprobar, rechazar con motivo obligatorio, editar modalidad/cobrador), reconsiderar rechazados, cargar pagos manuales aprobados, ver comprobantes mediante URLs firmadas temporales de 120 s, gestionar bajas administrativas y confirmar devoluciones.
- **Administración General / Tesorería (`/campamento/admin-general`):** Panel consolidado de ambos campamentos y las 7 etapas protegido por `CAMPAMENTO_ADMIN_GENERAL_PASSWORD` (`campa_admin_general_session` HMAC, independiente de las sesiones de etapa). Permite consulta global, fichas individuales, detección de comprobantes compartidos, exportación a Excel (3 perfiles, DNI como texto), creación/revocación de galerías privadas, gestión de saldos a favor y resolución de solicitudes de pago con saldo.
- **Bajas, devoluciones y galerías privadas:** Las bajas son lógicas (`estado_inscripcion = 'BAJA'`, sin borrado físico) y generan una devolución `PENDIENTE` solo si existen pagos aprobados; además cancelan automáticamente solicitudes de saldo `PENDIENTE`. Las galerías privadas (`/campamento/galeria/[slug]`) comparten comprobantes agrupados por participante con enlace sin PII y contraseña independiente hasheada con `scrypt`, sirviendo archivos vía proxy autenticado (`/archivo/[itemId]`) con revocación inmediata vía `session_version`.
- **Saldos a favor individuales:** Modelo económico desacoplado de las inscripciones mediante `public.personas` (DNI único) y el libro mayor append-only `public.saldos_movimientos` (`SUM(CREDITO) - SUM(DEBITO)`, sin `UPDATE`/`DELETE`, con reversiones compensatorias auditables).
- **Solicitudes de uso de saldo:** Desde `/campamento/pagos` (tras confirmar el participante con `pagoToken`), la familia consulta únicamente `saldoAplicableMaximo = min(saldoDisponibleNetoDePendientes, deudaActualCampamento)` y envía una solicitud `PENDIENTE` (100% con saldo sin comprobante, o saldo parcial + complemento con comprobante verificado). Nunca debita saldo directamente. Tesorería resuelve cada solicitud mediante:
  - **Aprobación atómica (`campa_aprobar_solicitud_pago_saldo`):** revalida saldo y deuda en vivo, crea el/los pagos `APROBADO` respetando el tope de tarifa y registra el `DEBITO` en una sola transacción.
  - **Rechazo:** exige motivo obligatorio (3–300 caracteres) sin impacto contable y libera el saldo comprometido.
  - **Reversión:** solo para solicitudes `APROBADA` de participantes activos sin devolución registrada; genera `CREDITO` compensatorio y marca los pagos vinculados como `REVERTIDO` (inmutables) usando capacidades transaccionales de un solo uso.
- **Importador histórico de Ravioles:** Opera exclusivamente en `/ravioles/admin` (pestaña *Historial de Saldos*, v2 con Migración 8 e idempotencia independiente del orden de filas). El antiguo importador CSV v1 fue retirado de `/campamento/admin-general`, que mantiene un enlace directo hacia `/ravioles/admin`.

### Diferencia de Facultades: Coordinación de Etapa vs. Administración General / Tesorería

| Capacidad / Operación | Coordinación de Etapa (`/campamento/etapa/[etapa]`) | Administración General / Tesorería (`/campamento/admin-general`) |
|---|---|---|
| **Alcance de visualización** | Únicamente su etapa asignada. | Consolidado de ambos campamentos (Junín y Regina) y las 7 etapas. |
| **Pagos tradicionales (aprobar, rechazar, editar, carga manual)** | **Sí (exclusivo).** | **No** (solo lectura sobre pagos tradicionales y nómina). |
| **Bajas administrativas y confirmación de devoluciones** | **Sí (exclusivo).** | **No** (solo lectura del estado y métricas de bajas/devoluciones). |
| **Exportación a Excel y Galerías Privadas (crear / revocar)** | No. | **Sí (exclusivo).** |
| **Saldos a favor (alta manual de personas, créditos/débitos, reversiones manuales)** | No. | **Sí (exclusivo).** |
| **Solicitudes de pago con saldo (aprobar atómicamente, rechazar, revertir)** | No (visualiza pagos `REVERTIDO` y su motivo). | **Sí (exclusivo).** |
| **Importador histórico y panel de Ravioles (`/ravioles/admin`)** | No. | **Sí** (reutiliza sesión `campa_admin_general_session`). |

---

## F. Estado Actual de Git

Resultado verificado tras la limpieza del `11/12/2026` (previo a la edición de esta documentación):

- **Rama activa:** `main`, sincronizada con `origin/main` en `505c43210e10cc1f75927a75b7a994dd3e6aa97c`.
- **Working tree:** Limpio (antes de los cambios documentales de esta tarea).
- **Única rama remota:** `origin/main`.
- **Ramas locales conservadas:**
  - `main`
  - `security/fase-2b-rate-limit` (rama local preservada intencionalmente; no publicada en remoto).
- **Stashes históricos preservados (no eliminar sin autorización):**
  - `stash@{0}`: `On feat/bajas-devoluciones-galerias-privadas: backup antes de sincronizar main 2026-12-10`
  - `stash@{1}`: `On security/fase-2b-rate-limit: wip-security-fase-2b-rate-limit-before-bajas`
- **Worktree principal:** `/mnt/HDD/proyectos/camrevoc-pollos`.
- **Pull Requests / limpieza:** No hay PRs abiertos ni operaciones de limpieza pendientes según la última verificación.

> **Aclaración para clones nuevos:** Tanto la rama local `security/fase-2b-rate-limit` como `stash@{0}` y `stash@{1}` existen únicamente en esta copia local y **no** estarán disponibles al clonar el repositorio desde GitHub. Tampoco deben usarse como fuente de verdad funcional.

---

## G. Backups y Activos Locales

Existen activos locales críticos fuera del historial de Git que deben preservarse:

- **Backups de `camrevoc-campa`:** `/home/dlorang/backups/camrevoc-campa/`
  - Subdirectorio pre-M9: `pre-m9-2026-12-10`
  - Subdirectorio pre-M9b: `pre-m9b-2026-12-10`
- **Variables de entorno locales:** `.env.local` (excluido de Git; nunca leer, imprimir ni commitear).
- **Datos privados de trabajo:** `private-data/` (excluido de Git mediante `.gitignore`; nunca leer para documentación ni versionar).

> **Aclaración para clones nuevos:** Ninguno de estos archivos ni los backups en `/home/dlorang/backups/camrevoc-campa/` viene incluido en un clon nuevo desde GitHub.

---

## H. Pendientes y Próximos Pasos

### 1. Pendientes Confirmados

**No existen migraciones SQL pendientes en `camrevoc-campa` ni bloqueadores funcionales confirmados en producción** tras el cierre de PR #12 y Migración 9b.

Únicamente permanecen registrados en documentación existente los siguientes puntos menores no bloqueantes:
- **Enlace público de `/ravioles` en la landing (`/`):** deshabilitado deliberadamente hasta autorización explícita de difusión (ADR-24).
- **Fecha en plantilla de correo de la Gran Pollada:** alinear el texto del email de Resend con la fecha oficial del 31 de octubre cuando se toque código de Pollos (ADR-06).
- **Alineación documental menor (en futuras tareas autorizadas):** actualizar las notas de «pendiente de ejecución manual» que quedaron rezagadas en `docs/database.md`, `docs/decisions.md` y `docs/campamentos/README.md` respecto a migraciones ya aplicadas en `camrevoc-campa`.

### 2. Deudas Técnicas Conocidas

- **PINs de coordinación en texto plano (`etapas_pines`):** deuda técnica temporal aceptada por decisión humana (ADR-12).
- **Responsable autodeclarado en Admin General (`H-09`):** al usar contraseña compartida (`CAMPAMENTO_ADMIN_GENERAL_PASSWORD`), el campo `responsable` aporta trazabilidad administrativa pero no identidad criptográfica individual (ADR-23).
- **Warning/error ESLint preexistente (`B-05`):** `AdminGeneralDashboard.tsx:193`, mantenido fuera de alcance en PR #12.
- **Limpieza periódica de tablas de control:** las RPCs `campa_cleanup_expired_idempotency` y `campa_cleanup_expired_rate_limits` están creadas pero requieren invocación periódica programada (p. ej. `pg_cron`) o administrativa.
- **Módulo Pollos:** `createOrder` ejecuta inserciones REST sucesivas de pedido y vales en lugar de una única RPC transaccional (ADR-16); algunas llamadas legacy a `revalidatePath("/admin")` (ADR-02).

### 3. Mejoras Futuras No Comprometidas

Las siguientes ideas están mencionadas en ADRs o documentos históricos como evolución posible, **no como tareas comprometidas ni autorizadas**:
- Segundo factor o PIN familiar para consulta por DNI en `/campamento/pagos` en futuras temporadas (ADR-20).
- Eventual extensión del modelo `personas` / `saldos_movimientos` hacia otros módulos (Buzos, pagos de Buzos o Pollos).

### 4. Operaciones que Requieren Autorización Humana Explícita

- Ejecutar `git commit`, `git push`, abrir/mergear PRs o eliminar ramas/stashes locales.
- Ejecutar SQL, migraciones o cambios de esquema/Storage en Supabase (`camrevoc-pollos` o `camrevoc-campa`).
- Modificar variables de entorno, dominios o deployments en Vercel.
- Borrar o mover backups locales (`/home/dlorang/backups/camrevoc-campa/`) o archivos en `private-data/`.
- Publicar enlaces visibles en `/` para módulos restringidos (como `/ravioles`).

---

## I. Guía de Incorporación para un Agente Nuevo

### Orden Obligatorio de Lectura

1. [`AGENTS.md`](../../AGENTS.md) — Reglas obligatorias, seguridad, Git y documentación viva.
2. [`README.md`](../../README.md) — Mapa general de módulos, rutas y desarrollo local.
3. **Este documento** (`docs/continuidad/ESTADO_PROYECTO_2026-12-11.md`) — Estado vigente de producción, migraciones, Git e infraestructura.
4. [`docs/architecture.md`](../architecture.md) — Estructura del monolito, `proxy.ts` y aislamiento de clientes Supabase.
5. [`docs/database.md`](../database.md) — Tablas, Storage, triggers y RPCs (contrastando el estado de ejecución de migraciones con este documento y `docs/audits/`).
6. [`docs/decisions.md`](../decisions.md) — Decisiones humanas definitivas (ADRs).
7. **Documentación específica del módulo a modificar:** `docs/campamentos/`, `docs/ravioles/`, `docs/pollos/`, `docs/buzos/`, `docs/convivencia/` y `docs/shared/bank-and-identity.md`.

### Reglas Operativas Clave

- **Verificar el código real** antes de asumir comportamientos; no confiar ciegamente en documentos históricos ni en stashes locales.
- **Prioridad de decisiones:** Las decisiones humanas en `docs/decisions.md` prevalecen sobre cualquier suposición previa.
- **Sin cambios no autorizados en infraestructura:** No ejecutar SQL, no re-ejecutar migraciones ya aplicadas ni tocar Vercel/Supabase sin autorización explícita.
- **Cero exposición de secretos o PII:** Nunca leer ni imprimir `.env.local`, `private-data/` ni datos personales de participantes.
- **Control de versiones:** No hacer `git commit` ni `git push`; para nuevas funcionalidades, trabajar en una rama nueva por alcance (cuando el usuario lo indique).
- **Documentación viva:** Actualizar `business-rules.md`, `flujo.md`, `database.md`, `architecture.md` o `decisions.md` en el mismo cambio cuando se modifiquen reglas, flujos o arquitectura.
