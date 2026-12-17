# Base de Datos y Persistencia (Supabase)

CAMREVOC utiliza dos proyectos independientes de **Supabase (PostgreSQL + Storage)** para respetar los límites del plan gratuito y mantener los dominios de datos aislados.

---

## 1. Proyecto: `camrevoc-pollos`

- **Propósito:** Gestión de pedidos de la pollada, vales digitales, canjes y ranking.
- **Acceso:**
  - Cliente anónimo browser (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`) utilizado en [src/components/OrderForm.tsx](file:///mnt/HDD/proyectos/camrevoc-pollos/src/components/OrderForm.tsx) exclusivamente para subir comprobantes.
  - Cliente servidor con privilegios (`SUPABASE_SERVICE_ROLE_KEY`) en [src/lib/supabase/server.ts](file:///mnt/HDD/proyectos/camrevoc-pollos/src/lib/supabase/server.ts) para todas las Server Actions.
- **Nota Histórica:** No existía ningún archivo `.sql` previo en el repositorio para este proyecto. El esquema se formaliza a continuación a partir del código TypeScript y las consultas activas.

### Tablas

#### 1. `pedidos`
Almacena la cabecera de la compra realizada y atribuida al animador/vendedor.

| Columna | Tipo PostgreSQL | TypeScript | Restricciones / Default | Descripción |
|---|---|---|---|---|
| `id` | `UUID` | `string` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Identificador único del pedido. |
| `created_at` | `TIMESTAMPTZ` | `string` | `DEFAULT now() NOT NULL` | Fecha y hora de creación. |
| `nombre_comprador` | `TEXT` | `string` | `NOT NULL` | Nombre cargado en el formulario (unificado con el animador vendedor). |
| `whatsapp` | `TEXT` | `string` | `NOT NULL` | Teléfono de contacto / WhatsApp. |
| `email` | `TEXT` | `string` | `NOT NULL` | Correo electrónico para el envío de vales (normalizado en minúsculas). |
| `etapa` | `TEXT` | `string` | `NOT NULL` | Etapa seleccionada (ej. `"3ra Etapa"`, `"Animadores"`). |
| `animador_vendedor` | `TEXT` | `string` | `NOT NULL` | Nombre del vendedor para el cómputo en el ranking (idéntico a `nombre_comprador`). |
| `cantidad_total` | `INTEGER` | `number` | `NOT NULL CHECK (cantidad_total > 0)` | Cantidad total de pollos adquiridos. |
| `comprobantes_urls` | `TEXT[]` | `string[]` | `NOT NULL` | Array de URLs públicas de los comprobantes adjuntos en Storage. |
| `estado_pago` | `TEXT` | `"Pendiente" \| "Aprobado" \| "Rechazado"` | `DEFAULT 'Pendiente' NOT NULL` | Estado de conciliación del pago. |
| `aprobado_por` | `TEXT` | `string \| null` | `NULL` | Operador que aprobó, o detalle con motivo en caso de rechazo. |
| `revisado_at` | `TIMESTAMPTZ` | `string \| null` | `NULL` | Fecha y hora en que se auditó el pedido. |
| `es_efectivo` | `BOOLEAN` | `boolean` | `DEFAULT false NOT NULL` | `true` si el pago se realizó en efectivo en mano; `false` si fue transferencia bancaria. |
| `recibido_por` | `TEXT` | `string \| null` | `NULL` | Nombre/apodo de la persona que cobró el dinero en mano (obligatorio si `es_efectivo` es `true`). |

> **Nota sobre `estado_entrega` en `pedidos`:** En [src/app/pollos/actions/vale-actions.ts](file:///mnt/HDD/proyectos/camrevoc-pollos/src/app/pollos/actions/vale-actions.ts) el código intenta actualizar condicionalmente una columna `estado_entrega` en `pedidos` cuando se retiran todos los vales. Sin embargo, dicha columna no forma parte de la interfaz en [src/types/database.ts](file:///mnt/HDD/proyectos/camrevoc-pollos/src/types/database.ts) y su ausencia en base de datos es capturada de forma defensiva sin interrumpir la ejecución.

> **Control Atómico de Stock Máximo (288 pollos):** Para blindar la concurrencia a nivel de base de datos e impedir sobreventas por inserciones simultáneas, se diseñó el trigger `trigger_check_stock_pollos` con bloqueo consultivo transaccional (`pg_advisory_xact_lock(20261029)`). Dicho script se encuentra en [`docs/sql/2026-cierre-stock-pollos.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-cierre-stock-pollos.sql) para ejecución manual por administración.

#### 2. `vales`
Almacena los vales individuales emitidos para cada pedido.

| Columna | Tipo PostgreSQL | TypeScript | Restricciones / Default | Descripción |
|---|---|---|---|---|
| `id` | `UUID` | `string` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Identificador único del vale. |
| `pedido_id` | `UUID` | `string` | `NOT NULL REFERENCES pedidos(id) ON DELETE CASCADE` | Clave foránea hacia el pedido cabecera. |
| `codigo` | `TEXT` | `string` | `UNIQUE NOT NULL` | Código único público (ej: `"CRV-A89F"`, 4 caracteres nanoid). |
| `cantidad_pollos` | `INTEGER` | `number` | `NOT NULL CHECK (cantidad_pollos > 0)` | Pollos habilitados para retirar con este vale. |
| `destinatario` | `TEXT` | `string \| null` | `NULL` | Nombre de la persona autorizada a retirar. |
| `estado_entrega` | `TEXT` | `"Pendiente" \| "Entregado"` | `DEFAULT 'Pendiente' NOT NULL` | Estado del vale en la mesa de retiro. |
| `entregado_at` | `TIMESTAMPTZ` | `string \| null` | `NULL` | Timestamp exacto en que se canjeó físicamente. |

#### 3. `buzos_votos`
Almacena los votos individuales de los animadores y coordinadores para la elección del diseño único de Buzos 2027.

| Columna | Tipo PostgreSQL | TypeScript | Restricciones / Default | Descripción |
|---|---|---|---|---|
| `id` | `UUID` | `string` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Identificador único del voto. |
| `dni` | `TEXT` | `string` | `UNIQUE NOT NULL` | DNI del votante (un solo voto activo por DNI). |
| `frente` | `TEXT` | `string` | `NOT NULL` | ID del diseño de frente seleccionado. |
| `atras` | `TEXT` | `string \| null` | `NULL` | ID del diseño de espalda (NULL si frente tiene frase). |
| `crv_manga` | `BOOLEAN` | `boolean` | `DEFAULT false NOT NULL` | Elección de incluir el logo CRV en la manga. |
| `color` | `TEXT` | `string` | `NOT NULL` | ID del color oficial seleccionado (PETROLEO, MALBEC, etc.). |
| `created_at` | `TIMESTAMPTZ` | `string` | `DEFAULT now() NOT NULL` | Fecha de creación del primer voto. |
| `updated_at` | `TIMESTAMPTZ` | `string` | `DEFAULT now() NOT NULL` | Fecha de última modificación del voto. |

> Script DDL de creación disponible en [`docs/buzos/schema.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/buzos/schema.sql).

#### 4. `convivencia_inscripciones`
Cabecera de la inscripción familiar a la Convivencia Familiar 2026. **Requiere ejecución manual** de [`docs/convivencia/schema.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/convivencia/schema.sql) en este proyecto.

| Columna | Tipo PostgreSQL | Restricciones / Default | Descripción |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Identificador de la inscripción. |
| `created_at` | `TIMESTAMPTZ` | `DEFAULT now() NOT NULL` | Fecha de registro (índice descendente). |
| `envio_id` | `UUID` | `UNIQUE NOT NULL` | Clave de idempotencia generada por el navegador (evita duplicados por reintento). |
| `hay_celiaco` | `BOOLEAN` | `NULL` | **OBSOLETO.** Dato familiar de la primera versión; se conserva para no perder datos. Las inscripciones nuevas quedan en `NULL`. |

#### 5. `convivencia_integrantes`
Integrantes de cada inscripción (`ON DELETE CASCADE` desde la cabecera).

| Columna | Tipo PostgreSQL | Restricciones / Default | Descripción |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Identificador. |
| `inscripcion_id` | `UUID` | `NOT NULL REFERENCES convivencia_inscripciones(id) ON DELETE CASCADE` | Familia. |
| `orden` | `INTEGER` | `NOT NULL CHECK (orden >= 1)`, `UNIQUE (inscripcion_id, orden)` | Posición; 1 = titular. |
| `es_titular` | `BOOLEAN` | `NOT NULL`; un único titular por inscripción (índice parcial) | Persona vinculada a CAMREVOC. |
| `nombre`, `apellido` | `TEXT` | `NOT NULL`, no vacíos | Datos personales. |
| `dni` | `TEXT` | `NOT NULL CHECK (dni ~ '^[0-9]{7,9}$')`, `UNIQUE (inscripcion_id, dni)`, índice por `dni` | DNI normalizado. |
| `edad` | `INTEGER` | `NOT NULL CHECK (edad BETWEEN 0 AND 120)` | Edad. |
| `etapa` | `TEXT` | `CHECK` en `1ra Etapa`…`7ma Etapa`, `Animador/a`; obligatoria para el titular | `NULL` = no pertenece a CAMREVOC. |
| `parentesco` | `TEXT` | `NULL` solo para el titular | Parentesco con el titular. |
| `observaciones_salud` | `TEXT` | `NULL` | Observaciones opcionales. |
| `es_celiaco` | `BOOLEAN` | `CHECK (es_celiaco IS NOT NULL) NOT VALID` | Respuesta individual a «¿Es celíaco/a?». Obligatoria en altas nuevas; `NULL` solo en filas anteriores al cambio. |
| `menor_acompanado` | `BOOLEAN` | Solo para `edad < 18`, `NULL` en adultos | **HISTÓRICO.** Mantenido por retrocompatibilidad; ambiguo en registros previos. |
| `acompanado_por_adulto` | `BOOLEAN` | Solo para `edad < 18`, `NULL` en adultos | Respuesta explícita a «¿El menor va acompañado por una persona mayor de edad?». `NULL` en inscripciones históricas previas (acompañamiento sin verificar). |
| `emergencia_nombre`, `emergencia_vinculo`, `emergencia_telefono` | `TEXT` | Los tres `NULL` o los tres completos | Contacto de emergencia. |

**Función `convivencia_registrar_inscripcion(p_envio_id uuid, p_integrantes jsonb)`:** inserta cabecera + integrantes en una única transacción y es idempotente por `envio_id`. `EXECUTE` solo para `service_role`.

**Seguridad:** RLS habilitado **sin políticas** y `REVOKE ALL` a `anon`/`authenticated` en ambas tablas: solo el Service Role (Server Actions) accede. El módulo no usa Storage ni toca `pedidos`, `vales`, `buzos_votos`.

### Storage
- **Bucket:** `comprobantes`
- **Configuración:** Público.
- **Acceso:** Subida directa desde el navegador mediante cliente Supabase anon (`upload(fileName, file)`), obteniendo la URL pública con `getPublicUrl(fileName)`.

### RLS en `camrevoc-pollos`
- `NO DOCUMENTADO` formalmente en scripts SQL históricos del repositorio. Las Server Actions operan con `SUPABASE_SERVICE_ROLE_KEY` eludiendo RLS en el servidor. La tabla `buzos_votos` cuenta con RLS habilitado de forma defensiva.

---

## 2. Proyecto: `camrevoc-campa`

- **Propósito:** Inscripción a Campamentos 2027, portal familiar de autogestión de pagos por DNI, seguridad por PIN y dashboard de coordinación por etapa.
- **Acceso:** Exclusivamente en el servidor mediante `createCampamentoClient()` en [src/lib/supabase/campamento.ts](file:///mnt/HDD/proyectos/camrevoc-pollos/src/lib/supabase/campamento.ts) utilizando `CAMPAMENTO_SUPABASE_SERVICE_ROLE_KEY`. No existe cliente de navegador público para este proyecto.

### Tablas

#### 1. `inscriptos`
Padrón de participantes de los campamentos de verano 2027.

| Columna | Tipo PostgreSQL | TypeScript | Restricciones / Default | Descripción |
|---|---|---|---|---|
| `id` | `UUID` | `string` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Identificador del participante. |
| `created_at` | `TIMESTAMPTZ` | `string` | `DEFAULT now() NOT NULL` | Fecha de inscripción. |
| `apellido` | `TEXT` | `string` | `NOT NULL` | Apellido según DNI. |
| `nombre` | `TEXT` | `string` | `NOT NULL` | Nombre completo según DNI. |
| `dni` | `TEXT` | `string` | `UNIQUE NOT NULL` | Clave unívoca numérica (7 a 9 dígitos). |
| `etapa` | `TEXT` | `string` | `NOT NULL` | Etapa guardada con formato (ej: `"1ra Etapa"`). |
| `rol` | `TEXT` | `RolCampamento` | `NOT NULL` | `"CRVQUISTA"`, `"ANIMADOR"` o `"COORDINADOR"`. |
| `destino` | `TEXT` | `string` | `NOT NULL` | `"Junín"` o `"Regina"`. |
| `tarifa` | `INTEGER` | `number` | `NOT NULL` | Tarifa base ($550.000 para Junín, $200.000 para Regina). |
| `dificultad_pago` | `BOOLEAN` | `boolean` | `DEFAULT false` | Indicador pastoral/social declarativo. |
| `regimen_alimentario` | `TEXT` | `RegimenAlimentario` | `DEFAULT 'Omnívoro'` | Régimen nutricional. |
| `detalle_alimentario` | `TEXT` | `string \| null` | `NULL` | Alergias o restricciones (obligatorio si régimen es `"Otros"`). |
| `quiere_aportar` | `BOOLEAN` | `boolean` | `DEFAULT false` | Voluntad de donar dinero o insumos. |
| `contacto_donacion` | `TEXT` | `string \| null` | `NULL` | Teléfono / nombre para coordinar la donación. |
| `remera_entregada` | `BOOLEAN` | `boolean` | `DEFAULT false NOT NULL` | Indica si el participante ya recibió la remera del campamento (gestionado solo desde coordinación por etapa; migración `docs/sql/2026-campamento-inscriptos-remera-entregada.sql`). |
| `estado_inscripcion` | `TEXT` | `"ACTIVO" \| "BAJA"` | `DEFAULT 'ACTIVO' NOT NULL` | Estado administrativo de la inscripción (baja lógica, sin borrado físico). |
| `baja_at` | `TIMESTAMPTZ` | `string \| null` | `NULL` | Fecha y hora de la baja administrativa (`NOT NULL` si `estado_inscripcion = 'BAJA'`). |
| `baja_por` | `TEXT` | `string \| null` | `NULL` | Coordinador de etapa autenticado que registró la baja. |
| `baja_motivo` | `TEXT` | `string \| null` | `NULL` | Motivo u observación opcional de la baja. |

#### 2. `pagos`
Registro de transferencias bancarias o cuotas informadas por las familias o cargadas por coordinación.

| Columna | Tipo PostgreSQL | TypeScript | Restricciones / Default | Descripción |
|---|---|---|---|---|
| `id` | `UUID` | `string` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Identificador único del pago. |
| `created_at` | `TIMESTAMPTZ` | `string` | `DEFAULT now() NOT NULL` | Timestamp de subida o registro. |
| `inscripto_id` | `UUID` | `string` | `NOT NULL REFERENCES inscriptos(id) ON DELETE CASCADE` | Clave foránea al participante. |
| `monto` | `INTEGER` / `NUMERIC` | `number` | `NOT NULL CHECK (monto > 0)` | Monto imputado al participante. |
| `comprobante_url` | `TEXT` | `string \| null` | `NULL` | URL pública del archivo en Storage. |
| `observaciones` | `TEXT` | `string \| null` | `NULL` | Notas de la familia o del coordinador. |
| `registrado_por` | `TEXT` | `string \| null` | `NULL` | Nombre del coordinador si fue manual. |
| `estado` | `TEXT` | `EstadoPagoRegistro` | `DEFAULT 'APROBADO' NOT NULL` | `"PENDIENTE"`, `"APROBADO"`, `"RECHAZADO"` o `"REVERTIDO"` (Migración 9). |
| `subido_por` | `TEXT` | `SubidoPor` | `DEFAULT 'COORDINADOR' NOT NULL` | `"FAMILIA"` o `"COORDINADOR"`. |
| `contacto_telefono` | `TEXT` | `string \| null` | `NULL` | Teléfono de WhatsApp provisto por la familia al subir. |
| `verificado_por` | `TEXT` | `string \| null` | `NULL` | Nombre del coordinador que aprobó/rechazó. |
| `verificado_at` | `TIMESTAMPTZ` | `string \| null` | `NULL` | Momento de la auditoría. |
| `motivo_rechazo` | `TEXT` | `string \| null` | `NULL` | Explicación requerida en caso de rechazo. |
| `es_efectivo` | `BOOLEAN` | `boolean` | `DEFAULT false NOT NULL` | `true` si el pago fue en mano en efectivo; `false` si fue transferencia bancaria. |
| `recibido_por` | `TEXT` | `string \| null` | `NULL` | Nombre/apodo de la persona que cobró el dinero en mano (obligatorio si `es_efectivo` es `true`). |

#### 3. `etapas_pines`
Control de credenciales de acceso por etapa para coordinadores.

| Columna | Tipo PostgreSQL | TypeScript | Restricciones / Default | Descripción |
|---|---|---|---|---|
| `etapa` | `TEXT` | `string` | `PRIMARY KEY` | Número de etapa como string (`"1"` a `"7"`). |
| `pin` | `TEXT` | `string` | `NOT NULL` | Clave de acceso almacenada en texto plano (*deuda técnica*). |
| `es_default` | `BOOLEAN` | `boolean` | `DEFAULT true NOT NULL` | `true` si mantiene el PIN inicial (`crv2027-e[X]`). |
| `updated_at` | `TIMESTAMPTZ` | `string` | `DEFAULT now() NOT NULL` | Última actualización de la contraseña. |

#### 4. `coordinadores_etapa`
Registro dinámico de nombres de coordinadores que han ingresado a cada etapa para poblar selectores rápidos.

| Columna | Tipo PostgreSQL | TypeScript | Restricciones / Default | Descripción |
|---|---|---|---|---|
| `id` | `UUID` | `string` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Identificador. |
| `created_at` | `TIMESTAMPTZ` | `string` | `DEFAULT now() NOT NULL` | Fecha de primer registro. |
| `etapa` | `TEXT` | `string` | `NOT NULL` | Número de etapa como string (`"1"` a `"7"`). |
| `nombre` | `TEXT` | `string` | `NOT NULL` | Nombre ingresado por el coordinador. |
| **Restricción** | `UNIQUE(etapa, nombre)` | - | Evita duplicar el mismo nombre en la misma etapa. |

#### 5. `campa_rate_limits` (Fase 2 - Seguridad)
Contadores de rate limiting persistente por IP y por DNI para Campamentos. **Aplicada y verificada en `camrevoc-campa`** mediante [`docs/sql/2026-campamento-rate-limit.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-rate-limit.sql).
RLS habilitado con `REVOKE ALL` a `anon`/`authenticated` y `GRANT` exclusivo a `service_role`.

| Columna | Tipo PostgreSQL | Restricciones | Descripción |
|---|---|---|---|
| `scope` | `TEXT` | `NOT NULL`, `CHECK IN ('familia_buscar_dni_ip','familia_buscar_dni_dni','familia_subir_pago_ip','familia_subir_pago_dni')` | Ámbito de limitación. |
| `subject_hash` | `TEXT` | `NOT NULL`, `CHECK ~ '^[0-9a-f]{64}$'` | Hash HMAC-SHA256 del sujeto (IP confiable o DNI). |
| `attempt_count` | `INTEGER` | `NOT NULL DEFAULT 1 CHECK (attempt_count >= 0)` | Cantidad de intentos dentro de la ventana. |
| `window_started_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Inicio de la ventana deslizante. |
| `blocked_until` | `TIMESTAMPTZ` | `NULL` | Fecha de fin de bloqueo si superó el umbral. |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Última actualización. |
| **Primary Key** | `PRIMARY KEY (scope, subject_hash)` | - | Clave primaria compuesta. |

#### 6. `campa_pago_idempotency` (Fase 2 - Seguridad)
Control atómico de idempotencia con lease renovable (`claim_token` y `lease_expires_at`) y trazabilidad del comprobante asentado (`comprobante_url`) para subidas y transacciones de pagos familiares. **Aplicada y verificada en `camrevoc-campa`** mediante [`docs/sql/2026-campamento-rate-limit.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-rate-limit.sql).
RLS y `FORCE ROW LEVEL SECURITY` habilitados con `REVOKE ALL` a `PUBLIC`, `anon` y `authenticated`, y `GRANT SELECT, INSERT, UPDATE, DELETE` exclusivo a `service_role`. Propietario fijado en `postgres`. Todas las RPCs son `SECURITY DEFINER` con `SET search_path = pg_catalog` estricto (sin `public` ni `pg_temp`), erradicando suplantaciones de funciones/operadores y secuestro por tablas temporales. Todas las referencias a tablas (`public.campa_rate_limits`, `public.campa_pago_idempotency`, `public.pagos`) y types están plenamente cualificadas. Privilegios de esquema: `REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated, service_role;` y `GRANT USAGE` restringido a roles que lo requieren (`anon`, `authenticated`, `service_role`). La limpieza de expirados está desacoplada del camino crítico mediante funciones dedicadas con `FOR UPDATE SKIP LOCKED`.

| Columna | Tipo PostgreSQL | Restricciones | Descripción |
|---|---|---|---|
| `idempotency_key` | `TEXT` | `PRIMARY KEY`, `CHECK ~ '^[0-9a-f]{64}$'` | Hash HMAC-SHA256 de la operación (`campa_pago_idempotency.v1`: participantes `dni:monto` ordenados + modalidad de pago + SHA-256 del archivo). |
| `claim_token` | `TEXT` | `NOT NULL`, `CHECK ~ '^[0-9a-f]{64}$'` | Token criptográfico aleatorio único por intento para control de lease concurrente. |
| `status` | `TEXT` | `NOT NULL CHECK IN ('PROCESSING', 'COMPLETED')` | Estado del procesamiento. |
| `comprobante_url` | `TEXT` | `NULL` | URL pública del comprobante confirmado al pasar a `COMPLETED` (`NULL` mientras está `PROCESSING`). |
| `lease_expires_at` | `TIMESTAMPTZ` | `NOT NULL` | Expiración del lease exclusivo concedido a `claim_token`. |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Creación de la reserva. |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Última renovación o cambio de estado. |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | Expiración total (TTL) de la clave. |

**Inventario de Funciones RPC asociadas a Fase 2 (8 funciones exactas, parámetros y columnas retornadas reales):**
- `campa_check_and_increment_rate_limit(p_scope TEXT, p_subject_hash TEXT, p_max_attempts INTEGER, p_window_seconds INTEGER, p_block_seconds INTEGER)`: `TABLE(allowed BOOLEAN, remaining INTEGER, retry_after_seconds INTEGER)`
- `campa_claim_pago_idempotency(p_idempotency_key TEXT, p_claim_token TEXT, p_lease_seconds INTEGER, p_ttl_seconds INTEGER)`: `TABLE(acquired BOOLEAN, current_status TEXT)`
- `campa_renew_pago_idempotency_lease(p_idempotency_key TEXT, p_claim_token TEXT, p_lease_seconds INTEGER)`: `TABLE(renewed BOOLEAN, current_status TEXT, error_code TEXT)`
- `campa_registrar_pagos_familia_atomico(p_idempotency_key TEXT, p_claim_token TEXT, p_items JSONB, p_comprobante_url TEXT, p_observaciones TEXT, p_contacto_telefono TEXT, p_es_efectivo BOOLEAN, p_recibido_por TEXT)`: `TABLE(committed BOOLEAN, inserted_count INTEGER, error_code TEXT)`
- `campa_reconciliar_pago_idempotency(p_idempotency_key TEXT, p_claim_token TEXT, p_wait_for_lock BOOLEAN DEFAULT FALSE, p_comprobante_url TEXT DEFAULT NULL)`: `TABLE(reconciliation_status TEXT, is_confirmed BOOLEAN, can_compensate_storage BOOLEAN, error_code TEXT)`
- `campa_complete_pago_idempotency(p_idempotency_key TEXT, p_claim_token TEXT, p_success BOOLEAN)`: `TABLE(completed BOOLEAN, previous_status TEXT, error_code TEXT)`
- `campa_cleanup_expired_idempotency(p_batch_size INTEGER DEFAULT 50)`: `INTEGER` (Mantenimiento por lotes con `FOR UPDATE SKIP LOCKED`; requiere invocación periódica programada o administrativa).
- `campa_cleanup_expired_rate_limits(p_batch_size INTEGER DEFAULT 50)`: `INTEGER` (Mantenimiento por lotes de registros con `updated_at < now() - 24h` y sin bloqueo activo usando `FOR UPDATE SKIP LOCKED`; requiere invocación periódica programada o administrativa).

> [!NOTE] Criterio de Inventario, Reconciliación y Verificación en Catálogo PostgreSQL
> 1. **Diferenciación de prefijo:** La base de datos `camrevoc-campa` puede albergar otras funciones legítimas con prefijo `campa_`. La existencia de más de 8 funciones en `WHERE proname LIKE 'campa_%'` **NO constituye automáticamente un fallo**.
> 2. **Criterios estrictos de fallo de Fase 2:**
>    - Falta alguna de las 8 funciones con las firmas exactas listadas arriba.
>    - Persiste alguna sobrecarga obsoleta previa (`campa_claim_pago_idempotency(text, integer)`, `campa_complete_pago_idempotency(text, boolean)` o `campa_reconciliar_pago_idempotency(text, text, boolean)`).
>    - Alguna de las 8 funciones no tiene `OWNER TO postgres`, no es `SECURITY DEFINER`, no tiene `search_path = pg_catalog`, o concede `EXECUTE` a `PUBLIC`, `anon` o `authenticated`.
> 3. **Separación estricta de verificación de privilegios:**
>    - Para roles ordinarios (`anon`, `authenticated`, `service_role`, `postgres`): se verifica el privilegio efectivo mediante `has_function_privilege(role, p.oid, 'EXECUTE')`.
>    - Para el pseudo-rol `PUBLIC`: **no debe usarse `has_function_privilege('public', ...)`** porque `PUBLIC` no es un rol ordinario en `pg_roles`. Se inspecciona explícitamente el ACL con `pg_catalog.aclexplode(p.proacl)` verificando la ausencia de entradas con `grantee = 0` y `privilege_type = 'EXECUTE'`.
>    - Sobre el esquema `public`: se valida `has_schema_privilege('service_role', 'public', 'CREATE') = false` y mediante `aclexplode(n.nspacl)` que `grantee = 0` no posea `CREATE`.
> 4. **Garantía de reconciliación sin huérfanos ni pérdida de comprobantes confirmados:**
>    - `campa_reconciliar_pago_idempotency` verifica simultáneamente bajo advisory lock transaccional: (a) `claim_token`, (b) `campa_pago_idempotency.comprobante_url` y (c) `EXISTS (SELECT 1 FROM public.pagos WHERE comprobante_url = ...)`.
>    - Si un intento A perdió su lease y un intento B completó la operación con otro archivo, A recibe `SUPERSEDED_COMPLETED` con `can_compensate_storage = true` únicamente para su propio archivo no referenciado, evitando dejar huérfanos sin borrar jamás un comprobante vinculado a `public.pagos`.
> 5. **Diferenciación estricta entre pruebas con mocks y pruebas contra PostgreSQL real:**
>    - [`test/security-fase-2-campamentos.mjs`](file:///mnt/HDD/proyectos/camrevoc-pollos/test/security-fase-2-campamentos.mjs) ejecuta pruebas determinísticas en memoria en Node.js (mocks de red, encabezados, Storage y catálogo simulado).
>    - [`test/postgres-integration-fase-2.mjs`](file:///mnt/HDD/proyectos/camrevoc-pollos/test/postgres-integration-fase-2.mjs) ejecuta la migración real y pruebas multiproceso de concurrencia y privilegios contra una instancia PostgreSQL 16+ descartable (`PG_TEST_DATABASE_URL`).

### Storage
- **Bucket:** `comprobantes-campa`
- **Configuración:** **Privado (`public = false`)**, sin políticas RLS de lectura ni escritura en `storage.objects` para `anon` ni `authenticated`. Endurecimiento de privacidad (`public = FALSE`), tope de `10 MB` (`file_size_limit = 10485760`) y lista cerrada de MIME (`image/jpeg`, `image/png`, `image/webp`, `application/pdf`) implementado en [`docs/sql/2026-campamento-storage-hardening.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-storage-hardening.sql) (aplicada y verificada en `camrevoc-campa`).
- **Acceso:**
  - **Portal familiar (`/campamento/pagos`):** Subida directa autorizada de hasta `10 MB`. El Server Action `prepararSubidaPagoFamilia` valida `pagoToken`, montos, extensión y cabecera mágica, reclama idempotencia y emite una URL firmada efímera de un solo uso (`createSignedUploadUrl` con `upsert: false`) hacia `familias/{timestamp}-{hmac24}.{ext}` junto a un `uploadAuthToken` HMAC-SHA256. Tras el `PUT` directo desde el navegador, `confirmarSubidaPagoFamilia` descarga y verifica en servidor tamaño real, magic bytes y `SHA-256` antes de asentar los pagos en PostgreSQL.
  - **Coordinación (`/campamento/etapa/[etapa]`):** Subida en servidor mediante `registrarPagoCampamento` en `{etapaNum}/{inscriptoId}/{timestamp}-{filename}`. La lectura de comprobantes se realiza mediante `obtenerUrlFirmadaComprobanteCoordinador(pagoId)` (`src/app/campamento/actions/comprobantes-privados.ts`), que valida `getCampaSession()`, verifica en base de datos que el pago pertenece a un inscripto de la etapa autorizada y genera una URL firmada temporal (`createSignedUrl(path, 120)`, vencimiento 120 segundos).
  - **Tesorería / Admin General (`/campamento/admin-general`):** La lectura se realiza mediante `obtenerUrlFirmadaComprobanteAdminGeneral(pagoId)`, validando `verificarAdminGeneralSession()` y generando una URL firmada temporal de 120 segundos.
  - **Galerías Privadas (`/campamento/galeria/[slug]/archivo/[itemId]`):** El Route Handler valida la cookie `HttpOnly` firmada (`campa_galeria_session`), comprueba en PostgreSQL que la galería siga `ACTIVA`, que `session_version` coincida y que `itemId` pertenezca a esa `galeria_id`, y entrega el binario directamente desde el bucket privado `comprobantes-campa` sin exponer URLs ni paths internos de Storage.
  - **Referencias históricas y comprobantes compartidos:** `public.pagos.comprobante_url` se conserva sin sobrescribir con URLs temporales firmadas para preservar la agrupación de comprobantes compartidos entre hermanos en Admin General; `extraerPathComprobanteCampamento` (`src/lib/campamento/comprobante-storage.ts`) extrae y valida de forma segura el path interno del bucket tanto desde URLs públicas históricas del proyecto como desde paths relativos (`familias/...` o `[1-7]/...`), rechazando dominios externos, buckets distintos o traversal (`..`).

#### 7. `devoluciones` (Bajas Administrativas y Devoluciones)
Movimientos independientes de devolución asociados a bajas administrativas. **Aplicada y verificada en `camrevoc-campa`** mediante [`docs/sql/2026-campamento-bajas-devoluciones.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-bajas-devoluciones.sql). RLS + `FORCE ROW LEVEL SECURITY`, `REVOKE ALL` a `PUBLIC`/`anon`/`authenticated`, `GRANT SELECT, INSERT, UPDATE` (sin `DELETE`) a `service_role`.
- Columnas clave: `id`, `created_at`, `inscripto_id` (`REFERENCES inscriptos(id) ON DELETE RESTRICT`, índice `UNIQUE`), `monto > 0`, `estado` (`'PENDIENTE' | 'REALIZADA'`), `medio_devolucion` (`'EFECTIVO' | 'TRANSFERENCIA' | 'OTRO'`), `observaciones`, `creado_por`, `confirmado_por`, `confirmado_at`.
- RPCs atómicas (`SECURITY DEFINER`, `SET search_path = pg_catalog`, `GRANT EXECUTE` exclusivo a `service_role`):
  - `public.campa_dar_de_baja_inscripto(p_inscripto_id, p_coordinador, p_motivo, p_medio_devolucion, p_etapa_esperada)`
  - `public.campa_aprobar_pago_campamento(p_pago_id, p_etapa_esperada, p_coordinador, p_es_efectivo, p_recibido_por, p_observaciones)` (bloquea `inscriptos FOR UPDATE` en el mismo orden que la baja para serializar concurrencia)
  - `public.campa_confirmar_devolucion(p_devolucion_id, p_coordinador, p_observaciones)`

#### 8. `galerias_comprobantes`, `galeria_inscriptos` y `galeria_comprobantes_items` (Galerías Privadas)
Persistencia de galerías privadas de comprobantes compartibles con la Casa mediante enlace aleatorio y contraseña independiente hasheada con `scrypt`. **Aplicada y verificada en `camrevoc-campa`** mediante [`docs/sql/2026-campamento-galerias-privadas.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-galerias-privadas.sql) (también amplía `campa_rate_limits` y actualiza `public.campa_check_and_increment_rate_limit` con `'galeria_auth_ip'` y `'galeria_auth_slug'`, y crea la RPC atómica `public.campa_crear_galeria_comprobantes`). RLS + `FORCE ROW LEVEL SECURITY`, sin permiso `DELETE` para `service_role`:
- `galerias_comprobantes`: `id`, `created_at`, `slug` (`UNIQUE`, 32 chars base64url sin PII), `titulo`, `password_hash` (`scrypt$...`), `session_version`, `estado` (`'ACTIVA' | 'REVOCADA'`), `creada_por`, `revocada_at`, `revocada_por`.
- `galeria_inscriptos`: `galeria_id`, `inscripto_id` (`ON DELETE RESTRICT`), `orden`.
- `galeria_comprobantes_items`: `id` (opaco expuesto al visor), `galeria_id`, `inscripto_id`, `pago_id` (`ON DELETE RESTRICT`), `storage_path` (path relativo validado; jamás URL firmada), `monto`, `fecha_pago`, `estado_pago`, `es_efectivo`, `orden`, `UNIQUE (galeria_id, inscripto_id, storage_path)`.

#### 9. `personas` y `saldos_movimientos` (Identidad Canónica y Saldos a Favor)
Modelo económico transversal desacoplado de las inscripciones a un campamento puntual. **Aplicada y verificada en `camrevoc-campa`** mediante [`docs/sql/2026-campamento-saldos-favor.sql`](sql/2026-campamento-saldos-favor.sql). Ambas tablas tienen RLS + `FORCE ROW LEVEL SECURITY` y `REVOKE ALL` para `PUBLIC`, `anon` y `authenticated`:
- `personas`: `id`, `created_at`, `updated_at`, `dni` (`UNIQUE`, `CHECK (dni ~ '^[0-9]{7,9}$')`), `apellido`, `nombre`, `etapa_referencia`. `service_role` posee `SELECT, INSERT, UPDATE` (sin `DELETE`).
- Vinculación retrocompatible con `inscriptos`: columna nullable `inscriptos.persona_id` (`REFERENCES personas(id) ON DELETE RESTRICT`). El backfill solo vincula DNIs con formato válido y sin ambigüedad (`HAVING count(*) = 1` sobre DNI normalizado), dejando cualquier DNI ambiguo o malformado con `persona_id = NULL` para revisión humana. El trigger `trg_inscriptos_sync_persona` (`BEFORE INSERT OR UPDATE OF dni`) vincula futuras inscripciones sin sobrescribir jamás datos personales de una persona ya existente.
- `saldos_movimientos` (libro mayor inmutable): `id`, `created_at`, `persona_id` (`ON DELETE RESTRICT`), `tipo` (`'CREDITO' | 'DEBITO'`), `importe` (`BIGINT > 0`), `concepto`, `categoria` (`'VENTA_RAVIOLES' | 'CAMPAMENTO' | 'DEVOLUCION' | 'BUZOS' | 'OTRO'`), `responsable`, `referencia_origen`, `reversion_de_id` (`REFERENCES saldos_movimientos(id) ON DELETE RESTRICT`, índice único parcial), `idempotency_key` (`UNIQUE`), `metadata` (`JSONB`). `service_role` posee **únicamente `SELECT, INSERT`** (sin `UPDATE` ni `DELETE`), reforzado por el trigger `trg_saldos_movimientos_immutable` que bloquea `UPDATE`/`DELETE` incluso para superusuarios.
- RPCs atómicas (`SECURITY DEFINER`, `SET search_path = pg_catalog`, `OWNER TO postgres`, `GRANT EXECUTE` exclusivo a `service_role`):
  - `public.campa_registrar_movimiento_saldo`: bloquea `personas FOR UPDATE`, valida idempotencia y rechaza débitos mayores al saldo disponible (`SUM(CREDITO) - SUM(DEBITO)`).
  - `public.campa_revertir_movimiento_saldo`: genera exactamente un movimiento compensatorio inverso con trazabilidad (`reversion_de_id`, `metadata`), bloquea doble reversión (`ALREADY_REVERSED`), impide revertir una reversión (`CANNOT_REVERT_REVERSAL`) y exige saldo suficiente si revierte un crédito.
  - `public.campa_importar_lote_saldos`: importa lotes de créditos en una transacción atómica (rollback completo ante cualquier error) con idempotencia por `idempotency_key`.
- **Procedimiento seguro para corrección de DNI (H-07):** si se detecta un error de tipeo en `inscriptos.dni` luego de haberse creado `personas`, nunca eliminar físicamente filas ni modificar `saldos_movimientos`. Verificar primero si la persona con el DNI erróneo tiene movimientos en `saldos_movimientos`:
  1. Si **no tiene movimientos** y el DNI correcto no existe aún en `personas`, actualizar `personas.dni` y `inscriptos.dni` dentro de una única transacción auditada.
  2. Si **no tiene movimientos** y el DNI correcto ya existe en `personas`, actualizar `inscriptos.dni` (el trigger re-vinculará `inscriptos.persona_id` a la persona correcta) y documentar la fila sin uso en `personas`.
  3. Si **ya tiene movimientos** en `saldos_movimientos`, corregir mediante movimientos compensatorios de reversión en la persona errónea y acreditación auditable en la persona correcta con referencia cruzada (preservando intacto el libro mayor inmutable).

#### 10. `ravioles_campanias`, `ravioles_pedidos` y `ravioles_pedidos_eventos` (Módulo Ravioles)
Persistencia de la venta de ravioles integrada directamente con `public.personas` y `public.saldos_movimientos` en `camrevoc-campa` (sin contabilidad paralela). **Aplicada y verificada en `camrevoc-campa`** mediante [`docs/sql/2026-ravioles-pedidos.sql`](sql/2026-ravioles-pedidos.sql) al final de la cadena obligatoria de 7 migraciones (`rls-remediation` → `rate-limit` → `storage-hardening` → `bajas-devoluciones` → `galerias-privadas` → `saldos-favor` → `ravioles-pedidos`):
- **Rate limiting (12 scopes):** amplía `campa_rate_limits` y `campa_check_and_increment_rate_limit` preservando los 6 scopes previos (`4 familia_*` + `2 galeria_auth_*`) y sumando 6 scopes propios (`ravioles_buscar_dni_ip`, `ravioles_buscar_dni_dni`, `ravioles_enviar_ip`, `ravioles_enviar_dni`, `ravioles_admin_login_ip`, `ravioles_admin_login_global`).
- **Storage privado:** reutiliza el bucket privado `comprobantes-campa` (`public = FALSE`, tope 10 MB, MIME exactamente JPEG/PNG/WEBP/PDF) bajo el prefijo exclusivo `ravioles/{ts}-{hmac24}.{ext}` (aislado de `familias/` y `[1-7]/`). El guard de prerrequisitos de `2026-ravioles-pedidos.sql` además exige `RLS` habilitado en `storage.objects` y aborta si detecta políticas permisivas para `public`/`anon`/`authenticated` que expongan `comprobantes-campa` (o sin filtro de `bucket_id`).
- **Tablas:** todas con RLS + `FORCE ROW LEVEL SECURITY`, `REVOKE ALL` para `PUBLIC`/`anon`/`authenticated`, y `GRANT SELECT` exclusivamente para `service_role` (toda escritura pasa por RPCs `SECURITY DEFINER`, `search_path = pg_catalog`, `OWNER TO postgres`, `GRANT EXECUTE` exclusivo a `service_role`):
  - `ravioles_campanias`: configuración comercial vigente (`2026-12`: `$7.000` venta, `$3.500` crédito, cierre `2026-12-14 23:59:59-03`, entrega `2026-12-19`, `activa = TRUE`), con verificación sin sobrescritura (`CAMPANIA_2026_12_MISMATCH`).
  - `ravioles_pedidos`: snapshot histórico inmutable de precios y DNI declarado (protegido por triggers `trg_ravioles_pedidos_no_delete` y `trg_ravioles_pedidos_snapshot_immutable`), columnas generadas (`total_cajas`, `importe_total`, `credito_total`), `identidad_estado` (`COINCIDENCIA_DECLARADA`, `NO_ENCONTRADA`, `VERIFICADA_ADMIN`, `EXCEPCION_ADMIN`), `estado_pago` (`PENDIENTE`, `APROBADO`, `RECHAZADO`, `REVERTIDO`), `estado_retiro` (`PENDIENTE`, `RETIRADO`, independiente del pago con constraint `ravioles_pedidos_retiro_pago_coherente`), índice único parcial sobre `comprobante_sha256 WHERE estado_pago <> 'RECHAZADO'`.
  - `ravioles_pedidos_eventos`: bitácora append-only protegida por `trg_ravioles_eventos_immutable`.
- **7 RPCs atómicas:** `rav_registrar_pedido` (sin parámetros de precio), `rav_resolver_identidad` (coincidencia exacta de DNI), `rav_corregir_identidad_excepcion` (flujo separado con motivo obligatorio de 10–300 chars), `rav_aprobar_pedido` (`FOR UPDATE` pedido → `FOR UPDATE` persona → validación DNI → `campa_registrar_movimiento_saldo` en una sola transacción), `rav_rechazar_pedido`, `rav_revertir_aprobacion` (vía `campa_revertir_movimiento_saldo`), `rav_registrar_retiro` (exige pago `APROBADO`).

#### 11. Migración 8 — Identidad Canónica Endurecida e Importador Histórico de Ravioles (`2026-campamento-identidad-importador.sql`)
Migración forward idempotente **aplicada y verificada en `camrevoc-campa`** mediante [`docs/sql/2026-campamento-identidad-importador.sql`](sql/2026-campamento-identidad-importador.sql) (`805` líneas, SHA-256 `8A28B614D8664C3DADAD79D82A066314D180D3DB865A54B179B4DB58AE8F69D8`, sin alterar las migraciones 1 a 7 ya aplicadas), ejecutada tras respaldo lógico pre-migración validado (Base A y Base B en PostgreSQL 17.6 local) y verificación post-ejecución sin drift (`188` personas, `188` inscriptos, `0` movimientos, `2` pedidos, `2` eventos, 5/5 huellas `H2` inalteradas):
- **Trigger `trg_inscriptos_sync_persona` endurecido (`BEFORE INSERT OR UPDATE OF dni, persona_id`):** en `INSERT` reutiliza el `persona_id` existente si el DNI ya figura en `public.personas` (p. ej. creado previamente por importación histórica de Ravioles), completando `etapa_referencia` solo si era `NULL` sin sobrescribir `apellido`/`nombre`, y valida coincidencia exacta de DNI si se suministra `persona_id`. En `UPDATE` preserva `persona_id` ante ediciones normales y normalizaciones de formato del mismo DNI, y **bloquea** cambios silenciosos a un DNI diferente (`INSCRIPTO_DNI_CHANGE_REQUIRES_RECONCILIATION`) o reasignaciones directas de `persona_id` (`INSCRIPTO_PERSONA_REASSIGNMENT_BLOCKED`).
- **Hardening `H-08` / `H-M8-02` en `public.campa_registrar_movimiento_saldo`:** emplea `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING RETURNING id` con re-validación de titularidad para rechazar con `IDEMPOTENCY_KEY_PERSONA_MISMATCH` cualquier colisión cross-identidad previa o en ventana concurrente TOCTOU sin exponer `23505` sin tratar ni introducir bloqueos globales.
- **Hardening `H-M8-01` en `public.campa_importar_lote_saldos`:** ante `NOT FOUND` tras `ON CONFLICT (idempotency_key) DO NOTHING`, verifica el `persona_id` del movimiento existente y lanza `IDEMPOTENCY_KEY_PERSONA_MISMATCH` (`22023`) con rollback completo si pertenece a otra persona (cierra colisiones cross-DNI previas, intra-lote y concurrentes).
- **RPC atómica `public.campa_importar_ravioles_historico_atomico(p_items, p_responsable, p_batch_id)`:** procesa el lote en orden determinista `(dni, idempotency_key)` para prevenir deadlocks, crea en `public.personas` las identidades nuevas aprobadas (`ON CONFLICT (dni) DO NOTHING`, **jamás crea filas en `public.inscriptos`**), reutiliza identidades existentes y delega la acreditación en `public.campa_importar_lote_saldos` dentro de la misma transacción (rollback total ante cualquier error).
- **Estado operativo:** Migración 8 activa y verificada en producción; acreditación histórica de mayo 2026 ejecutada y auditada (`33` movimientos, `\$1.448.750`, `30` personas existentes + `3` nuevas, `0` inscripciones ficticias).

#### 12. `solicitudes_pago_saldo`, `campa_internal.tx_capabilities` y Centralización de `public.pagos` (Migración 9 + 9b)
Persistencia endurecida de solicitudes familiares para aplicar saldo a favor a Campamentos 2027, centralización de todas las escrituras de `public.pagos` mediante RPCs atómicas y control de capacidades transaccionales de un solo uso. **Aplicada y validada en producción (`camrevoc-campa`, 10/12/2026)** en dos pasos sin downtime (`POSTCHECK_OK` y `POSTCHECK_M9B_OK`):
- **Migración 9 (`docs/sql/2026-campamento-pagos-con-saldo.sql`):** SHA-256 `d2543829e7f9fb856877f721147c0c01c138f915e4884a6dd3f5f9d557e6ec6e` (forward idempotente sobre Migraciones 1–8; mantiene compatibilidad con el código anterior durante la ventana de despliegue).
- **Migración 9b (`docs/sql/2026-campamento-pagos-revoke-direct-writes.sql`):** SHA-256 `c947832ea2c7a38c4f1e7833de2bda44bcfceca3bcf659b96e57c370b646290e` (post-despliegue: revoca definitivamente `INSERT`, `UPDATE` y `DELETE` directos de `service_role` sobre `public.pagos`, conservando `SELECT`).

Componentes clave incorporados en Migración 9:
- **Esquema privado `campa_internal` y capacidades transaccionales (`campa_internal.tx_capabilities`):** esquema propiedad de `postgres` con `REVOKE ALL` para `PUBLIC`/`anon`/`authenticated`/`service_role`. La tabla `campa_internal.tx_capabilities` (con `ENABLE` + `FORCE ROW LEVEL SECURITY` y sin grants a roles de aplicación) registra autorizaciones de un solo uso vinculadas a `(pg_current_xact_id(), pg_backend_pid(), action, solicitud_id, target_id)` para `'REVERT_SOLICITUD_PAGO'`, `'REVERT_SOLICITUD_SALDO'` y `'APPROVE_PAGO'`, emitidas únicamente por RPCs `SECURITY DEFINER` (`campa_revertir_solicitud_pago_saldo` y `campa_aprobar_pago_campamento`) y consumidas atómicamente (`DELETE ... RETURNING`) dentro de la misma transacción.
- **Ampliación y protección de `public.pagos`:** actualiza `pagos_estado_check` para admitir `'REVERTIDO'` (preservando filas legadas `estado IS NULL`), revoca `DELETE` a `service_role` de inmediato e instala dos triggers `SECURITY DEFINER`:
  - `trg_pagos_guard_insert` (`BEFORE INSERT`): bloquea `NEW.estado = 'REVERTIDO'`, serializa sobre `inscriptos FOR UPDATE` todo alta `APROBADO`/`NULL` validando `estado_inscripcion <> 'BAJA'` y límite de tarifa (`SUM(APROBADO) + monto <= tarifa`, cubriendo también escrituras directas legadas en la ventana M9 → M9b), y bloquea `inscriptos FOR SHARE` en altas `PENDIENTE`.
  - `trg_pagos_guard_update` (`BEFORE UPDATE`, **sin adquirir jamás lock sobre `inscriptos`** para evitar ciclos `R4 → R1`): impide modificar `monto`/`inscripto_id`, vuelve inmutable `OLD.estado = 'REVERTIDO'`, exige capacidad `'REVERT_SOLICITUD_PAGO'` para cualquier transición hacia `'REVERTIDO'` o mutación de pagos vinculados a `solicitudes_pago_saldo`, exige capacidad `'APPROVE_PAGO'` para transiciones hacia `'APROBADO'`, y restringe `'RECHAZADO'` exclusivamente desde `'PENDIENTE'`.
- **Rate limiting ampliado a 14 scopes:** `campa_rate_limits` y `public.campa_check_and_increment_rate_limit` preservan los 12 scopes previos (`4 familia_*` + `2 galeria_auth_*` + `6 ravioles_*`) e incorporan `familia_consultar_saldo_ip` y `familia_consultar_saldo_dni`.
- **Tabla `public.solicitudes_pago_saldo`:** columnas `id`, `created_at`, `updated_at`, `inscripto_id`, `persona_id`, `destino`, `etapa`, `tarifa_snapshot`, `deuda_snapshot`, `monto_saldo` (`BIGINT > 0`), `monto_complemento` (`BIGINT >= 0`), `es_efectivo`, `recibido_por`, `comprobante_url`, `comprobante_sha256` (índice parcial `idx_solicitudes_pago_saldo_comp_sha256` para detección de duplicados), `contacto_telefono`, `observaciones`, `estado` (`'PENDIENTE' | 'APROBADA' | 'RECHAZADA' | 'REVERTIDA'`), `idempotency_key` (`UNIQUE`), `saldo_movimiento_id`, `pago_saldo_id`, `pago_complemento_id`, `reversion_movimiento_id`, campos de resolución/reversión y `metadata`. RLS + `FORCE ROW LEVEL SECURITY`, `GRANT SELECT` exclusivo a `service_role` y trigger anti-`DELETE`.
- **Orden estricto de bloqueos (DAG libre de deadlocks):** `R0 (advisory lock de idempotencia)` → `R1 (inscriptos)` → `R2 (solicitudes_pago_saldo)` → `R3 (personas)` → `R4 (pagos / devoluciones)` → `R5 (saldos_movimientos / campa_internal.tx_capabilities)`.
- **RPCs centralizadas y endurecidas (`SECURITY DEFINER`, `SET search_path = pg_catalog`, `OWNER TO postgres`, `GRANT EXECUTE` exclusivo a `service_role`):**
  - Solicitudes de saldo: `campa_crear_solicitud_pago_saldo` (advisory lock `R0b` + detección `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`), `campa_aprobar_solicitud_pago_saldo` (`R1 → R2 → R3 → R4 → R5`), `campa_rechazar_solicitud_pago_saldo` (`R1 FOR SHARE → R2 FOR UPDATE`), `campa_revertir_solicitud_pago_saldo` (`R1 → R2` + bloqueo ante `BAJA` o `devoluciones` existentes + `R3 → R4 → R5` con capacidades de un solo uso).
  - Escrituras de `public.pagos` centralizadas: `campa_aprobar_pago_campamento` (revalida etapa, `<> BAJA`, límite de tarifa y no vínculo con solicitud de saldo; emite `'APPROVE_PAGO'`), `campa_registrar_pago_coordinador`, `campa_actualizar_pago_campamento` y `campa_observar_pago_campamento`.
  - Endurecimientos integrados: `campa_dar_de_baja_inscripto` (cancela automáticamente solicitudes `PENDIENTE` bajo `R1 FOR UPDATE`), `campa_revertir_movimiento_saldo` (exige `'REVERT_SOLICITUD_SALDO'` si el débito pertenece a una solicitud de saldo) y `campa_importar_lote_saldos` (procesamiento determinista ordenado por `persona_id ASC, idempotency_key ASC` preservando H-08).

#### 13. `fondos_etapa` y `fondos_etapa_movimientos` — Fondo Colectivo de Donaciones y Becas por Etapa (Migración 10 — **APLICADA Y VERIFICADA EN PRODUCCIÓN `2026-12-17`**)
Libro mayor colectivo append-only por etapa (`1` a `7`), 100% separado de `public.saldos_movimientos` (saldos individuales). Definido en [`docs/sql/2026-campamento-fondos-becas-etapa.sql`](sql/2026-campamento-fondos-becas-etapa.sql) (script forward idempotente sobre M1–M9b; **aplicada y verificada en Supabase Production `camrevoc-campa` el `2026-12-17`** con `RLS`/`FORCE RLS` activos en las 3 tablas, `EXECUTE` exclusivo a `postgres` y `service_role` en las 6 RPCs y 7 etapas sembradas):
- **`public.fondos_etapa`:** catálogo/ancla de serialización (`FOR UPDATE`) con las 7 etapas (`etapa TEXT PRIMARY KEY CHECK (etapa ~ '^[1-7]$')`, `nombre_etapa`, `destino`). `RLS + FORCE RLS`, trigger anti-`DELETE` y `GRANT SELECT` exclusivo a `service_role`.
- **`public.fondos_etapa_movimientos`:** ledger inmutable (`tipo IN ('INGRESO','EGRESO')`, `categoria IN ('DONACION_MANUAL','EXCEDENTE_PAGO','ASIGNACION_BECA','REVERSION_BECA','REINTEGRO_BAJA','TRANSFERENCIA_ENTRADA','TRANSFERENCIA_SALIDA')`, `monto BIGINT > 0`, `donante_privado`, `nota_interna`, `comprobante_url`, `comprobante_sha256`, `inscripto_id`, `pago_origen_id`, `etapa_contraparte`, `transferencia_grupo_id`, `reversion_de_id`, `idempotency_key UNIQUE`). Saldo disponible = `SUM(INGRESO) - SUM(EGRESO)`. `RLS + FORCE RLS`, trigger `trg_fondos_etapa_movimientos_immutable` (`BEFORE UPDATE OR DELETE`), **`GRANT SELECT` exclusivo a `service_role`** (toda escritura vía RPCs `SECURITY DEFINER`). Para `EXCEDENTE_PAGO`, `comprobante_url` se conserva en `NULL` y la lectura firmada en Tesorería resuelve el comprobante desde `pago_origen_id`.
- **Columnas retrocompatibles en `public.pagos`:** `origen_tipo TEXT NOT NULL DEFAULT 'REGULAR' CHECK (origen_tipo IN ('REGULAR', 'BECA_FONDO_ETAPA'))` y `fondo_beca_movimiento_id UUID NULL REFERENCES public.fondos_etapa_movimientos(id) ON DELETE RESTRICT` (índice único parcial), exigiendo `comprobante_url IS NULL` y `es_efectivo = FALSE` para becas. Se preserva intacto M9b (`service_role` solo `SELECT`).
- **Extensión de `campa_internal.tx_capabilities` y triggers `guard_pagos_insert` / `guard_pagos_update`:** suma acciones de un solo uso `'INSERT_BECA_PAGO'`, `'REVERT_BECA_PAGO'`, `'APPROVE_PAGO_CON_EXCEDENTE'` (habilita bajar `monto` únicamente en `PENDIENTE`/`RECHAZADO` → `APROBADO`) y `'DERIVAR_PAGO_A_FONDO'` (transición `PENDIENTE`/`RECHAZADO` → `REVERTIDO` cuando `deuda_actual = 0`).
- **DAG global extendido sin deadlocks:** `R0 (advisory)` → `R1 (inscriptos)` → `R2 (solicitudes_pago_saldo)` → `R3a (personas) | R3b (fondos_etapa)` → `R4 (pagos | devoluciones)` → `R5 (saldos_movimientos | fondos_etapa_movimientos | campa_internal.tx_capabilities)`.
- **RPCs (`SECURITY DEFINER`, `SET search_path = pg_catalog`, `OWNER TO postgres`, `GRANT EXECUTE` exclusivo a `service_role`):** `campa_registrar_ingreso_fondo_etapa`, `campa_aprobar_pago_con_excedente_fondo`, `campa_asignar_becas_etapa` (valida `ACTIVO`, misma etapa y `rol = 'CRVQUISTA'`), `campa_revertir_beca_etapa`, `campa_transferir_fondo_etapa`, ajuste de `campa_dar_de_baja_inscripto` (reintegra becas activas a su etapa de origen vía `REINTEGRO_BAJA` y calcula `devoluciones` solo sobre dinero propio) y guards `PAGO_LINKED_TO_BECA_FONDO` en `campa_aprobar/actualizar/observar_pago_campamento`.
- **Storage privado:** comprobantes opcionales de donaciones manuales en `comprobantes-campa` bajo el prefijo aislado `fondos-etapa/{etapaNum}/{ts}-{hmac24}.{ext}`, validado exclusivamente por `extraerPathComprobanteFondoEtapa` / `obtenerUrlFirmadaComprobanteFondoEtapa` (solo Admin General; bloqueado para coordinación y galerías privadas).

---

## 3. Discrepancias Detectadas vs. `docs/campamento-schema.sql`

El archivo [docs/campamento-schema.sql](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/campamento-schema.sql) es un documento histórico y de referencia parcial. Presenta las siguientes diferencias con el código real en producción:

1. **Columna `fecha` en `pagos`:** La documentación histórica mencionaba una columna `fecha`; en base de datos y código TypeScript solo existe `created_at`.
2. **Defaults de `pagos`:** El SQL histórico define `DEFAULT 'APROBADO'` y `DEFAULT 'COORDINADOR'`. Cuando una familia sube un comprobante, `campa_registrar_pagos_familia_atomico` inserta explícitamente `estado: 'PENDIENTE'` y `subido_por: 'FAMILIA'`.
3. **Tipo de datos de `etapa`:** En algunos borradores se asumió `INTEGER CHECK (etapa BETWEEN 1 AND 7)`. En el código real y en el SQL definitivo, `etapa` es `TEXT` tanto en `etapas_pines` como en `coordinadores_etapa`.
4. **Vistas SQL:** La vista obsoleta `vista_inscriptos_saldos` fue eliminada formalmente mediante [`docs/sql/2026-campamento-rls-remediation.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-rls-remediation.sql). Todos los cálculos contables se realizan en los Server Actions de Next.js.
5. **RLS:** Remediado para las tablas base en [`docs/sql/2026-campamento-rls-remediation.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-rls-remediation.sql) y para las tablas/RPCs de Fase 2 en [`docs/sql/2026-campamento-rate-limit.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-rate-limit.sql) (`ENABLE` + `FORCE ROW LEVEL SECURITY` y acceso exclusivo para `service_role`).
