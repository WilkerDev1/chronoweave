# Toggl Focus: primera inspección

## Alcance y evidencia

Inspección de la sesión autenticada de Brave en `focus.toggl.com`, Timer/Calendar semanal en modo Split. No se inspeccionó el backend de Toggl ni se extrajeron credenciales. Bundle público adquirido: `https://assets.focus.toggl.com/assets/index-BmokprF2.js`. REA 6.4.0 lo analizó como texto inerte, sin ejecutarlo.

Evidence REA: `ev_ea14346d915921b9fefa86b0e814e7765c3905b76afdf11c80d23b77d15f8ce6`. El resumen con hashes está en `evidence/rea-summary.json`; el resultado completo local es `evidence/javascript.json` (180 MB, excluido de Git). REA leyó 5.821.287 bytes, visitó 1.525.420 nodos AST, produjo 1.366 hallazgos y no tuvo fallos de parseo. El contador `modules=0` significa que el artefacto minificado no expuso módulos recuperables por ese mecanismo; no implica que la app carezca de módulos. No se adquirieron todos los chunks lazy del producto.

## DOM y composición observados

| Superficie | Evidencia observable | Consecuencia para la réplica |
|---|---|---|
| Navegación | Rail oscuro + sidebar; Timer, Reports, Projects y Tasks | Separar shell de features; copiar geometría, no añadir pantallas fuera de alcance |
| Timer Bar | Descripción, Project or task, Tags, Duration to log, Start timer y switch Timer | Descripción y duración son inputs; botones/popup/switch tienen semántica accesible |
| Modo manual | Switch Timer desactivado cambia placeholder a What have you done? y botón a Log time | Dos acciones, mismo contexto de descripción y catálogo |
| Project picker | Dialog con combobox, lista Suggestions, No project, NO CLIENT, proyectos, favoritos y tareas | Filtrar por texto y agrupar por cliente; selección de tarea exige proyecto |
| Working expandido | Show/Hide tasks in Working, contador 1 task y tarea anidada visible | Mantener estado de expansión independiente de selección |
| Crear proyecto | New Project, NAME, color, CLIENT, PRIVACY y Create project | Modal accesible y asignación de color/cliente; la UI local personal no necesita paywall |
| Calendario | Days shown: 5 Days; Calendar/Split/List/Timesheet; Zoom out/in | Estado de vista/escala; los modos no implementados no deben aparentar funcionalidad |
| Sumarios | Logged/Planned semanal y cociente diario | Agregaciones de ambas clases de entrada |
| Evento | data-time-entry-id en contenido y data-toggl-calendar-event-id en wrapper absoluto | Identidad estable separada de texto; geometría derivada de fechas |
| Resize | Dos handles, top/bottom, cursor-ns-resize, 8px de alto y ancho 70% | Bordes de interacción propios, no confundir click de editor con resize |
| Color | Proyecto Art: --data-exact #bf7000; fondo oscuro rgb(65,31,0), texto rgb(222,145,64) | Guardar HEX base y derivar tokens de fondo/texto/borde |
| Editor de entrada | LOGGED, descripción, Tags, fecha, dos horas, Duration y More options | Editor equivalente como alternativa al drag; algunas acciones dependen de campos requeridos en esta cuenta |

Los IDs Radix cambian entre montajes: no usarlos como selectores persistentes. Selectores semánticos y atributos data de eventos sí se verificaron. La sesión contiene un popover de advertencia para pantallas pequeñas que no necesariamente está visible: presencia DOM no equivale a visibilidad.

## Estado y eventos recuperados del código

Se revisaron fragmentos del mismo artefacto analizado por REA, guardados en `evidence/calendar-source.txt` y `evidence/bundle-fragments.json`. Los offsets siguientes son posiciones de texto en el bundle, no direcciones de código nativo.

- Cerca de offset 3.400.705: estado de deltas `{resizeTop:0, resizeBottom:0, days:0, y:0}` y nuevo evento `{id:'new-event',start,end,column,deltas,disabled,alwaysOnTop}`.
- `v$` aplica desplazamiento de días y minutos; cuando solo se mueve el evento, calcula el fin conservando la duración original. Cuando se redimensiona, modifica el extremo correspondiente.
- `Ltn` transforma desplazamiento vertical usando `minutesPerPixel` y `deltaPrecision`, redondea a la precisión vigente y evita que un borde cruce el otro. La precisión exacta cambia con configuración; los gestos probados no establecen todos sus valores.
- `Itn` registra mousemove/touchmove, mouseup/touchend/touchcancel, scroll y Escape. Compensa el scroll durante resize y elimina listeners al terminar/cancelar. Escape llama la ruta de cancelación.
- El contexto de drag declara onDragStart/onDragMove/onDragEnd/onDragCancel. Esto es evidencia de código disponible; no prueba cada rama de ejecución.
- El render usa posición absoluta, top/height y left/width. Los tiempos originales se transforman a geometría; no deben persistirse píxeles en SQL.

Se observan rutas literales de time-entries en el bundle, pero no se capturaron cuerpos de requests autenticados. Brave está conectado por extensión sin CDP loopback expuesto. Los tipos del modelo local son decisiones de implementación, no afirmaciones sobre el esquema privado de Toggl.

## Prueba funcional controlada

Se creó exactamente una entrada `[TEST] REA calendar inspection`, sin proyecto, en modo manual con una hora. No se crearon proyectos/tareas ni se alteraron entradas existentes.

1. Creación: Logged cambió de 1h a 2h. Wrapper de test: top 1292px, height 60px (escala observada: 60px/hora).
2. Movimiento vertical 60px hacia arriba: top 1230px, height 60px. La duración se conservó; el comienzo se ajustó a la precisión de la cuadrícula.
3. Resize inferior +30px: height 90px y duración visible 1h 30m; Logged cambió a 2h 30m.
4. Resize superior +30px: top 1260px, height 60px y duración 1h; Logged volvió a 2h.
5. Movimiento horizontal a martes: lunes volvió a 1h y martes mostró 1h, sin cambiar duración.
6. Recarga completa: la entrada siguió en martes. El editor mostró 9:00 PM a 10:00 PM. Eso verifica persistencia visible tras reload, no revela el payload ni el mecanismo privado del servidor.

El modo Timer original se restauró. **La entrada de prueba permanece el martes 13, de 9:00 PM a 10:00 PM**, con el prefijo [TEST], para poder revisar la evidencia. No se la eliminó mediante una operación cuyo carácter reversible no fue confirmado en el producto. No hay cronómetro de prueba en curso.

## Capturas

- `screenshots/calendar.jpg`: calendario antes de prueba.
- `screenshots/project-picker.jpg`: selector con proyecto Working expandido.
- `screenshots/test-resize.jpg`: resize inferior y sumarios actualizados.
- `screenshots/test-persisted.jpg`: editor tras recarga con horas persistidas.
- `screenshots/calendar-after-test.jpg`: vista restaurada después de las pruebas.

Estas capturas contienen datos visibles de la cuenta del usuario: conservar localmente, no publicar como fixtures públicos.

## Límites y siguientes verificaciones

No se afirmará reconstrucción 1:1 completa a partir de este primer paso. Se verificaron un flujo manual y gestos de calendario, más UI/estado declarado en el bundle. Falta cubrir timer activo creciendo, autocompletado, tags en creación real, precisión bajo otras escalas, DST, solapamientos y cambios en dos pestañas. Esos casos servirán para comprobar la aplicación en la siguiente etapa. Captura de red autenticada y estado privado en memoria permanecen sin acceso directo; no son necesarios para adoptar un backend propio, pero no deben presentarse como ya inspeccionados.
