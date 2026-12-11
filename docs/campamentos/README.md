# Módulo Campamentos — Temporada de Verano 2027

El módulo **Campamentos** centraliza la inscripción institucional, el reporte de transferencias bancarias de las familias y la auditoría operativa y financiera para la temporada de **Campamentos de Verano 2027** de CamReVoc (destinos Junín de los Andes y Villa Regina).

---

## 1. Propósito y Problemática Resuelta

- **Padrón Único y Validación de DNI:** Reemplaza los formularios dispersos (Google Forms) por un registro unificado en base de datos que previene inscripciones duplicadas mediante validación de DNI en tiempo real.
- **Autogestión Financiera para Familias:** Permite a los responsables consultar en cualquier momento su saldo restante ingresando únicamente el DNI, sin necesidad de consultar manualmente a los coordinadores.
- **Auditoría Descentralizada por Etapa:** Otorga a cada equipo de coordinación un panel protegido por PIN para auditar transferencias, aprobar o rechazar comprobantes con motivos explícitos y contactar a las familias con un clic por WhatsApp.
- **Gestión de Hermanos:** Permite imputar una única transferencia bancaria o pago en efectivo hasta a 6 participantes (el titular más hasta 5 hermanos/as) en una misma operación.

---

## 2. Rutas del Módulo

| Ruta | Acceso | Propósito | Componente Clave |
|---|---|---|---|
| `/campamento/inscripcion` | Público | Ficha de confirmación de asistencia, rol, datos médicos básicos y donaciones. | [InscripcionForm.tsx](file:///mnt/HDD/proyectos/camrevoc-pollos/src/components/campamento/InscripcionForm.tsx) |
| `/campamento/pagos` | Público | Consulta de saldo por DNI, desglose de hermanos y subida de comprobantes. | [FamiliaPagosForm.tsx](file:///mnt/HDD/proyectos/camrevoc-pollos/src/components/campamento/pagos/FamiliaPagosForm.tsx) |
| `/campamento/coordinacion` | Público / Login | Acceso por etapa mediante selección de nombre y PIN de seguridad. | [CoordinacionLoginForm.tsx](file:///mnt/HDD/proyectos/camrevoc-pollos/src/components/campamento/coordinacion/CoordinacionLoginForm.tsx) |
| `/campamento/etapa/[etapa]` | Protegido (Cookie de etapa) | Dashboard de etapa: padrón, auditoría de pagos pendientes, rechazados y cambio de PIN. | [EtapaDashboard.tsx](file:///mnt/HDD/proyectos/camrevoc-pollos/src/components/campamento/coordinacion/EtapaDashboard.tsx) |
| `/campamento/admin-general/login` | Público | Acceso administrativo con contraseña general para tesorería/coordinación general. | [AdminGeneralLoginForm.tsx](file:///mnt/HDD/proyectos/camrevoc-pollos/src/components/campamento/admin-general/AdminGeneralLoginForm.tsx) |
| `/campamento/admin-general` | Protegido (Cookie HMAC) | Panel general consolidado de solo lectura: métricas globales, Junín y Regina, todas las etapas, fichas individuales, selección múltiple, galerías privadas y exportación a Excel. | [AdminGeneralDashboard.tsx](file:///mnt/HDD/proyectos/camrevoc-pollos/src/components/campamento/admin-general/AdminGeneralDashboard.tsx) |
| `/campamento/galeria/[slug]` | Protegido (Contraseña independiente + Cookie `HttpOnly`) | Galería privada de solo lectura con los comprobantes agrupados por participante para auditoría de la Casa. | [GaleriaViewer.tsx](file:///mnt/HDD/proyectos/camrevoc-pollos/src/components/campamento/galeria/GaleriaViewer.tsx) |

---

## 3. Actores del Módulo

1. **Familias / Participantes:**
   - Inscriben a los participantes (crvquistas, animadores o coordinadores).
   - Consultan su estado de cuenta ingresando el DNI en `/campamento/pagos`.
   - Informan comprobantes bancarios y distribuyen el monto entre hermanos.
2. **Coordinadores de Etapa:**
   - Ingresan a su etapa correspondiente con el PIN de etapa.
   - Auditan los comprobantes subidos por las familias (aprueban o rechazan con motivo).
   - Cargan manualmente pagos recibidos fuera del circuito web.
   - Monitorean alertas de dificultades económicas informadas y requerimientos nutricionales especiales.
3. **Tesorería / Coordinación General (Implementado):**
   - Panel de consulta unificada y exportación contable (`/campamento/admin-general`), consolidando la recaudación de ambos campamentos (Junín y Regina) y las 7 etapas. Acceso de solo lectura protegido por contraseña general (`CAMPAMENTO_ADMIN_GENERAL_PASSWORD`) mediante sesión con HMAC-SHA256.

---

## 4. Server Actions

Ubicadas en [src/app/campamento/actions/](file:///mnt/HDD/proyectos/camrevoc-pollos/src/app/campamento/actions/):

- **`inscripcion.ts` (`inscribirParticipante`):** Valida formato de DNI, previene duplicados en la tabla `inscriptos`, asigna automáticamente destino y tarifa según la etapa, y persiste el registro.
- **`familia-pagos.ts`:**
  - `buscarInscriptoPorDni(dni)`: Resuelve la IP confiable de Vercel con canonicalización IPv6 (RFC 5952) y, si no existe IP confiable, registra un evento estructurado sin PII y aplica un umbral degradado más estricto por DNI (`3 / 10 min`, bloqueo `30 min`) sin crear un bucket global compartido. En contexto normal verifica dos contadores independientes en PostgreSQL (`campa_check_and_increment_rate_limit`: `familia_buscar_dni_ip` máx. `10 / 10 min` y `familia_buscar_dni_dni` máx. `6 / 10 min`, bloqueo `15 min`), consulta únicamente las columnas necesarias (`id, dni, nombre, apellido, etapa, destino, tarifa`) y construye por allowlist explícita `InscriptoFamiliaPublicoDTO` (excluyendo UUIDs internos `id`, `observaciones`, datos alimentarios/médicos, vulnerabilidad económica, datos de donación y notas internas en `motivo_rechazo`), emitiendo `pagoToken` firmado con HMAC-SHA256 (`CAMPAMENTO_SESSION_SECRET`, vigencia máx. `30 min`).
  - `prepararSubidaPagoFamilia(input)` + `confirmarSubidaPagoFamilia(uploadAuthToken)` (+ `renovarSubidaPagoFamilia` y `cancelarSubidaPagoFamilia`): Arquitectura de subida directa autorizada para comprobantes de hasta **10 MB** sin atravesar el límite de payload de Server Actions en Vercel. Primero valida en memoria estructura, participantes (`1..6`), ausencia de UUIDs crudos, montos enteros positivos, modalidad efectivo, extensión (`.jpg`, `.jpeg`, `.png`, `.webp`, `.pdf`), magic bytes iniciales, `SHA-256` y `pagoToken` en tiempo constante (sin consumir cupos de rate limit ante errores obvios). Luego comprueba duplicados idempotentes activos antes de descontar rate limit, evalúa los límites por IP (`familia_subir_pago_ip`: `5 / 15 min`) y por cada DNI (`familia_subir_pago_dni`: `4 / 15 min`, o `2 / 15 min` sin IP confiable), verifica los DNIs en `inscriptos`, reclama idempotencia atómica con lease (`campa_claim_pago_idempotency`) y emite con `service_role` una URL firmada efímera de un solo uso (`createSignedUploadUrl` con `upsert: false`) hacia un path controlado por el servidor (`familias/{timestamp}-{hmac24}.{ext}`) junto a un `uploadAuthToken` HMAC-SHA256. Tras el `PUT` directo desde el navegador, `confirmarSubidaPagoFamilia` descarga y valida en el servidor tamaño real (`<= 10 MB`), magic bytes y `SHA-256` idéntico antes de ejecutar `campa_registrar_pagos_familia_atomico`, reconciliando serializadamente con `campa_reconciliar_pago_idempotency` ante cualquier fallo o pérdida de lease.
  - `subirPagoFamilia(formData)`: Mantiene las mismas validaciones en memoria previas al rate limit, verificación de magic bytes, idempotencia atómica, renovación periódica de lease y reconciliación serializada para envíos directos por `FormData`.
  - `consultarDisponibilidadSaldoCampamento({ dni, pagoToken })`, `solicitarPagoSoloSaldoFamilia(input)`, `prepararSolicitudPagoSaldoConComplemento(input)` y `confirmarSolicitudPagoSaldoConComplemento(uploadAuthToken)`: Flujo completo para que las familias consulten (solo tras confirmar el participante con `pagoToken` HMAC y topeado a la deuda del campamento) y soliciten aplicar todo o parte de su saldo a favor (100% sin comprobante, o combinado con transferencia/efectivo complementaria con subida directa verificada) en estado `PENDIENTE`.
- **`coordinacion-auth.ts`:**
  - `loginCoordinador(etapa, coordinador, pin)`: Valida el PIN contra `etapas_pines` en tiempo constante, auto-registra al coordinador en `coordinadores_etapa` y genera la cookie HTTP-Only `campa_etapa_session` firmada con HMAC-SHA256 usando exclusivamente `CAMPAMENTO_SESSION_SECRET` (mínimo 32 caracteres, requerido en el entorno de servidor de Vercel) e información de vigencia (`iat`, `exp`, máx. 12 horas).
  - `getCampaSession()`: Verifica la firma HMAC-SHA256 en tiempo constante (`timingSafeEqual`), la vigencia máxima (`exp - iat <= 12h`), la expiración y la estructura de la sesión del coordinador.
  - `logoutCoordinador()`: Destruye la cookie de sesión.
  - `actualizarPinEtapa(actual, nuevo, confirmacion)`: Permite cambiar el PIN de la etapa en `etapas_pines` (mínimo 6 caracteres) y renueva la cookie firmada.
- **`coordinacion-pagos.ts`:**
  - `getInscriptosEtapa(etapaParam)`: Verifica la sesión activa con `getCampaSession()`, comprueba que `session.etapaNum === etapaNum` y consulta inscriptos y pagos de la etapa autorizada, computando métricas de recaudación en tiempo real.
  - `aprobarPagoCampamento(pagoId, etapaNum)`: Verifica sesión y pertenencia del pago e inscripto a la etapa autorizada (anti-IDOR), y pasa el pago a `'APROBADO'`, guardando auditor y timestamp.
  - `observarPagoCampamento(pagoId, motivo, etapaNum)`: Verifica sesión y pertenencia del pago e inscripto a la etapa autorizada (anti-IDOR), y pasa el pago a `'RECHAZADO'` registrando el motivo explicativo obligatorio.
  - `actualizarPagoCampamento(pagoId, data, etapaNum)`: Verifica sesión y pertenencia del pago e inscripto a la etapa autorizada (anti-IDOR), y actualiza modalidad de pago/observaciones.
  - `registrarPagoCampamento(formData)`: Verifica sesión y pertenencia del inscripto a la etapa autorizada (anti-IDOR), y registra un pago manual directo ingresado por el coordinador (`estado = 'APROBADO'`, `subido_por = 'COORDINADOR'`).
- **`comprobantes-privados.ts`:**
  - `obtenerUrlFirmadaComprobanteCoordinador(pagoId)`: Verifica `getCampaSession()`, comprueba en servidor que el pago y su inscripto pertenezcan a `session.etapaNum` (anti-IDOR), extrae/valida el path interno desde `pagos.comprobante_url` (compatible con URLs públicas históricas y paths relativos) y emite una URL firmada temporal (`createSignedUrl(path, 120)`).
  - `obtenerUrlFirmadaComprobanteAdminGeneral(pagoId)`: Verifica `verificarAdminGeneralSession()`, resuelve `pagos.comprobante_url` por `pagoId` sin aceptar paths arbitrarios del cliente y emite una URL firmada temporal de 120 segundos.
  - `obtenerUrlFirmadaComprobanteSolicitudSaldo(solicitudId)`: Verifica `verificarAdminGeneralSession()`, resuelve `solicitudes_pago_saldo.comprobante_url` por `solicitudId` y emite una URL firmada temporal de 120 segundos para el comprobante complementario.
- **`admin-general-auth.ts`:**
  - `loginAdminGeneral(password)`: Valida la contraseña contra `CAMPAMENTO_ADMIN_GENERAL_PASSWORD` y setea la cookie criptográfica `campa_admin_general_session`.
  - `logoutAdminGeneral()`: Destruye la cookie de sesión general.
  - `verificarAdminGeneralSession()`: Verifica la cookie con `timingSafeEqual`.
- **`admin-general-actions.ts`:**
  - `obtenerDatosAdminGeneral()`: Consulta inscriptos activos y dados de baja, pagos y devoluciones de `camrevoc-campa`, calcula saldos, identifica el último teléfono informado, detecta comprobantes compartidos y computa métricas contables separadas (activos, bajas, cobrado histórico, devuelto y neto retenido).
  - `exportarCampamentoExcelAction(filtros)`: Genera y descarga el archivo `.xlsx` estructurado por participante activo (excluyendo bajas), con perfiles configurables (`rendicion`, `administrativa`, `personalizada`), soporte de selección explícita (`inscriptoIds`) y columna opcional `Comprobantes` con enlace a galería privada (nunca contraseña).
- **`galerias-privadas.ts`:**
  - `crearGaleriaComprobantesAction`, `listarGaleriasComprobantesAction`, `revocarGaleriaComprobantesAction`: Gestión administrativa desde Admin General para generar galerías privadas independientes (slug sin PII + contraseña hasheada con `scrypt`), listar estado/participantes y revocar acceso inmediatamente.
  - `autenticarGaleriaPrivadaAction`, `cerrarSesionGaleriaPrivadaAction`, `obtenerGaleriaPrivadaAutorizada`: Autenticación con rate limiting en PostgreSQL, sesión persistente `HttpOnly` vinculada a `slug` y `session_version`, y lectura de comprobantes agrupados por participante.
- **`saldos-actions.ts`:**
  - `obtenerSaldosAdminGeneralAction`: Consulta consolidada con paginación completa (>1.000 filas) de todas las `personas` (con o sin inscripción activa), saldo calculado (`SUM(CREDITO) - SUM(DEBITO)`), historial cronológico y clasificación explícita de errores (`MIGRACION_PENDIENTE`, `PERMISOS`, `CONEXION`, `INESPERADO`).
  - `crearPersonaAdminGeneralAction`: Alta manual controlada en `public.personas` para gestionar saldos de personas sin inscripción activa en Campamentos 2027.
  - `registrarMovimientoSaldoAction` y `revertirMovimientoSaldoAction`: Registro atómico de créditos/débitos con `idempotencyKey` estable por operación del cliente, detección de `IDEMPOTENCY_KEY_CONFLICT` / `IDEMPOTENCY_KEY_PERSONA_MISMATCH` entre personas, bloqueo de saldos negativos y reversiones compensatorias auditables (bloqueando la reversión aislada de débitos generados por solicitudes de campamento aprobadas), protegidos por `verificarAdminGeneralSession()`.
  - `obtenerSolicitudesPagoSaldoAdminGeneralAction`, `aprobarSolicitudPagoSaldoAction`, `rechazarSolicitudPagoSaldoAction` y `revertirSolicitudPagoSaldoAction`: Gestión administrativa completa en la pestaña *Solicitudes Saldo* de `/campamento/admin-general` para listar solicitudes con saldo disponible y deuda en vivo, aprobar atómicamente (débito + pago `APROBADO` en una única transacción PostgreSQL), rechazar con motivo obligatorio o revertir mediante movimiento compensatorio (`pagos.estado = 'REVERTIDO'`).
  - *Nota:* El antiguo importador CSV v1 de Ravioles fue retirado de Admin General; el importador histórico vigente v2 opera de forma centralizada en `/ravioles/admin` (ADR-25).

---

## 5. Integración con Supabase y Seguridad Operativa

- **Proyecto:** `camrevoc-campa`.
- **Tablas:** `inscriptos`, `pagos`, `etapas_pines`, `coordinadores_etapa`, `campa_rate_limits`, `campa_pago_idempotency` (migración aplicada y verificada en `camrevoc-campa`: [`docs/sql/2026-campamento-rate-limit.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-rate-limit.sql)).
- **Funciones RPC (8):** `public.campa_check_and_increment_rate_limit`, `public.campa_claim_pago_idempotency`, `public.campa_renew_pago_idempotency_lease`, `public.campa_registrar_pagos_familia_atomico`, `public.campa_reconciliar_pago_idempotency`, `public.campa_complete_pago_idempotency`, `public.campa_cleanup_expired_idempotency` y `public.campa_cleanup_expired_rate_limits` (migración aplicada y verificada en `camrevoc-campa`: [`docs/sql/2026-campamento-rate-limit.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-rate-limit.sql); las 2 funciones `campa_cleanup_*` requieren programación periódica p. ej. con `pg_cron` o ejecución administrativa).
- **Storage:** Bucket `comprobantes-campa` configurado como **privado (`public = false`)** sin políticas de lectura/escritura para `anon` ni `authenticated`; lectura autenticada por Coordinación y Tesorería exclusivamente mediante URLs firmadas efímeras (`createSignedUrl(path, 120)`); subida familiar mediante URL firmada de un solo uso autorizada en servidor con `upsert: false`; endurecimiento de privacidad, límite de `10 MB` y MIME permitido en [`docs/sql/2026-campamento-storage-hardening.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-storage-hardening.sql).
- **Variables de Entorno Requeridas (Servidor):**
  - `NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL`
  - `CAMPAMENTO_SUPABASE_SERVICE_ROLE_KEY`
  - `CAMPAMENTO_SESSION_SECRET` (mínimo 32 caracteres de alta entropía; obligatoria para sesiones de coordinación `campa_etapa_session`, capability tokens `pagoToken`, tokens de subida `uploadAuthToken`, hashes HMAC-SHA256 de rate limiting y claves de idempotencia de pagos).
  - `CAMPAMENTO_ADMIN_GENERAL_PASSWORD` (para el panel `/campamento/admin-general`).
  - `CAMPAMENTO_REQUIRE_TRUSTED_IP` (opcional; si es `"true"`, rechaza en modo fail-closed cualquier solicitud donde no pueda determinarse una IP confiable).
- **Seguridad y Migración SQL (Fase 2 — Aplicada en `camrevoc-campa`):**
  1. Todas las consultas de base de datos, validaciones criptográficas y emisiones de URLs firmadas de subida operan en el backend a través de `createCampamentoClient()` (`CAMPAMENTO_SUPABASE_SERVICE_ROLE_KEY`). Nunca se exponen `service_role` ni claves anónimas de Campamentos al navegador.
  2. **Referencia histórica del orden de despliegue de Fase 2 (ya ejecutado y verificado en `camrevoc-campa`, no re-ejecutar):** Dado que el rate limiting independiente, el control de idempotencia con lease y el registro transaccional de pagos operan en modo **fail-closed** (si las funciones RPC no existen o fallan, la solicitud se rechaza por seguridad), se siguió este orden en el proyecto Supabase `camrevoc-campa` y Vercel:
     - **1. Antes del deploy:** ejecutar manualmente en el SQL Editor [`docs/sql/2026-campamento-rate-limit.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-rate-limit.sql), que crea/actualiza las tablas, índices y RPC requeridos por el backend.
     - **2. Deploy:** desplegar Fase 2 en Vercel y confirmar que la versión nueva esté activa y funcional.
     - **3. Después de confirmar el deploy activo:** ejecutar manualmente [`docs/sql/2026-campamento-storage-hardening.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/sql/2026-campamento-storage-hardening.sql), que vuelve privado el bucket `comprobantes-campa`. Este paso debe esperar a que el código que genera URLs firmadas de lectura esté activo; hacerlo antes interrumpiría la lectura de comprobantes desde la versión anterior.
     Para validación local contra un motor PostgreSQL 16+ descartable se incluye [`test/postgres-integration-fase-2.mjs`](file:///mnt/HDD/proyectos/camrevoc-pollos/test/postgres-integration-fase-2.mjs).
  3. **Alcance y Riesgos Residuales del Token Temporal (`pagoToken`):** El `pagoToken` es una *capability temporal* stateless (vigencia máxima de 30 minutos, vinculada criptográficamente al DNI consultado) que impide inyectar UUIDs arbitrarios o asociar pagos sin haber pasado por la búsqueda de DNI controlada por rate limit. No constituye autenticación de identidad fuerte del familiar por sí solo; la reutilización duplicada o concurrente de una misma operación de pago (participantes + montos + modalidad + `SHA-256` del archivo) se bloquea atómicamente durante el TTL de 30 minutos mediante `campa_pago_idempotency`, reconciliando serializadamente con `campa_reconciliar_pago_idempotency` (que verifica `claim_token`, `comprobante_url` y `public.pagos` para limpiar huérfanos de intentos superados sin borrar jamás comprobantes asociados a pagos confirmados), complementado por los rate limits independientes por IP y por DNI y la revisión manual obligatoria del coordinador (`estado = 'PENDIENTE'`).
  4. **Modelo de Privacidad de Consulta Familiar por DNI y Evaluación de Amenazas:**
     - **El DNI no autentica:** Conocer un DNI (dato frecuentemente compartido en ámbitos escolares y parroquiales) no constituye autenticación de identidad ni demuestra titularidad legal sobre los datos del menor.
     - **Información protegida (Fase 2):** Se eliminó el `select("*")` y se bloqueó estrictamente la exposición de: régimen alimentario, detalles médicos/alergias (`detalle_alimentario`), condición de vulnerabilidad (`dificultad_pago`), voluntad de donación (`quiere_aportar`, `contacto_donacion`), UUIDs internos y notas internas de coordinación en `motivo_rechazo`.
     - **Información visible por diseño operativo:** Nombre, apellido, etapa, destino del campamento, tarifa, desglose de pagos aprobados/pendientes/rechazados (motivo financiero filtrado) y saldo adeudado. Un tercero que conozca el DNI de un menor puede inferir si asiste al campamento, a qué destino viaja y el estado de su cuenta corriente.
     - **Decisión operativa vigente:** Se preserva el flujo actual por DNI sin login masivo para no romper la adopción de las familias en la temporada en curso, mitigando el scraping sistemático mediante rate limits independientes por IP y por DNI y allowlists estrictas de campos.
     - **Alternativas de fortalecimiento analizadas:** (a) PIN familiar alfanumérico generado al inscribirse, (b) magic link / OTP por WhatsApp al teléfono asentado en la inscripción, o (c) validación de segundo factor ciego (ej. fecha de nacimiento o últimos 4 dígitos del teléfono registrado). Ver detalle en [`docs/campamentos/business-rules.md`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/campamentos/business-rules.md) y [`docs/decisions.md`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/decisions.md) (ADR-20).
