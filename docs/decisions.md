# Registro de Decisiones de Arquitectura y Negocio (ADR)

Este documento registra las decisiones fundamentales de arquitectura, reglas de negocio y compromisos técnicos tomados a lo largo de la evolución de CAMREVOC, incluyendo las **decisiones humanas definitivas** que rigen el repositorio.

---

## 1. Decisiones Arquitectónicas y Estructurales

### ADR-01: Separación de Supabase en Dos Proyectos
- **Categoría:** Arquitectura / Infraestructura.
- **Contexto:** La institución opera con el plan gratuito de Supabase, el cual impone límites de cuota (500 MB en base de datos y 1 GB en storage), además de pausar proyectos inactivos. Mezclar la pollada con los campamentos generaba riesgo de agotar el almacenamiento de comprobantes y acoplaba dos ciclos de vida institucionales diferentes.
- **Decisión:** Desacoplar la persistencia en dos proyectos Supabase dedicados: `camrevoc-pollos` y `camrevoc-campa`.
- **Estado Actual:** Implementado. `src/lib/supabase/server.ts` gestiona Pollos y `src/lib/supabase/campamento.ts` gestiona Campamentos.
- **Deuda Técnica:** Ninguna. Requiere mantener dos juegos de variables de entorno en producción.

### ADR-02: Eliminación del `basePath: '/pollos'`
- **Categoría:** Enrutamiento / App Router.
- **Contexto:** Inicialmente, el repositorio se construyó exclusivamente para la pollada configurando `basePath: '/pollos'` en `next.config.ts`. Al incorporar Campamentos 2027 bajo el mismo dominio (`camrevoc.com.ar`), el `basePath` global impedía tener rutas en `/campamento/*` y una landing institucional en `/`.
- **Decisión:** Remover `basePath` de `next.config.ts`, trasladar las páginas de la pollada a la subcarpeta `src/app/pollos/` e implementar redirecciones históricas de cortesía (`/admin` → `/pollos/admin`, `/vale/*` → `/pollos/vale/*`).
- **Estado Actual:** Implementado y verificado en `next.config.ts`.
- **Deuda Técnica:** Algunas llamadas a `revalidatePath` en Server Actions de Pollos conservaban la ruta legacy `"/admin"` en lugar de `"/pollos/admin"`.

### ADR-03: Subida de Comprobantes: Cliente Anónimo (Pollos) vs. Subida Directa con URL Firmada Autorizada (Campamentos)
- **Categoría:** Integración de Storage / Seguridad.
- **Contexto:** En Pollos se implementó la subida directa desde el navegador mediante `@supabase/ssr` con la clave anónima pública (`anon key`). En Campamentos se evitó exponer credenciales públicas del proyecto `camrevoc-campa` en el cliente, pero enviar el binario dentro de un `FormData` de Server Action chocaba con el límite por defecto de 1 MB de Next.js y el límite de 4,5 MB de payload en funciones serverless de Vercel, impidiendo admitir comprobantes de hasta 10 MB.
- **Decisión:** En Campamentos (`/campamento/pagos`), el bucket `comprobantes-campa` pasa a **privado (`public = false`)** sin políticas de lectura ni escritura para `anon`/`authenticated`. Para la carga familiar, el servidor autoriza cada operación en `prepararSubidaPagoFamilia` (validando `pagoToken`, rate limits, montos, extensión y cabecera mágica, y reclamando idempotencia) y emite con `service_role` una URL firmada efímera de un solo uso (`createSignedUploadUrl` con `upsert: false`) sobre un path controlado por el servidor (`familias/{timestamp}-{hmac}.{ext}`), sin exponer `service_role` ni `anon key` al navegador. Luego del `PUT` directo a Storage, `confirmarSubidaPagoFamilia` verifica en el servidor el tamaño real (`<= 10 MB`), los magic bytes y el `SHA-256` del objeto almacenado antes de insertar los pagos en PostgreSQL. Para la visualización por Coordinación y Tesorería, el servidor valida la sesión y la autorización del `pagoId` en base de datos y emite una URL firmada de lectura temporal (`createSignedUrl(path, 120)`, 120 segundos), soportando tanto referencias históricas como nuevos comprobantes sin sobrescribir `pagos.comprobante_url`.
- **Estado Actual:** Implementado en producción; migración de bucket privado y endurecimiento documentada en `docs/sql/2026-campamento-storage-hardening.sql` (aplicada y verificada en `camrevoc-campa`).
- **Deuda Técnica:** Asimetría arquitectónica controlada entre Pollos y Campamentos.

---

## 2. Decisiones del Módulo Pollos

### ADR-04: Modelo de Carga por Animador/Crvquista
- **Categoría:** Regla de Negocio / Formulario.
- **Contexto:** Históricamente se proyectó que el comprador completaría el formulario indicando a qué animador correspondía la venta. En la práctica real del grupo, son los propios animadores y crvquistas quienes venden y cargan los pedidos directamente para acreditar sus puntos.
- **Decisión Humana Definitiva:** El formulario siempre lo completa un **animador/crvquista**, porque registra las ventas que realizó. El pollo puede ser comprado por el propio animador o por un tercero (familiares, amigos). En el formulario se unificó el campo como `"Tu Nombre y Apellido (Vendedor / Responsable)"`, mapeando el valor a `nombre_comprador` y `animador_vendedor`.
- **Estado Actual:** Implementado en `src/components/OrderForm.tsx` (commit `8aa6316`).

### ADR-05: Canje de Vales mediante QR sin Login
- **Categoría:** Seguridad / Operatoria de Retiro.
- **Contexto:** El día del evento en la parrilla y mesa de entrega participan colaboradores, padres y animadores que no tienen credenciales de administrador ni acceso al panel `/pollos/admin`. Exigir autenticación administrativa para escanear y marcar un vale entregado bloquearía el flujo de retiro físico.
- **Decisión Humana Definitiva:** El código QR y su enlace público asociado (`/pollos/vale/[codigo]`) funcionan como **mecanismo práctico de autorización para el retiro**. Cualquier persona con el QR puede visualizar el vale y confirmar la entrega físicamente en dos pasos. **No es una vulnerabilidad a corregir**, sino una decisión operativa deliberada.
- **Estado Actual:** Implementado en `src/app/pollos/vale/[codigo]/page.tsx` con el componente `ConfirmarEntregaButton`.

### ADR-06: Fecha Oficial de la Pollada
- **Categoría:** Regla de Negocio / Comunicación.
- **Contexto:** Existía una discrepancia entre la plantilla de correo de Resend (que mencionaba el sábado 11 de octubre de 2025) y la pantalla web del vale (que mencionaba el sábado 31 de octubre).
- **Decisión Humana Definitiva:** La fecha oficial de retiro de los pollos es el **31 de octubre**.
- **Estado Actual:** Definida como regla de negocio vinculante. La plantilla de correo debe ajustarse cuando se modifique código funcional.

### ADR-07: Comprobante de Transferencia 100% Obligatorio
- **Categoría:** Finanzas / Validación.
- **Contexto:** En eventos anteriores, reservas sin comprobante generaban desfasajes de stock y pollos encargados que nunca se abonaban.
- **Decisión:** Exigir obligatoriamente la carga del archivo de comprobante de transferencia bancaria antes de crear el pedido, bloqueando en el cliente y validando en el Server Action.
- **Estado Actual:** Implementado en `OrderForm.tsx` y `create-order.ts`.

### ADR-08: Normalización Algorítmica del Leaderboard
- **Categoría:** Lógica de Negocio / Ranking.
- **Contexto:** Para no demorar el lanzamiento precargando un padrón rígido de animadores, se permitió texto libre. Esto generaba que `"Juan Pérez"`, `"juan perez"` y `"JUAN PEREZ"` dividieran sus ventas.
- **Decisión:** Crear un motor de normalización en `src/lib/services/leaderboard.ts` que remueve tildes, convierte a minúsculas y colapsa espacios para agrupar puntos, seleccionando la variante con mejor puntuación tipográfica (Title Case) para la vista pública.
- **Estado Actual:** Implementado y operativo.

### ADR-09: Generación Inmediata de Vales
- **Categoría:** Flujo de Datos.
- **Contexto:** Algunos borradores planteaban generar los vales recién al aprobar el pedido.
- **Decisión:** Generar los vales e insertarlos en la tabla `vales` en el mismo momento en que se inserta el `pedido` (con estado inicial `Pendiente`). Esto permite mostrar los códigos y enlaces de WhatsApp al comprador en la pantalla de éxito inmediata, quedando inhabilitados para canje hasta que finanzas apruebe el pago.
- **Estado Actual:** Implementado en `createOrder`.

---

## 3. Decisiones del Módulo Campamentos

### ADR-10: Autogestión Familiar de Pagos por DNI
- **Categoría:** Operatoria / Experiencia de Usuario.
- **Contexto:** Anteriormente los coordinadores recibían cientos de capturas de WhatsApp desordenadas.
- **Decisión:** Crear el portal `/campamento/pagos` donde las familias buscan la ficha del participante usando únicamente su DNI, consultan su saldo en tiempo real, ven observaciones de rechazo previo y suben los comprobantes de transferencia.
- **Estado Actual:** Implementado y operativo.

### ADR-11: PIN Dinámico por Etapa y Auto-Registro de Coordinadores
- **Categoría:** Seguridad / Autenticación.
- **Contexto:** Cada una de las 7 etapas tiene su propio equipo de coordinación y no se deseaba mantener una lista estática en código de los nombres de los coordinadores.
- **Decisión:** Cada etapa tiene un PIN propio en la tabla `etapas_pines`. Los coordinadores escriben su nombre al entrar por primera vez (quedando guardado en `coordinadores_etapa` para selección rápida futura). Se incluye un banner de advertencia si la etapa usa el PIN por defecto y un modal para cambiar el PIN.
- **Estado Actual:** Implementado en `src/app/campamento/actions/coordinacion-auth.ts`.

### ADR-12: Almacenamiento de PINs en Texto Plano (Deuda Técnica Aceptada)
- **Categoría:** Seguridad / Deuda Técnica.
- **Contexto:** Los PINs se almacenan en texto plano en la tabla `etapas_pines` de Supabase sin funciones hash (como bcrypt o argon2).
- **Decisión Humana Definitiva:** Se mantiene el almacenamiento actual de PINs tal como está por ahora para no introducir cambios ni complejidades en esta etapa del proyecto.
- **Clasificación:** **Deuda técnica de seguridad aceptada temporalmente**.

### ADR-13: Soporte para 3 o más Hermanos en Transferencias
- **Categoría:** Flujo Familiar / Pagos.
- **Contexto:** Muchas familias tienen 3 hijos en el grupo y realizan una única transferencia bancaria familiar. El formulario anterior `/campamento/pagos` solo ofrecía desglosar montos para un máximo de 2 participantes.
- **Decisión Humana Definitiva:** El sistema debe soportar **3 o más hermanos** en una misma transferencia/comprobante de manera dinámica.
- **Estado Actual:** Implementado en `src/components/campamento/pagos/FamiliaPagosForm.tsx`.

### ADR-14: Votación Unificada de Diseño para Buzos 2027 sin Padrón Previo
- **Categoría:** Producto / Módulo Buzos.
- **Contexto:** Se requiere definir urgentemente un único diseño colectivo de buzos para animadores y coordinadores para cotizarlo y presupuestarlo. No se cuenta con un padrón digital previo de animadores cargado en el sistema ni se desean vincular cuentas en esta etapa.
- **Decisión Humana Definitiva:** 
  1. La votación se identifica mediante DNI (7 a 9 dígitos numéricos) sin validación contra inscriptos de Campamentos.
  2. Un único voto por DNI (con posibilidad de modificarlo mientras la votación permanezca abierta mediante `upsert`).
  3. Los buzos y campamentos se mantienen desacoplados por ahora (no vincular saldos a favor ni pedidos).
  4. La votación tiene fecha de cierre estricta configurable y panel administrativo `/buzos/admin` protegido por contraseña.
  5. Si el diseño de frente elegido posee frase, el dorso se inhabilita automáticamente (`atras = null`). Si no posee frase, se vota el dorso. CRV en manga y color se votan de forma independiente.
  6. La ubicación del logo institucional en el frente se expresa como «CRV EN MEDIO» (`id: "CRV_MANGA"`) o «Lado del corazón» (`id: "DONBOSCO_MANGA"`), conservando identificadores, nombres de archivos y estructura de base de datos intactos. Se incorpora un visor modal ampliado reutilizable (`PropuestaModal`) para inspeccionar propuestas individuales y combinadas tanto en el wizard de votación como en el panel de coordinación.
- **Estado Actual:** Implementado en `/buzos` y `/buzos/admin`. Persistencia en tabla `buzos_votos` (`camrevoc-pollos`).

### ADR-15: Soporte Transversal para Pagos en Efectivo en Pollos y Campamentos
- **Categoría:** Pagos / Transversal (Pollos y Campamentos).
- **Contexto:** Las operaciones contemplaban exclusivamente transferencias bancarias directas con comprobante bancario. En la práctica comunitaria, es habitual que familias o compradores abonen en efectivo en mano a coordinadores o animadores específicos.
- **Decisión:**
  1. Preservar intactos los flujos preexistentes (transferencia bancaria por defecto).
  2. Agregar la opción "¿Es pago en efectivo?" en los formularios de Pollos (`OrderForm`) y Campamentos (`FamiliaPagosForm`, `GestionPagosModal`).
  3. Exigir obligatoriamente el campo libre "¿Quién recibió el dinero?" (`recibido_por`) cuando se marca efectivo, sin relaciones rígidas a tablas de usuarios.
  4. Mantener la obligatoriedad estricta del comprobante: para efectivo se exige foto del recibo de papel o talón firmado.
  5. Los pagos en efectivo ingresan siempre en estado `PENDIENTE` y no impactan en saldos o vales hasta ser auditados por coordinación (sin auto-aprobación).
  6. Destacar visualmente los pagos en efectivo en los paneles de administración y permitir que coordinación edite el medio de pago o el cobrador antes de aprobar.
- **Estado Actual:** Resuelto / Implementado. Columnas `es_efectivo` (boolean, default false) y `recibido_por` (text, nullable) en tablas `pedidos` y `pagos`.

### ADR-16: Cierre Automático de Venta de Pollos por Stock Máximo (288 unidades)
- **Categoría:** Regla de Negocio / Pollos.
- **Contexto:** Se reabrió la preventa de la Gran Pollada sustituyendo la condición de fecha límite por un tope estricto de producción de 288 pollos (con 269 ya vendidos y 19 disponibles inicialmente).
- **Decisión:**
  1. Cierre automático por agotamiento de stock al alcanzar las **288 unidades** (`STOCK_MAXIMO_POLLOS` en `src/config/constants.ts`).
  2. El stock ocupado se calcula computando todos los pedidos con `estado_pago != 'Rechazado'` (`Aprobado` + `Pendiente`), liberando unidades si un pedido es rechazado.
  3. Doble validación y manejo de indisponibilidad: la página `/pollos` muestra las unidades restantes y limita la selección del formulario; la Server Action `createOrder` valida nuevamente el stock disponible antes de aceptar cualquier pedido. Si la consulta a la base de datos falla, se muestra un estado de indisponibilidad temporal con botón de reintento y se bloquean las compras (nunca se asume stock agotado ni se permite comprar a ciegas).
  4. Para evitar sobreventas por concurrencia simultánea a nivel de base de datos, se elaboró el script `docs/sql/2026-cierre-stock-pollos.sql` con un trigger en PostgreSQL serializado mediante `pg_advisory_xact_lock` (con `SECURITY INVOKER` y `search_path` defensivo).
  5. El panel administrativo (`/pollos/admin`) y el canje físico de vales por QR (`/pollos/vale/[codigo]`) continúan funcionando con normalidad.
- **Deuda Técnica Identificada:** En `createOrder`, la creación del pedido y sus vales opera mediante llamadas REST sucesivas en lugar de una transacción única en PostgreSQL. Se proyecta unificar en RPC `crear_pedido_con_vales_v1`.
- **Estado Actual:** Resuelto / Implementado en código local (script SQL de trigger pendiente de ejecución manual por el administrador).

### ADR-17: Convivencia Familiar 2026 como módulo independiente
- **Categoría:** Arquitectura / Producto / Seguridad.
- **Contexto:** Se necesitaba inscribir familias a la Convivencia del 17/10/2026 con integrantes múltiples, datos de salud y menores, sin pagos en la web.
- **Decisión:**
  1. Nuevo módulo `/convivencia` aislado de Pollos, Campamentos y Buzos, en el proyecto Supabase `camrevoc-pollos` con tablas propias `convivencia_inscripciones` / `convivencia_integrantes` (no se reutiliza ninguna tabla existente).
  2. Persistencia atómica e idempotente mediante la función SQL `convivencia_registrar_inscripcion` (clave `envio_id`); el éxito solo se informa si la base lo confirma.
  3. Cierre automático el 16/10/2026 23:59:59 ART, centralizado en `src/config/convivencia.ts` y validado con el reloj del servidor en la página y en la Server Action. La consulta administrativa no se restringe por fecha.
  4. Datos personales (DNI, salud, menores) protegidos: RLS sin políticas y sin permisos para `anon`/`authenticated`; acceso solo vía Service Role en servidor. Sin consultas públicas.
  5. Panel `/convivencia/admin` con contraseña propia (`CONVIVENCIA_ADMIN_PASSWORD`, o `ADMIN_PASSWORD` como fallback). La cookie `convivencia_admin_session` contiene un HMAC-SHA256 derivado de la contraseña (no un valor fijo), por lo que no puede falsificarse sin conocerla y cambiar la contraseña invalida las sesiones.
  6. No se gestionan pagos: solo se informa el costo, en efectivo el día del evento. Tarifa escalonada (1 integrante $5.000, 2 $10.000, 3 o más $15.000 total) calculada en el servidor con `calcularPrecioConvivencia()`; no se almacena ni se acepta desde el navegador.
  7. Celiaquía por integrante (`convivencia_integrantes.es_celiaco`, obligatoria en altas nuevas mediante `CHECK ... NOT VALID`). `convivencia_inscripciones.hay_celiaco` queda **obsoleta**: se hizo nullable y se conserva para no perder inscripciones previas (el panel las muestra como «dato familiar, sin indicar quién»). No se borró ni modificó ningún dato existente.
- **Limitaciones conocidas (sin roles nuevos):** contraseña compartida única (sin usuarios individuales ni auditoría por persona) y sin límite de intentos de login.
- **Pendiente (`REQUIERE DECISIÓN` / contenido externo):** documento de autorización firmada para menores sin adulto de su familia; al disponerse, completar `CONVIVENCIA_AUTORIZACION_MENORES` en `src/config/convivencia.ts`.
- **Estado Actual:** Implementado en código; **la migración `docs/convivencia/schema.sql` debe ejecutarse manualmente en `camrevoc-pollos`** para operar.

### ADR-18: Panel General de Consulta y Exportación de Campamentos 2027
- **Categoría:** Arquitectura / Campamentos / Seguridad.
- **Contexto:** Se requería una herramienta para que tesorería y coordinación general (2 o 3 personas autorizadas) pudieran auditar en tiempo real la recaudación y las inscripciones de los dos campamentos (Junín y Regina) y todas las etapas de forma consolidada, con búsqueda global, ficha individual y exportación a Excel.
- **Decisión:**
  1. Nueva ruta `/campamento/admin-general` y login en `/campamento/admin-general/login`, estrictamente de **solo lectura** (no muta inscripciones, no registra pagos ni aprueba/rechaza comprobantes).
  2. Autenticación independiente con contraseña específica `CAMPAMENTO_ADMIN_GENERAL_PASSWORD` sin fallback inseguro (si falta, deniega el acceso). Sesión mediante cookie HTTP-Only con token HMAC-SHA256 (`campa_admin_general_session`), verificada en tiempo constante con `timingSafeEqual`.
  3. Desacoplamiento total: las sesiones de coordinación por etapa (`campa_etapa_session`) no tienen acceso al panel general ni viceversa.
  4. Lógica de teléfonos: como `inscriptos` no posee teléfono propio, se toma el último teléfono registrado en `pagos.contacto_telefono` ordenado temporalmente, conservando en la ficha el historial completo sin sobreescribir con registros vacíos.
  5. Comprobantes compartidos: se indexan pagos que comparten la misma `comprobante_url`, señalando los inscriptos vinculados sin fusionar fichas ni duplicar totales contables.
  6. Exportación a Excel (`.xlsx`): reutiliza `xlsx` generando el archivo en el servidor con DNI formateado como texto (`t: 's'`, `z: '@'`) para preservar ceros iniciales, filtros cruzados por campamento/etapa y orden alfabético.
- **Estado Actual:** Resuelto / Implementado.

### ADR-20: Evaluación de Privacidad en Búsqueda Familiar por DNI y Contramedidas de Fase 2
- **Categoría:** Seguridad / Privacidad / Campamentos.
- **Contexto:** En `/campamento/pagos`, las familias buscan por DNI sin login previo. Aunque el DNI es un identificador administrativo de amplio conocimiento en el entorno escolar/pastoral y no constituye autenticación de identidad, se requería garantizar la privacidad de los menores sin interrumpir la autogestión de pagos de las familias.
- **Decisión:**
  1. **Preservación del flujo por DNI:** Se mantiene la búsqueda familiar mediante DNI sin imponer cuentas de usuario ni contraseñas obligatorias para las familias en la temporada 2027.
  2. **Allowlist estricta de campos públicos (DTO):** Se eliminó el `select("*")` en `buscarInscriptoPorDni`. Quedan estrictamente excluidos de la respuesta: régimen alimentario, detalles médicos/alergias (`detalle_alimentario`), vulnerabilidad económica (`dificultad_pago`), voluntad de donación (`quiere_aportar`, `contacto_donacion`), UUIDs internos (`id` de inscriptos y de pagos), `observaciones` de pagos y notas internas de coordinación en `motivo_rechazo`.
  3. **Campos expuestos por diseño (`InscriptoFamiliaPublicoDTO`):** `dni`, `nombre`, `apellido`, `etapa`, `destino`, `tarifa`, `totalAbonado`, `saldoPendiente`, `pagosPendientes` (`monto`, `created_at`), `montoPendienteTotal`, `pagoRechazado` (`motivo` financiero saneado, `fecha`) y `pagoToken`. Se asume el riesgo residual de que un tercero con el DNI del participante pueda deducir si asiste al campamento, a qué destino y su situación financiera.
  4. **Protección perimetral, privacidad de comprobantes e integridad:** Rate limiting dual independiente en PostgreSQL por IP confiable (con canonicalización RFC 5952 para IPv6 y modo degradado explícito auditado por DNI sin bucket global cuando no existe IP confiable) y por DNI (`campa_rate_limits`), capability token temporal firmado con HMAC-SHA256 (`pagoToken`, 30 min), bucket privado `comprobantes-campa` (`public = false`) con lectura autenticada exclusivamente mediante URLs firmadas temporales de 120 segundos emitidas desde el servidor previa verificación de sesión y etapa (`comprobantes-privados.ts`), subida directa de hasta 10 MB mediante URL firmada autorizada por servidor con verificación criptográfica post-subida de magic bytes y `SHA-256`, e idempotencia transaccional con reconciliación serializada en PostgreSQL (`campa_pago_idempotency` y `campa_reconciliar_pago_idempotency` verificando `claim_token`, `comprobante_url` y ausencia de referencias en `public.pagos`).
  5. **Alternativas de autenticación evaluadas para el futuro:** (a) PIN familiar alfanumérico generado al inscribirse, (b) Magic link o token temporal vía WhatsApp/Email al teléfono registrado, o (c) validación de segundo factor ciego (ej: fecha de nacimiento o últimos 4 dígitos del teléfono informado).
- **Estado Actual:** Implementado en producción (Fase 2). Scripts SQL (`docs/sql/2026-campamento-rate-limit.sql` y `docs/sql/2026-campamento-storage-hardening.sql`) aplicados y verificados en Supabase `camrevoc-campa`.

### ADR-21: Bajas Administrativas Lógicas y Devoluciones como Movimientos Independientes
- **Categoría:** Regla de Negocio / Contabilidad / Campamentos.
- **Contexto:** Se requiere dar de baja a participantes que no asistirán al campamento (con o sin pagos previos) sin perder trazabilidad histórica ni distorsionar los conteos operativos o la recaudación neta disponible.
- **Decisión:**
  1. Baja lógica en `inscriptos` (`estado_inscripcion = 'BAJA'`, `baja_at`, `baja_por`, `baja_motivo`), sin borrado físico de participantes, pagos ni comprobantes.
  2. La acción de baja y la confirmación de devolución residen **exclusivamente** en el panel de coordinación de etapa (`/campamento/etapa/[etapa]`); Admin General solo visualiza el resumen en modo de solo lectura.
  3. Las devoluciones se modelan como movimientos independientes en `public.devoluciones` (`PENDIENTE` → `REALIZADA`), creados atómicamente solo si existen pagos aprobados y confirmables una única vez mediante `campa_confirmar_devolucion` con bloqueo `FOR UPDATE`.
  4. Los conteos activos y exportaciones Excel activas excluyen participantes en estado `BAJA`; la contabilidad separa explícitamente cobrado histórico, devuelto, devoluciones pendientes y recaudación neta efectivamente retenida (`cobrado_historico - devuelto`).
- **Estado Actual:** Implementado en producción; migración [`docs/sql/2026-campamento-bajas-devoluciones.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-bajas-devoluciones.sql) aplicada y verificada en `camrevoc-campa`.

### ADR-22: Galerías Privadas de Comprobantes con Contraseña Independiente y Revocación Inmediata
- **Categoría:** Seguridad / Privacidad / Exportaciones / Campamentos.
- **Contexto:** La Casa necesita auditar comprobantes asociados a exportaciones Excel semanas o meses después, manteniendo privado el bucket `comprobantes-campa` y sin exponer datos personales en enlaces ni incluir contraseñas en los archivos Excel.
- **Decisión:**
  1. Desde Admin General se seleccionan participantes (individualmente o todos los filtrados) y se genera una galería independiente con `slug` aleatorio de 192 bits sin PII y contraseña aleatoria independiente almacenada únicamente como hash `scrypt` con salt aleatorio.
  2. Cada galería guarda la lista cerrada de participantes y comprobantes deduplicados por `storage_path` relativo validado (nunca URLs firmadas permanentes), soportando múltiples comprobantes por persona y participantes sin comprobantes.
  3. El acceso público en `/campamento/galeria/[slug]` aplica rate limiting en PostgreSQL (`galeria_auth_ip` y `galeria_auth_slug`), respuesta genérica uniforme en tiempo constante y cookie de sesión `HttpOnly` firmada con HMAC-SHA256 acotada a `/campamento/galeria/<slug>` y ligada a `session_version`.
  4. Los archivos se entregan a través de `/campamento/galeria/[slug]/archivo/[itemId]` verificando sesión, estado `ACTIVA`, `session_version` y pertenencia estricta de `itemId` a la galería. Revocar incrementa `session_version` e invalida de inmediato sesiones activas sin borrar comprobantes originales.
  5. La exportación Excel conserva sus 3 perfiles (`rendicion`, `administrativa`, `personalizada`) y permite agregar la columna `Comprobantes` con el enlace de la galería (jamás la contraseña).
- **Estado Actual:** Implementado en producción; migración [`docs/sql/2026-campamento-galerias-privadas.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-galerias-privadas.sql) aplicada y verificada en `camrevoc-campa`.

### ADR-23: Identidad Canónica (`personas`), Libro Mayor Inmutable de Saldos a Favor e Importador Idempotente de Ravioles
- **Categoría:** Arquitectura / Contabilidad / Seguridad / Transversal (`camrevoc-campa`).
- **Contexto:** CAMREVOC necesita gestionar saldos a favor individuales asociados a cada persona (empezando por las ganancias individuales de la venta de ravioles, y escalable a devoluciones, campamentos, buzos u otras actividades) sin acoplar la identidad económica a una inscripción puntual de Campamentos 2027 ni crear un tercer proyecto de Supabase.
- **Decisión:**
  1. **Ubicación e Identidad:** Se introduce la tabla canónica `public.personas` (clave única por DNI normalizado de 7 a 9 dígitos) en `camrevoc-campa` y una columna retrocompatible `inscriptos.persona_id` (`ON DELETE RESTRICT`). Así, cualquier persona puede tener saldo a favor aunque no tenga inscripción activa en Campamentos 2027. El backfill excluye DNIs ambiguos o malformados (los deja en `NULL` sin vincular arbitrariamente) y el trigger `trg_inscriptos_sync_persona` jamás sobrescribe datos personales existentes.
  2. **Libro Mayor Inmutable:** Se crea `public.saldos_movimientos` como registro append-only (`CREDITO` / `DEBITO` en pesos enteros `BIGINT > 0`). El saldo disponible nunca se almacena como campo mutable: se calcula siempre como `SUM(CREDITO) - SUM(DEBITO)`. Se bloquea físicamente `UPDATE` y `DELETE` mediante privilegios mínimos y trigger `trg_saldos_movimientos_immutable`.
  3. **Atomicidad, Concurrencia, Paginación e Idempotencia:** Todas las escrituras pasan por 3 RPCs `SECURITY DEFINER` (`search_path = pg_catalog`, `GRANT EXECUTE` solo a `service_role`) con bloqueo `FOR UPDATE` sobre `personas` para impedir saldos negativos bajo concurrencia, idempotencia por `idempotency_key` (generada de forma estable por operación en el cliente para cargas manuales y con validación de titularidad cross-persona reforzada en Migración 8) y reversiones exclusivamente compensatorias (únicas y auditables). Las lecturas de Admin General paginan completamente en bloques de 1.000 filas para evitar el truncamiento por defecto de PostgREST y clasifican explícitamente errores (`MIGRACION_PENDIENTE` solo para `42P01`/`PGRST205`, `PERMISOS`, `CONEXION`, `INESPERADO`) sin mostrar jamás saldos parciales.
  4. **Alta Manual de Persona, Importador y Limitación de Responsable:** Para personas sin inscripción activa en Campamentos existe un alta manual explícita en Admin General (`crearPersonaAdminGeneralAction`). Dado que Admin General usa contraseña compartida (`CAMPAMENTO_ADMIN_GENERAL_PASSWORD`), el campo `responsable` es autodeclarado por el operador y aporta trazabilidad administrativa, no identidad criptográfica individual. La importación histórica de Ravioles con alta transaccional de identidad canónica e idempotencia v2 evolucionó en **ADR-25** bajo `/ravioles/admin`; los archivos CSV con datos personales permanecen localmente en `private-data/` (excluido de Git) y su lectura local queda restringida a desarrollo (`NODE_ENV !== "production"`).
- **Estado Actual:** Migración [`docs/sql/2026-campamento-saldos-favor.sql`](sql/2026-campamento-saldos-favor.sql) **aplicada y verificada en `camrevoc-campa`** (RLS + FORCE RLS y 3 RPCs activas); contratos base (`src/types/campamento.ts`, `src/lib/campamento/saldos.ts`) y el panel de Saldos a favor en `/campamento/admin-general` ya fueron integrados en `main` y desplegados en producción (PR #12).

### ADR-24: Módulo Venta de Ravioles Integrado a `personas` y `saldos_movimientos` (`camrevoc-campa`)
- **Categoría:** Arquitectura / Finanzas / Seguridad / Producto (`camrevoc-campa`).
- **Contexto:** Se requiere reemplazar el Google Forms de venta de ravioles (*La Superiora*, \$7.000/caja, \$3.500 crédito/caja, cierre 14/12/2026, entrega 19/12/2026) por un flujo web integrado que acredite los créditos de forma atómica e idempotente en el libro mayor existente sin crear una segunda contabilidad paralela.
- **Decisión:**
  1. **Ubicación en `camrevoc-campa`:** Las tablas `ravioles_campanias`, `ravioles_pedidos` y `ravioles_pedidos_eventos` residen en `camrevoc-campa` para que `rav_aprobar_pedido` y `campa_registrar_movimiento_saldo` ejecuten en una sola transacción PostgreSQL con bloqueo `FOR UPDATE` sobre pedido y persona, garantizando idempotencia (`ravioles:pedido:<id>`) incluso bajo concurrencia real.
  2. **Precios exclusivos de servidor/DB y snapshots inmutables:** El navegador nunca puede establecer precios ni créditos (los payloads con campos monetarios inyectados son rechazados); `rav_registrar_pedido` no recibe parámetros de precio y toma los valores desde `ravioles_campanias`, guardándolos como snapshot histórico inmutable (protegido por trigger).
  3. **Identidad pública vs. verificación administrativa:** Confirmar el nombre del padrón en `/ravioles` evita errores de carga pero no constituye autenticación fuerte del titular del DNI (`COINCIDENCIA_DECLARADA`). Ante DNI inexistente (`NO_ENCONTRADA`), el pedido queda bloqueado hasta resolución administrativa: `rav_resolver_identidad` exige coincidencia exacta de DNI (vincular o dar de alta) y prohíbe reasignaciones silenciosas; los errores de tipeo de DNI se gestionan mediante una RPC separada (`rav_corregir_identidad_excepcion`) con motivo obligatorio (10–300 caracteres) y auditoría (`EXCEPCION_ADMIN`).
  4. **Autenticación, comprobantes privados y retiro:** Se reutiliza la sesión de Admin General (`CAMPAMENTO_ADMIN_GENERAL_PASSWORD`) protegida en `/ravioles/admin/login` mediante `loginAdminRaviolesAction` con rate limiting persistente (`ravioles_admin_login_ip`, `ravioles_admin_login_global`), el bucket privado `comprobantes-campa` bajo el prefijo aislado `ravioles/*` (URLs firmadas de subida `upsert: false` + verificación de tamaño/magic bytes/SHA-256 + URLs de lectura de 120 s + guard SQL contra políticas permisivas en `storage.objects`), y se amplía el rate limiting a 12 scopes preservando los 6 existentes (con IP confiable fail-closed en producción y bucket anti-enumeración en entornos no productivos). Cuando el DNI existe en `public.personas`, la etapa proviene exclusivamente de `etapa_referencia`. El retiro del 19/12 es un estado independiente (`estado_retiro`) habilitado exclusivamente con pago `APROBADO`, bloqueándose la reversión directa mientras figure `RETIRADO` (`RETIRO_YA_REGISTRADO`).
- **Estado Actual:** Implementado y validado (unitarias + PostgreSQL 17.6 real local); migración [`docs/sql/2026-ravioles-pedidos.sql`](sql/2026-ravioles-pedidos.sql) **aplicada y verificada en `camrevoc-campa`** (12 scopes, campaña `2026-12`, RLS + FORCE RLS y 7 RPCs activas); enlace público en `/` aún no habilitado hasta autorización de publicación.

### ADR-25: Importación Histórica de Ravioles con Alta Transaccional de Identidad Canónica e Idempotencia v2
- **Categoría:** Arquitectura / Identidad / Finanzas (`camrevoc-campa` / Módulo Ravioles).
- **Contexto:** La planilla histórica conciliada de ganancias de Ravioles constituye la fuente de verdad para los vendedores, muchos de los cuales aún no están inscriptos al campamento (`public.inscriptos`) ni existen todavía en `public.personas`. Se requiere acreditar esas ganancias en `public.saldos_movimientos` creando sus identidades canónicas sin generar inscripciones ficticias, asegurando que una inscripción posterior reutilice el mismo `persona_id` UUID y todo el historial económico.
- **Decisión:**
  1. **Alcance aislado en `/ravioles/admin`:** El importador histórico se integra directamente en la pestaña *Historial de Saldos* de `/ravioles/admin` (`ImportadorHistoricoModal` + `importador-historico-actions.ts`), manteniendo Ravioles aislado sin arrastrar el panel completo de Saldos de `/campamento/admin-general`.
  2. **Migración 8 forward (sin alterar Migraciones 1–7):** [`docs/sql/2026-campamento-identidad-importador.sql`](sql/2026-campamento-identidad-importador.sql) (SHA-256 `8A28B614D8664C3DADAD79D82A066314D180D3DB865A54B179B4DB58AE8F69D8`) endurece `campa_sync_inscripto_persona()` (impidiendo duplicados o reasignaciones silenciosas ante `UPDATE` de `inscriptos.dni`/`persona_id` y reutilizando `persona_id` cuando una persona creada por Ravioles se inscribe luego al campamento), implementa los endurecimientos **`H-M8-02`** (`ON CONFLICT (idempotency_key) DO NOTHING` + validación de titularidad en `campa_registrar_movimiento_saldo` para devolver `IDEMPOTENCY_KEY_PERSONA_MISMATCH` en carreras TOCTOU sin `23505`) y **`H-M8-01`** (validación de titularidad post-`ON CONFLICT` en `campa_importar_lote_saldos` con rollback total ante colisión cross-DNI previa, intra-lote o concurrente), y provee la RPC `campa_importar_ravioles_historico_atomico` que crea identidades nuevas en `public.personas` (jamás en `inscriptos`) y delega la acreditación en `campa_importar_lote_saldos` dentro de una única transacción con orden de bloqueo determinista por `dni`.
  3. **Idempotencia estable v2 y trazabilidad individual:** Las claves (`ravioles-hist:<periodo>:<hash40>`) y `referencia_origen` (`ravioles-hist:<periodo>:dni:<dni>:<hash8>`) son 100% independientes del número y orden físico de filas del CSV (incluso ante registros byte-a-byte idénticos), preservando trazabilidad independiente para cada operación legítima aunque varias filas compartan DNI.
  4. **Decisiones reproducibles sin PII en el repositorio:** Las conciliaciones y exclusiones se expresan en la planilla conciliada (columnas opcionales de estado/motivo y apellido/nombre) y mediante manifiestos JSON exportables/importables localmente por `registroId`, manteniendo cero PII en Git.
- **Estado Actual:** Migración 8 (`docs/sql/2026-campamento-identidad-importador.sql`, SHA-256 `8A28B614D8664C3DADAD79D82A066314D180D3DB865A54B179B4DB58AE8F69D8`) **aplicada y verificada en Supabase Production (`camrevoc-campa`)** e importación histórica de mayo 2026 ejecutada y auditada (`33` movimientos, `\$1.448.750` acreditados, `30` personas existentes + `3` nuevas, `0` inscripciones ficticias).

### ADR-26: Solicitudes y Aplicación Atómica de Saldos a Favor a Pagos de Campamentos (Migración 9 + 9b)
- **Categoría:** Arquitectura / Finanzas / Seguridad / Producto (`camrevoc-campa`).
- **Contexto:** Una vez acreditados los saldos a favor en `public.saldos_movimientos` (Ravioles, devoluciones y otros créditos), las familias necesitan poder aplicar total o parcialmente su saldo al pago de Campamentos 2027 desde `/campamento/pagos`, manteniendo el principio de que el DNI no autentica al titular y garantizando atomicidad, invariantes contables en PostgreSQL (no solo en Server Actions), ausencia de deadlocks y aislamiento de comprobantes ante fallas de red.
- **Decisión:**
  1. **Retiro del importador CSV v1 de Admin General:** Se retira `ImportadorRaviolesModal.tsx` y sus acciones v1 obsoletas de `/campamento/admin-general` para eliminar duplicidad contradictoria con el importador histórico v2 oficial en `/ravioles/admin` (ADR-25), preservando en Admin General la gestión de saldos a favor (`SaldosFavorSection`, `SaldoPersonaPanel`, alta manual de personas) con enlace directo a `/ravioles/admin`.
  2. **Privacidad y rate limiting en `/campamento/pagos`:** `buscarInscriptoPorDni` mantiene intacto su DTO público allowlist de 12 claves (cero exposición de saldos ante consulta simple por DNI). `consultarDisponibilidadSaldoCampamento` exige `pagoToken` HMAC, aplica rate limiting persistente (`familia_consultar_saldo_ip` y `familia_consultar_saldo_dni`, ampliando `campa_rate_limits` a 14 scopes con degradación segura pre-M9) y devuelve exclusivamente `saldoAplicableMaximo = min(saldoDisponibleNetoDePendientes, deudaActualCampamento)`.
  3. **Idempotencia por titular y reconciliación conservadora de comprobantes:** La clave de idempotencia en servidor se deriva mediante HMAC-SHA256 ligado a `dni` y modalidad (`derivarIdempotencyKeySolicitudSaldoServidor`), impidiendo colisiones cross-participante; la confirmación de comprobante reconcilia errores de transporte post-`COMMIT` y reintentos con el mismo `uploadAuthToken` sin borrar jamás un archivo referenciado o en estado ambiguo.
  4. **Invariantes contables enforced en PostgreSQL (`campa_internal.tx_capabilities` + centralización de `public.pagos` + despliegue M9 → M9b):**
     - [`docs/sql/2026-campamento-pagos-con-saldo.sql`](sql/2026-campamento-pagos-con-saldo.sql) (Migración 9, SHA-256 `d2543829e7f9fb856877f721147c0c01c138f915e4884a6dd3f5f9d557e6ec6e`) crea el esquema privado `campa_internal` (inaccesible para `service_role`) con capacidades transaccionales de un solo uso (`tx_capabilities`), centraliza todas las escrituras de `public.pagos` (`campa_aprobar_pago_campamento`, `campa_registrar_pago_coordinador`, `campa_actualizar_pago_campamento`, `campa_observar_pago_campamento`), aplica el tope de tarifa en todos los caminos (incluyendo `INSERT` directo durante la ventana de despliegue vía `guard_pagos_insert`), bloquea reversiones post-`BAJA` o con devolución existente, cancela automáticamente solicitudes `PENDIENTE` al dar de baja un inscripto y garantiza un orden global monótono de locks (`R0 → R1 → R2 → R3 → R4 → R5`) libre de deadlocks.
     - [`docs/sql/2026-campamento-pagos-revoke-direct-writes.sql`](sql/2026-campamento-pagos-revoke-direct-writes.sql) (Migración 9b, SHA-256 `c947832ea2c7a38c4f1e7833de2bda44bcfceca3bcf659b96e57c370b646290e`) revoca definitivamente `INSERT`/`UPDATE`/`DELETE` directos de `service_role` sobre `public.pagos` una vez desplegado el código nuevo.
- **Estado Actual:** Implementado y validado localmente (`10/10` suites Node.js, `6/6` suites PostgreSQL 17.6 real incluyendo `25/25` casos de Migración 9 + 9b con concurrencia real y `0` deadlocks, dry-run 2x idempotente sobre snapshot de esquema productivo sin PII, `tsc`, ESLint y `next build`); **Migración 9 (`POSTCHECK_OK`) y Migración 9b (`POSTCHECK_M9B_OK`) aplicadas y validadas en producción en `camrevoc-campa` el 10/12/2026** (PR #12 integrado en `main`).

### ADR-27: Fondo Colectivo de Donaciones y Becas por Etapa Separado de Saldos Individuales (Migración 10)
- **Categoría:** Arquitectura / Contabilidad / Seguridad / Campamentos (`camrevoc-campa`).
- **Contexto:** Las etapas reciben donaciones solidarias (tanto directas en Tesorería como excedentes de pagos familiares que superan la tarifa del campamento) destinadas a becar crvquistas con dificultad económica. Es imprescindible mantener estrictamente separados estos fondos colectivos de los saldos individuales (`public.saldos_movimientos`, p. ej. ganancias de Ravioles de animadores), preservar el modelo de capacidades transaccionales de M9/M9b, ocultar datos del donante a familias y coordinación, e impedir que una baja administrativa convierta una beca en devolución en efectivo.
- **Decisión:**
  1. **Separación contable estricta:** Se crea el libro mayor colectivo inmutable `public.fondos_etapa` + `public.fondos_etapa_movimientos` (`INGRESO` / `EGRESO`, trigger anti-`UPDATE`/`DELETE`, `RLS + FORCE RLS`, `service_role` solo `SELECT`), físicamente disjunto de `public.saldos_movimientos`.
  2. **Integración con `public.pagos` (Opción A):** Cada beca asignada inserta atómicamente un `EGRESO / ASIGNACION_BECA` y una fila `APROBADO` en `public.pagos` con `origen_tipo = 'BECA_FONDO_ETAPA'`, `fondo_beca_movimiento_id`, `comprobante_url = NULL` y `es_efectivo = FALSE` (autorizado por capacidad `'INSERT_BECA_PAGO'`). Esto garantiza fuente única de verdad para deuda y tope `M-03`, evita fugas a galerías privadas y mantiene invariante la caja total (`totalRecaudadoNeto + saldoDisponibleFondosEtapa`).
  3. **Doble vía de ingreso y desglose atómico de excedentes:** Tesorería puede cargar donaciones manuales (con comprobante privado opcional en el prefijo aislado `fondos-etapa/` del bucket `comprobantes-campa`) o aprobar pagos tradicionales con excedente (`campa_aprobar_pago_con_excedente_fondo`), aplicando hasta `deuda_actual` con texto neutro en `pagos.observaciones` y acreditando el excedente al fondo de etapa (`EXCEDENTE_PAGO`, con `comprobante_url = NULL` resuelto vía `pago_origen_id`; si `deuda_actual = 0`, el pago se marca `REVERTIDO` y el 100% entra al fondo).
  4. **Permisos y privacidad:** Admin General / Tesorería opera el fondo (donaciones, desgloses, asignaciones múltiples a `CRVQUISTA` activos de la etapa, reversiones y transferencias entre etapas). Coordinación visualiza únicamente el saldo disponible numérico de su etapa en `EtapaDashboard` (solo lectura). Las familias conservan la allowlist de 12 claves de `buscarInscriptoPorDni` (ADR-20) y ven únicamente **`Beca / Fondo de etapa`** tras confirmar con `pagoToken` (`consultarResumenBecaCampamento`), sin donante ni notas.
  5. **Bajas sin devolución en efectivo de becas:** `campa_dar_de_baja_inscripto` (orden estricto `R1 → R2 → R3b → R4 → R5`) revierte automáticamente las becas activas del inscripto devolviéndolas a su etapa de origen (`REINTEGRO_BAJA`) y genera `public.devoluciones` exclusivamente por el dinero propio (`origen_tipo <> 'BECA_FONDO_ETAPA'`).
- **Estado Actual:** Implementado en código y SQL (`docs/sql/2026-campamento-fondos-becas-etapa.sql`), validado en PostgreSQL 17.6 local (`test/postgres-integration-fondos-becas.mjs`) y **Migración 10 aplicada y verificada en Supabase Production (`camrevoc-campa`) el `2026-12-17`**.

---

## 4. Matriz de Estado de Decisiones

| Código | Asunto | Módulo | Estado |
|---|---|---|---|
| ADR-01 | Supabase desacoplado en dos proyectos | General | Resuelto / Implementado |
| ADR-02 | Eliminación de basePath global | General | Resuelto / Implementado |
| ADR-03 | Estrategia de subida de Storage asimétrica | General | Resuelto / Operativo |
| ADR-04 | Carga de ventas por animador/crvquista | Pollos | Decisión definitiva / Implementado |
| ADR-05 | Canje por QR sin login (autorización práctica) | Pollos | Decisión definitiva / Implementado |
| ADR-06 | Fecha oficial de retiro: 31 de octubre | Pollos | Decisión definitiva (pendiente update email) |
| ADR-07 | Comprobante 100% obligatorio | Pollos / Campa | Resuelto / Implementado |
| ADR-08 | Normalización algorítmica de ranking | Pollos | Resuelto / Implementado |
| ADR-09 | Generación inmediata de vales en Pendiente | Pollos | Resuelto / Implementado |
| ADR-10 | Autogestión familiar por DNI | Campamentos | Resuelto / Implementado |
| ADR-11 | PIN dinámico y auto-registro de coordinadores | Campamentos | Resuelto / Implementado |
| ADR-12 | PINs en texto plano | Campamentos | **Deuda técnica aceptada** |
| ADR-13 | Soporte para 3 o más hermanos | Campamentos | Resuelto / Implementado |
| ADR-14 | Votación unificada de diseño sin padrón para Buzos 2027 | Buzos | Resuelto / Implementado |
| ADR-15 | Soporte transversal para pagos en efectivo | Transversal | Resuelto / Implementado |
| ADR-16 | Cierre automático de venta de pollos por stock máximo (288 unidades) | Pollos | Resuelto / Implementado (script SQL pendiente de ejecución) |
| ADR-17 | Convivencia Familiar 2026 como módulo independiente | Convivencia | Implementado (migración SQL pendiente de ejecución manual) |
| ADR-18 | Panel General de Consulta y Exportación de Campamentos 2027 | Campamentos | Resuelto / Implementado |
| ADR-20 | Evaluación de privacidad por DNI y contramedidas Fase 2 | Campamentos | Implementado y aplicado en `camrevoc-campa` |
| ADR-21 | Bajas administrativas lógicas y devoluciones independientes | Campamentos | Implementado y aplicado en `camrevoc-campa` |
| ADR-22 | Galerías privadas de comprobantes con contraseña independiente y revocación | Campamentos | Implementado y aplicado en `camrevoc-campa` |
| ADR-23 | Identidad canónica (`personas`), libro mayor inmutable de saldos a favor e importador de ravioles | Transversal / Campamentos | Migración SQL aplicada en `camrevoc-campa` e integrada en `main` (PR #12) |
| ADR-24 | Módulo Venta de Ravioles integrado a `personas` y `saldos_movimientos` | Ravioles / Transversal | Implementado, migración SQL aplicada en `camrevoc-campa` y validado (enlace público en `/` pendiente) |
| ADR-25 | Importación histórica de Ravioles con identidad canónica, trigger endurecido e idempotencia v2 | Ravioles / Identidad | Migración 8 aplicada y verificada en `camrevoc-campa`; importación histórica mayo 2026 ejecutada y auditada |
| ADR-26 | Solicitudes y aplicación atómica de saldos a favor a pagos de Campamentos (Migración 9 + 9b) | Campamentos / Finanzas | Implementado, aplicado y validado en producción en `camrevoc-campa` (`POSTCHECK_OK` / `POSTCHECK_M9B_OK`) |
| ADR-27 | Fondo colectivo de donaciones y becas por etapa separado de saldos individuales (Migración 10) | Campamentos / Finanzas | Implementado y Migración 10 aplicada y verificada en `camrevoc-campa` (`2026-12-17`) |
