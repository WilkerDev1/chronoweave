# ChronoWeave · Ola 4

Tres entregas independientes. Cada frente escribe solo en las rutas asignadas, incluidas sus pruebas. Rutas relativas a la raíz, con `W = apps/web/src`. Consumir las API compartidas sin editar el router, el store, los tokens ni los manifiestos.

**Criterio común.** Copper Ember para actuar, Mineral Sage para selección, Warm Ochre para pausa. Superficies sólidas, nombre y símbolo junto al color. Sin violeta, púrpura, magenta, dinero, gradientes ni animaciones infinitas. Una acción principal por contexto.
**Web.** Botones nativos de 44×44 px mínimo, foco de 3 px con separación de 2 px, contraste 4,5:1 en texto y 3:1 en controles. Probar teclado, lector, ambos temas, colores forzados, 320 px y zoom 200 %. Con movimiento reducido, cambios instantáneos. Nunca anunciar cada segundo.

## 1 · Bitácora — El Hilo del día y Cierre del día

**Propiedad exclusiva** — `W/features/journal/**` y únicamente selectores nuevos bajo `.journal-day` en `W/styles/views.css`.

### El Hilo del día

- En `Journal.tsx`, insertar `DayThread.tsx` entre `.journal-date` y `.journal-entries`. Pasar día, zona, segmentos, proyectos y `onLocate(entryId, dayKey)`. Mantener «Próximos» y Archivos intactos.
- Sustituir el agrupado solo por inicio por un índice diario de intervalos visibles. Partir cada tramo registrado en medianoches locales, omitir pausas, planes, eliminados y duración cero. Cerrar tramos abiertos en ahora. Una fila por entrada y día afectado, con duración recortada y el mismo ID de edición. Conservar el orden reciente primero.
- En `dayThread.ts`, usar intervalos [inicio, fin). Posición y ancho proporcionales a los milisegundos entre las dos medianoches reales. Extremos 00:00 y 24:00. En días de 23/25 h señalar el salto o la repetición y distinguir horas repetidas con su desfase.
- Cinta de 10 px sobre superficie baja. Huecos libres, tintas sólidas de proyecto y pizarra para «Sin proyecto». Ordenar por inicio, duración descendente e ID. En cada grupo conectado reutilizar el primer carril libre. Extremos contiguos comparten carril.
- Una actividad ocupa el alto completo. Dos simultáneas forman dos hebras de 4 px separadas por 2 px. Para tres o más, conservar las dos primeras y ofrecer «+N simultáneas» con lista de todas las coincidentes. Ninguna duración se infla.
- Usar una superficie táctil de 44 px de alto. Resolver por instante y carril. Si varios tramos pequeños compiten por el toque, ofrecer sus nombres y horas en una lista local. Un hueco vacío no crea registros.
- Ofrecer «Recorrer el día» con botones equivalentes por tramo. Resumen accesible por fecha con total único, rangos, proyecto, descripción, duración y simultaneidades. Ocultar los píxeles decorativos al lector.
- Al elegir, localizar la fila por día e ID, centrarla con desplazamiento suave y enfocar su botón sin otro salto. Resaltar el contorno durante 1,2 s. Cancelar el efecto anterior al cambiar de destino.

### Cierre del día

- Tras la lista de hoy, `DayClosing` muestra «Hoy · 4 h 12 min únicos», «¿Qué quieres recordar de hoy?» y «Añadir nota». Sumar la unión de tramos del día. Con filtros indicar «Tiempo visible» y limitar también el destino. Omitir sin registros.
- Elegir el último tramo por fin, luego inicio e ID. Mostrar el nombre del destino y llamar a `openEntry(e)` para editar al final de la nota sin sustituir texto ni borrador. Guardar solo por decisión del usuario. Sin ventanas automáticas, puntuaciones, confeti ni avisos.

**Aceptación** — 09–11 y 10–12 producen dos hebras y 3 h únicas. 12–13 reutiliza carril. Verificar pausa, triple solape, tramo de un minuto, medianoche, cambio horario, filtros y reloj activo. Desde teclado y tacto se llega a la misma fila. Añadir y reabrir conserva la nota anterior.

## 2 · Reportes accionables y Metas

**Propiedad exclusiva** — `W/features/reports/**` y `W/features/goals/**`. Importar estilos locales desde cada vista. Solo lectura para `W/features/deck/**`, `W/lib/**` y `W/App.tsx`.

### Reportes

- En `Reports.tsx`, montar `ReportHint` bajo el total principal. Derivar una sola pista local del mismo rango, zona y filtros del informe, sin IA ni peticiones adicionales. Sin tiempo registrado, omitirla.
- Prioridad 1. Si los ms de `NO_PROJECT` son ≥300 000 y superan estrictamente el 15 % de `report.totalLogged`, mostrar «3 h 11 min sin proyecto · Clasificar». Comparar antes de redondear.
- Prioridad 2. Tomar el mayor tramo continuo de una entrada tras recortar al rango y excluir pausas. Desempatar por inicio más reciente. «Tu bloque más largo fue de 2 h 25 min · Ver en Agenda». Ir a `#/calendario` y abrir el registro por ID mediante el editor compartido. Evitar depender de la fecha que Agenda recuerda.
- `ClassifySheet.tsx` abre un panel en línea o `dialog.cw-sheet` móvil. Congelar los IDs únicos de registros sin proyecto incluidos, agrupar por descripción sin espacios extremos ni distinción de mayúsculas y usar «Sin descripción» para vacíos. Mostrar cantidad y tiempo por grupo. Advertir que se asigna la entrada completa si cruza el rango.
- Dos toques para todo el lote. «Clasificar» abre con todos los grupos marcados. Pulsar un proyecto activo «Asignar N a …» aplica directamente. Permitir desmarcar grupos, buscar proyecto y cancelar con Escape. Restaurar foco al cerrar o al total si desapareció la pista.
- Revalidar cada ID antes de `updateEntry(id, { project_id })`. Omitir borrados, reclasificados o tareas incompatibles. Bloquear doble envío. Conservar etiquetas y notas. Refrescar el informe y distinguir confirmados, pendientes sin conexión y fallidos. Reintentar solo fallidos.
- Un único aviso inverso «N asignadas · Deshacer» por lote. Guardar IDs aplicados y proyecto anterior. Revertir con el mismo flujo de escritura solo si siguen en el proyecto asignado, respetando ediciones posteriores. Anunciar resultado agregado sin robar foco.
- En `GroupCard`, si `max(ms) / sum(ms) > 0.85`, sustituir `Donut` por `ProportionBar` de 12 px con segmentos sólidos flexibles y sin espacio reservado al círculo. Conservar lista, porcentajes, expansión por tarea y selección. En etiquetas aclarar que los tiempos no son aditivos. Sin suma, omitir gráfico.
- Si `report.adherence.plannedMs === 0`, sustituir todo «Plan vs real» por «Sin bloques planificados · Ir a Agenda» con enlace a `#/calendario`. Alto mínimo 56 px, adaptable al texto.

### Metas

- En `Goals.tsx`, añadir `GoalFocusChip` en `GoalRow` como hermano del botón y en `GoalHero`. Solo metas activas diarias o semanales con progreso vigente y `300 ≤ target_seconds − actual_seconds ≤ 5400`.
- «Completar con X min de enfoque» usa `X = clamp(ceil(restante / 60), 5, 90)` para cubrir segundos residuales. Revalidar al pulsar. Si falta el alcance o hay una sesión Pomodoro en curso o pausada, explicar el bloqueo sin alterar esa sesión.
- En `goals/prepareFocus.ts`, usar `setPomodoroConfig({ ...config, focus_seconds: X * 60 })` con `usePomodoroConfig()` y `setPomodoroDraft` de `../deck/pomodoroState`. Conservar descansos y ciclos. Usar nombre de meta como descripción. Partir de proyecto y tarea nulos y etiquetas vacías.
- `all` queda libre, `project` fija proyecto, `task` fija tarea y su proyecto, `tag` fija solo esa etiqueta. Guardar `storage.setUi('deck.tab', 'pomodoro')` antes de navegar a `#/temporizadores` (ruta real de Timers). Enfocar «Iniciar enfoque». La preparación persiste como configuración del próximo bloque. No iniciar ni dar por cumplida la meta.

**Aceptación** — Al 15 % exacto o con 4:59 gana la segunda pista. Con 5:00 y 16 % gana Clasificar. Comprobar dos toques, filtro, error parcial, edición concurrente y un solo Deshacer. Al 85 % hay dona, al 86 % barra. Sin plan hay una fila.
**Metas** — Probar 299/300/1081/5400/5401 s → oculto/5/19/90/oculto, cuatro alcances, meta mensual, cumplida y sesión pausada. Un toque muestra la duración y asignación correctas sin crear entrada.

## 3 · Watch 6 Classic — Empecé hace… y Marca este momento

**Propiedad exclusiva** — `apps/wear-os/**`, `apps/android-wear-bridge/wear-bridge/src/**`, `crates/tracker-core/src/api.rs`, `crates/tracker-storage/src/insights.rs` y `crates/tracker-storage/tests/personalization.rs`. Sin cambios de esquema.
Bases Kotlin — `K = apps/wear-os/app/src/main/java/dev/chronoweave/wear` y `B = apps/android-wear-bridge/wear-bridge/src/main/java/dev/chronoweave/wearbridge`.

### Empecé hace…

- En `K/ui/MainViewModel.kt`, tras creación local efectiva por `startFree`, `startProject`, `startTag` o `start` favorito, emitir ID y vencimiento monotónico a +5000 ms. Excluir fallos, favoritos ya activos, reanudaciones y sincronizaciones. Solo el último inicio conserva el control.
- Pasar por `K/ui/MainActivity.kt` a `K/ui/deck/DeckScreen.kt`. Mostrar la fila nueva con «Desde HH:MM · Gira para ajustar» en lugar del subtítulo. Seguir su identidad al sustituir ID temporal. Sin modal ni cambio de página forzado.
- Interceptar el giro antes de `rememberBezelSnapBehavior` solo durante la ventana visible. Una muesca atrás llama `adjust(id, +60_000L)` en Kotlin, equivalente a `adjust_delta_secs: 60` en la red. Adelante resta un minuto solo si hay ≥60 s acumulados. Nunca proyectar el inicio al futuro.
- Derivar «Desde» de ahora menos el tiempo ajustado del reloj recién iniciado. No reiniciar los 5 s con cada giro. Al vencer, pausar, detener, salir o entrar en ambiente, retirar el aviso y devolver el bisel al desplazamiento. Desvanecer en 200 ms sin interacción. Mantener el ajuste manual de detalle para TalkBack.

### Marca este momento

- En `K/ui/detail/TimerDetailScreen.kt` ofrecer «Marca este momento» solo en marcha. En `TimerRow` usar pulsación larga en el área que abre detalle, con acción TalkBack equivalente. Separar Pausa. El gesto consume el toque y nunca abre detalle a la vez.
- Tras persistir la acción local emitir dos ticks suaves separados 70 ms si el sistema lo permite. Mostrar «Marca a las 10:42 · +37 min» y estado pendiente hasta acuse. Sin vibración al reintentar o sincronizar. Si falla el guardado, mostrar error sin confirmación. Objetivos de 48 dp, separación 4 dp y textos en recursos.
- Añadir `TimerIntent.Bookmark`, `WearActionType.BOOKMARK("bookmark")` y `bookmark(id)` en `K/data/{Models,TimerEngine,TimerRepository}.kt`. No mutar el reloj. Persistir en la cola existente, sin fusionar marcas ni ajustes a través de ellas. Conservar orden inicio → ajuste → marca → parada.
- Propagar por `K/sync/{Protocol,SyncEngine,Reconciler}.kt`, `B/protocol/WearSyncProtocol.kt` y `B/sync/{WearSyncEngine,TrackerApi}.kt`. Mantener versión, endpoint, acciones anteriores y respuesta de snapshot. Ante receptor antiguo que rechaza la acción, indicar incompatibilidad y permitir continuar la cola sin reintentos infinitos ni éxito ficticio.
- Contrato mínimo en `api.rs` — `WearAction::Bookmark`, ejemplo `{"action":"bookmark","entry_client_ref":"start-42","client_action_id":"mark-73","client_ts_ms":1797424920000}`. Exigir exactamente una referencia, UUID `entry_id` o ID del inicio `entry_client_ref`. ID único por gesto, estable en reenvíos. Sin texto arbitrario del cliente.
- En `insights.rs`, registrar «bookmark» en `wear_action_name`. Dentro de la transacción existente consultar primero `wear_action_receipts` por usuario y acción. Resolver la entrada propia, validar instante con la ventana de `wear_action_time` y exigir un tramo activo al tocar. Rechazar referencias ajenas, marcas fuera de rango o en pausa sin escribir.
- Formatear HH:MM del instante original en la zona de la cuenta y X como minutos completos registrados hasta ese instante, descontando pausas. Anexar `- 🔖 Marca a las 10:42 (+37m)` al final de `notes`, con salto previo solo si hace falta. Conservar texto, intervalos y estado. Si excede el límite, rechazar sin truncar.
- Usar `commit_entry` y el recibo en la misma transacción SQLite. Una repetición devuelve el snapshot sin añadir otra línea. Dos gestos distintos en el mismo minuto son válidos.

**Aceptación** — En Watch 6 Classic probar los cuatro inicios, dos muescas atrás (+120 s), límite hacia delante, vencimiento sin giro, retorno del scroll y dos relojes simultáneos. Verificar con TalkBack y háptica desactivada.
**Contrato** — Probar detalle y pulsación larga, inicio sin conexión seguido de marca y parada, cambio de ID, reenvío duplicado, dos marcas válidas, pausa, nota previa, rechazo y receptor antiguo. Tras sincronizar, abrir la misma nota en Bitácora y comprobar hora, minutos y una línea por gesto.
