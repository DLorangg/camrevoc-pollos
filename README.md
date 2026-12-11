# CAMREVOC · Casa Salesiana Don Bosco Neuquén

Plataforma web unificada de gestión comunitaria, pastoral y administrativa para **CAMREVOC (Campamentos Recreativos Vocacionales)**, perteneciente a la **Casa Salesiana Don Bosco de Neuquén, Argentina** (`https://camrevoc.com.ar`).

> **Punto de entrada para retomar el trabajo:** antes de modificar código o asumir el estado de producción, migraciones o Git, consultá el documento canónico de continuidad vigente: [**`docs/continuidad/ESTADO_PROYECTO_2026-12-11.md`**](docs/continuidad/ESTADO_PROYECTO_2026-12-11.md) y las reglas obligatorias en [**`AGENTS.md`**](AGENTS.md).

---

## Módulos y Rutas Principales

El repositorio opera como un monolito modular en Next.js App Router (sin `basePath` global) que aloja el portal institucional y cinco módulos independientes:

| Módulo | Rutas principales | Descripción | Proyecto Supabase |
|---|---|---|---|
| **Hub institucional** | `/` | Portal de acceso a las actividades de CAMREVOC. | — |
| **Campamentos 2027** | `/campamento/inscripcion`, `/campamento/pagos`, `/campamento/coordinacion`, `/campamento/etapa/[etapa]`, `/campamento/admin-general`, `/campamento/admin-general/login`, `/campamento/galeria/[slug]` | Inscripciones (Junín y Regina), pagos familiares por DNI (hasta 6 hermanos), coordinación por etapa, Tesorería / Admin General, bajas y devoluciones, galerías privadas, saldos a favor y solicitudes de pago con saldo. | `camrevoc-campa` |
| **Venta de Ravioles** | `/ravioles`, `/ravioles/admin`, `/ravioles/admin/login` | Venta *La Superiora* integrada transaccionalmente a `personas` y `saldos_movimientos`, control de retiro e importador histórico de ganancias v2 en `/ravioles/admin`. *(Enlace público en `/` aún deshabilitado).* | `camrevoc-campa` |
| **Gran Pollada Solidaria** | `/pollos`, `/pollos/vale/[codigo]`, `/pollos/admin`, `/pollos/admin/login` | Preventa con comprobante obligatorio (transferencia o efectivo), ranking de vendedores, vales QR con canje público sin login y panel de finanzas/logística. | `camrevoc-pollos` |
| **Buzos 2027** | `/buzos`, `/buzos/admin`, `/buzos/admin/login` | Elección colectiva por DNI del diseño único de buzos para animadores y coordinadores, con panel de cómputo. | `camrevoc-pollos` |
| **Convivencia Familiar 2026** | `/convivencia`, `/convivencia/admin`, `/convivencia/admin/login` | Inscripción familiar con datos de salud y menores (sin pagos online) y panel de coordinación. | `camrevoc-pollos` |

---

## Stack Tecnológico

- **Framework:** [Next.js](https://nextjs.org/) `16.3.5` (App Router) + React `19.2.8` + TypeScript `5`.
- **Estilos:** [Tailwind CSS](https://tailwindcss.com/) `v4` (`@tailwindcss/postcss`).
- **Control perimetral:** [`src/proxy.ts`](src/proxy.ts) (convención oficial de Next.js 16; protege `/pollos/admin/*`).
- **Persistencia y Storage:** [Supabase](https://supabase.com/) PostgreSQL + Storage (`@supabase/supabase-js`, `@supabase/ssr`).
- **Emails transaccionales:** [Resend](https://resend.com/) (envío de vales aprobados de la Gran Pollada desde `camrevoc.com.ar`).
- **Utilidades:** `xlsx` (exportación a Excel), `qrcode` / `qrcode.react` (vales QR), `nanoid`, `lucide-react`.

---

## Arquitectura de Alto Nivel

- **Monolito modular desacoplado:** cada módulo encapsula sus rutas en `src/app/<modulo>/`, Server Actions (`"use server"`), componentes en `src/components/` y configuración en `src/config/`.
- **Dos proyectos Supabase aislados:**
  - `camrevoc-pollos` (`kytrptdeiqstcxvavfat`): Gran Pollada, Buzos 2027 y Convivencia Familiar.
  - `camrevoc-campa` (`bsqwvekgxyrdhyutpdlr`): Campamentos 2027 y Venta de Ravioles (comparten `personas`, `saldos_movimientos`, `campa_rate_limits` y el bucket privado `comprobantes-campa`).
- **Seguridad en servidor:** todas las mutaciones privilegiadas se ejecutan mediante Server Actions con `service_role` en servidor (nunca en Client Components). En `camrevoc-campa` no existe cliente browser anónimo; los comprobantes se suben mediante URLs firmadas efímeras y se visualizan mediante URLs firmadas temporales o streaming autenticado.
- **Despliegue:** Vercel conectado al dominio `camrevoc.com.ar`, con variables productivas restringidas al entorno `Production`.

---

## Índice de Documentación (`docs/`)

La carpeta `docs/` es la fuente de verdad documental del proyecto.

### Continuidad y Documentación Transversal
- **Estado vigente y continuidad:** [`docs/continuidad/ESTADO_PROYECTO_2026-12-11.md`](docs/continuidad/ESTADO_PROYECTO_2026-12-11.md)
- **Arquitectura general:** [`docs/architecture.md`](docs/architecture.md)
- **Base de datos y Storage:** [`docs/database.md`](docs/database.md)
- **Decisiones de arquitectura y negocio (ADRs):** [`docs/decisions.md`](docs/decisions.md)
- **Datos bancarios e identidad institucional:** [`docs/shared/bank-and-identity.md`](docs/shared/bank-and-identity.md)
- **Auditorías de migraciones:**
  - [`docs/audits/pagos-con-saldo-migracion-9.md`](docs/audits/pagos-con-saldo-migracion-9.md) (Migración 9 y 9b en producción)
  - [`docs/audits/importador-historico-migracion-8.md`](docs/audits/importador-historico-migracion-8.md) (Migración 8 e importador histórico)

### Documentación por Módulo
- **Campamentos 2027:** [`docs/campamentos/README.md`](docs/campamentos/README.md) · [`business-rules.md`](docs/campamentos/business-rules.md) · [`flujo.md`](docs/campamentos/flujo.md)
- **Venta de Ravioles:** [`docs/ravioles/README.md`](docs/ravioles/README.md) · [`business-rules.md`](docs/ravioles/business-rules.md) · [`flujo.md`](docs/ravioles/flujo.md)
- **Gran Pollada Solidaria:** [`docs/pollos/README.md`](docs/pollos/README.md) · [`business-rules.md`](docs/pollos/business-rules.md) · [`flujo.md`](docs/pollos/flujo.md)
- **Buzos 2027:** [`docs/buzos/README.md`](docs/buzos/README.md) · [`schema.sql`](docs/buzos/schema.sql)
- **Convivencia Familiar 2026:** [`docs/convivencia/README.md`](docs/convivencia/README.md) · [`business-rules.md`](docs/convivencia/business-rules.md) · [`flujo.md`](docs/convivencia/flujo.md) · [`schema.sql`](docs/convivencia/schema.sql)

---

## Instalación y Desarrollo Local

1. Instalar dependencias:
   ```bash
   npm install
   ```
2. Configurar las variables de entorno locales en `.env.local` (archivo excluido de Git; ver el listado de nombres de variables en [`docs/continuidad/ESTADO_PROYECTO_2026-12-11.md`](docs/continuidad/ESTADO_PROYECTO_2026-12-11.md) y [`docs/architecture.md`](docs/architecture.md)).
3. Iniciar el servidor de desarrollo:
   ```bash
   npm run dev
   ```
4. Abrir `http://localhost:3000` en el navegador.

Comandos adicionales disponibles en `package.json`:
- `npm run build` — Compilación de producción.
- `npm run start` — Servidor de producción local.
- `npm run lint` — Verificación con ESLint.

---

## Agentes de IA y Contribución

- Las reglas obligatorias para agentes de IA (jerarquía documental, aislamiento de Supabase, manejo de secretos, política de Git y documentación viva) están en [**`AGENTS.md`**](AGENTS.md).
- Las definiciones de agentes especializados del repositorio residen en [`.agents/agents/`](.agents/agents/).
