# Reglas de Negocio — Módulo Campamentos

Este documento define las políticas institucionales, contables y operativas que rigen los Campamentos de Verano 2027.

---

## 1. Etapas, Destinos y Tarifas (Temporada Enero 2027)

La temporada se divide de forma estricta entre dos destinos:

| Destino | Etapas Asignadas | Fechas de Campamento | Carga de Camión | Tarifa Plana Universal |
|---|---|---|---|---|
| **Junín de los Andes** | 1ra, 2da, 3ra, 6ta y 7ma Etapa | Miércoles 20 al Domingo 24 de Enero 2027 | Martes 19 de Enero 2027 | **\$550.000 ARS** |
| **Villa Regina** | 4ta y 5ta Etapa | Miércoles 27 al Domingo 31 de Enero 2027 | Miércoles 27 de Enero 2027 | **\$200.000 ARS** |

### Reglas Arancelarias
1. **Determinación Unívoca:** La etapa elegida por el participante determina de forma automática e inalterable el destino, las fechas y la tarifa base.
2. **Tarifa Plana Universal:** Todos los participantes abonan exactamente el mismo arancel asignado a su campamento, sin distinciones de rol (`CRVQUISTA`, `ANIMADOR` o `COORDINADOR` abonan lo mismo).
3. **Política de Descuentos:** No existen promociones, tarifas reducidas ni descuentos automáticos por hermanos.

---

## 2. Padrón e Identidad del Participante

1. **Clave de Unicidad (DNI):** El DNI (numérico, entre 7 y 9 dígitos, sin puntos ni espacios) es el identificador principal. No se admiten inscripciones duplicadas con el mismo DNI en la tabla `inscriptos`.
2. **Roles:** Tres opciones excluyentes: `CRVQUISTA`, `ANIMADOR` o `COORDINADOR`.
3. **Régimen Alimentario y Salud:**
   - Opciones: *Omnívoro, Vegetariano, Celíaco, Vegano, Otros*.
   - El formulario muestra debajo del selector una explicación de *Omnívoro* («Come de todo, tanto alimentos de origen animal como vegetal, y no tiene restricciones alimentarias particulares») y aclara que *Otros* debe seleccionarse únicamente cuando la alimentación no encaje en las categorías disponibles.
   - Si se selecciona `"Otros"`, el campo de detalle (`detalle_alimentario`) es **estrictamente obligatorio**. Para las demás opciones (incluido `"Omnívoro"`), el campo permanece disponible de forma **opcional** para informar alergias, intolerancias o restricciones particulares.
   - **Visualización en Coordinación:** Las observaciones y restricciones dietarias (`detalle_alimentario`) son visibles para todos los inscriptos, incluidos participantes omnívoros que hayan aclarado notas particulares. En textos extensos, la tabla muestra una vista previa resumida con control desplegable accesible («Ver detalle») sin alterar el ancho de las columnas.
4. **Dificultad de Pago:** Campo booleano declarativo (`dificultad_pago`). No bloquea la inscripción ni modifica la tarifa; sirve como bandera visual de alerta para el acompañamiento pastoral y seguimiento de coordinación.
5. **Sección Solidaria:** Opción voluntaria (`quiere_aportar` y `contacto_donacion`) para familias interesadas en donar dinero, mercadería o materiales para los campamentos.

---

## 3. Circuito Contable y de Pagos

### Estados Individuales de un Pago (`pagos.estado`)
- **`PENDIENTE`:** Registrado por la familia mediante `/campamento/pagos`. **No descuenta del saldo restante** hasta que un coordinador lo valide.
- **`APROBADO`:** Convalidado por un coordinador (o cargado manualmente por este). Se descuenta de forma inmediata del saldo adeudado del participante y actualiza las métricas de recaudación de la etapa. Al aprobar o reconsiderar un pago, el coordinador puede ingresar una observación interna opcional en `pagos.observaciones` (ej: pago conjunto de hermanos); si se deja vacía, se preserva cualquier observación preexistente.
- **`RECHAZADO`:** Desestimado por coordinación debido a monto no acreditado o comprobante ilegible. Requiere obligatoriamente un texto en `motivo_rechazo`. No impacta en saldos.

### Estados Calculados del Participante
Calculados dinámicamente en memoria sumando exclusivamente pagos en estado `APROBADO`:
- **`PENDIENTE`:** Total abonado aprobado = $0.
- **`PARCIAL`:** Total abonado aprobado > $0 y < Tarifa de la etapa.
- **`PAGADO`:** Total abonado aprobado >= Tarifa de la etapa.

### Pagos en Cuotas
Las familias pueden realizar pagos parciales sucesivos a lo largo de los meses hasta completar el total de la tarifa asignada.

### Modalidad de Pago en Efectivo
1. **Formulario Familiar (`/campamento/pagos`):**
   - Incluye el checkbox opcional "¿Es pago en efectivo?" (por defecto desmarcado).
   - Al marcarlo, se reemplaza la información bancaria por indicaciones de pago en mano y se exige el campo obligatorio **"¿Quién recibió el dinero?"** (`recibido_por`, texto libre).
   - **Comprobante Obligatorio:** Sigue siendo 100% obligatorio adjuntar foto del recibo en papel o talón firmado provisto por quien cobró.
   - **Estado Inicial:** Ingresa siempre como **`PENDIENTE`** y **no impacta en saldos** hasta su aprobación por coordinación.
2. **Auditoría y Edición en Coordinación:**
   - En la pestaña de pendientes y rechazados se visualiza claramente el método y el cobrador (`💵 Efectivo · Recibió: [nombre]`).
   - El coordinador puede editar la modalidad o corregir el nombre del cobrador antes de aprobar o mediante la acción directa de aprobación.
3. **Carga Manual Directa:**
   - Desde el modal de gestión de pagos de cada participante, los coordinadores pueden registrar pagos en efectivo indicando quién cobró (por defecto se autocompleta con su usuario). Inicia como `APROBADO`.

---

## 4. Política de Hermanos y Transferencias Compartidas

1. **Soporte Dinámico de Hermanos (Implementado):** La interfaz `/campamento/pagos` y el servidor (`familia-pagos.ts` + RPC `campa_registrar_pagos_familia_atomico`) permiten vincular dinámicamente a varios hermanos/as en una misma operación (hasta un máximo de **6 participantes por envío**: el participante principal más hasta 5 hermanos/as), desglosando los importes enteros correspondientes a cada uno.
2. **Persistencia Transaccional Compartida:** El sistema inserta en una única transacción PostgreSQL un registro en `pagos` por cada participante incluido con `estado = 'PENDIENTE'` y `subido_por = 'FAMILIA'`, compartiendo la misma `comprobante_url` verificada en Storage.

---

## 5. Coordinación y Seguridad por PIN

1. **Autenticación por Etapa:** El acceso a `/campamento/coordinacion` requiere seleccionar la etapa (1 a 7), elegir o ingresar el nombre del coordinador y tipear el PIN de etapa.
2. **PINs Iniciales:** Por defecto son `crv2027-e1` a `crv2027-e7` en la tabla `etapas_pines`.
3. **Cambio de PIN:** Los coordinadores pueden actualizar su PIN desde el dashboard de etapa ingresando el PIN actual y un nuevo PIN de al menos 6 caracteres.
4. **Almacenamiento en Texto Plano (Deuda Técnica Aceptada):**
   - **Decisión Humana Definitiva:** Los PINs se mantienen almacenados en texto plano en la tabla `etapas_pines` de Supabase por simplicidad operativa en esta etapa.
   - **Clasificación:** Deuda técnica de seguridad aceptada temporalmente.
5. **Auto-Registro de Coordinadores:** Los coordinadores escriben su nombre al iniciar sesión por primera vez; el sistema los registra automáticamente en `coordinadores_etapa` para que en futuras sesiones figuren como botones de selección rápida.
6. **Pagos Manuales:** Un coordinador puede cargar un pago recibido en efectivo o canal externo desde el modal del participante. Estos pagos se insertan de forma inmediata como `estado = 'APROBADO'` y `subido_por = 'COORDINADOR'`.

---

## 6. Panel General de Coordinación y Tesorería (/campamento/admin-general)

1. **Acceso y Perfil de Solo Lectura:** El panel general permite consultar la nómina completa de ambos campamentos (Junín y Regina) y todas sus etapas. No permite editar inscriptos, registrar pagos ni modificar estados contables.
2. **Seguridad y Credenciales:** Protegido por la variable de entorno `CAMPAMENTO_ADMIN_GENERAL_PASSWORD` mediante cookie HTTP-Only con token HMAC-SHA256 (`campa_admin_general_session`). Las contraseñas y tokens se comparan en tiempo constante mediante hashes SHA-256 fijos (32 bytes) y `crypto.timingSafeEqual`. Sin fallbacks inseguros: si la variable no está configurada, el acceso se rechaza. Las credenciales de etapa de `/campamento/coordinacion` no otorgan acceso al panel general.
3. **Cálculo de Recaudación y Saldos:** Respeta estrictamente que solo los pagos en estado `APROBADO` (o legados sin estado) descuentan saldo e integran la recaudación. Los pagos en estado `PENDIENTE` o `RECHAZADO` no se computan como dinero ingresado. Si un inscripto posee tarifa nula o en cero en base de datos, aplica un fallback defensivo coherente con su destino (Junín $550.000 / Regina $200.000).
4. **Teléfonos de Contacto:** Como la tabla `inscriptos` no posee teléfono propio, el sistema muestra el último teléfono informado en un pago según el orden temporal de los registros (`created_at` descendente) con orden secundario determinístico por `id` descendente, conservando en la ficha el historial de teléfonos anteriores. Si un pago no registró teléfono, no sobreescribe un teléfono anterior válido.
5. **Comprobantes Compartidos:** En pagos con comprobante compartido entre hermanos o familiares, el panel señala la relación verificable mediante la URL compartida del comprobante, detallando en la ficha a los demás inscriptos asociados sin fusionar fichas ni duplicar montos contables.
6. **Exportación a Excel:** Permite exportar la nómina total o filtrada a `.xlsx` respetando todos los filtros activos en pantalla (campamento, etapa, búsqueda y estado contable incluyendo *Comprobante compartido*). El DNI se exporta con formato explícito de texto (`t: 's'`, `z: '@'`) para preservar ceros iniciales, ordenado alfabéticamente por apellido y nombre.

---

## 7. Modelo de Privacidad, Consulta Familiar por DNI y Evaluación de Amenazas

### Principio Fundamental: El DNI no es un Secreto ni una Credencial de Autenticación
En el contexto de la comunidad educativa y pastoral de CamReVoc, el DNI de los menores es un dato administrativo conocido o deducible por directivos, docentes, animadores y compañeros de curso. Por lo tanto, el ingreso del DNI en `/campamento/pagos` funciona como un mecanismo de **localización de registro** para facilitar la autogestión de comprobantes, pero **no constituye autenticación de identidad fuerte**.

### Evaluación de Exposición de Datos (Fase 2)
1. **Datos Protegidos (Estricta Exclusión de la Interfaz Familiar):**
   - **Salud y Alimentación:** `regimen_alimentario` y `detalle_alimentario` (alergias, celiaquía, etc.) quedan estrictamente vedados. Solo los coordinadores de etapa y administradores generales pueden visualizarlos.
   - **Vulnerabilidad Económica:** El indicador `dificultad_pago` no se expone bajo ninguna circunstancia a nivel público.
   - **Acción Solidaria:** `quiere_aportar` y `contacto_donacion` permanecen restringidos.
   - **Claves Internas y Notas de Auditoría:** No se devuelven UUIDs internos (`inscriptos.id`) ni notas internas de coordinación (`motivo_rechazo` es saneado mediante allowlist de motivos financieros antes de ser transmitido).
2. **Datos Expuestos por Diseño en el DTO Público (`InscriptoFamiliaPublicoDTO`):**
   - `dni`, `nombre`, `apellido`, `etapa`, `destino`, `tarifa`.
   - `totalAbonado` (suma de pagos aprobados) y `saldoPendiente`.
   - `pagosPendientes` (`monto` y `created_at` de comprobantes en revisión, sin exponer `id` ni `observaciones`) y `montoPendienteTotal`.
   - `pagoRechazado` (`motivo` financiero saneado sin notas internas y `fecha` del último rechazo, si existe) y `pagoToken` temporal firmado con HMAC-SHA256.
3. **Riesgo Residual Aceptado:**
   - Un tercero con acceso al DNI de un menor puede deducir si asiste a los campamentos de verano 2027, el destino correspondiente y su situación financiera/deuda respecto al arancel.
4. **Contramedidas de Mitigación Operativa Implementadas:**
   - **Rate Limiting Atómico en PostgreSQL:** Límite independiente por IP (máx. 10 / 10 min) y por DNI (máx. 6 / 10 min) con bloqueo automático por 15 minutos, previniendo la enumeración masiva y el scraping del padrón.
   - **Capability Token (`pagoToken`):** Token temporal (máx. 30 minutos) firmado criptográficamente con HMAC-SHA256 (`CAMPAMENTO_SESSION_SECRET`), que autoriza exclusivamente a informar pagos para el DNI consultado sin permitir inyección de identificadores foráneos.
   - **Idempotencia Transaccional y Reconciliación Serializada:** Reclamo atómico (`campa_claim_pago_idempotency`), lease renovable y reconciliación serializada (`campa_reconciliar_pago_idempotency`) que garantizan que una misma operación no se duplique ni se pierda ante fallas de red.

### Alternativas de Autenticación y Autorización Evaluadas
Para temporadas futuras o revisiones estructurales, se evaluaron tres alternativas para robustecer la privacidad sin exponer datos de menores:
- **Alternativa 1 — PIN Familiar Generado en Inscripción:** Generar una clave alfanumérica única (ej: 6 caracteres) al momento de inscribir al participante en `/campamento/inscripcion`. Para consultar saldos en `/campamento/pagos`, se requeriría DNI + PIN Familiar.
- **Alternativa 2 — Magic Link / Token Temporal por WhatsApp o Email:** Enviar un enlace firmado o código temporal OTP de un solo uso al teléfono o correo electrónico registrado por el adulto responsable en la inscripción.
- **Alternativa 3 — Validación de Segundo Factor de Bajo Rozamiento:** Solicitar junto al DNI un dato de verificación no visible públicamente (por ejemplo, fecha de nacimiento o últimos 4 dígitos del teléfono informado en la inscripción).

**Decisión Vigente:** Se mantiene la operatoria actual por DNI con las mitigaciones de Fase 2 (rate limiting, DTO allowlist estricto, capability token e idempotencia) para asegurar que las familias completen la carga de transferencias sin barreras de entrada ni pérdida de comprobantes.

---

## 8. Bajas Administrativas y Devoluciones

1. **Ámbito Exclusivo de Operación:** Las bajas administrativas y la confirmación de devoluciones solo pueden realizarse desde el **panel de coordinación de etapa** (`/campamento/etapa/[etapa]`). Admin General mantiene perfil de solo lectura sobre la nómina y las bajas.
2. **Preservación Histórica (Sin Borrado Físico):** Dar de baja a un participante marca `estado_inscripcion = 'BAJA'` con fecha, coordinador y motivo opcional, sin eliminar físicamente la persona, sus pagos ni sus comprobantes.
3. **Generación Condicional de Devolución:**
   - Si el participante **no tiene pagos aprobados**, se registra únicamente la baja administrativa (sin generar movimiento contable).
   - Si el participante **tiene pagos aprobados**, se registra la baja y se crea un movimiento independiente en `devoluciones` con estado inicial `PENDIENTE` por el importe efectivamente cobrado.
4. **Confirmación Única de Devolución:** Desde la pestaña *Bajas y devoluciones*, coordinación puede pulsar «Marcar devolución como realizada», registrando fecha/hora y coordinador autenticado. El registro es atómico y no puede confirmarse dos veces. El pago original y sus comprobantes permanecen intactos.
5. **Separación Contable y Operativa:**
   - Participantes activos (`estado_inscripcion !== 'BAJA'`) alimentan los conteos operativos, el presupuesto, el saldo por cobrar y las exportaciones Excel activas.
   - Se distinguen explícitamente: **cobrado históricamente**, **devuelto** (`REALIZADA`), **devoluciones pendientes** (`PENDIENTE`) y **dinero neto efectivamente retenido** (`cobrado_historico - devuelto`).
   - Los participantes dados de baja no admiten nuevos pagos desde `/campamento/pagos` ni desde coordinación.

---

## 9. Galerías Privadas de Comprobantes e Integración con Excel

1. **Generación Independiente desde Admin General:** Mediante selección múltiple (individual o todos los filtrados), Admin General puede crear una galería privada con enlace aleatorio sin PII y contraseña independiente (mostrada una sola vez y almacenada únicamente como hash `scrypt`).
2. **Múltiples Comprobantes por Persona y Regla de Inclusión:** Se recuperan en servidor todos los comprobantes válidos asociados a pagos `APROBADO` y `PENDIENTE` (estos últimos identificados claramente como pendientes) de cada participante activo seleccionado, deduplicados por path interno de Storage y agrupados por participante. Los pagos `RECHAZADO` se excluyen de la galería (conservándose intactos para uso interno), y no se permite incorporar participantes dados de baja (`estado_inscripcion = 'BAJA'`). Las personas sin comprobantes se muestran sin error.
3. **Privacidad y Almacenamiento:** El bucket `comprobantes-campa` permanece privado. Los archivos se sirven únicamente tras validar sesión `HttpOnly` vinculada a la galería, estado `ACTIVA`, `session_version` y pertenencia estricta del `itemId` a esa galería.
4. **Persistencia y Revocación:** Las galerías no vencen automáticamente (siguen funcionando meses después) hasta su revocación manual desde Admin General. La revocación bloquea inmediatamente el acceso, invalida sesiones previas y conserva intactos los comprobantes originales.
5. **Integración con Excel:** Se conservan los 3 perfiles (`rendicion`, `administrativa`, `personalizada`) y la exportación sin galería. Al exportar con galería, se incluye la columna `Comprobantes` con el enlace compartible; la contraseña nunca se incluye en el Excel ni en la URL.

---

## 10. Saldos a Favor por Persona e Integración con Ravioles

1. **Identidad Desacoplada (`personas`):** Los saldos a favor se asocian a la entidad canónica `personas` (identificada por DNI normalizado de 7 a 9 dígitos), independiente de tener o no una inscripción activa en Campamentos 2027. Cuando una persona creada previamente (p. ej. por el importador histórico o venta de Ravioles) se inscribe posteriormente al campamento, el trigger endurecido de Migración 8 reutiliza exactamente su `persona_id` UUID y todo su historial económico.
2. **Libro Mayor Inmutable:** Cada operación se registra como `CREDITO` o `DEBITO` en pesos enteros positivos (`BIGINT > 0`) con categoría (`VENTA_RAVIOLES`, `CAMPAMENTO`, `DEVOLUCION`, `BUZOS`, `OTRO`), concepto, responsable y referencia de origen. El saldo disponible es siempre `SUM(CREDITO) - SUM(DEBITO)` y nunca puede ser negativo.
3. **Sin Edición ni Borrado Silencioso:** Los movimientos confirmados no pueden editarse ni eliminarse. Toda corrección se realiza mediante un movimiento compensatorio de reversión único y auditable (`reversion_de_id`).
4. **Importador Histórico Centralizado en `/ravioles/admin` (ADR-25):** El importador histórico oficial de ganancias de Ravioles (v2, Migración 8) opera en `/ravioles/admin` (se retiró el antiguo modal v1 de `/campamento/admin-general` para evitar implementaciones contradictorias). Desde `/campamento/admin-general` se conserva la gestión de saldos a favor, el alta manual de personas sin inscripción y un enlace directo a `/ravioles/admin`.
5. **Procedimiento de Corrección de DNI (H-07) y Limitación del Campo Responsable (H-09):**
   - Ante un error de tipeo en `inscriptos.dni` con `personas` ya creada, nunca se eliminan registros físicos ni se alteran filas de `saldos_movimientos`. Si no hay movimientos previos, se corrige en transacción auditada; si ya existen movimientos, se realizan movimientos compensatorios de reversión en la identidad errónea y acreditación referenciada en la identidad correcta.
   - Mientras Admin General utilice autenticación por contraseña compartida (`CAMPAMENTO_ADMIN_GENERAL_PASSWORD`), el campo `responsable` registrado en movimientos y aprobaciones es autodeclarado por el operador (trazabilidad administrativa, no identidad criptográfica individual).

---

## 11. Pago de Campamentos con Saldo a Favor (Solicitudes y Aprobación Atómica)

1. **Prohibición de Débito Directo por la Familia:** Ninguna consulta ni envío desde `/campamento/pagos` puede debitar `public.saldos_movimientos` ni insertar pagos aprobados en `public.pagos`. Toda solicitud familiar ingresa en `public.solicitudes_pago_saldo` con estado `PENDIENTE`.
2. **Privacidad y Rate Limiting en Consulta por DNI:** `buscarInscriptoPorDni` no expone información de saldos a favor (preserva intacta su allowlist de 12 campos). La disponibilidad de saldo se consulta únicamente después de confirmar al participante presentando su `pagoToken` HMAC (`consultarDisponibilidadSaldoCampamento`), protegida por rate limiting persistente por IP y por DNI (`familia_consultar_saldo_ip` y `familia_consultar_saldo_dni`), y devuelve solo el tope aplicable `min(saldoDisponibleNetoDePendientes, deudaActualCampamento)`, sin exponer `persona_id`, historial del libro mayor ni saldos excedentes.
3. **Modalidades Admitidas (Individual por Participante):**
   - **100% con saldo a favor (o solo aplicación de saldo sin complemento):** `monto_complemento = 0`. No exige comprobante ni datos bancarios.
   - **Saldo parcial + transferencia o efectivo complementario:** `monto_complemento > 0`. Calcula automáticamente el remanente (`deudaActual - montoSaldo`) y exige comprobante verificado en `comprobantes-campa` (JPG/PNG/WEBP/PDF ≤ 10 MB, magic bytes y SHA-256). Las claves de idempotencia se aíslan por participante en servidor (HMAC-SHA256 por DNI y modalidad) y los reintentos conservan el comprobante ya confirmado sin eliminar archivos referenciados.
   - **Límite Estricto de Tarifa en Todos los Caminos:** La suma de pagos aprobados de un participante nunca puede superar su tarifa (`SUM(pagos APROBADO) <= tarifa`), tanto al aprobar solicitudes de saldo como al aprobar pagos tradicionales (`campa_aprobar_pago_campamento`) o registrar pagos directos desde coordinación (`campa_registrar_pago_coordinador`), serializado en PostgreSQL sobre la fila de `inscriptos`. En Admin General se alerta además cuando existen pagos tradicionales pendientes o comprobantes con el mismo `SHA-256`.
4. **Aprobación Atómica en Admin General (`campa_aprobar_solicitud_pago_saldo`):**
   - Ejecuta en una única transacción PostgreSQL siguiendo el orden estricto `inscriptos → solicitudes_pago_saldo → personas → pagos → saldos_movimientos`: revalidación del saldo disponible en vivo y de la deuda del campamento, alta en `public.pagos` (`estado = 'APROBADO'`) por el monto del saldo (y por el monto complementario con su `comprobante_url` si `monto_complemento > 0`), débito en `public.saldos_movimientos` (`categoria = 'CAMPAMENTO'`) y transición de la solicitud a `APROBADA`.
   - Impide doble aprobación (`ALREADY_APPROVED`), doble débito, sobrepago, saldos negativos bajo concurrencia y pagos parciales huérfanos ante error intermedio (rollback total).
5. **Rechazo, Bajas Administrativas y Reversión Compensatoria:**
   - **Rechazo (`RECHAZADA`):** exige motivo obligatorio (3–300 caracteres), no genera débitos ni pagos y libera el saldo comprometido pendiente.
   - **Interacción con Bajas Administrativas:** dar de baja a un participante (`campa_dar_de_baja_inscripto`) rechaza y libera automáticamente cualquier solicitud de pago con saldo en estado `PENDIENTE` asociada a ese inscripto dentro de la misma transacción.
   - **Reversión (`REVERTIDA`):** exclusiva para solicitudes `APROBADA` de participantes **activos y sin devolución registrada** (se bloquea con `INSCRIPTO_DADO_DE_BAJA` o `DEVOLUCION_EXISTENTE` para impedir doble devolución). En una única transacción protegida por capacidades transaccionales de un solo uso (`campa_internal.tx_capabilities`), genera un `CREDITO` compensatorio en `public.saldos_movimientos` (preservando el débito original intacto) y marca los pagos vinculados en `public.pagos` como `REVERTIDO` (inmutables, excluidos de totales aprobados y galerías privadas, con motivo visible en coordinación y Admin General, sin borrado físico). Tanto el servidor como PostgreSQL bloquean la reversión manual aislada de débitos originados por solicitudes aprobadas (`LINKED_TO_SOLICITUD_PAGO_SALDO`).

---

## 12. Fondo de Donaciones y Becas por Etapa (Migración 10 — Aplicada en Producción `2026-12-17`)

1. **Separación Contable Estricta:** El fondo colectivo por etapa (`public.fondos_etapa` y `public.fondos_etapa_movimientos`) es completamente independiente de los saldos individuales (`public.saldos_movimientos`). Los créditos personales de Ravioles (p. ej. animadores con campamento ya pago) permanecen intactos en sus cuentas individuales.
2. **Roles y Permisos:**
   - **Admin General / Tesorería:** único rol habilitado para cargar donaciones manuales, aprobar pagos tradicionales con desglose de excedente al fondo, asignar becas (repartiendo montos libres entre uno o varios destinatarios en una misma transacción), revertir asignaciones erróneas y transferir sobrantes entre etapas.
   - **Coordinación de Etapa:** acceso estrictamente de **solo lectura** al saldo disponible numérico de su etapa en `EtapaDashboard`, sin visibilidad de donantes, notas internas ni comprobantes privados del fondo, y sin permisos de edición/observación sobre pagos con `origen_tipo = 'BECA_FONDO_ETAPA'`.
3. **Doble Vía de Ingreso:**
   - **Donación manual directa:** etapa destino (`1` a `7`), monto entero positivo, concepto, donante privado opcional, nota interna opcional y comprobante privado opcional almacenado bajo el prefijo aislado `fondos-etapa/` en `comprobantes-campa`.
   - **Desglose automático de excedente (`campa_aprobar_pago_con_excedente_fondo`):** cuando un pago tradicional pendiente supera la deuda restante del participante, Tesorería aplica hasta `deuda_actual` al campamento (con texto neutro en `pagos.observaciones`, sin copiar donante ni nota interna) y acredita el excedente al fondo de su etapa en la misma transacción. Si `deuda_actual = 0`, el pago original pasa a `REVERTIDO` y el 100% ingresa al fondo.
4. **Destinatarios y Tope de Tarifa (`M-03`):** Las becas del fondo solo pueden asignarse a participantes **activos (`ACTIVO`)**, de la **misma etapa** y con rol **`CRVQUISTA`**, respetando siempre `monto <= deuda_actual` y `SUM(montos) <= saldo_disponible_fondo`.
5. **Visibilidad Familiar:** Descuenta directamente la deuda del campamento. En `/campamento/pagos`, tras confirmar al participante con `pagoToken` (`consultarResumenBecaCampamento`, preservando la allowlist de 12 claves de `buscarInscriptoPorDni`), la familia ve únicamente **`Beca / Fondo de etapa`** y el monto descontado, sin donante ni datos privados.
6. **Bajas Administrativas sin Devolución en Efectivo de Becas:** Al dar de baja a un participante (`campa_dar_de_baja_inscripto`), toda beca activa (`BECA_FONDO_ETAPA`) se marca `REVERTIDO` y retorna automáticamente al fondo de su **etapa de origen** (`REINTEGRO_BAJA`). Únicamente los pagos realizados con dinero propio (`origen_tipo = 'REGULAR'`) generan un movimiento en `public.devoluciones`.



