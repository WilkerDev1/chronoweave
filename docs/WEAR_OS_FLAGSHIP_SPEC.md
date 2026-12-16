# ChronoWeave · El hilo del día

**Especificación de diseño e integración · Galaxy Watch 6 Classic · 432 × 432 px · Wear OS 5 · Exynos W930**

Al levantar la muñeca se lee cuánto tiempo lleva corriendo la actividad. Al girar el bisel se elige otra. Dos deslizamientos a la izquierda muestran en qué se fue el día. **La misma punta de cobre que cuenta los segundos recorre después las horas.** Una marca hecha durante el trabajo reaparece como una pequeña muesca en ese recorrido.

Esta propuesta sustituye la portada de filas y el acceso secundario a Pomodoro de [DESIGN_WEAR](../apps/wear-os/DESIGN_WEAR.md). Conserva el [modelo compartido](../DESIGN.md), el inicio libre actual y los [gestos de la cuarta entrega](WAVE4_CREATIVE_BLUEPRINT.md). Todo cambio descrito aquí es trabajo por implementar o verificar.

## 1 · Una esfera, tres lecturas

| Página | Lo que mide el borde | Giro físico | Toque principal |
|---|---|---|---|
| 0 · En marcha | Segundos transcurridos en el minuto | Otro reloj o inicio | Pausar / Reanudar |
| 1 · Pomodoro | Fracción restante de la fase | Duración antes de empezar | Iniciar / Pausar |
| 2 · El hilo del día | Intervalos del día local | Bloque, marca o minuto | Inspeccionar / Ahora |

**Geometría.** Centro (216, 216), radio R = 216 px en el máster. Ángulo cero arriba, positivo horario. Medir el diámetro real en Compose. Las proporciones rigen el grabado y los dp rigen los controles. El exterior hasta 0,975R queda negro. Tallar 60 índices hasta ese radio, cada quinto más largo. A 432 px usar largo × grosor de 14 × 3 px para mayores y 8 × 2 para menores. Solo en Deck y Pomodoro intercalar 60 incisiones de 4 × 1 px, en reposo visual. Alinear al píxel en los ejes. Punta maciza de 8 px en 0,94R, suprimir la raya que tapa. Sin halo. Las 120 divisiones nunca implican 120 vibraciones.

**Composición.** Hora del sistema curva a las doce, dentro del grabado. Nombre en la cuerda superior, cifras en la más ancha, mando al sur. En una esfera completa integrar el mando dentro del anillo. En las secundarias con `EdgeButton` dejar libre su huella y la de `TimeText`. Calcular el ancho disponible con `2√(r²−y²)` en el extremo más alejado de cada caja, descontando márgenes. Objetivos de 48 dp como mínimo, separados 4 dp. Si no caben, trasladar secundarios a detalle, después metadatos. Conservar la acción principal y la lectura completa en una vista accesible de desplazamiento centrado.

**Tintas planas.** Fondo OLED `#000000` hasta el cristal. Marfil `#F5EAE1` para cifras, `#D4C3B8` para nombres, `#574B43` solo para incisiones decorativas. Sin degradados, violeta, sombras ni reflejos. Usar estos tonos de instrumento localmente, sin sustituir el esquema compartido.

| Tinta | Función visible | Texto sobre relleno claro |
|---|---|---|
| Copper Ember `#FFAF91` / `#9C4121` | Marcha y foco · punto lleno y sector recorrido | `#552009` |
| Mineral Sage `#A5D3B7` / `#2C624A` | Selección, marca, descanso y logro · rombo o check | `#0D3727` |
| Warm Ochre `#F4C06E` | Pausa y demora · dos barras | `#412B00` |

Los tonos profundos son fondos de pista. Reservar rojo para error. El acento sincronizado válido puede sustituir el cobre de marcha con contraste ≥5:1 sobre negro y tinta interior comprobada. Mantener los colores de proyecto en el distintivo y el Hilo. Si un color es violeta o ilegible, usar una muestra permitida estable y conservar símbolo y nombre. Contraste ≥4,5:1 en texto y ≥3:1 en marcas necesarias.

**Tipografía y tacto.** Roboto del sistema, `tnum`, cifras 30/34 sp 700, hasta 36/40 si cabe, nombre 15/18 sp 500, auxiliares 12/16 sp 500. Reservar ancho por formato y admitir 100 h. Sin saltos de línea dentro de los dígitos ni animación del número. El mando circular se comprime a esquinas de 16 dp en marcha y 8 dp al pulsar o pausar. Caja táctil fija. Muelles de presión 0,72/1200, selección 0,8/500 y tinta 1/1800. Movimiento reducido salta al destino.

**Arbitraje.** Deslizamiento horizontal entre páginas, vertical dentro de la página, gesto de volver del sistema intacto. Fijar el eje al superar el umbral táctil. Solo la ruta superior y página asentada, interactiva y `RESUMED`, pide foco. Soltarlo durante arrastre, dictado o ambiente. Prioridad del bisel de mayor a menor — editor abierto, ventana de inicio, página. Reutilizar `BezelStepper`. Una muesca aceptada da un `CLOCK_TICK`, salto de categoría o paso grueso un `SEGMENT_TICK`, límite un único `REJECT`. Evitar vibración doble entre modificador y callback. Respetar preferencias del sistema.

## 2 · Las tres páginas

### 0 · Cronógrafo vivo

**En marcha.** A las doce, hora. Debajo, distintivo de proyecto, «Diseño · 1/3» y punto de marcha. El tiempo `1:24:36` ocupa el centro. Los 36 índices encendidos explican el último campo. El minuto siguiente empieza en cero sin rebobinado animado. Pausa congela la punta y cambia el punto por barras ocres.

En el tercio inferior disponer tres mandos sobre un arco, retroceso a las ocho, pausa a las seis y marca a las cuatro. Como referencia en 192 dp, centros relativos al centro de la esfera `(−52,+29) (0,+48) (+52,+29)`, radios táctiles 24 dp. El tiempo abre detalle y allí **Detener** ocupa el borde inferior, separado de Pausa. Conservar Deshacer sobre la misma entrada. Pulsación larga en el tiempo marca sin abrir detalle. Si el reloj está pausado retirar Marca. Al tocar durante un cambio de selección, actuar solo si sigue visible el mismo ID.

**Cambio rápido.** Giro o barrido vertical por orden estable de inicio, incluidos los pausados, luego «Inicio rápido», «+ Nuevo» y «Más» con Metas, Ajustes y vinculación. Desde el primero, un paso atrás abre directamente Inicio rápido. Desde ese acceso, un paso adelante vuelve al reloj de origen. Mostrar una sola esfera a la vez. Al asentarse un reloj actualizar la selección de Tile y actividad en curso. Pasar por un acceso jamás inicia ni detiene. La selección sigue al `clientRef` durante la sincronización.

**En reposo.** Un disco de cobre de 64 dp con ▶ centra «Inicio rápido». Un toque crea Tiempo libre sin filtros. Tres símbolos grabados en el borde interior anuncian Favoritos, Proyectos y Etiquetas. Girar lleva cada opción al centro para elegir. «+ Nuevo» abre ese mismo selector por toque. Mantener «Más» accesible desde reposo. Si falta el catálogo, ofrecer inicio libre y conexión. Mostrar pendientes mediante un pequeño símbolo con cantidad, ampliable en Ajustes.

### 1 · Pomodoro

El bisel selecciona 25, 45 o 50 min antes de empezar. Un toque en el valor recorre los mismos preajustes. Mostrar actividad o Tiempo libre, «Enfoque · 1/4», `25:00` y el mando inferior. Al iniciar, la corona llena se consume hasta las doce. El giro deja de editar. La punta respira una vez al entrar en fase, radio 4 → 5 → 4 px en 1,6 s solo en dibujo. Después permanece quieta entre segundos.

En foco, Pausar / Reanudar al sur. Al terminar, una alarma única y cambio de tinta cobre → salvia en 200 ms. «Descansar» y «Saltar» cuando corresponda. En descanso, «Saltar» vuelve al próximo foco listo. «Reiniciar» accesible en la zona de ciclo, conserva el tiempo registrado y vuelve al preset. Mantener la semántica de `PomodoroController`, el reloj vinculado y las fases del servidor. No iniciar otro reloj ante respuesta incierta. Persistir el ciclo local y su alarma sin red.

### 2 · El hilo del día

Esta esfera dedica **todo el contorno** al historial. Sin botón de borde. Medianoche arriba, 06 a la derecha, 12 abajo y 18 a la izquierda. Dibujar 24 índices horarios y cuatro subdivisiones por hora, 120 en total. Replegar la hora del sistema al interior. El centro en reposo muestra «Hoy», total registrado y cantidad de marcas. Una aguja corta marfil señala ahora. La punta de cobre indica la selección.

- Los intervalos registrados ocupan dos carriles concéntricos en 0,81–0,91R, separados por negro. Ordenar por inicio, luego duración descendente y desempate estable. Reutilizar carril al terminar. Un tercer solapamiento usa una línea interior con «+N» en el centro. Cada tramo sigue siendo seleccionable. Las pausas dejan huecos. Un rombo salvia marca el instante guardado.
- Primer giro atrás desde Ahora salta al último evento. Cada paso visita un inicio o una marca, incluso dos en el mismo minuto. El centro cambia a «Diseño», «09:00–10:20» y «1 h 20 min». Tocar el centro alterna eventos y ajuste fino de 1 min. En un hueco completo mostrar «Sin registro». Barrido vertical equivale al giro. «Ahora» recentra. En TalkBack ofrecer la misma secuencia con nombre, intervalo y marcas.
- **Prueba de lectura.** Diseño de 09:00 a 10:20 y Lectura de 10:00 a 10:30 dan 1 h 50 min registrados, con 20 min en paralelo. A las 10:10 se ven dos carriles. Al girar atrás en modo eventos se visita Lectura y después la marca de las 09:45 en Diseño. Los 90 minutos de reloj son una medida distinta.
- Sin datos completos distinguir «Hoy sin registros», «Historial parcial» y «Última sincronización HH:mm». En datos parciales un hueco significa «Sin datos». Mostrar pendientes locales por separado hasta reconciliar. Al cruzar medianoche archivar la vista anterior y empezar el día local. Nunca pintar ayer como hoy.

## 3 · Instrumentos secundarios

### Detalle · Empecé hace…

**Al crear.** Conservar los 5 s monotónicos de `StartGrace` solo tras un inicio local efectivo. «Desde HH:mm · Gira para ajustar» sustituye el subtítulo. Una muesca atrás añade 60 s trabajados, adelante resta 60 s si queda ese minuto completo. Cada paso se guarda inmediatamente. El plazo no se prolonga. Salir, pausar, detener o pasar a ambiente devuelve el bisel. Desvanecer en 200 ms.

**Al editar.** El mando de retroceso del Deck o la cifra del detalle abre «Empecé hace…». A las doce, paso ±1 / ±5 min. En el ecuador, `−` y `+` de 48 dp flanquean el delta firmado y el resultado tabular debajo. Aquí se edita **duración** como en el detalle actual. Horario equivale a +, antihorario a −. Encender una raya por minuto desde las doce en el sentido del delta, con punta sólida, cobre en marcha y ocre en pausa. Después de 60 min conservar el anillo lleno y el delta completo en cifras. Limitar a ±1440 min y duración ≥0. Confirmar emite un solo `adjust` si hay cambio. Volver descarta. Si hubo pausas rotular «Tiempo trabajado» para no confundirlo con la hora real de inicio.

**Al recordar.** Píldora salvia «Marca este momento», icono de cinta, dos líneas si hace falta, solo en marcha. Tras persistir, dos pulsos a 70 ms y «Marca a las 10:42 · +37 min». Mantener el estado pendiente hasta acuse. El rombo del Hilo aparece en el minuto del gesto.

**Al clasificar.** Barrer verticalmente en detalle revela «Proyecto», «Etiquetas», «Título» y «Añadir nota» en un selector centrado. Mostrar la selección actual, permitir cambiar o quitar proyecto y añadir o retirar una etiqueta por gesto. Previsualizar el cambio y guardar sobre la misma entrada. Conservar tramos, favorito, etiquetas restantes y sesión Pomodoro. Si la tarea pertenece a otro proyecto, rechazar el traslado con explicación.

**Al dictar.** Título reemplaza la descripción. Nota añade una línea a la Bitácora de la entrada. Usar [RemoteInput de Wear](https://developer.android.com/reference/androidx/wear/input/RemoteInputIntentHelper) para texto y [dictado del sistema](https://developer.android.com/training/wearables/user-input/voice) para voz. Revisar transcripción y destino antes de Guardar. Cancelar no encola. Si el reconocimiento requiere red, ofrecer teclado y conservar borrador local. Guardar texto únicamente, sin audio ni contenido en logs, notificaciones o el Hilo. Si cambia la entrada durante el dictado, conservar el borrador para su destino original.

### Selector radial · Un gesto para elegir, otro para actuar

Reutilizar `RadialDialScreen` para Favoritos, Proyectos y Etiquetas. Dos arcos visibles de 22°–120° y 240°–338° dejan libres los polos. Hasta seis nodos visibles, ventana móvil en catálogos largos. Al girar, el siguiente nodo se ensancha hasta formar un índice doble. Centro con emoji válido o símbolo, nombre completo y posición. Tocar el sector selecciona solamente. Donde no quepan sectores de 48 dp usar barrido y controles accesibles. Inicio ofrece «▶ Iniciar» o «Ver reloj» si el favorito ya está activo. Conservar objetivo opcional de 15/25/45/60/90 min. Desde detalle el mismo selector muestra «Asignar» o «Quitar» y nunca crea una entrada.

### Metas · Dos anillos, un inicio

Giro entre metas por ID. Arco exterior de 4 dp para la seleccionada, interior de 2 dp para una segunda meta vinculada desde «Combinar». Centro con período, nombre, acumulado / objetivo, restante y ritmo. Alternar la lectura central por toque. Al completar, salvia y check, arco limitado al 100 % y exceso en texto. En vacío, «Sin metas sincronizadas» y acceso a iniciar libre.

**Combinada** vincula localmente una meta Proyecto y una Etiqueta existentes. «▶ Iniciar» crea un solo reloj con ambos filtros. Cada anillo usa su propia meta y período. Nunca sumar sus porcentajes ni inventar un objetivo de intersección. Rust admite hoy `All | Project | Task | Tag`. All inicia libre, Proyecto o Etiqueta con su UUID, Tarea queda en consulta hasta disponer de inicio compatible. Si ya corre una coincidencia exacta mostrar «Ver reloj». Conservar último valor confirmado si faltan los filtros.

## 4 · Contrato W1 ↔ W2

Extensión propuesta de `v=1` sobre `GET /api/v1/wear/snapshot`, `POST /api/v1/wear/action` y las rutas Data Layer actuales. Campos opcionales. El puente debe leer **y volver a escribir** cada campo. Las capacidades se guardan por cuenta y transporte. Probar con clientes anteriores.

| Lugar | Delta exacto | Interpretación |
|---|---|---|
| Raíz | `wear_caps:1` | Bit 0 habilita las acciones nuevas. El puente solo lo publica si ambos extremos las entienden. Ausente conserva lectura clásica y borradores locales. |
| `active_timers[]` | `project_id?:UUID`, `tag_ids?:UUID[]`, `revision?:integer` | Con revisión y lista presentes, proyecto omitido significa libre. Sin el grupo completo el alcance es desconocido. |
| `goals_summary[]` | `scope:{"type":"project","id":"…"}`, `until_ms:integer` | Reutilizar `GoalScope`, también `tag`, `task`, `all` sin ID para este último. Fin exclusivo del período de la cuenta. |
| Raíz | `hilo?:object` | Día compacto explicado abajo. |
| Respuesta del puente | `rejected_action_ids?:string[]` | Diferenciar rechazo permanente de acuse de transporte. Conservar el motivo local y permitir corregir el borrador. |

**Metas vivas.** Partir de `actual_ms` a `server_time_ms`. Agregar solo incrementos posteriores de cada entrada coincidente, una vez por meta, hasta pausa o fin de período. Al pausar consolidar el incremento. Al recibir snapshot sustituir la base y reaplicar solo pendientes. Una reclasificación puede afectar tramos históricos. Si falta historia suficiente para recalcular, indicar «Pendiente» hasta la respuesta autoritativa. Nunca inferir filtros por nombre o color.

**Acciones.** Mantener `start` libre, con favorito o con `project_id` y/o `tag_id`. Verificar que ambas claves atraviesan el puente juntas. Para las nuevas exigir `client_action_id` estable, `client_ts_ms` y exactamente un `entry_id` o `entry_client_ref` del inicio local. El encabezado de idempotencia coincide con el ID. Ejemplos de cuerpos completos independientes sobre un inicio aún local.

```json
[
  {"action":"assign","client_action_id":"a1","client_ts_ms":1797426000000,"entry_client_ref":"s1","project_id":"11111111-1111-4111-8111-111111111111"},
  {"action":"assign","client_action_id":"a2","client_ts_ms":1797426010000,"entry_client_ref":"s1","add_tag_id":"22222222-2222-4222-8222-222222222222"},
  {"action":"title","client_action_id":"a3","client_ts_ms":1797426020000,"entry_client_ref":"s1","text":"Revisión de planos"},
  {"action":"note","client_action_id":"a4","client_ts_ms":1797426030000,"entry_client_ref":"s1","text":"Falta la medida del patio."}
]
```

- Enviar por separado, **cada JSON UTF-8 <1024 B**. `assign` admite exactamente uno de `project_id`, `clear_project:true`, `add_tag_id`, `remove_tag_id`. Título y nota admiten solo `text` no vacío, hasta 80/240 caracteres respectivamente, más límites de bytes y del modelo. Mostrar exceso sin recortar. `bookmark` conserva su contrato sin texto.
- En entradas remotas exigir `if_revision` para título y cambio de proyecto. Comprobar la revisión base al despachar cambios consecutivos, avanzar solo con acuse propio confirmado y pausar la edición en conflicto. En entradas locales resolver primero el recibo del inicio. Validar propietario, destino y estado. Aplicar parche, `commit_entry` y recibo en una transacción. Los reenvíos devuelven el estado sin duplicar notas.

### El Hilo en bytes

Ejemplo aislado del campo nuevo, con el día de prueba del 16 de diciembre de 2026 en Santo Domingo.

```json
{"hilo":{"d":1797393600000,"z":"America/Santo_Domingo","n":1440,"p":[["FFAF91","Diseño"],["A5D3B7","Lectura"]],"b":[[540,80,0],[600,30,1]],"m":[[585,0]],"cut":0}}
```

- `d` es medianoche de cuenta en epoch ms, `z` zona IANA y `n` minutos reales hasta la medianoche siguiente. `p[colorIdx]` contiene RGB sin # y nombre breve de proyecto o actividad, sin notas. Distinguir proyectos homónimos por índice aunque compartan color. `b` contiene `[startMin,durMin,colorIdx]`. `m` contiene `[min,blockIdx]` y permite duplicados. Índices desde cero, internos al paquete. `cut` vale 1 si se omitió historia.
- En Rust aprovechar `today` antes de moverlo a metas en `wear_snapshot_in`. Usar solo tramos `Logged` recortados por `clipped_intervals` a día y ahora. Inicio redondeado abajo y fin arriba, mínimo un minuto para un tramo positivo. La lectura es aproximada al minuto. El total exacto viene de `today_total_ms`. En cambios de hora usar minutos desde `d`, ángulo `360 × min/n` y etiquetas civiles en `z`. Omitir hora inexistente y distinguir la repetida por desfase.
- Las marcas actuales están en notas. Para las nuevas, persistir `marked_at_ms` opcional en el recibo de `bookmark`, dentro de la misma transacción, usando el instante validado. Asociar por entrada y tramo antes del redondeo. Nunca deducir fechas de texto editable o del momento de recepción. Las marcas antiguas sin instante comprobable siguen en Bitácora. No enviar cuerpos de notas.
- **Presupuesto.** El ejemplo minificado mide 163 B, añade 162 B a un objeto no vacío con esa serialización. Presupuesto orientativo de 768 B para el Hilo. Medir siempre los bytes finales reales de `snapshot_json` tras sellar acuses, estado y escapes. Con una base de 3330 B quedan 765 B. Si no cabe, conservar primero bloques con marcas y recientes, reconstruir diccionario e índices, activar `cut=1` y volver a medir. Si aún supera el límite, omitir Hilo antes de tocar datos operativos. Aplicar después el recorte habitual de `encodeBounded` con `truncated=true`, retirando metadatos opcionales por grupos completos. Proteger acuse del gesto actual, rechazos, referencias y relojes antes que catálogos. Publicar únicamente **≤4095 B**. Un snapshot truncado jamás prueba que terminó un reloj ausente.
- Cachear por cuenta y día. Si el campo falta, mantener la última vista fechada del mismo día. Si llega parcial, no mezclar índices con otra versión. Si llega completo y vacío, limpiar. Para tramos en curso prolongar solo cuando exista una asociación local inequívoca. En los demás casos actualizar el total y fechar el gráfico hasta la próxima sincronización.

### Sin teléfono ni Wi-Fi

1. Persistir estado optimista y acción en la misma actualización local antes de confirmar. Conservar orden por entrada, ID por gesto, hora original y referencia de inicio. Ejemplo de cola — inicio → ajuste → proyecto → etiqueta → título → marca → nota → pausa → parada. Sobrevivir a cierre, reinicio y sustitución del ID. Reutilizar la cola de temporizadores para el foco local. Guardar también las transiciones de fase por `block_id` para reconciliar solo la sesión correspondiente al recuperar conexión.
2. **Resolver la ventana de diez minutos.** Hoy `wear_action_time` sustituye gestos antiguos por la hora de recepción. W1 añade el bit 1 de `wear_caps` y acepta `offline:true` en acciones retenidas con `client_ts_ms` original, clave idempotente y antigüedad menor de 30 días, acorde con la retención de recibos. Ambos bits activos dan `wear_caps:3`. Validar pertenencia, secuencia temporal y tramos, rechazar futuro y conflictos. Para cadenas más antiguas, ambiguas o sin soporte, preservar el historial local para revisión. Impedir que una reconexión convierta dos horas en cero minutos.
3. Reintentar fallos temporales con la misma clave. `stale` y `phoneAcked` significan pendiente. Un rechazo explícito prevalece sobre el acuse del puente. Guardar el borrador, retirar solo la operación rechazada del reintento y dejar avanzar acciones independientes. No reproducir háptica. Desvincular limpia datos de la cuenta según el contrato actual.

## 5 · Fuera de la app

| Superficie | Diseño y comportamiento |
|---|---|
| Tile ProtoLayout | Dos arcos laterales de índices, cantidad en el polo norte, nombre y tiempo centrados. Un mando inferior para Pausar, Reanudar o Iniciar. Sin relojes, mostrar inicio libre y acceso al favorito. Añadir `start_free` a `DeepLinks` para el inicio libre. Abrir la app y revalidar ID y estado esperado antes de actuar. |
| Complicación | `SHORT_TEXT` muestra «1 h 24» o «Iniciar», `LONG_TEXT` incluye nombre y +N, `MONOCHROMATIC_IMAGE` respeta la tinta de la esfera. `RANGED_VALUE` solo para meta diaria positiva con progreso correspondiente, limitado a 100 y exceso en texto. Sin base fiable devolver sin datos. |
| Ongoing Activity | Una burbuja del sistema con ID estable, glifo mono, tiempo gestionado por el sistema y «+N». Elegir el seleccionado en marcha o el más antiguo en marcha. Recalcular el origen al reanudar para descontar pausas. Tocar abre Deck enfocado. Retirar al pausar o detener el último activo. |

Privacidad sustituye nombres por «Actividad», oculta notas y distintivos identificables. Refrescar por cambios de estado y callbacks del sistema. Evitar sondeo por segundo. En ambiente mostrar solo hora, duración a minutos y conteo sobre negro, sin rellenos, animación, háptica ni bisel. Respetar bajo bit y desplazamiento antiquemado.

## 6 · Entrega y prueba

**Contrato de 60 FPS de Gemini 4 Neon.** Mantener `LocalNowState` como `State<Long>` compartido. Cero lecturas por segundo en raíz, rutas o contenedores. Solo leen el valor las hojas numéricas y proveedores de dibujo. Modelos realmente inmutables con `@Immutable`, claves estables, `HorizontalPager` de tres páginas con `beyondViewportPageCount = 0` y `key = { it }`. Conservar `rememberSurfaceTransformation(spec)` en listas. Detener el pulso de segundos al ocultarse.

**Cero asignaciones en `Canvas.onDraw`.** Preparar coordenadas, trigonometría, pinceles, trazos, medidas, textos y carriles fuera del dibujo por tamaño y datos. Cachear la corona estática. En el trazo vivo leer escalares y recorrer buffers por índice. Usar `PerimeterArc(fractionProvider = …)` y estado de animación leído al dibujar. Decodificar y ordenar fuera de Main. Sin bucles permanentes de animación ni bloqueo de pantalla.

| Frente exclusivo | Archivos y entrega |
|---|---|
| **W1 · Opus 5.5 · Rust y puente** | `crates/tracker-core/src/api.rs`, `crates/tracker-storage/src/{insights,lib}.rs`, migración aditiva de recibos, pruebas Rust y `apps/android-wear-bridge/**`. Validación, capacidades, acuses, proyección del Hilo antes de consumir `today`, presupuesto y ejemplos canónicos. Conservar rutas actuales. |
| **W2 · Fable 5.2 high · Reloj** | Solo `apps/wear-os/**`. En `ui/MainActivity.kt` separar expresamente páginas 0, 1 y 2. Reutilizar componentes y crear `ui/timeline/`. Integrar pantallas, entrada, `data/`, `sync/`, Tile, complicaciones, servicios, recursos ES/EN y pruebas del reloj. Trabajar desde los ejemplos de este documento mientras llega W1. |

**Orden.** Acordar primero los ejemplos idénticos de `CanonicalContractTest` en cada módulo. Construir en paralelo. Integrar con capacidades desactivadas y luego activadas. W2 puede afinar proporciones en el panel real manteniendo contraste, superficie táctil y sentido de los gestos.

**Criterios de salida**

- [ ] Capturar Deck libre, activo y pausado, cambio de foco, ajuste, Pomodoro en dos fases, Hilo con solape, selector y metas en 432 px. Repetir en 192/227 dp, ES/EN, letra grande, TalkBack, movimiento reducido y ambiente. Ningún control oculto por reloj o borde.
- [ ] Pasar `PerformanceInvariantsTest`, `PerimeterTicksTest`, `Wave4TactileTest`, `OfflineQueueTest`, contratos en ambos módulos y `SnapshotSizeBoundsTest`. Añadir 4095/4096 B, emojis, escapes, índices recortados, medianoche, días de 23/25 h y dos marcas en el mismo minuto.
- [ ] En modo avión durante 2 h ejecutar la cadena anterior con otro reloj activo, reiniciar proceso y reconectar por puente y por HTTP en pruebas separadas. Verificar tramos, títulos, etiquetas y una línea por nota o marca. Repetir con receptor antiguo, acuse perdido, rechazo y Tile obsoleto.
- [ ] En Watch 6 Classic físico, compilación de rendimiento y traza de 30 s por gesto, medir cambio rápido de reloj, barrido del Hilo y transición de fase. Objetivo p95 ≤16,67 ms a 60 Hz, cero asignaciones propias por dibujo y cero recomposiciones raíz por segundo. Verificar muesca a muesca, consumo en ambiente y alarma única. Registrar resultados reales separados de emulación.
