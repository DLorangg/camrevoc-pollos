# Flujo Operativo y de Coordinación — Campamentos 2027

Este documento detalla el flujo de inscripción familiar, el circuito de reporte y auditoría de pagos, y la operatoria del panel de coordinación por etapa.

---

## 1. Diagrama del Circuito de Campamentos

```mermaid
flowchart TD
    %% Actores
    FAM(["👨‍👩‍👧 Familia / Participante"])
    COORD(["🧑‍💼 Coordinador de Etapa\n(/campamento/coordinacion)"])
    SIST(["⚙️ Sistema Supabase Campa"])

    %% Paso 1: Inscripción
    subgraph P1["PASO 1 — Inscripción Pública (/campamento/inscripcion)"]
        A1["Ingresa DNI, Nombre, Apellido"]
        A2["Selecciona Etapa y Rol"]
        A3["Sistema asigna Destino y Tarifa\n(Junín $550k / Regina $200k)"]
        A4["Declara Régimen Alimentario\ny Dificultad de Pago"]
        A5["Envía inscripción"]
        A6["Validación: DNI único"]
        A7["Confirmación visual en pantalla\n(sin envío de emails)"]
    end

    %% Paso 2: Autogestión de Pagos
    subgraph P2["PASO 2 — Reporte de Pago Familiar (/campamento/pagos)"]
        B1["Familia ingresa DNI del participante"]
        B2["Sistema muestra saldo restante\ny alerta si hay pago previo rechazado"]
        B3["Opcional: Suma hermanos/as (hasta 6 participantes)\ny desglosa montos enteros"]
        B4["Adjunta comprobante (JPG, PNG, WEBP o PDF <= 10 MB)"]
        B5["Envía formulario de pago"]
        B6["Subida directa con URL firmada a 'comprobantes-campa'\nVerificación en servidor (magic bytes + SHA-256)\nPago queda en estado PENDIENTE"]
    end

    %% Paso 3: Auditoría por Coordinación
    subgraph P3["PASO 3 — Auditoría (/campamento/etapa/[etapa])"]
        C1["Coordinador ingresa con PIN de su etapa"]
        C2["Entra a pestaña 'Pagos pendientes'"]
        C3["Abre y revisa comprobante adjunto"]
        C4{"¿Pago válido?"}
        C5["✅ Aprobar Pago:\nImpacta en saldo y métricas"]
        C6["❌ Observar / Rechazar:\nIngresa motivo obligatorio"]
        C7["Botón WhatsApp directo con la familia"]
        C8["Pestaña 'Rechazados':\nPermite 'Reconsiderar / Aprobar'"]
    end

    FAM --> A1 --> A2 --> A3 --> A4 --> A5 --> A6 --> A7
    A7 -.->|"Transfiere al banco"| B1
    FAM --> B1 --> B2 --> B3 --> B4 --> B5 --> B6
    B6 --> SIST
    SIST --> C1 --> C2 --> C3 --> C4
    C4 -->|Sí| C5
    C4 -->|No| C6 --> C7
    C6 --> C8
```

---

## 2. Detalle de los Circuitos

### Circuito 1: Inscripción Pública (/campamento/inscripcion)
1. **Lectura y Condiciones:** La pantalla exhibe las fechas oficiales de campamento, cronograma de carga de camiones para Junín y Regina, y los datos bancarios del Santander con botones de copiado rápido (`GRUPOSDBNQN`).
2. **Carga de Datos:** La familia ingresa apellido, nombre y DNI (numérico, sin puntos).
3. **Asignación Automática:** Al elegir la etapa (1ra a 7ma), la interfaz calcula y muestra en tiempo real el destino y la tarifa plana.
4. **Validación de Unicidad:** Se ejecuta `inscribirParticipante`. Si el DNI ya existe, se rechaza la operación informando en pantalla. Si no existe, se inserta en `inscriptos`.
5. **Confirmación:** Muestra el resumen y recuerda guardar el comprobante de pago. No se envían correos electrónicos.

### Circuito 2: Reporte Familiar de Pagos (/campamento/pagos)
1. **Identificación y Consulta de Saldo:** La familia ingresa el DNI del participante. El sistema busca la ficha y presenta: Nombre, Etapa, Destino, Total ya abonado (solo pagos aprobados) y Saldo pendiente.
2. **Alerta de Pagos Rechazados:** Si el participante posee pagos observados previamente por coordinación, se destaca un recuadro de advertencia con la fecha y el motivo exacto del rechazo.
3. **Flujo de Hermanos:** La familia puede agregar dinámicamente uno o más hermanos/as en la misma operación (hasta 6 participantes en total). Al ingresar el DNI de cada hermano/a, se valida su ficha y se habilita el desglose de importes enteros para cada uno.
4. **Modalidad Efectivo o Transferencia:**
   - Si se abona por transferencia, se adjunta el comprobante bancario.
   - Si se abona en mano, se marca "¿Es pago en efectivo?", se ingresa el nombre de quien cobró (`recibido_por`) y se adjunta foto del recibo de papel entregado.
5. **Uso de Saldo a Favor y Visualización de Beca / Fondo de Etapa (Opcional, Individual por Participante):**
   - Tras confirmar al participante en el Paso 1, el sistema consulta `consultarResumenBecaCampamento` (incluso si `saldoPendiente === 0`) y, si corresponde, muestra únicamente **`Beca / Fondo de etapa`** con el importe descontado (sin nombre del donante ni notas privadas).
   - Asimismo, cuando `saldoPendiente > 0`, consulta `consultarDisponibilidadSaldoCampamento` con el `pagoToken` HMAC. Si posee saldo aplicable (`> \$0`), habilita la tarjeta **«Saldo a favor disponible»** mostrando el tope aplicable sobre la deuda actual (sin exponer historial ni excedentes).
   - La familia elige aplicar todo o parte del saldo y visualiza el cálculo automático del remanente (`deuda - saldoAplicado`).
   - Si el saldo cubre el 100% (o decide solicitar solo el uso del saldo por ahora), envía la solicitud sin comprobante (`solicitarPagoSoloSaldoFamilia`); si existe un remanente complementario por transferencia o efectivo, adjunta el comprobante mediante subida directa verificada (`prepararSolicitudPagoSaldoConComplemento` + `confirmarSolicitudPagoSaldoConComplemento`).
   - En ambos casos la solicitud queda en estado `PENDIENTE` sin debitar saldo ni acreditar pagos hasta la aprobación de Tesorería/Admin General.
6. **Subida Directa Autorizada y Persistencia (Transferencia/Efectivo Estándar):** Se adjunta el archivo (JPG, PNG, WEBP o PDF hasta 10 MB) y teléfono de contacto. Primero `prepararSubidaPagoFamilia` valida los datos, reclama idempotencia y emite una URL firmada efímera hacia `comprobantes-campa`; el navegador sube el archivo directamente a Storage y luego `confirmarSubidaPagoFamilia` verifica en el servidor tamaño real, magic bytes y `SHA-256` antes de asentar los registros en `pagos` con `estado = 'PENDIENTE'` y `subido_por = 'FAMILIA'`. El saldo restante no se descuenta hasta que coordinación audite el comprobante.

### Circuito 3: Auditoría en el Portal de Coordinación
1. **Acceso por Etapa (`/campamento/coordinacion`):**
   - El coordinador selecciona su etapa (1 a 7).
   - Elige su nombre de la lista de chips existentes o ingresa un nombre nuevo (auto-registro en `coordinadores_etapa`).
   - Tipea el PIN de la etapa.
   - Si la etapa conserva el PIN default (`crv2027-e[X]`), se muestra un banner amarillo recomendando el cambio de contraseña desde el modal integrado.
2. **Pestaña Pagos Pendientes:**
   - Exhibe tarjetas con participante, DNI, monto informado, teléfono y botón autenticado para abrir el comprobante (solicita al servidor una URL firmada temporal de 120 segundos tras verificar sesión y etapa).
   - **Identificación del Medio de Pago:** Visualiza con claridad `💵 Efectivo · Recibió: [nombre]` o `🏦 Transferencia`.
   - **Edición Previa:** El coordinador puede abrir el modal de edición para corregir el cobrador o cambiar la modalidad de pago, pudiendo optar por "Guardar cambios" o "Guardar y Aprobar", además de actualizar o agregar observaciones.
   - **Aprobar:** Abre un modal de confirmación donde el coordinador puede incluir una observación opcional (ej: «Paga junto con su hermano; el comprobante corresponde a ambos») antes de validar. Cambia el registro a `APROBADO`, deduce el importe del saldo restante del participante y actualiza las métricas de recaudación de la etapa.
   - **Observar / Rechazar:** Abre un modal donde el coordinador escribe la causa del rechazo (ej: "No coincide el importe", "Comprobante ilegible"). El pago pasa a `RECHAZADO`.
   - **Contacto Directo:** Botón de WhatsApp con texto preconfigurado mencionando el participante y el motivo para contactar rápidamente a la familia.
3. **Pestaña Rechazados:**
   - Muestra el historial de pagos observados, indicando el medio de pago, cobrador, motivo del rechazo y observaciones asociadas. Cuenta con la acción *"Reconsiderar / Aprobar"* con opción de agregar o modificar la observación respaldatoria para subsanar rechazos involuntarios e impactar el saldo.
4. **Carga Manual de Pagos:**
   - Desde el padrón de inscriptos, el coordinador puede presionar *"Gestionar Pagos"* sobre cualquier participante e ingresar pagos en efectivo o fuera de plataforma indicando el cobrador (por defecto su propio usuario). Estos se registran inmediatamente como `APROBADO` con `subido_por = 'COORDINADOR'`.
5. **Control de Entrega de Remera:**
   - Desde la pestaña de inscriptos activos, el coordinador puede marcar o desmarcar la entrega de remera de cada participante (`remera_entregada`), consultar el contador de remeras entregadas de la etapa y filtrar por *Remera pendiente* o *Remera entregada*. Este control está bloqueado para participantes en estado `BAJA` y no modifica Admin General ni las exportaciones.

### Circuito 4: Consulta y Exportación General (/campamento/admin-general)
1. **Acceso Seguro:** Ingreso en `/campamento/admin-general/login` con la contraseña general del módulo (`CAMPAMENTO_ADMIN_GENERAL_PASSWORD`), generando una cookie de sesión protegida con token HMAC-SHA256 (`campa_admin_general_session`). No permite acceso con credenciales de etapa.
2. **Dashboard de Solo Lectura:** Vista consolidada de todos los inscriptos de ambos campamentos (Junín de los Andes y Villa Regina) y todas las etapas, con métricas agregadas (inscriptos, recaudado aprobado, saldo por cobrar y % de meta). No permite editar datos ni alterar estados de pago.
3. **Navegación y Filtros Cruzados:**
   - Selector de Campamento (Todos, Junín, Regina).
   - Selector dinámico de Etapa según el campamento seleccionado.
   - Filtros por estado de pago (Al día, Parcial, Sin pagos, Con dificultad económica, Pagos en revisión, Comprobante compartido).
   - Buscador reactivo por DNI, apellido, nombre o teléfono informado en pagos.
4. **Ficha Individual:** Modal con la información personal y médica de la inscripción, desglose contable, último teléfono informado con fecha de registro, historial de pagos con apertura autenticada de comprobantes privados (URL firmada temporal de 120 segundos generada en servidor) y detalle de participantes vinculados por comprobantes compartidos.
5. **Exportación a Excel:** Generación en el servidor de archivos `.xlsx` para todos los inscriptos activos, el subconjunto filtrado o la selección múltiple (excluyendo bajas). Preserva ceros a la izquierda en DNI mediante formato de celda de texto (`t: 's'`, `z: '@'`) y ordena alfabéticamente por apellido y nombre. Soporta los perfiles *Rendición de cobros*, *Administrativa* y *Personalizada*, y puede incluir la columna `Comprobantes` con el enlace a una galería privada (sin contraseña).
6. **Gestión de Galerías Privadas:** Desde la pestaña *Nómina activa* se seleccionan participantes con checkboxes para generar una galería privada (obteniendo enlace y contraseña independiente una única vez). Desde la pestaña *Galerías de comprobantes* se consultan las galerías generadas, sus participantes incluidos, su estado y la acción manual para revocar el acceso.
7. **Gestión de Saldos a Favor y Solicitudes de Pago con Saldo:**
   - Desde la ficha individual de cualquier participante (o desde la pestaña *Saldos a favor*, que incluye también personas sin inscripción activa) se visualiza el saldo disponible, totales de créditos/débitos e historial filtrable por categoría, tipo y período, con acciones para acreditar, debitar (validando saldo suficiente), dar de alta personas manualmente o revertir movimientos manuales mediante compensación. Para importaciones históricas de Ravioles, el panel enlaza directamente a `/ravioles/admin`.
   - Desde la pestaña *Solicitudes Saldo* (con indicador de pendientes), administración/tesorería revisa cada solicitud familiar mostrando el saldo a aplicar, el saldo disponible actual en vivo, la deuda del campamento, el complemento y el comprobante adjunto (URL firmada temporal de 120s). Desde allí puede **aprobar atómicamente** (débito en `saldos_movimientos` + pago `APROBADO` en `pagos`), **rechazar** con motivo obligatorio (sin impacto contable) o **revertir** una aprobación previa (crédito compensatorio + pago marcado como `REVERTIDO` sin eliminar historial).
8. **Gestión del Fondo de Donaciones y Becas por Etapa (Migración 10 — Aplicada en Producción `2026-12-17`):**
   - Desde la pestaña *Fondos y Becas* (separada de *Saldos a favor*), Tesorería visualiza el saldo disponible de las 7 etapas, registra donaciones manuales (con comprobante privado opcional bajo `fondos-etapa/`), desglosa atómicamente pagos pendientes con excedente, asigna becas a uno o varios crvquistas activos de la etapa, transfiere sobrantes entre etapas y revierte asignaciones erróneas consultando comprobantes privados mediante URL firmada de 120s.
   - Coordinación visualiza únicamente la tarjeta solo lectura **«Fondo Becas»** con el saldo disponible de su etapa en `EtapaDashboard`. Si un pago pendiente supera la deuda, el modal de aprobación informa el error y deriva el desglose a Tesorería.

### Circuito 5: Bajas Administrativas, Devoluciones y Galería Privada para la Casa
1. **Baja desde Coordinación (`/campamento/etapa/[etapa]`):** El coordinador selecciona «Dar de baja» en un participante activo, verifica en el modal de confirmación el desglose entre dinero propio reembolsable y becas aplicadas (estas últimas retornan automáticamente al fondo de su etapa de origen y no generan devolución en efectivo) y confirma explícitamente. Si había dinero propio cobrado, el participante pasa a la pestaña *Bajas y devoluciones* con estado «Devolución pendiente» y botón «Marcar devolución como realizada».
2. **Consulta de Comprobantes por la Casa (`/campamento/galeria/[slug]`):** La Casa abre el enlace recibido en el Excel o por mensaje, ingresa una sola vez la contraseña compartida por separado y recorre todos los comprobantes agrupados por participante (imágenes con visor/lightbox y PDFs descargables) sin volver a ingresar la contraseña durante la sesión. Si Admin General revoca la galería, el acceso queda bloqueado de inmediato.
