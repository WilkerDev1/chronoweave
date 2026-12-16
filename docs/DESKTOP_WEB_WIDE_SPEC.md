# ChronoWeave · Escritorio y navegador ancho

## Contrato de integración

- Desde 960 px CSS, activar con la misma consulta reactiva en los tres frentes. Por debajo, conservar DOM, estilos, foco y gestos actuales, incluido el tramo 900–959. Separar preferencias de escritorio en storage.getUi/setUi. Al redimensionar, mantener borradores, filtros y relojes.
- Rutas relativas a apps/web/src. Cada frente modifica exclusivamente sus archivos. Consumir componentes, tokens, almacén y operaciones existentes sin cambiar sus contratos. D2 y D3 detectan el ancho localmente y funcionan sin props nuevas de App.
- Parchment y Obsidian según DESIGN.md. Copper Ember para ejecutar, Mineral Sage para selección y logro, Warm Ochre para pausa o retraso, rojo para error o eliminación. Identidad de proyecto con marca y nombre. Cero violeta, púrpura, magenta, degradados CSS, animaciones infinitas, facturación, importes, miembros o clientes.
- Source Sans 3, tablas body-medium, relojes IBM Plex Mono 600 tabular. Controles ≥44×44, foco 3 px separado 2 px, contraste de texto 4.5:1 y límites 3:1. Movimiento reducido instantáneo. Separar con líneas finas y aire, sin tarjetas anidadas.
- Márgenes laterales 24 px hasta 1199 y 32 px desde 1200. Ancho útil completo en Agenda y Reportes, min-inline-size 0 en columnas flexibles. Solo cuadrícula, tablas y mapa de calor admiten desplazamiento horizontal. Si falta espacio, envolver herramientas antes de recortar texto.

## D1 · Navegación y temporizador persistente
**Propiedad exclusiva** — App.tsx, DesktopTimerBar.tsx (nuevo), styles/app.css. Limitar reglas nuevas al escritorio y al shell.

- .shell en dos columnas, --rail de 216 px y área flexible. Desde 1200 iniciar expandida, antes iniciar en carril de 88 px. Botón con aria-expanded y nombre dinámico, recordar elección. Carril con iconos, nombres accesibles y etiquetas al enfocar o apuntar.
- REGISTRO · Timers (deck), Agenda (calendar), Bitácora (journal). ANÁLISIS · Reportes, Metas. GESTIÓN · Catálogo, Ajustes, Cuenta. Conservar rutas, diálogo de ajustes, aria-current y salto a main. Mantener accesibles sincronización, Wear y sesión.
- Una banda de 72 px mínimos en .shell-body antes de .shell-main, visible en todas las rutas autenticadas. Integrar utilidades de TopBar en la navegación y evitar duplicar LiveDock, ExpressBar o FAB equivalente. Conservar acciones distintas y zonas de arrastre de ventana.
- De izquierda a derecha, campo flexible «¿En qué trabajas?», «+ Proyecto», «# Etiquetas», chip «25m», HH:MM:SS, acción cobre de 48 px y selector +N. Separación 8 px. En ancho reducido compactar selectores con icono y contador, manteniendo nombres accesibles.
- @proyecto y #etiqueta abren sugerencias con flechas, Enter y Escape. Convertir solo coincidencias confirmadas en IDs, sin duplicar etiquetas. Proyecto único con búsqueda, «Sin proyecto» y «+ Crear». Etiquetas con búsqueda, casillas y creación. Seleccionar al crear. 25m activa o desactiva Pomodoro antes de iniciar.
- ▶ redondo inicia el borrador una vez. En marcha mostrar descripción y tiempo real del seleccionado, ■ con radio lg detiene solo ese ID y ofrece Deshacer. +N cuenta los demás y lista todos con estado, tiempo, pausa/reanudación y «Nuevo temporizador». Permitir otro inicio también con un único activo mediante el nombre del seleccionado. Mantener selección al navegar y recalcular al despertar.

## D2 · Agenda, Metas y edición contextual
**Propiedad exclusiva** — features/calendar/**, incluidos Calendar.tsx, WeekGrid.tsx y nuevos CalendarGoalsAside.tsx y CalendarPopover.tsx. En styles/views.css solo reglas bajo .cal-desktop desde 960 px, incluido el portal.

- Retirar el límite de ancho de .page.calendar.cal-desktop. Fila superior de 56 px mínimos con «‹ Esta semana · S51 ›», Total semanal, segmentos Semana | Día | Split | Lista | Tabla y botón Metas. Calcular fecha y semana reales. Conservar Hoy, zoom y filtros. Reutilizar view, spanWide, splitWide y anchor. El total semanal excluye planes incluso en Día.
- Cuadrícula flexible con eje fijo de 56 px, cabeceras alineadas y siete columnas minmax(96px, 1fr). 64 px/h iniciales, ajuste de 15 min y edición al minuto. Mantener solapes, teclado, arrastre, redimensionado, medianoche y cambios de hora. Split separa registrado y planificado por día.
- Desde 1180 px ofrecer Metas junto a la semana, ancho 320 px y separación 16 px. Mostrar solo si quedan ≥728 px para eje y días. A 1440 con lateral de 216 y márgenes de 32 quedan 824 px. Al plegar, retirar columna y hueco. Ocultar control y panel por debajo de 1180. Restaurar preferencia al recuperar espacio.
- Metas diarias y semanales activas con anillo SVG, nombre, período, tiempo/objetivo, restante o excedente y estado con símbolo. Reutilizar cálculo de Metas y limitar el arco a 100 %. «+» abre creación de meta, también en vacío.
- En WeekGrid, clic o Enter en borrador o bloque abre CalendarPopover. Distinguir clic de arrastre finalizado. Diálogo no modal de 352 px, superficie high, sin velo, a 8 px del bloque. Invertir lado si falta espacio, limitar a 12 px del viewport y recolocar al desplazar o redimensionar. Desplazamiento interno si falta altura.
- «Registrar tiempo», «Editar registro» o «En marcha». Descripción, «+ Proyecto» y «# Etiquetas» con búsqueda y «+ Crear», fecha, inicio, fin y duración calculada. Mantener tipo e ID. En marcha, fin abierto y duración viva, guardar cambios sin detener. Validar intervalo antes de «Guardar · 1h 15m ↵».
- Enfocar descripción. Escape cierra primero el selector, después el diálogo y devuelve foco al origen. Enter guarda fuera de sugerencias. Conservar cambios ante error. «Editor completo» abre openEditor para notas y adjuntos, transfiriendo el borrador compatible o guardando cambios válidos antes de abrir por ID, sin duplicar entradas.

## D3 · Reportes de ancho completo
**Propiedad exclusiva** — features/reports/**, incluidos Reports.tsx y nuevos DetailedTable.tsx, WeeklyMatrix.tsx y reports-desktop.css importado localmente. Acotar a .reports-desktop desde 960 px.

- Pestañas horizontales Resumen | Detallado | Matriz semanal con aria-selected, flechas, Inicio/Fin y Enter. Debajo fijar «‹ Esta semana · S51 ›», zona, Proyecto, Etiqueta, Descripción y Exportar al extremo derecho. Conservar selector de períodos, filtros y posición al cambiar de pestaña.
- Una fuente filtrada para pantallas y CSV/JSON. Aplicar descripción por subcadena sin distinguir mayúsculas antes de buildReport, también en actividad y exportación. Evitar api.exportCsv sin filtros cuando haya búsqueda. Incluir zona, rango y unidades, excluir adjuntos y credenciales.
- Resumen abre con una banda de cuatro columnas iguales. Total registrado (totalLogged, indicar uniqueLogged si hay solape), Promedio diario (total / días del rango), Enfoque profundo (umbral ajustable inicial 30 min), Racha (report.streak.current).
- Debajo, columnas 3fr / 2fr con 16 px de separación y altura alineada de 280–320 px. Izquierda, barras diarias apiladas por proyecto. Derecha, anillo por proyecto o barras por etiqueta con aviso de totales no aditivos. Leyenda con valores y alternativa tabular. Apilar si el ancho útil baja de 800 px.
- Desglose desplegable a todo lo ancho por proyecto → tarea con duración y porcentaje. Mantener mapa de calor, comparación con plan y evidencia accesibles después del desglose. Usar marcas de proyecto del tema y redibujar al cambiarlo.
- Detallado ocupa todo el ancho. Filas de 48 px mínimos, Descripción flexible, Duración alineada a derecha, Proyecto, Etiquetas, Hora | Fecha. Encabezados ordenables con aria-sort y desempate por ID. Clic o Enter edita en fila, Enter guarda, Escape revierte. Recalcular tras guardar y conservar foco.
- Matriz semanal con Proyecto fijo, lunes a domingo fechados y Total a la derecha. Una fila por proyecto, incluir «Sin proyecto» y pie de sumas. Para rangos amplios, una matriz por semana con días externos atenuados y excluidos. Dividir intervalos por medianoche local, sumar sin redondear y formatear al mostrar. Excluir planes.

## Criterios de aceptación

- Comparar con la versión previa a 320, 390, 768, 820, 899, 900 y 959 px. Probar 960, 1024, 1179, 1180, 1200, 1440×900 y 1920×1080 con ambos laterales, temas, teclado, lector, alto contraste, movimiento reducido y zoom 200 %.
- Verificar dos relojes simultáneos al navegar, edición en ambos bordes y última hora, selectores sin recortes, foco visible y ninguna acción oculta por barras. Probar vacío, nombres largos, desconexión y rechazo de guardado.
- Con los mismos filtros y corte temporal, conciliar Total registrado, suma del detalle recortado al rango, pie de matrices y exportación. Incluir solapes, etiquetas múltiples, cambio de día y horario estacional.
