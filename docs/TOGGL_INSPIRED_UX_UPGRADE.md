# ChronoWeave · Menos pasos entre la intención y el reloj

Especificación de UX para Android y web adaptable · 15 dic 2026 · Propuesta, sin cambios de producto.

**Criterio de éxito.** Desde Timers o Agenda, un toque empieza a contar sin abrir un formulario. Con dos relojes, el usuario identifica cuál está en pausa, arranca un tercero y corrige cualquiera sin alterar los demás. La misma entrada conserva ID, proyecto, segmentos y notas en todas las vistas.

## Evidencia visual y decisiones

Referencias recibidas, identificadas por el sufijo inicial de cada PNG. Capturas S24 en [P · modo local](../tests/e2e/s24ultra-physical-shots/) y [S · sincronizado](../tests/e2e/e2e-hardware-sync/). Los números siguientes corresponden al prefijo del archivo. S03b tiene cero bytes y queda fuera del análisis. Las capturas de Reportes y Agenda muestran estados sin registros. Las propuestas con datos requieren validación posterior.

| Referencia observada | Qué trasladar | Qué conservar de ChronoWeave |
|---|---|---|
| T1 · 07059f58 | Total a la derecha, siete fechas sobre un único eje horario, barra inferior estable | Plan y real, solapes, creación a una hora concreta |
| T2 · 6f2a527b | Lista de etiquetas bajo el cursor con teclado abierto | Varias etiquetas por ID y creación en el catálogo propio |
| T3 · af1bcaac | Proyecto con marca, opción sin proyecto y alta al pie | Tarea dependiente del proyecto y colores semánticos separados |
| T4 · 554bfd02 | Duración arriba, atajos junto a horas, dial y finalización separados | Pausas reales, dos extremos editables y Deshacer |
| T5 · c61c1d5e | Hoja corta pegada al teclado, acción siempre visible | Distinguir borrador de reloj en marcha con «Iniciar» o «Guardar» |
| T6 · 9d814cb2 | Lista y Pomodoro, metas plegables, actividad por día, inicio al pulgar | Cinco destinos, todos los relojes y el historial completo. La imagen solo muestra la pestaña Pomodoro, no su funcionamiento |

### Auditoría por pantalla

| Pantalla y evidencia | Fricción visible | Cambio y prueba de aceptación |
|---|---|---|
| Timers · P03, S02 vs T6 | Cero activos, ilustración y dos explicaciones de vacío. Con datos, dos grandes superficies cobre y ocre compiten con los favoritos. El botón de inicio cambia de esquina. | Vacío único «Empieza con ▶» junto al campo. Omitir grupos vacíos. Con datos, resumen fijo «Activos 2 · Único · Suma», una fila por reloj en orden de inicio, después Metas, Favoritos y Hoy. El inicio permanece abajo al desplazar. |
| Iniciar · P04–05 vs T5 | El selector de asignación, tres modalidades, exclusividad y cinco duraciones preceden a la acción. La marca de selección desplaza la etiqueta. | Sacar las opciones avanzadas del camino rápido. En «Más opciones», alinear En vivo / Registro / Plan mediante tres columnas iguales, 48 px de alto mínimo, contenido centrado y espacio simétrico para la marca en todos los estados. Si no caben, tres filas completas. Ningún salto al cambiar. |
| Edición · P05–06 vs T2–4 | En el intervalo 16:38–17:38 el tirador secundario tapa el 18. La captura corresponde a Registro. La nueva hoja activa necesita controles propios. | Corregir la geometría compartida del dial y reutilizarla en ambas hojas. Verificar 18, 0, 6 y 12 con extremos próximos y coincidentes. |
| Agenda · P07 vs T1 | Se ven dos días partidos en cuatro carriles y dos filas de controles. El día 15 pierde las líneas que sí se ven el 16. El botón flotante ocupa horas. | Abrir en Día, reunir vistas en un selector, dibujar divisiones dentro de cada día y retirar el botón superpuesto. La última hora debe quedar accesible. |
| Bitácora · P08 | Proyecto, contador cero, búsqueda, filtros, vacío y «Cargar 30 días más» ocupan casi toda la vista. | Una fila Buscar + Filtros con cantidad. Mover Proyecto al panel y mostrar solo filtros activos eliminables. Sin coincidencias ofrecer «Limpiar filtros» o, sin filtros, «Buscar días anteriores». Con datos agrupar por fecha local, hora y proyecto, extracto de dos líneas, indicador de edición y adjuntos compactos. Conservar borrador, visor y nota compartida. |
| Metas · P09 vs T6 | «Crear objetivo» y «+ Meta» duplican la misma acción. | En vacío una sola creación en contexto. Con datos, acción en cabecera, filas con realizado/objetivo, restante, estado con icono y pista de 8 px. Limitar relleno al 100 %, escribir el exceso. Reservar radial, ritmo, zona y racha para detalle. |
| Reportes · P10–11 | Cinco tarjetas de igual peso repiten ceros. Al desplazar, la cápsula fija corta los títulos de enfoque. | Separar controles y desplazamiento. Una línea de lectura con tres métricas, luego tendencia. Sin registros, rango y una sola acción para cambiarlo. |
| Acceso y Cuenta · P02, P12–13, S01, S03 | El ojo externo acorta la caja de contraseña respecto al correo, también en Perfil. En Cuenta ya conviven resumen activo y navegación. | Dar a `.input-with-action` el mismo borde y ancho total que al correo, entrada flexible sin borde interno, ojo de 48 px dentro, foco mediante `:focus-within`. Mantener autocompletado, error y revelado sin salto. Conservar el resumen en Cuenta y la distinción entre funcionamiento local y sincronizado. |

## Sistema visual

Seguir [DESIGN.md](../DESIGN.md) y los tokens existentes. Warm Parchment `#FFF8F2` / Charcoal Obsidian `#171411`. Copper Ember `#943B20` / `#FFAF91` para actuar, Mineral Sage `#315F4B` / `#A5D3B7` para selección y logro, Warm Ochre `#765000` / `#F7C464` para pausa y atraso. Error solo para fallos o borrado irreversible. Cero violeta, púrpura o magenta, funciones monetarias, degradados CSS o animaciones CSS infinitas.

Superficie plana, grupo low, campo lowest, navegación container, hoja high. Una agrupación por sección, separadores decorativos outline-variant, límites interactivos outline. Identidad de proyecto mediante franja de 4 px, símbolo y nombre. Estado con texto e icono. Fraunces en fechas de Bitácora, Source Sans 3 28/36 en títulos, 16/24 en filas y edición, IBM Plex Mono 600 para relojes con 8ch mínimos. Márgenes de 16 px, espacios de 8/12/24 px. Objetivos de 48 px, mínimo 44. Mantener rail desde 600 px y escritorio multicolumna.

## 1 · Timers y Agenda comparten una barra

Orden de lectura en móvil, de arriba abajo. Solo se desplaza el contenido central.

| Zona | Timers | Agenda |
|---|---|---|
| Cabecera | Timers · sincronización · reloj · perfil | Agenda · sincronización · reloj · perfil |
| Control | Lista / Pomodoro | Fecha · total · vista y semana |
| Contenido | Activos → Metas (1/4) → Favoritos → Hoy | Eje horario y bloques |
| Pie compartido | ¿En qué trabajas…?　▶ | ¿En qué trabajas…?　▶ |
| Navegación | Timers · Agenda · Bitácora · Metas · Reportes | Mismos cinco destinos |

**Integración.** En [App.tsx](../apps/web/src/App.tsx) sustituir en estas dos rutas móviles el FAB y la instancia separada de `LiveDock` por una única región en flujo antes de `.cw-bar`. Las otras rutas mantienen su dock. Medir la región con ResizeObserver para `--cw-dock-height`, avisos y foco. Contar el área segura una vez. Con diálogo modal ocultar la barra de fondo. No duplicar el campo bajo el teclado.

- **Reposo.** 64 px nominales, campo flexible, separación 8 px y ▶ de 48 px circular con nombre «Iniciar temporizador». Tocar ▶ llama directamente a `startTimer({description: '', exclusive: false})`. Mostrar «Sin descripción» solo como sustituto visual. Sin teclado ni hoja obligatoria. Pintar el reloj optimista y ofrecer «Editar». Desactivar repetición durante la petición. Un favorito activo enfoca su fila.
- **Con actividad.** En el mismo espacio, resumen «nombre · +N · hh:mm:ss», pausa/reanudación, lápiz «Describir otro» y ▶ «Iniciar otro». Priorizar el último reloj seleccionado, después el primero en orden estable. El nombre edita ese ID y +N abre la lista de todos. En 320 px o texto grande pasar el resumen a una segunda línea dentro de la misma región. Nunca confundir ▶ nuevo con reanudar, que lleva icono de pausa tachada o texto explícito. Cada fila del Deck mantiene Pausar/Reanudar y Detener separados.
- **Preferencia individual.** `store.startTimer` impone exclusividad cuando `allow_multiple_timers=false`. Con otro activo en ese modo, sustituir la acción por «Cambiar actividad» con aviso previo del efecto. En modo múltiple «Detener los demás» queda en opciones avanzadas, apagado por defecto.
- **Escribir.** Tocar el campo abre la hoja corta sobre el IME conservando cursor y borrador. Primera línea cerrar, descripción e Iniciar. Segunda línea «@ Proyecto», «# Etiquetas» y Más. Enter inicia si la lista está cerrada. Atrás cierra sucesivamente sugerencias, teclado y hoja. Cerrar un borrador nunca detiene una entrada. Reabrir restaura el texto. En Agenda ▶ registra ahora aunque se esté viendo otra fecha.
- **Autocomplete compartido.** Detectar @ o # al inicio o tras espacio hasta el cursor, ignorar correos y composición IME. Filtrar catálogo local sin distinguir acentos ni caja, recientes primero, máximo cinco filas visibles. Mostrar «Sin proyecto», marca y nombre para @, selección múltiple para #. Última fila «+ Crear proyecto “…”» o «+ Crear etiqueta “…”» solo con texto nuevo válido. Usar `saveCatalogItem`, resolver duplicados por ID y mantener consulta ante fallo. Al elegir, retirar solo el token, insertar chip removible y devolver el cursor. Un proyecto, limpiar tarea incompatible, etiquetas únicas. Texto sin confirmar queda literal. Listbox con combobox, flechas, Enter, Escape y anuncio del resultado. Mantener la opción enfocada visible sobre el IME.
- **Estado local.** Un único borrador por cuenta y contexto. Serializar cambios por ID, remapear `tmp-*` al ID confirmado también en la hoja, conservar operaciones pendientes y mostrar rechazo con reintento. No enviar un PATCH con ID provisional al servidor.

### Hoja activa

Arriba tiempo transcurrido y descripción editable, después asignaciones. «Ajustar duración» despliega Inicio / Fin, atajos, dial y alternativa manual. Pie estable con Pausar o Reanudar y Detener. «Descartar» separado, con confirmación que identifica el reloj. Guardar metadatos mediante `updateEntry`. Cerrar mantiene el reloj. Detener ofrece Deshacer. Descartar usa `deleteEntry` y restauración desde papelera como entrada detenida. Si otro dispositivo ya terminó, refrescar y abrir el registro existente.

1. **Ajustar al último fin** propone como inicio el mayor fin registrado anterior o igual al inicio actual de esa cuenta. Excluir planes, eliminados y la propia entrada. Consultar historial si la caché es parcial. Mostrar fecha, hora y diferencia antes de aplicar. Sin candidato, deshabilitar con motivo. Avisar de solapes sin recortarlos. Editar solo el primer segmento, respetando su fin.
2. **Redondear fin** propone el múltiplo anterior de 5 o 15 minutos según el dial, en la zona elegida. Ejemplo, 17:38 → 17:35 o 17:30. Congelar la propuesta y confirmar «Detener a las 17:35». Impedir futuro, duración nula o cruzar el comienzo del último segmento. En pausa usar el último fin efectivo y reservar correcciones del fin para después de detener. Cancelar deja el tiempo intacto.
3. **Contrato de tiempo.** [El modelo](../crates/tracker-core/src/models.rs) solo admite editar el fin de entradas completadas. Para detener con hora usar `POST /timers/{id}/stop` con `{at: ISO_UTC}`, admitido por [Rust](../crates/tracker-server/src/routes/entries.rs). Extender `timerAction`, API, cola y motor local para usar ese mismo instante. Corregir la proyección optimista de `updateEntry` que hoy reduce una entrada completada a un segmento al cambiar horas. Nunca sumar pausas.
4. **Dial.** [TimeRangeField](../apps/web/src/components/dials/TimeRangeField.tsx) desplaza un tirador hacia los números y [DialTicks](../apps/web/src/components/dials/DialFace.tsx) omite los cubiertos. Reservar pista exterior para el extremo seleccionado y mantener numerales a ≥28 px del centro del tirador más medio alto del texto. En colisión dibujar el extremo inactivo como marca fina en la pista y cambiar de extremo mediante Inicio / Fin de 48 px. Nunca suprimir números. Arrastre directo, ajuste 5/15, entrada exacta al minuto, fecha y zona visibles.

## 2 · Lista | Pomodoro

Dos pestañas de igual ancho bajo Timers, indicador salvia, flechas y Home/End para mover foco, Enter para activar. Mantener scroll y selección al volver. En Lista, «Metas (1/4)» significa cumplidas de las vigentes. Pulsar despliega barras compactas y acceso a Metas. Recordar plegado y omitir la banda sin objetivos.

**Pomodoro.** Anillo SVG de 216–280 px con trazo de 12 px, fondo neutro y extremos redondos. Centro «Enfoque · 1/4», 25:00 y siguiente descanso. Cobre durante enfoque, salvia en descanso corto o largo, ocre al pausar. 25/5, 50/10, 45/15 y Personalizar (minutos enteros positivos, descanso largo predeterminado de 20 min cada cuatro bloques). Tocar «Iniciar enfoque» usa el borrador y crea un reloj normal vinculado. El ▶ del pie sigue iniciando una actividad libre. Diferenciar ambos nombres accesibles.

- Listo → enfoque → descanso corto tras bloques 1–3 o largo tras el 4 → listo. Ofrecer iniciar u omitir descanso. El siguiente enfoque requiere acción explícita. No registrar descansos. Pausar congela el anillo, reanudar conserva lo acumulado. Detener antes guarda tiempo real sin incrementar el ciclo. Descartar cancela el bloque. Otras entradas no avanzan el anillo.
- Un ciclo guiado por cuenta, visible desde cualquier dispositivo, compatible con varios relojes libres. Mostrar resumen de los demás con acceso a Lista. Usar `restante = max(0, objetivo − elapsedMs(entrada))`. Recalcular desde segmentos al volver, sin descontar segundos de un contador mutable. No reutilizar como cierre automático las intenciones locales de [focus.ts](../apps/web/src/features/deck/focus.ts), que solo avisan.
- **Contrato nuevo propuesto.** `POST /api/v1/pomodoro/start` recibe `{block_id, focus_seconds, short_seconds, long_seconds, entry}`. Devolver `{session, started, stopped}`. `GET /api/v1/pomodoro` devuelve sesión vigente o última transición. Persistir cuenta, ciclo, índice, fase, ID de entrada, duraciones, vencimiento UTC y versión. Inicio y entrada en la misma transacción. Clave única por cuenta y bloque, reintento devuelve el original. Ante segundo bloque distinto activo, 409 y abrir el existente.
- **Cierre fiable.** En servidor, calcular vencimiento desde inicio del tramo abierto + tiempo pendiente. Actualizarlo en pausa, reanudación o corrección, incluidas órdenes Wear y sincronización. Al arrancar y cada segundo procesar vencidos con índice por fecha. Dentro de transacción releer versión y estado, cerrar **esa misma entrada** en el instante debido, incrementar una vez y publicar por sincronización normal. Resolver vencimientos antes de aceptar acciones tardías. Un cierre manual, exclusivo o borrado invalida el trabajo pendiente. Nunca crear una segunda entrada al sonar.
- **Sin conexión.** Guardar bloque y eventos con sus instantes e ID estable en cola duradera. Reproducir en orden y conciliar contra la versión remota antes de cerrar. En modo solo local persistir y corregir al despertar, sin prometer sincronización. Si falta soporte del servidor mostrar el límite antes de iniciar. Avisos independientes para enfoque, descanso y vibración, optativos. Pedir permiso al activarlos. Reprogramar o cancelar al pausar, sincronizar o salir. Una notificación por transición y dispositivo, sin repetir avisos vencidos al reabrir.

## 3 · Agenda

**Cabecera.** «Martes, 15 dic» a la izquierda, total único del día a la derecha. Segunda línea «L 14 · M 15 · X 16 · J 17 · V 18 · S 19 · D 20», letra sobre número. Siete botones de ancho igual, pastilla salvia y `aria-selected` en el elegido, punto cobre y `aria-current="date"` en hoy. A 320 px reducir solo los márgenes de la tira a 6 px para 7 × 44. Respetar inicio de semana configurado. Deslizar sobre la tira cambia semana, también ofrecer anterior, siguiente y Hoy. Sin carrusel automático.

**Vista.** Separar extensión Día / 3 días / Semana de la opción Plan y real dentro de «Vista». Conservar Lista y Parte de horas. [Calendar](../apps/web/src/features/calendar/Calendar.tsx) mantiene fecha ancla, filtros y selección. Pasar a [WeekGrid](../apps/web/src/features/calendar/WeekGrid.tsx) uno, tres o siete días. Bajo 600 px abrir Día salvo preferencia explícita. Cambiar fecha conserva la hora visible. Primera apertura de hoy sitúa ahora en el tercio superior.

**Eje.** 64 px/h, margen horario de 48 px. En [app.css](../apps/web/src/styles/app.css) el fondo opaco de `.cal-day[data-today]` cubre el patrón del padre. Dibujar líneas de 1 px por hora dentro de cada día sobre su fondo, bajo los bloques, sin eventos de puntero. Línea cobre de 2 px, punto y hora actual por encima, solo hoy. Adaptar a días de 23/25 horas. Mantener distribución de solapes por concurrencia, plan discontinuo y real sólido con iconos.

**Un toque en hueco** abre creación con día y hora tocados ajustados a 15 min, fin inicial +30 min editable, Registro o Plan según carril. Guardar explícitamente. No crear al terminar un desplazamiento. Mantener arrastre, redimensión, edición exacta, teclado y acción accesible para intervalos breves. Seleccionar un bloque abre su entrada en contexto.

## 4 · Reportes

1. **Eliminar la superposición.** Mover `.report-bar` fuera del panel desplazable de métricas. En móvil usar dos filas en la ruta de altura disponible, `auto minmax(0,1fr)`. Barra opaca estática, cuerpo con `overflow-y:auto`, sin segundo scroll vertical en main ni z-index compensatorio. La cabecera conserva Semana / Mes / Año y debajo ‹ 14–20 dic ›, zona, Filtros (n) y exportar. Permitir salto de línea. Con poca altura condensar a rango, zona y filtros, llevando periodo al selector. Mantener rango personalizado y umbral visible en el detalle.
2. **Primer vistazo.** Un grupo con Total registrado, Promedio diario y Racha. Total = `report.totalLogged`, incluir tiempo único aparte si hay solapes. Promedio = total / días locales transcurridos del rango, contando días sin registros y hoy, excluyendo fechas futuras. Sin denominador mostrar «—». Racha = `report.streak.current` con su definición visible. Mostrar el comienzo del gráfico en el primer viewport de 390 × 844 con tamaño normal y datos.
3. **Explorar.** Reutilizar [StackedBars y Heatmap](../apps/web/src/features/reports/Charts.tsx). Barras diarias por proyecto con separadores de superficie, mes con marcas espaciadas, año agregado por mes con acceso a días. Tocar o enfocar revela fecha, total y desglose. Debajo, barras horizontales de proyecto con nombre, duración y proporción sobre la suma registrada, incluida la categoría sin proyecto. Abrir proyecto → tarea. Etiquetas en sección independiente, no aditivas.
4. **Profundizar.** Enfoque continuo ≥30 min ajustable, unión de tramos válidos, plan frente a real sin duplicar intersecciones y «Sin plan» cuando corresponda. Después, mapa 7 × 24 plegado, cinco niveles discretos, distinguir cero de dato ausente, encabezados fijos y tabla accesible. CSV/JSON conserva rango, filtros, zona y unidades. Cambiar tema repinta las gráficas.

## 5 · Movimiento y respuesta táctil

Aplicar tokens de [M3 Expressive](../apps/web/src/styles/m3-expressive.css). Las parejas numéricas indican amortiguación y rigidez para una implementación con resorte. En web usar la curva equivalente del token.

| Gesto | Geometría | Duración, curva y resorte |
|---|---|---|
| Presionar y soltar | Escalar solo la tinta a 0.97, conservar área táctil y foco | spatial-fast · 200 ms · (.2,.9,.3,1.12) · 0.72/1200 |
| Barra ↔ resumen, indicador de pestaña | Interpolar desde posición actual, desplazar indicador sin mover etiquetas | spatial · 360 ms · (.22,.8,.25,1.08) · 0.8/500 |
| Reloj | Grupo 20→16 px al activar, 12 al pausar. Acción 28→16→8 px según reposo, marcha, pausa o presión | spatial · 360 ms, mismo resorte |
| Hoja corta ↔ expandida | Arrastre 1:1 y asentamiento desde velocidad actual | spatial-slow · 500 ms · (.25,.75,.25,1.04) · 0.86/260 |
| Tinta, opacidad | Cambio sin rebote | effect-fast 120 ms / effect 200 ms · (.2,0,0,1) |

Interrumpir desde el valor visible. Con `prefers-reduced-motion: reduce` o animaciones del sistema desactivadas, aplicar estado final de inmediato, también en SVG y transiciones nativas. El anillo actualiza su fracción desde tiempo real. Sin pulsos, dígitos animados ni entradas repetidas al sincronizar.

### Android

El puente en desarrollo ya expone `triggerHaptic(style)` → comando Tauri `haptics_trigger` → plugin Kotlin `HapticsPlugin` registrado desde Rust como el puente Wear. Usar la vista raíz de MainActivity en el hilo UI, sin reemplazar la actividad ni tocar sus cambios locales. Conservar el enum cerrado y añadir solo `drag` en TypeScript, Rust y Kotlin. La tabla define eventos de UX. Traducir toggle/select/detent a light, hold a warning, reject a error y bell a pomodoro. Conservar confirm y tick. [Constantes Android](https://developer.android.com/reference/android/view/HapticFeedbackConstants) mediante [View.performHapticFeedback](https://developer.android.com/develop/ui/views/haptics/haptic-feedback), sin ignorar preferencias del sistema.

| Evento, una vez por acción | kind | Android |
|---|---|---|
| Inicio libre, favorito, inicio de enfoque, reanudar, detener, guardar o crear catálogo aceptado | confirm | CONFIRM, API 30+ |
| Pausar o cambiar estado de filtro | toggle | SEGMENT_TICK, API 34+ |
| Elegir @proyecto o #etiqueta, día, pestaña, periodo o preset | select | SEGMENT_TICK |
| Comenzar arrastre de hoja, dial o bloque | drag | GESTURE_START, API 30+ |
| Alcanzar posición estable de hoja o marca de 15 min | detent | SEGMENT_TICK |
| Cruzar marca de 5 min fuera de cuarto de hora | tick | SEGMENT_FREQUENT_TICK desde API 34, CLOCK_TICK desde API 21 |
| Pulsación larga que activa movimiento o menú | hold | LONG_PRESS |
| Validación rechazada, acción fallida o descarte confirmado | reject | REJECT, API 30+ |
| Fin de enfoque o descanso con aviso háptico activo | bell | VibrationEffect.createWaveform, API 26+, tiempos en ms [0,45,80,45,80,95], repetición −1 |

Prioridad de 15 sobre 5, una marca por cambio, mínimo 45 ms entre pulsos de arrastre en el dial, por encima del límite general de 18 ms. No vibrar al escribir, cada segundo, en sincronización ni al cancelar. Una selección que crea usa solo confirm. Antes de API 34 usar CLOCK_TICK para segmentos, antes de 30 usar CLOCK_TICK para confirm/drag y LONG_PRESS para reject. Si la vista deniega el efecto, respetarlo. Solo la campana personalizada requiere VIBRATE, comprobar vibrador, preferencias y política de interrupciones. En segundo plano delegar el patrón al canal de notificación habilitado, sin duplicarlo en primer plano. Web sin puente y con permiso/preferencia usar `navigator.vibrate?.(10)` tras gesto o `[40,70,40,70,80]` para campana permitida. Escritorio o API ausente, salida silenciosa. Nunca bloquear la operación.

## 6 · Cuatro frentes paralelos para Opus 5.5

Rutas relativas al repositorio. W = `apps/web/src`, D = `apps/desktop`, T = `apps/desktop/src-tauri`, A = `apps/desktop/src-tauri/gen/android/app`, C = `crates`. Cada lista es exclusiva. Las llaves enumeran archivos concretos. Un archivo nuevo pertenece al mismo frente que su importador salvo los contratos indicados.

| Frente | Archivos propios | Entrega |
|---|---|---|
| A · Android | W/lib/haptics.ts, D/android-bridge/HapticsPlugin.kt, A/src/main/java/dev/chronoweave/tracker/HapticsPlugin.kt, A/src/main/AndroidManifest.xml, A/proguard-rules.pro, T/src/{haptics,lib}.rs, T/capabilities/default.json, D/README.md, W/lib/haptics.test.mjs | Puente, copia reproducible, canal y permisos de avisos, adaptación web. Preservar Wear y MainActivity. |
| B · Interacción | W/App.tsx, W/features/deck/{Deck,ExpressBar,ExpressComposer,ActiveTimerSheet,Pomodoro}.tsx, W/features/deck/{focus,mentions,pomodoro}.ts, W/components/{Sheet,AssignPicker,EntryEditor}.tsx, W/components/dials/{TimeRangeField,DialFace}.tsx, W/components/dials/useDialDrag.ts, W/styles/{dials,express}.css, W/features/deck/{mentions,pomodoro}.test.mjs | Propietario del shell, barra, IME, estados, dial y movimiento de hoja. Importar express.css desde ExpressBar. |
| C · Vistas y pulido | W/features/calendar/{Calendar,WeekGrid}.tsx, W/features/calendar/layout.ts, W/features/reports/{Reports,Charts}.tsx, W/features/journal/Journal.tsx, W/features/goals/Goals.tsx, W/features/auth/AuthScreen.tsx, W/features/account/ProfileTab.tsx, W/styles/{app,views,account}.css, W/lib/analytics.ts, tests/e2e/mobile-views.spec.ts | Retirar FAB de Agenda móvil. Controles de vistas, cuadrícula, reportes, contraseñas y estilos compartidos. No redefinir selectores nuevos de B. |
| D · Tiempo y persistencia | W/lib/{api,store,types,timer,localBackend,normalize,storage}.ts, C/tracker-core/src/{api,models,sync}.rs, C/tracker-storage/src/{lib,entries,pomodoro,sync}.rs, C/tracker-storage/src/schema.sql, C/tracker-server/src/{lib,main}.rs, C/tracker-server/src/routes/{mod,entries,pomodoro}.rs, C/tracker-server/tests/pomodoro.rs, T/src/local_engine.rs, W/lib/timer.test.mjs | Migración aditiva y esquema nuevo, cierre idempotente, temporización y reconciliación local/remota, pruebas de concurrencia. |

**Acuerdos antes de integrar.** A conserva `triggerHaptic(style): void` y añade `scheduleBell({id, at, phase} | null): Promise<void>`. D exporta desde store `startPomodoro(input)`, `refreshPomodoro()`, `useApp().pomodoro` y `stopTimer(id, at?: string)`. B consume estos contratos y es único dueño del pie y `--cw-dock-height`. C reserva espacio con esa variable, sin crear otra barra. Mantener los tokens compartidos intactos. No editar archivos de otro frente, lockfiles ni dependencias en paralelo. Integrar A y D, después B y C. Si se requiere otro archivo, asignarlo a un único propietario antes de editar.

## Pruebas de salida

- [ ] Repetir P y S en S24, ambos temas y teclado abierto. Comparar 320/390/768/820/1024/1440 px, zoom 200 %, colores forzados y movimiento reducido. Objetivos ≥44 px, texto 4.5:1, controles 3:1, foco de 3 px con separación de 2 px. TalkBack anuncia cambios de estado, nunca cada segundo.
- [ ] Desde cada ruta iniciar en un toque, doble toque rápido produce una entrada. Con A en marcha y B pausado crear C, etiquetarlo, cambiar proyecto, parar C y deshacer. Comprobar IDs, orden, segmentos, suma y tiempo único. Repetir sin red y con rechazo.
- [ ] Validar 16:38–17:38, medianoche, horas repetidas y omitidas, corrección con pausas, 24 líneas en un día normal y desplazamiento hasta el último bloque. En Reportes, desplazar y enfocar cada control sin intersección con la barra.
- [ ] Simular cuatro bloques, pausa y reanudación desde otro dispositivo, cierre de app, reinicio de servidor, dos clientes y reintento de cola. Exactamente cuatro entradas completas, cero descansos registrados y un aviso por transición habilitada. Verificar también permisos denegados y vibración desactivada.
