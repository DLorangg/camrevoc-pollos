# Módulo Buzos 2027 (CAMREVOC)

El módulo de **Buzos 2027** gestiona la elección democrática del diseño único y oficial que utilizarán todos los animadores y coordinadores de CAMREVOC (Casa Salesiana Don Bosco Neuquén).

---

## 1. Principio Fundamental de Negocio

- **Elección Colectiva Única:** La votación define **un único diseño** para toda la comunidad de animadores y coordinadores. No es una selección individual de indumentaria por persona.
- **Acceso Directo por DNI:** Cada animador/coordinador ingresa únicamente su número de DNI (7 a 9 dígitos). No se requiere precarga de un padrón estricto ni login con contraseñas para los votantes.
- **Un Voto Activo por DNI:** Cada número de DNI cuenta con un único registro en la base de datos (`buzos_votos`). Si el votante vuelve a ingresar mientras la votación permanezca abierta, recupera su voto y puede modificar cualquier elección antes del cierre.
- **Alcance V1:** Esta versión abarca exclusivamente la votación y el cómputo de resultados. No incluye pagos, pedidos, saldos a favor ni talles (reservados para etapas posteriores).

---

## 2. Catálogo de Opciones y Flujo de Votación

El wizard de votación opera en las siguientes etapas secuenciales:

### Paso 0: Identificación por DNI
- La persona ingresa su DNI numérico.
- El servidor verifica si ya existe un voto registrado para ese DNI.
- Si existe, se cargan sus elecciones previas en pantalla para facilitar su revisión o edición.

### Paso 1: Frente del Buzo
Existen dos tipos de propuestas en `public/Buzos/Delante/`:
1. **Diseños SIN frase:** Determinan la ubicación del logo institucional en el frente de la prenda:
   - **«Lado del corazón»** (`id: "DONBOSCO_MANGA"`): Logo CAMREVOC ubicado del lado del corazón en el pecho (`DONBOSCO MANGA.png`).
   - **«CRV en Medio»** (`id: "CRV_MANGA"`): Logo CAMREVOC centrado en el medio del pecho (`CRV MANGA.png`).
   - **Regla:** Habilitan el **Paso 2 (Espalda)** para que la persona elija qué frase/diseño posterior prefiere.
2. **Diseños CON frase:** (`FRASE 1.png`, `FRASE 3.png`, `FRASE 4.png`, `FRASE 5.png`, `FRASE 6.png`, `FRASE 7.png`, `FRENTE 8.png`).
   - Ya contienen el lema o tipografía estampada al frente.
   - **Regla:** Se omite automáticamente la elección de espalda (`atras = NULL`), avanzando directo a CRV en Manga.

### Paso 2: Espalda (Condicional)
- Disponible únicamente si en el Paso 1 se eligió un frente sin frase.
- Opciones en `public/Buzos/Atras/`:
  - `2.png`: «Siempre Alegres» con ilustración de Don Bosco en amarillo.
  - `3.png`: «El que no vive para servir...» (versión color azul/verde).
  - `4.png`: «El que no vive para servir...» (versión monocromo blanco).
  - `5.png`: «Siempre Alegres» con siluetas comunitarias.
  - `11.png`: «Las calles se vuelven patios...» (versión blanco).
  - `12.png`: «Las calles se vuelven patios...» (versión verde y azul).
  - `CRV MANGA.png`: «Las calles se vuelven patios...» con vista de manga.

### Paso 3: Logo CRV en Manga (Votación Independiente)
- Pregunta: *«¿Querés agregar el logo CRV en la manga?»*
- Opciones: **Sí** / **No**.
- Esta elección es independiente de los mockups seleccionados en frente o espalda.

### Paso 4: Color Oficial del Buzo
- Selección exclusiva entre 4 swatches generados con colores exactos:
  - **Petróleo** (`#34627e`)
  - **Malbec** (`#7e3548`)
  - **Marino** (`#0e192d`)
  - **Negro** (`#1b1b1b`)
- Cada opción muestra el swatch circular limpio, su nombre y el código HEX debajo (sin textos superpuestos ni color picker libre).

### Paso 5: Confirmación
- Resumen visual con imágenes y textos obligatorios:
  - *«El resultado de esta votación define un único diseño para todos los buzos 2027.»*
  - *«Podés modificar tu voto mientras la votación esté abierta.»*
- Acción de inspección («Ver propuesta») para revisar frente y dorso en tamaño ampliado antes de confirmar.
- Al confirmar, se realiza un `upsert` atómico en la base de datos y se muestra la pantalla de agradecimiento sin revelar cómputos ni porcentajes a los votantes.

---

## 3. Cierre de la Votación

- Configurable de manera centralizada en [`src/config/buzos.ts`](file:///mnt/HDD/proyectos/camrevoc-pollos/src/config/buzos.ts):
  - `BUZOS_CONFIG.fechaCierreISO`: fecha y hora límite en huso horario de Argentina (`-03:00`).
  - `BUZOS_CONFIG.fechaCierreTexto`: texto para avisos en pantalla.
  - `BUZOS_CONFIG.forzarCierreManual`: switch de emergencia.
- **Validación del lado servidor:** [`src/app/buzos/actions/voto-actions.ts`](file:///mnt/HDD/proyectos/camrevoc-pollos/src/app/buzos/actions/voto-actions.ts) valida la expiración en cada solicitud, bloqueando altas o ediciones una vez cumplida la fecha.

---

## 4. Panel de Administración y Resultados (`/buzos/admin`)

- **Ruta:** `/buzos/admin` (con login en `/buzos/admin/login`).
- **Autenticación:** Protegido por contraseña mediante la variable de entorno `BUZOS_ADMIN_PASSWORD` (con fallback a `ADMIN_PASSWORD`).
- **Visualización e Inspección:**
  - **Visor Modal Ampliado:** Coordinación cuenta con la acción «Ver propuesta» tanto en los rankings agrupados (Frente / Espalda) como en la tabla de auditoría de votos individuales (mostrando la combinación exacta de frente y espalda elegida por cada DNI).
  - Componente modal adaptable (`PropuestaModal`): soporta vistas simultáneas frente/espalda en computadoras y navegación por pestañas en celulares, respetando proporciones (`object-contain`) y permitiendo cierre ágil por botón, clic fuera o tecla `Escape`.
  - Cantidad total de votantes únicos (DNI).
  - Resultados clasificados por Frente (votos y %).
  - Resultados clasificados por Espalda (votos y %, con mención a quienes omitieron por frente con frase).
  - Resultados de Logo en Manga (Sí vs. No con barras comparativas independientes).
  - Resultados clasificados por Color (votos y %).
  - Tabla de auditoría con el detalle de cada voto, acceso a la propuesta y fecha de última modificación.

---

## 5. Inscripción a Buzos (`/buzos/inscripcion`) — exclusiva para animadores

- **Acceso:** código compartido de animadores en la variable de entorno `BUZOS_ANIMADORES_PASSWORD` (sin fallback a `ADMIN_PASSWORD`: si falta, se deniega). Sesión en cookie HTTP-Only `buzos_animador_session` con token HMAC-SHA256 derivado del código (8 h). Lógica en [`animadores-auth.ts`](file:///mnt/HDD/proyectos/camrevoc-pollos/src/app/buzos/actions/animadores-auth.ts). Sin sesión válida solo se muestra el formulario de código; ni el modelo ni el formulario se renderizan, y la Server Action `registrarInscripcionBuzo` rechaza la escritura.
- **Contenido:** modelo ganador real calculado desde `buzos_votos` (mismos criterios independientes del panel admin; empate → orden del catálogo) en [`ganador.ts`](file:///mnt/HDD/proyectos/camrevoc-pollos/src/lib/buzos/ganador.ts), guía de talles y formulario (nombre, apellido, DNI de 7 a 9 dígitos, talle).
- **Guía de talles:** pendiente; no existe imagen cargada. Al disponerla, definir `GUIA_TALLES_SRC` en [`buzos-inscripcion.ts`](file:///mnt/HDD/proyectos/camrevoc-pollos/src/config/buzos-inscripcion.ts).
- **Duplicados:** índice único por DNI en `buzos_inscripciones`; el servidor informa «Ya existe una inscripción registrada con ese DNI».
- **Precio:** `PRECIO_BUZO` es `null` (no confirmado) y no se muestra. Al definirlo, se guarda en `precio_unitario` desde el servidor. No hay pagos todavía.
- **Base de datos:** requiere ejecutar manualmente [`inscripcion-schema.sql`](file:///mnt/HDD/proyectos/camrevoc-pollos/docs/buzos/inscripcion-schema.sql) en `camrevoc-pollos`.
- **Limitaciones:** el código es compartido (no identifica a la persona ni hay auditoría individual) y no hay límite de intentos de login. No hay panel para listar inscripciones aún.
