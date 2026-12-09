# Reglas de Negocio — Módulo Ravioles

## 1. Condiciones Comerciales (Campaña `2026-12`)

- **Producto:** Ravioles de **Pollo** y ravioles de **Verdura** (marca **La Superiora**).
- **Presentación:** 2 planchas de 48 unidades por caja.
- **Precio de venta:** `\$7.000` ARS por caja.
- **Crédito a favor del animador:** `\$3.500` ARS por caja vendida.
  - Fórmula: `crédito = (cajas_pollo + cajas_verdura) × \$3.500`.
  - Ejemplo: 3 cajas de pollo + 4 de verdura = 7 cajas → importe a transferir `\$49.000` → crédito a favor `\$24.500`.
- **Cantidades:** enteras no negativas (`0..200` por sabor), exigiendo al menos 1 caja total (`pollo + verdura >= 1`).
- **Cierre de pedidos:** `14/12/2026 23:59:59` (hora Argentina, `America/Argentina/Buenos_Aires`), validado en el servidor y en la RPC `rav_registrar_pedido` contra `public.ravioles_campanias.cierre_at`.
- **Entrega y retiro:** `19/12/2026`. Cada animador retira sus propias cajas y se responsabiliza de su distribución.

### Inmutabilidad y origen exclusivo de precios
- El navegador jamás establece precios ni créditos: los payloads con campos monetarios inyectados son rechazados explícitamente en servidor.
- `rav_registrar_pedido` no recibe parámetros de precio: lee `precio_caja` y `credito_caja` exclusivamente desde `public.ravioles_campanias` y los persiste como snapshot histórico inmutable en `public.ravioles_pedidos` (protegido por trigger `trg_ravioles_pedidos_snapshot_immutable`).

---

## 2. Datos de Pago y Comprobante Privado

- **Plataforma:** Personal Pay
- **Alias:** `ppaydesol`
- **CVU:** `0000076500000020145385`
- **Titular:** Cornejo Sol
- **Comprobante obligatorio:** JPG, PNG, WEBP o PDF de hasta 10 MB, subido directamente al bucket privado `comprobantes-campa` bajo el prefijo `ravioles/{ts}-{hmac24}.{ext}` mediante URL firmada (`upsert: false`) y verificado criptográficamente en servidor (tamaño, magic bytes y SHA-256).
- **Deduplicación:** un mismo `comprobante_sha256` no puede respaldar dos pedidos vigentes (`estado_pago <> 'RECHAZADO'`). Tras un rechazo, puede reintentarse.
- **Visualización:** únicamente desde `/ravioles/admin` autenticado mediante URLs firmadas efímeras de 120 segundos.

---

## 3. Modelo de Identidad Pública vs. Verificación Administrativa

- **Principio (coherente con ADR-20):** el DNI es un identificador administrativo, **no una credencial de autenticación fuerte**. Confirmar el nombre devuelto del padrón en `/ravioles` evita errores de carga, pero no autentica criptográficamente al titular del DNI. Por ello, ningún saldo se acredita al enviar el formulario y Administración valida siempre el comprobante antes de aprobar.
- **Origen exclusivo de etapa desde padrón:** si el DNI existe en `public.personas`, la etapa del pedido se obtiene **exclusivamente** de `personas.etapa_referencia` (incluso si es `NULL`); jamás se acepta ni prioriza una etapa enviada por el cliente (validado en UI, Server Actions y RPC `rav_registrar_pedido`). Al resolver identidad (`rav_resolver_identidad` o `rav_corregir_identidad_excepcion`), `ravioles_pedidos.etapa` se sincroniza con `personas.etapa_referencia`.
- **Etapas admitidas fuera del padrón (1ra a 7ma):** dado que quienes venden ravioles son siempre animadores o coordinadores, si el DNI no figura en `public.personas` (o al dar de alta una persona en `/ravioles/admin`), el selector y la validación de servidor admiten únicamente las etapas `1ra Etapa` a `7ma Etapa` (sin opciones genéricas de rol como `"Animadores"` o `"Coordinación"`).
- **Protección contra enumeración y fuerza bruta:** en producción (`NODE_ENV=production`, `VERCEL_ENV=production`, `VERCEL=1` o `CAMPAMENTO_REQUIRE_TRUSTED_IP=true`), tanto las acciones públicas como el login administrativo (`/ravioles/admin/login`) exigen IP confiable (`resolveTrustedClientIpFromHeaders`) en modo **fail-closed**. En entornos no productivos sin IP confiable, se aplica un bucket de contención adicional por origen no confiable (`5` intentos / 10 min en búsqueda de DNI) junto al límite degradado por DNI para impedir enumeración del padrón. El login administrativo aplica rate limiting persistente (`ravioles_admin_login_ip`: 5 intentos / 15 min; `ravioles_admin_login_global`: 15 intentos / 15 min) antes de validar la contraseña.
- **Estados de identidad (`ravioles_pedidos.identidad_estado`):**
  1. `COINCIDENCIA_DECLARADA`: DNI hallado en `public.personas` y confirmado por el usuario en `/ravioles`.
  2. `NO_ENCONTRADA`: DNI ausente del padrón al cargar el pedido (`persona_id = NULL`). **Bloqueado para aprobación/acreditación** hasta verificación administrativa.
  3. `VERIFICADA_ADMIN`: resuelto por Administración vía `rav_resolver_identidad` exigiendo **coincidencia exacta de DNI** (vinculación a persona existente o alta nueva).
  4. `EXCEPCION_ADMIN`: flujo explícito separado (`rav_corregir_identidad_excepcion`) reservado a pedidos `PENDIENTE` + `NO_ENCONTRADA` cuando el animador cometió un error de tipeo en el DNI; exige motivo obligatorio (10–300 caracteres), conserva inmutable el DNI original y deja registro en `ravioles_pedidos_eventos`.
- **Prohibición de reasignación silenciosa:** `rav_resolver_identidad` rechaza operar sobre pedidos ya resueltos (`IDENTIDAD_YA_RESUELTA`). Si un pedido `COINCIDENCIA_DECLARADA` corresponde a otra persona, Administración debe **rechazarlo** (no reasignarlo).

---

## 4. Integración Financiera y Estados de Pago / Retiro

- **Sin contabilidad paralela:** aprobar un pedido (`rav_aprobar_pedido`) ejecuta en una única transacción `FOR UPDATE` sobre el pedido, `FOR UPDATE` sobre la persona, re-verificación de integridad de DNI y llamada a `public.campa_registrar_movimiento_saldo` (`tipo = 'CREDITO'`, `categoria = 'VENTA_RAVIOLES'`, `idempotency_key = 'ravioles:pedido:<id>'`, `referencia_origen = 'ravioles_pedidos:<id>'`).
- **Idempotencia:** aprobar el mismo pedido dos veces (incluso en concurrencia paralela) acredita el saldo exactamente una vez.
- **Rechazo:** pasa `PENDIENTE → RECHAZADO` con motivo obligatorio y **cero movimientos** en `saldos_movimientos`.
- **Reversión:** `APROBADO → REVERTIDO` vía `rav_revertir_aprobacion`, que invoca `public.campa_revertir_movimiento_saldo` generando un `DEBITO` compensatorio (jamás borra movimientos). Si el pedido figura como `RETIRADO`, la reversión iniciada desde Ravioles se bloquea (`RETIRO_YA_REGISTRADO`) exigiendo anular el retiro primero para preservar consistencia operativa y de métricas; si el crédito ya fue revertido directamente desde el panel de Saldos de Admin General, el dashboard lo señala y permite sincronizar `estado_pago = 'REVERTIDO'` sin duplicar el débito.
- **Separación estricta entre pago y retiro:** `estado_retiro` (`PENDIENTE` | `RETIRADO`) es independiente de `estado_pago`, pero solo se permite marcar `RETIRADO` cuando `estado_pago = 'APROBADO'` (validado en UI, RPC `rav_registrar_retiro` y constraint de tabla `ravioles_pedidos_retiro_pago_coherente`).

---

## 5. Importación Histórica de Ganancias e Identidad Canónica

- **Planilla histórica como fuente de verdad:** los vendedores históricos de Ravioles no necesitan estar inscriptos previamente al campamento (`public.inscriptos`). Si el DNI verificado ya existe en `public.personas`, se reutiliza su `persona_id`; si no existe, el importador permite crear su identidad canónica en `public.personas` (DNI, apellido, nombre y etapa opcional `1ra Etapa`–`7ma Etapa`) **sin crear una inscripción ficticia en `inscriptos`**.
- **Inscripción posterior al campamento:** si una persona creada inicialmente por la importación histórica se inscribe después en `/campamento/inscripcion`, el trigger `trg_inscriptos_sync_persona` reutiliza automáticamente su `persona_id` UUID existente, guarda todos los datos completos de inscripción en `inscriptos`, completa `personas.etapa_referencia` solo si estaba `NULL` y conserva intactos todos sus movimientos previos en `saldos_movimientos`.
- **Protección contra identidades duplicadas o cruces en `inscriptos`:** ante un `UPDATE` de `inscriptos` que ya posee `persona_id`, el trigger bloquea cambiar `dni` a un número diferente (`INSCRIPTO_DNI_CHANGE_REQUIRES_RECONCILIATION`) y bloquea reasignar `persona_id` (`INSCRIPTO_PERSONA_REASSIGNMENT_BLOCKED`).
- **Idempotencia estable v2 y trazabilidad por operación:** cada fila legítima del CSV recibe su propia `idempotency_key` (`ravioles-hist:<periodo>:<hash40>`) y su propia `referencia_origen` (`ravioles-hist:<periodo>:dni:<dni>:<hash8>`), calculadas exclusivamente sobre el contenido canónico (jamás sobre el número u orden físico de fila), incluso cuando existen múltiples filas para el mismo DNI o registros idénticos.
- **Exclusiones y decisiones reproducibles sin PII en Git:** las filas excluidas (por columna declarativa en la planilla, falta de DNI verificado, pie de resumen o desmarcado manual) no crean identidades ni créditos. Las decisiones de conciliación pueden exportarse e importarse localmente como manifiesto JSON por `registroId`.
