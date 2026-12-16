# ChronoWeave · Personalización, emojis, multimedia y ergonomía

**Objetivo tras la fase de UX y Pomodoro**  
Reconocer una actividad de un vistazo y recuperar su contexto sin perder de vista el tiempo. Un solo distintivo por actividad, una sola puerta para adjuntar y ningún panel nuevo abierto al iniciar.

## 1. Apariencia

En Ajustes → Apariencia, conservar el selector Sistema / Claro / Oscuro (`theme_mode`). Debajo, una fila de cinco muestras con nombre al seleccionar, marca de verificación y foco visible. «Personalizar» despliega el campo hexadecimal y una muestra real de botón, texto y selección.

| Paleta | Claro | Oscuro | Carácter |
| --- | --- | --- | --- |
| Copper Ember · predeterminada | `#943B20` | `#FFAF91` | Cobre cálido actual |
| Mineral Sage | `#42634F` | `#A7D0B3` | Verde grisáceo |
| Warm Ochre | `#765500` | `#EBC364` | Ocre tostado |
| Deep Baltic | `#005F64` | `#83D5D8` | Azul petróleo |
| Espresso Clay | `#69483F` | `#E4BDB1` | Arcilla suave |

- Guardar en `settings` por usuario `accent_preset` (por defecto `copper_ember`), `custom_accent_hex` (nulo o `#RRGGBB`, activo con `custom`) y `density` (`comfortable` o `compact`). JSON anterior conserva el aspecto actual. «Restablecer apariencia» afecta solo estos campos y el modo.
- Usar el color como semilla M3 HCT. Derivar por modo los roles primary, on-primary, container, on-container, inverse, tint y foco de `--cw-*`. Conservar superficies, errores y colores de proyectos. Validar también las paletas incluidas.
- Medir cada par sobre el fondo final, incluidas capas de interacción. Exigir 4,5:1 en texto normal y 3:1 en texto grande, foco y controles esenciales. Ajustar el tono hasta cumplir. Si falla, aplicar el conjunto Copper Ember validado y avisar antes de guardar. Probar blanco, negro, grises y colores saturados.
- **Cómoda / Compacta** reduce el espacio vertical entre filas de 12 a 8 px. Mantener tipografía, diales y objetivos táctiles de al menos 48 dp en móvil. La densidad nunca modifica la escala del reloj.
- Web, Linux y Android comparten preferencias al conectar la misma cuenta. Aplicar caché por cuenta antes del primer render, reconciliar con el servidor y mantener el modo local independiente. Sistema sigue el dispositivo. Enviar a Wear OS el acento oscuro resuelto para el arco activo sobre negro, con respaldo cobre y sin sustituir el color de actividad.

## 2. Un distintivo por actividad

**Contrato existente.** `Project` y `QuickActivity` ya tienen `icon: Option<String>`. Añadirlo solo a `Tag` con `serde(default)`, tipos web opcionales y persistencia compatible con SQLite y JSON anteriores. En PATCH, omitir conserva y `null` elimina. Probar el recorrido completo de creación, edición, sincronización y restauración.

- Ampliar `normalize_icon` sin invalidar claves Material históricas como `bolt`. Para nuevos emojis exigir un grafema extendido Unicode en Rust y en la interfaz. Aceptar 👩🏽‍💻, 🇩🇴 y ❤️, rechazar dos emojis, texto libre y controles. Conservar claves antiguas desconocidas al editar otros campos.
- En Catálogo y altas rápidas de proyecto o etiqueta, pulsar el distintivo abre un selector compacto. Reutilizarlo en Actividades rápidas junto a sus iconos actuales. Ofrecer seis grupos de seis opciones, teclado nativo, pegado y «Quitar». Sin descarga de fuentes ni catálogo remoto.
- **Trabajo** 💼 · **Código** 💻 · **Arte** 🎨 · **Estudio** 📚 · **Salud** 🏃 · **Personal** 🏡. Etiquetas accesibles en español, navegación con flechas, Escape para cerrar y foco de vuelta al disparador.
- Compartir un componente de 18–20 px. Renderizar emoji como texto y claves conocidas con `Icon`. Si falta el glifo o el valor, usar el punto de color. Mantener el nombre legible y ocultar el adorno al lector de pantalla.
- En Express `@` y `#`, mostrar el distintivo del resultado. En temporizador, Agenda, Bitácora y desglose de Reportes, priorizar actividad rápida y luego proyecto. La etiqueta lleva su emoji solo donde ya aparece su nombre. En bloques estrechos priorizar la hora.
- En el dial radial de Wear OS, incluir el distintivo opcional en el mensaje del puente. Sustituir el marcador existente y conservar el nombre en la selección. Los relojes anteriores pueden ignorar el campo.

## 3. Adjuntos donde hacen falta

**Punto de partida verificado.** Las rutas viven en `crates/tracker-server/src/routes/entries.rs`. El núcleo en `tracker-core/src/attachments.rs` identifica formatos por contenido y limita cada archivo a 25 MiB. Mantener descarga autenticada, borrado y restauración.

`Journal.tsx` ya ofrece Archivos, filtro y tira de solo lectura. `EntryEditor.tsx` usa la misma `AttachmentStrip` para registros guardados, incluidos temporizadores activos. `Attachments.tsx` ya gestiona selección múltiple, progreso, reintento, miniaturas y visor de imagen, PDF y texto.

### Captura en Android

- Un clip en el detalle del temporizador abre la misma tira editable. En borradores, habilitar adjuntos tras guardar. Una carga o actualización remota debe conservar las notas y la descripción en curso.
- «Adjuntar» ofrece **Archivos o galería** con `multiple` y `accept="image/*,audio/*,application/pdf,.pdf,.txt,.csv,.docx,.xlsx"`, y **Tomar foto** con otro input `accept="image/*" capture="environment"`. Permitir «Otros archivos» sin filtro para conservar formatos existentes. Audio procede de archivos o de la grabadora del sistema.
- Wry 0.58.2 ya implementa `WebChromeClient.onShowFileChooser` en `RustWebChromeClient.kt`. Verificar primero el APK generado. La captura requiere la solicitud explícita de cámara. Conservar el cliente de Tauri y sus callbacks. Si falla la selección mixta, corregir en el puente con MIME base `*/*` y `EXTRA_MIME_TYPES`.
- En One UI real probar Galería, Cámara, Mis archivos, M4A, PDF, selección múltiple, cancelación, permiso denegado y reapertura del mismo archivo. Comprobar lectura de `content://`, una respuesta por solicitud, limpieza de temporales y retorno al editor sin perder el cronómetro. Sin permisos de almacenamiento globales.

### Reproducción y consulta

- Extender la tira común con un control de audio compacto «Reproducir · 0:42». Cargar al pulsar, mostrar pausa y avance durante la reproducción, detener el anterior y liberar la URL al salir. Si el códec falla, ofrecer descarga. Nunca reproducir automáticamente.
- Ampliar el visor actual a fondo oscuro, imagen original ajustada, zoom táctil y por teclado, cierre con Atrás o Escape y retorno de foco. Cargar originales bajo demanda. Los formatos sin identificación segura quedan como descarga.
- **Reportes** termina con «Evidencias / Multimedia», cerrado por defecto después del último desglose. Sin imágenes ni consultas adicionales antes de abrir. Al expandir, mostrar 12 elementos por página con fecha, registro de origen y «Ver más». Vacío explícito, error con reintento y acceso al detalle. Excluir archivos de las exportaciones existentes.
- Proponer `GET /reports/attachments` y comando Tauri equivalente con `from, to, project_ids, tag_ids, include_unassigned, cursor`. Devolver metadatos, referencia al registro y próximo cursor. Orden estable por inicio descendente e ID de adjunto. Reutilizar la descarga protegida.
- Igualar `entriesBetween` y `filterEntries` del informe, incluida zona horaria, solapes, «Sin proyecto» y coincidencia con cualquiera de las etiquetas. Usar la fecha del registro, aunque el archivo se suba después. Distinguir planificados y registrados, excluir eliminados, archivos sin registro y datos de otra cuenta. Cancelar resultados obsoletos al cambiar filtros.

## 4. Cuatro mejoras de uso frecuente

| Acción | Interacción y límite |
| --- | --- |
| Continuar · Toggl Track | Reutilizar la acción del editor y del panel en Bitácora y Agenda. Un toque desde la fila expandida inicia un registro con las mismas asignaciones y descripción, sin copiar notas ni archivos. |
| Dividir aquí · Timing | En «Más» de un registro terminado, elegir una hora interior y previsualizar ambas duraciones. Dividir segmentos en una transacción, respetar pausas y conservar notas y adjuntos en el original. Ofrecer Deshacer. |
| Acciones rápidas · Linear | Ctrl/Cmd+K en escritorio abre búsqueda de acciones existentes y actividades recientes. Escape restaura el foco. Respetar composición de texto y atajos reservados. |
| Recordatorio de inactividad · Timing | Desactivado por defecto. Tras 10 minutos con temporizador activo, al volver ofrecer conservar o revisar el intervalo. Solo con señal fiable y permiso disponible. Nunca descontar tiempo automáticamente ni inferir inactividad de una pestaña oculta. |

**Queda fuera** el editor completo de temas, fondos animados, reacciones, grabación permanente, captura de pantalla, galería global, insignias de productividad y barras adicionales. Ninguna mejora requiere una pestaña principal nueva.

## 5. Ejecución paralela para Opus 5.5

Tras integrar UX y Pomodoro, fijar los contratos anteriores y repartir por archivo. Cada frente conserva sus pruebas y estilos propios.

| Frente | Propiedad exclusiva | Entrega |
| --- | --- | --- |
| A · Datos | `crates/**`, `apps/desktop/src-tauri/src/**`, `apps/web/src/lib/**` | Tipos, validación, persistencia, ajustes, consulta paginada y adaptadores HTTP y local. Publicar primero las firmas para B y C. |
| B · Apariencia y catálogo | Web en `features/{settings,catalog,deck,calendar}/`, `styles/m3-expressive.css`, selector Express, `AssignPicker.tsx` y nuevos componentes visuales. `apps/wear-os/**` y `apps/android-wear-bridge/**` | Tokens, densidad, selector, dial y componente compartido `ActivityMark`. Entregar a C su interfaz antes de integrar. |
| C · Multimedia | Web en `features/{journal,reports}/`, `components/EntryEditor.tsx`, CSS propio y `apps/desktop/src-tauri/gen/android/**` | Selector Android, visor, audio, evidencias e inserción de `ActivityMark` en sus vistas. Consumir los adaptadores de A. |

**Cierre** · Integrar A, B y C en ese orden. Comparar IDs de evidencias con el informe filtrado, probar datos antiguos y sincronización entre dispositivos, revisar contraste y teclado, y verificar que el primer viewport y los tiempos de Pomodoro se conservan. Registrar por separado pruebas reales de One UI y Wear OS. Programar las cuatro mejoras ergonómicas después de esta integración.
