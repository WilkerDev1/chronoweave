# Wear OS — Análisis de coherencia, usabilidad y accesibilidad (Backlog)

> **Origen:** Recorrido en hardware real (Wear OS Flagship W2, `v0.2.0-rc5`, 2026-12-16) + feedback directo de uso real («es fácil perderse o no saber exactamente dónde estás parado»).
> **Estado:** Guardado para una iteración futura de UX en `apps/wear-os/` (no bloquea `v0.2.0-rc5`).

---

## 1. Lo que ya funciona a simple vista

- **Cronógrafo principal (Página 0):** la jerarquía visual se entiende al instante — hora en grande al centro, pausa/reanudar a las 6, marca a las 4 y ajuste de inicio `↺` a las 8.
- **Indicador de páginas del pager:** los 3 puntos inferiores comunican bien en cuál de las 3 páginas principales estás.
- **Ajuste de inicio (`±1 / ±5 min`):** la pantalla más clara e intuitiva de toda la app del reloj.
- **Estados vacíos en Proyectos y Etiquetas:** explican con claridad que no hay elementos sincronizados todavía.
- **Accesibilidad en el cronógrafo:** hora, pausa, marca, ajuste y la pulsación larga de marcar ya están correctamente etiquetados para lector de pantalla.

---

## 2. Fricciones detectadas (donde es fácil perderse)

1. **Paradas del bisel/corona sin orientación:**
   - El bisel recorre `Inicio rápido → relojes activos → + Nuevo → Más`, pero no indica en qué parada estás ni hacia dónde lleva el siguiente giro.
   - **Inicio rápido** comparte el mismo disco grande que **Pausa**: un giro de más hace que el siguiente toque arranque otro temporizador sin querer.
   - Cuando hay un reloj activo, favoritos, proyectos y etiquetas desaparecen del bisel y solo reaparecen entrando en `+ Nuevo`.
2. **Puertas ocultas en Detalle y El Hilo del día:**
   - **Clasificar** (Proyecto → Etiquetas → Título → Nota) no tiene indicador ni leyenda en Detalle: se entra tocando el título o girando el bisel, pero nada en pantalla lo anuncia.
   - En **El hilo del día**, el toque en el centro que cambia entre *modo eventos* y *minuto a minuto* no tiene control ni pista visual.
   - Un bloque de tiempo libre (p. ej. 6 h 9 min) apareció **sin nombre visible**, y el lector de pantalla anunció la frase empezando por una coma.
3. **Metas vacías con botón engañoso:**
   - Sin metas sincronizadas, la pantalla de Metas muestra un botón grande y activo **«Iniciar»** que en realidad arranca un temporizador libre sin filtro, con la misma forma que iniciar una meta real.
4. **Ajustes y entradas de texto:**
   - En **Ajustes**, **Desvincular (`Unpair`)** es una fila ancha al final del scroll sin confirmación, fácil de tocar por accidente.
   - El texto del aviso de privacidad se corta en pantalla redonda (`watch f…`).
   - En la entrada de texto, **Dictar** y **Escribir** quedan parcialmente recortados por el borde circular.
   - **Más** no muestra la versión ni borradores si no hay ninguno.
5. **Dial de Favoritos y presencia fuera de la app:**
   - Dos favoritos del dial comparten el mismo icono de diana (`🎯`), haciendo difícil distinguirlos en el aro.
   - El **Tile** de ChronoWeave no aparece visible/sugerido en la bandeja tras instalar; fuera de la app la única presencia es el pequeño cronómetro de actividad en curso a las 6 de la esfera.
6. **Accesibilidad en listas:**
   - En las listas (`Más`, `Entrada de texto`, etc.), el contenedor pulsable llega al lector sin nombre accesible y el texto (`Goals`, `Dictate`, `Type`) queda en un nodo hermano.

---

## 3. Plan de mejoras prioritarias para la próxima iteración de Wear OS

| # | Prioridad | Mejora propuesta |
|---|---|---|
| 1 | Alta | **Orientación en Página 0:** añadir una pista fija y discreta de las paradas del bisel y diferenciar visualmente el disco de **Inicio rápido** respecto al de **Pausa** (para evitar arranques accidentales). |
| 2 | Alta | **Pistas descubribles en Detalle y Hilo:** añadir una señal clara (`Clasificar` o indicador de puntos) junto al título en Detalle, y una pista sutil en el centro del Hilo para descubrir el modo `±1 min`. |
| 3 | Alta | **Metas vacías honestas:** quitar el botón «Iniciar» cuando no hay metas y explicar en una línea que las metas se crean desde el teléfono o la web. |
| 4 | Media | **Nombre siempre visible en El hilo del día:** mostrar siempre el título del tramo (también «Tiempo libre» si no tiene descripción) y corregir el anuncio del lector de pantalla (sin coma inicial). |
| 5 | Media | **Ajustes y bordes redondos seguros:** alejar y proteger **Desvincular** con confirmación, ajustar márgenes para que el texto de privacidad y `Dictar`/`Escribir` no se corten en pantallas circulares. |
| 6 | Media | **Accesibilidad en filas de lista:** combinar semántica (`mergeDescendants` / `contentDescription`) en el contenedor pulsable de cada fila. |
| 7 | Baja | **Distinción en Dial de Favoritos:** diferenciar favoritos que comparten icono usando inicial o color de acento distinto. |
| 8 | Baja | **Descubrimiento del Tile:** ofrecer una guía breve o acceso rápido para añadir el Tile de ChronoWeave a la bandeja del reloj. |
