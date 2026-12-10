# Flujos Funcionales — Módulo Ravioles

## 1. Flujo Público de Registro de Pedido (`/ravioles`)

1. **Verificación de vigencia:** el servidor valida contra el reloj del servidor si la venta sigue abierta (`<= 14/12/2026 23:59:59-03`). Si venció, muestra pantalla de cierre.
2. **Paso 1 — Identidad por DNI:**
   - El animador ingresa su DNI (7–9 dígitos).
   - `buscarAnimadorRaviolesPorDni` aplica rate limiting dual en PostgreSQL (`ravioles_buscar_dni_ip` y `ravioles_buscar_dni_dni`), exigiendo IP confiable en modo fail-closed en producción (y aplicando un bucket anti-enumeración por origen no confiable + límite degradado por DNI en entornos no productivos), y consulta `public.personas` devolviendo un DTO mínimo sin UUID ni saldos + `identityToken` HMAC (30 min).
   - Si existe coincidencia: se muestra nombre, apellido y etapa del padrón (sin selector editable de etapa; `etapa_referencia` es la única fuente de verdad incluso si es `NULL`), y se exige confirmación explícita (*"Sí, confirmo que soy..."*) antes de avanzar.
   - Si no existe coincidencia: se informa que el pedido quedará para revisión administrativa sin acreditar saldo hasta verificar identidad, se solicitan nombre, apellido y etapa, y se exige confirmación explícita.
3. **Paso 2 — Cajas, Transferencia y Comprobante:**
   - El animador elige cantidades enteras de cajas de Pollo y Verdura (al menos 1 caja).
   - Visualiza en vivo total de cajas, importe a transferir (`total × \$7.000`) y crédito estimado (`total × \$3.500`), junto a los datos copiables de Personal Pay (`ppaydesol`, CVU `0000076500000020145385`, `Cornejo Sol`).
   - Adjunta el comprobante (JPG, PNG, WEBP o PDF hasta 10 MB).
4. **Paso 3 — Resumen y Confirmación Final:**
   - Muestra el desglose completo y exige confirmación explícita antes de enviar.
   - El navegador calcula `SHA-256` y cabecera hex (`16 bytes`) con `crypto.subtle`, llama a `prepararSubidaComprobanteRavioles` (que rechaza campos monetarios manipulados, aplica rate limiting `ravioles_enviar_*`, verifica duplicados y emite URL firmada `upsert: false`), sube el archivo por `PUT` directo al bucket privado `comprobantes-campa` bajo `ravioles/*` y confirma con `confirmarPedidoRavioles`.
   - El servidor descarga y valida tamaño, magic bytes y `SHA-256`, ejecuta `rav_registrar_pedido` (tarifas leídas desde `ravioles_campanias`, estado `PENDIENTE`, cero impacto en saldo) y muestra el código de referencia `RAV-XXXXXXXX`.

---

## 2. Flujo Administrativo (`/ravioles/admin`)

1. **Autenticación:** requiere sesión válida de Admin General (`CAMPAMENTO_ADMIN_GENERAL_PASSWORD` / cookie `campa_admin_general_session`). Si no está autenticado, redirige a `/ravioles/admin/login`, cuyo formulario invoca `loginAdminRaviolesAction` con protección persistente contra fuerza bruta (`ravioles_admin_login_ip` y `ravioles_admin_login_global`, fail-closed sin IP confiable en producción) antes de delegar la verificación en tiempo constante a `loginAdminGeneral`.
2. **Responsable operativo:** el operador ingresa su nombre en la barra superior para registrar quién ejecuta cada verificación, aprobación, rechazo, reversión o retiro.
3. **Revisión y verificación de identidad (`NO_ENCONTRADA`):**
   - Si el pedido tiene DNI inexistente en padrón, el botón **Verificar DNI** abre `ResolverIdentidadModal`:
     - *Flujo estándar (`rav_resolver_identidad`):* vincular a persona existente con el mismo DNI exacto o dar de alta en `public.personas` con el DNI exacto del pedido tras confirmación explícita.
     - *Flujo excepcional (`rav_corregir_identidad_excepcion`):* desplegable separado con advertencia y motivo obligatorio (10–300 caracteres) para corregir errores de tipeo de DNI verificado contra comprobante.
4. **Aprobación / Rechazo / Reversión:**
   - **Ver comprobante:** solicita URL firmada temporal de 120 s (`obtenerUrlComprobanteRaviolesAction`).
   - **Aprobar:** ejecuta `rav_aprobar_pedido`, acreditando `(pollo + verdura) × \$3.500` en `public.saldos_movimientos` en la misma transacción. El saldo queda visible inmediatamente tanto en `/ravioles/admin` (*Historial de Saldos*) como en `/campamento/admin-general` (*Saldos a favor*).
   - **Rechazar:** exige motivo y marca `RECHAZADO` sin generar movimientos financieros.
   - **Revertir:** sobre un pedido `APROBADO`, exige motivo y registra un `DEBITO` compensatorio mediante `campa_revertir_movimiento_saldo`.

---

## 3. Flujo Operativo de Entrega y Retiro (19/12)

1. En la pestaña **Entrega y Retiro 19/12** de `/ravioles/admin`, la mesa de entrega consulta los pedidos agrupados por animador (con filtros por animador, etapa y estado de retiro, totales de cajas de pollo/verdura/total y botón de impresión).
2. Solo los pedidos con pago `APROBADO` muestran el botón **Marcar retirado** (`rav_registrar_retiro`).
3. Si se requiere corregir una marca accidental, **Deshacer** devuelve `estado_retiro` a `PENDIENTE` dejando el evento `RETIRO_ANULADO` en la bitácora sin afectar el estado del pago ni el saldo acreditado.

---

## 4. Flujo de Importación Histórica de Ganancias (`/ravioles/admin` → *Historial de Saldos*)

1. En la pestaña **Historial de Saldos**, Administración hace clic en **Importar histórico (CSV)** (`ImportadorHistoricoModal`).
2. Carga el CSV histórico conciliado (`previsualizarImportacionHistoricaRaviolesAction`, con lectura paginada de `personas` y `saldos_movimientos`) y revisa cada registro clasificado (*Existente · Exacta*, *Nueva identidad*, *Contrastar nombre*, *Múltiple fila mismo DNI* o *Excluido / Inválido*).
3. Para las identidades nuevas (`ALTA_NUEVA_IDENTIDAD`), revisa/ajusta apellido, nombre y etapa opcional (`1ra Etapa`–`7ma Etapa`); puede incluir o excluir filas puntuales y exportar/importar sus decisiones como manifiesto JSON reproducible por `registroId`.
4. Al confirmar explícitamente (incluyendo confirmación adicional de creación de identidades nuevas cuando aplica), `confirmarImportacionHistoricaRaviolesAction` re-analiza el CSV 100% en servidor y ejecuta la RPC atómica `campa_importar_ravioles_historico_atomico`, que crea únicamente las identidades nuevas en `public.personas` (0 en `inscriptos`) y delega la acreditación en `campa_importar_lote_saldos` dentro de una sola transacción. Repetir la importación omite los duplicados sin duplicar personas ni créditos.
