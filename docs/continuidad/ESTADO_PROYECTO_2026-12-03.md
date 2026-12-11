> **ADVERTENCIA — DOCUMENTO HISTÓRICO SUPERADO (03/12/2026)**  
> Este archivo es un registro histórico del estado del proyecto al **03/12/2026**.  
> Sus estados de Git, PRs, migraciones SQL, producción y pendientes **quedaron superados** por los eventos posteriores (incluyendo la integración de Ravioles, Migraciones 6–9b en producción, PR #12 y la limpieza de Git del 11/12/2026).  
> **Para retomar el desarrollo, consultá el documento de continuidad vigente:** [`ESTADO_PROYECTO_2026-12-11.md`](./ESTADO_PROYECTO_2026-12-11.md).

---

# CAMREVOC — Estado del Proyecto y Continuidad (2026-12-03)

> Documento de respaldo operativo y técnico para retomar el desarrollo con total contexto.  
> **Nota de privacidad:** Este documento no contiene DNIs, nombres propios ni datos personales de ningún participante o animador.

---

## 1. Estado General

- **Repositorio:** `DLorangg/camrevoc-pollos`
- **Rama actual:** `feat/bajas-devoluciones-galerias-privadas`
- **Último commit conocido (en local y remoto `origin/feat/bajas-devoluciones-galerias-privadas`):**
  - `8b5797f` — `feat(campamento): extend private gallery session TTL to 72 hours`
  - Commit previo en la rama: `c3edbff` — `feat(campamento): add logical withdrawals, refunds and private receipt galleries` (PR #8 abierto contra `main`, base `daf10bc`).
- **Estado de los cambios locales (sin commitear, preservados intactos):**
  - **Modificados (10 archivos, +212 / -3 líneas):**
    - `.gitignore` (agrega `/private-data`)
    - `src/types/campamento.ts`
    - `src/app/campamento/admin-general/page.tsx`
    - `src/components/campamento/admin-general/AdminGeneralDashboard.tsx`
    - `src/components/campamento/admin-general/FichaInscriptoModal.tsx`
    - `docs/database.md`
    - `docs/decisions.md`
    - `docs/campamentos/README.md`
    - `docs/campamentos/business-rules.md`
    - `docs/campamentos/flujo.md`
  - **Nuevos sin rastrear (8 archivos de implementación/pruebas + este documento):**
    - `docs/sql/2026-campamento-saldos-favor.sql`
    - `src/lib/campamento/saldos.ts`
    - `src/app/campamento/actions/saldos-actions.ts`
    - `src/components/campamento/admin-general/SaldoPersonaPanel.tsx`
    - `src/components/campamento/admin-general/ImportadorRaviolesModal.tsx`
    - `src/components/campamento/admin-general/SaldosFavorSection.tsx`
    - `test/saldos-favor.mjs`
    - `test/postgres-integration-saldos.mjs`
    - `docs/continuidad/ESTADO_PROYECTO_2026-12-03.md`
- **Estado del stash:** Intacto:
  - `stash@{0}: On security/fase-2b-rate-limit: wip-security-fase-2b-rate-limit-before-bajas`
- **Último estado de producción conocido:**
  - `main` en `daf10bc` (PR #7 mergeado).
  - PR #8 (`feat/bajas-devoluciones-galerias-privadas`) abierto en Preview, sin mergear a `main`.
  - **Producción y Supabase NO fueron modificados** durante el trabajo de Saldos a Favor: no se ejecutó ninguna migración SQL ni se acreditó ningún saldo.
  - Módulos **Pollos** (`STOCK_MAXIMO_POLLOS = 302` intacto en `src/config/constants.ts`) y **Buzos** sin cambios.

### Migraciones SQL pendientes de ejecución manual en `camrevoc-campa`
1. `docs/sql/2026-campamento-bajas-devoluciones.sql` (correspondiente a PR #8)
2. `docs/sql/2026-campamento-galerias-privadas.sql` (correspondiente a PR #8)
3. `docs/sql/2026-campamento-saldos-favor.sql` (nueva, validada en PostgreSQL 16.6 local descartable; pendiente de revisión final tras corregir hallazgos de auditoría)

### Últimas validaciones ejecutadas (todas aprobadas localmente)
- `node --experimental-strip-types test/saldos-favor.mjs` → **PASS (10/10 casos)**.
- `test/postgres-integration-saldos.mjs` contra PostgreSQL 16.6 local descartable (`$HOME/.local/opt/postgres-16.6/bin`, cluster temporal en `/tmp` limpiado al salir) → **PASS (8/8 bloques)**, incluyendo concurrencia real de 2 conexiones.
- `test/postgres-integration-bajas-galerias.mjs` contra PostgreSQL 16.6 local descartable → **PASS**.
- Regresiones de Campamentos (`bajas-devoluciones`, `galerias-privadas`, `security-comprobantes-privados`, `campamento-filtros-rol-etapa`, `security-fase-1-campamentos`, `security-fase-2-campamentos`) → **PASS (6/6 suites)**.
- `npm run build` (Next.js 16.3.5 + TypeScript) → **PASS**.
- `npx eslint` sobre todos los archivos nuevos/modificados → **PASS (0 errores, 0 warnings)**. *(Persiste únicamente un error preexistente de `origin/main` en `AdminGeneralDashboard.tsx:174` no tocado por esta tarea).*

---

## 2. Funcionalidad de Saldos a Favor

### Qué está implementado
Sistema transversal de saldos a favor individuales asociados a una entidad canónica de personas en `camrevoc-campa`, con libro mayor inmutable, interfaz completa en Admin General (pestaña *Saldos a favor* y sección dentro de la ficha individual) e importador idempotente para el CSV de ganancias de ravioles.

### Archivos que intervienen
- **SQL:** `docs/sql/2026-campamento-saldos-favor.sql`
- **Tipos:** `src/types/campamento.ts`
- **Dominio puro:** `src/lib/campamento/saldos.ts`
- **Server Actions:** `src/app/campamento/actions/saldos-actions.ts`
- **UI Admin General:**
  - `src/app/campamento/admin-general/page.tsx`
  - `src/components/campamento/admin-general/AdminGeneralDashboard.tsx`
  - `src/components/campamento/admin-general/FichaInscriptoModal.tsx`
  - `src/components/campamento/admin-general/SaldosFavorSection.tsx`
  - `src/components/campamento/admin-general/SaldoPersonaPanel.tsx`
  - `src/components/campamento/admin-general/ImportadorRaviolesModal.tsx`
- **Pruebas:** `test/saldos-favor.mjs`, `test/postgres-integration-saldos.mjs`
- **Documentación:** `docs/database.md`, `docs/decisions.md` (ADR-23), `docs/campamentos/{README,business-rules,flujo}.md`

### Cómo funciona el modelo `public.personas`
- Clave primaria `id` (UUID) y clave única `dni TEXT UNIQUE CHECK (dni ~ '^[0-9]{7,9}$')`, más `apellido`, `nombre`, `etapa_referencia`, `created_at`, `updated_at`.
- Desacoplado de las inscripciones a Campamentos 2027: cualquier persona puede existir y tener movimientos económicos sin estar inscripta en Campamentos.
- `public.inscriptos.persona_id` (nullable, `REFERENCES public.personas(id) ON DELETE RESTRICT`) vincula retroactivamente mediante un backfill seguro e idempotente que exige formato válido y unicidad (`HAVING count(*) = 1` sobre DNI normalizado), dejando cualquier DNI ambiguo o malformado en `NULL` para revisión humana.
- Trigger `trg_inscriptos_sync_persona` (`BEFORE INSERT OR UPDATE OF dni`): vincula futuras inscripciones sin sobrescribir jamás datos personales de una persona ya existente.
- Seguridad: RLS + `FORCE ROW LEVEL SECURITY`, `REVOKE ALL` para `PUBLIC`/`anon`/`authenticated`, `service_role` con `SELECT, INSERT, UPDATE` (sin `DELETE`).

### Cómo funciona `public.saldos_movimientos`
- Libro mayor append-only con `tipo` (`'CREDITO' | 'DEBITO'`), `importe BIGINT > 0` (pesos enteros ARS), `concepto`, `categoria` (`'VENTA_RAVIOLES' | 'CAMPAMENTO' | 'DEVOLUCION' | 'BUZOS' | 'OTRO'`), `responsable`, `referencia_origen`, `reversion_de_id` (índice único parcial), `idempotency_key` (`UNIQUE`) y `metadata` (`JSONB`).
- El saldo disponible nunca se almacena como número mutable: se calcula siempre como `SUM(CREDITO) - SUM(DEBITO)`.
- Inmutabilidad física: `service_role` tiene únicamente `SELECT, INSERT` (sin `UPDATE` ni `DELETE`), reforzado por el trigger `trg_saldos_movimientos_immutable` que bloquea `UPDATE` y `DELETE` incluso para superusuarios.

### Qué hace cada RPC (`SECURITY DEFINER`, `SET search_path = pg_catalog`, `GRANT EXECUTE` solo a `service_role`)
1. **`public.campa_registrar_movimiento_saldo`**: bloquea la fila de `public.personas FOR UPDATE` (serializando concurrencia), calcula saldo real, verifica `idempotency_key`, rechaza débitos mayores al saldo disponible (`INSUFFICIENT_BALANCE`) e inserta el movimiento.
2. **`public.campa_revertir_movimiento_saldo`**: valida existencia, impide revertir una reversión (`CANNOT_REVERT_REVERSAL`), bloquea `personas FOR UPDATE`, impide doble reversión (`ALREADY_REVERSED`), verifica saldo suficiente si revierte un crédito (`INSUFFICIENT_BALANCE_FOR_REVERSAL`) e inserta exactamente un movimiento compensatorio inverso enlazado por `reversion_de_id`.
3. **`public.campa_importar_lote_saldos`**: valida hasta 500 ítems en una sola transacción atómica (rollback completo ante cualquier error), bloquea cada persona `FOR UPDATE` e inserta créditos con `ON CONFLICT (idempotency_key) DO NOTHING`, retornando conteos de procesados, acreditados, omitidos por duplicado y monto total.

### Cómo funciona el importador de ravioles y ubicación del CSV
- **Ubicación local del CSV:** `private-data/Pedido de Ravioles mayo (respuestas) - Respuestas de formulario 1 (1).csv` (`5793` bytes), excluido de Git mediante `/private-data` en `.gitignore` (`!! private-data/`).
- **Lógica:** Parsea CSV (RFC 4180), toma exclusivamente la columna `Ganacia para c/u`, normaliza DNIs (quita `.0`, rechaza notación científica), contrasta DNI y nombre contra `public.personas` sin crear personas automáticamente, clasifica cada fila (`COINCIDENCIA_EXACTA`, `COINCIDENCIA_DUDOSA`, `PERSONA_NO_ENCONTRADA`, `DNI_DUPLICADO`, `REGISTRO_INCOMPLETO_O_INVALIDO`), exige vista previa y confirmación explícita en Admin General, y re-analiza el CSV íntegramente en servidor antes de invocar `campa_importar_lote_saldos`.

### Qué falta para publicar
1. Corregir los hallazgos priorizados de la auditoría técnica (especialmente **H-01**, **H-02**, **H-03** y **H-06**).
2. Re-ejecutar todas las suites de pruebas (incluyendo PostgreSQL 16.6 local descartable) y `npm run build` / `lint`.
3. Autorizar y ejecutar manualmente la migración SQL en `camrevoc-campa`.
4. Verificar identidades en `public.personas`, conciliar el CSV de ravioles y realizar la importación confirmada desde Admin General.
5. Realizar commit, push, revisión de PR y merge según el procedimiento habitual.

---

## 3. Auditoría Técnica (Estado Actualizado: H-01 a H-10 Resueltos Localmente)

Todos los hallazgos identificados en la auditoría técnica fueron atendidos en código, pruebas y documentación (cambios locales sin commitear; SQL pendiente de ejecución manual):

- **[H-01 · ALTO — RESUELTO] Idempotencia de movimientos manuales:** `SaldoPersonaPanel.tsx` genera un `operacionIdempotencyKey` estable por intento en el cliente (y guarda síncrona `submittingRef`), reutilizándolo en reintentos/doble clic y rotándolo solo al iniciar una nueva operación intencional. Verificado en `test/saldos-favor.mjs`.
- **[H-02 · ALTO — RESUELTO] Idempotencia CSV sin `filaNumero` y soporte a múltiples ventas legítimas:** `saldos.ts` calcula la `idempotency_key` desde una huella canónica de contenido (`saldos_ravioles.v2`) + índice de ocurrencia para filas idénticas, totalmente independiente del orden de filas. Dos ventas distintas de la misma persona generan claves distintas y pueden aprobarse explícitamente; dos filas 100% idénticas se marcan con `esFilaIdenticaDuplicada: true` y requieren revisión y confirmación explícita. Verificado en `test/saldos-favor.mjs`.
- **[H-03 · ALTO — RESUELTO] Paginación completa >1.000 filas y clasificación de errores:** `obtenerSaldosAdminGeneralAction` pagina completamente con `.range(from, to)` de a 1.000 registros (sin truncamiento de PostgREST), aborta ante cualquier fallo de página para nunca mostrar saldos parciales, y distingue explícitamente `MIGRACION_PENDIENTE` (`42P01`/`PGRST205`), `PERMISOS` (`42501`), `CONEXION` (`57014`/red) e `INESPERADO`. Verificado con 2.350 movimientos en `test/saldos-favor.mjs`.
- **[H-04 · MEDIO — RESUELTO] Consulta acotada de idempotencias en preview:** `cargarPersonasEIdempotenciasParaPreview` extrae las claves candidatas del CSV y consulta `saldos_movimientos` en chunks de 200 con `.in("idempotency_key", chunk)`. Verificado en `test/saldos-favor.mjs`.
- **[H-05 · MEDIO — RESUELTO] Lectura local restringida a desarrollo:** `previsualizarCsvRaviolesLocalAction` bloquea cuando `NODE_ENV === "production"` y `ImportadorRaviolesModal` oculta el botón local si `!permitirCsvLocal`. Verificado en `test/saldos-favor.mjs`.
- **[H-06 · MEDIO — RESUELTO] Alta manual de `personas` sin inscripción:** agregada `crearPersonaAdminGeneralAction` y modal *"Nueva persona"* en `SaldosFavorSection.tsx` con validación de sesión, DNI y duplicados (`23505`). El importador sigue sin crear personas automáticamente. Verificado en `test/saldos-favor.mjs`.
- **[H-07 · MEDIO — DOCUMENTADO] Procedimiento seguro de corrección de DNI:** documentado en `docs/database.md` y `docs/campamentos/business-rules.md` (sin borrado físico ni mutación del libro mayor).
- **[H-08 · BAJO — RESUELTO] Detección de `IDEMPOTENCY_KEY_CONFLICT` entre personas:** implementado en `campa_registrar_movimiento_saldo` y `campa_importar_lote_saldos` (con rollback completo de lote) y mapeado en `saldos-actions.ts`. Verificado en PostgreSQL 16.6 real (`test/postgres-integration-saldos.mjs` bloque 9) y `test/saldos-favor.mjs`.
- **[H-09 · BAJO — DOCUMENTADO] Limitación de identidad del responsable:** documentado en `docs/decisions.md` (ADR-23) y `docs/campamentos/business-rules.md` que bajo contraseña compartida el responsable es autodeclarado.
- **[H-10 · BAJO — RESUELTO] Badge de Admin General actualizado:** reemplazado `"Solo Lectura"` por `"Tesorería y Gestión"` en `AdminGeneralDashboard.tsx`.

---

## 4. Carga de Ravioles (Análisis Sin PII)

- **Fuente:** `private-data/Pedido de Ravioles mayo (respuestas) - Respuestas de formulario 1 (1).csv` (39 filas de datos, filas 2 a 40).
- **Columna monetaria acreditable:** Exclusivamente `Ganacia para c/u`.
- **Desglose cuantitativo verificado:**
  - **Total de registros con DNI válido (32 filas):** **\$1.439.600**
    - **30 filas con DNI único:** **\$1.363.350**
    - **2 filas con DNI duplicado** (fila `#10` por \$3.050 y fila `#22` por \$73.200, ambas con marca temporal): **\$76.250**
  - **Registros sin DNI (3 filas, excluidos de los \$1.439.600):**
    - 2 filas con nombre pero sin DNI (filas `#34` por \$21.350 y `#35` por \$9.150): **\$30.500**
    - 1 fila sin DNI ni nombre (fila `#33`): **\$54.900**
  - **Filas de resumen al pie (4 filas, excluidas):** filas `#37` (*Pagar a la fabrica:*), `#38` (*Ganancia total*), `#39` (*Usado en el bingo*) y `#40` (*Saldo*), con monto nulo en `Ganacia para c/u`.
- **Registros que necesitan conciliación humana previa:**
  1. Las **2 filas con DNI duplicado** (`#10` y `#22`, \$76.250): confirmar si corresponden a dos pedidos válidos de la misma persona para acreditarlos manualmente tras la importación o consolidarlos.
  2. Las **2 filas con nombre sin DNI** (`#34` y `#35`, \$30.500): relevar DNI real antes de acreditar manualmente.
  3. La **1 fila sin DNI ni nombre** (`#33`, \$54.900): identificar a quién corresponde o confirmar si es un ajuste/error de planilla.
  4. Cualquier animador presente en las 30 filas únicas que aún no tenga registro en `public.personas` (`PERSONA_NO_ENCONTRADA`): dar de alta deliberadamente en `public.personas` antes de acreditar.
- **Procedimiento seguro de importación (cuando esté autorizado):**
  1. Corregir H-01, H-02, H-03 y H-06.
  2. Aplicar la migración SQL en `camrevoc-campa` y verificar `inscriptos` con `persona_id IS NULL`.
  3. Dar de alta en `public.personas` a los animadores sin inscripción activa que corresponda incluir.
  4. En `/campamento/admin-general` → *Saldos a favor* → *Importar Ravioles (CSV)*, cargar el archivo y revisar cada fila en la vista previa (exactas, dudosas, duplicadas, no encontradas).
  5. Confirmar explícitamente solo las filas verificadas y acreditar por separado los casos conciliados (duplicados / sin DNI).

---

## 5. Próximos Pasos (Secuencia Ordenada para Retomar)

1. **Corregir hallazgos de auditoría:** priorizar H-01, H-02, H-03, H-04, H-05, H-06 y H-08 (más H-10 cosmético).
2. **Ejecutar pruebas:** correr `test/saldos-favor.mjs`, `test/postgres-integration-saldos.mjs` (PostgreSQL 16.6 local descartable), regresiones de Campamentos, `npm run build` y `npm run lint`.
3. **Revisar migración SQL:** auditar el diff final de `docs/sql/2026-campamento-saldos-favor.sql` y ejecutar consulta `SELECT` de diagnóstico previo sobre `public.inscriptos` en `camrevoc-campa`.
4. **Autorizar migración manual en Supabase:** ejecutar manualmente las migraciones pendientes en el SQL Editor de `camrevoc-campa` en el orden correspondiente.
5. **Verificar identidades:** comprobar que no existan filas de `inscriptos` con `persona_id IS NULL` sin resolver y dar de alta personas faltantes sin inscripción activa.
6. **Conciliar CSV:** resolver con Tesorería/Coordinación las filas `#10/#22` (DNI duplicado) y `#33/#34/#35` (sin DNI).
7. **Realizar importación confirmada:** ejecutar la importación desde Admin General con vista previa, verificación de totales y confirmación explícita.
8. **Publicar mediante el procedimiento habitual:** commits limpios por alcance (sin incluir `private-data/`), push, validación en Preview y merge controlado a `main`.

---

## 6. Arquitectura Futura (Visión Progresiva)

La tabla `public.personas` y el libro mayor `public.saldos_movimientos` están diseñados para permitir una integración progresiva a futuro con:
- **Campamentos** (aplicación auditable de saldos a cuotas y devoluciones).
- **Animadores y Coordinadores** (reconocimiento de ganancias por ventas y actividades).
- **Pollos** (eventual vinculación de vendedores con DNI cuando el módulo lo soporte, respetando el aislamiento entre proyectos Supabase).
- **Buzos** (débito auditable de saldo a favor hacia compras de buzos).
- **Historial económico individual unificado** por persona.

> **Aclaración importante:** A la fecha (2026-12-03), **no se ha autorizado ninguna migración de identidad entre módulos**. La integración actual se limita estrictamente a `camrevoc-campa` (`public.personas`, `public.inscriptos.persona_id` y `public.saldos_movimientos`).

---

## 7. Revisión Final de Seguridad al Cierre

- **Secretos en archivos versionados/nuevos:** 0 encontrados.
- **Exclusión del CSV privado:** Verificado (`!! private-data/` en `git status --ignored`).
- **PII en documentación y pruebas:** 0 DNIs ni nombres reales del CSV en `docs/` o `test/`.
- **Producción / Supabase / Saldos:** Intactos (sin SQL ejecutado, sin saldos acreditados, sin código publicado).
- **Integridad de módulos ajenos:** Pollos (`STOCK_MAXIMO_POLLOS = 302`) y Buzos intactos.
