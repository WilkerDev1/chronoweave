# ChronoWeave · Acceso y selectores

Dos frentes independientes bajo `apps/web/src/`. A controla `features/auth/AuthScreen.tsx` y las reglas de acceso en `styles/app.css`. B controla los componentes, sus estilos encapsulados y los consumidores indicados abajo.

## A · Una tarjeta, una decisión

- Mantener `body.cw-app` en `--cw-surface` (#FFF8F2 claro, #171411 oscuro), tema resuelto antes de pintar, enlace de salto y `main`. Aplicar #FBF7F2 solo al fondo interior claro de acceso.
- Centrar tarjeta y pie juntos en una columna de ancho máximo 420px y alto mínimo de página 100dvh. Desde 960px, dejar libres ambos laterales. Tarjeta opaca `surface-container-low`, radio xl, borde decorativo `outline-variant`, interior 20px.
- SVG estático absoluto a sangre, `aria-hidden="true"`, sin eventos, recorte exclusivo de la ilustración. Usar `viewBox="0 0 1440 900"` y `xMidYMid slice`. Centrar el dial en (720,450), radios 344/384/424, 60 marcas cada 6°, largas cada quinta. Trazos de 1px sin escalado, tinta `on-surface` al 8%.
- Dos curvas Bézier de 2px en Copper Ember y Mineral Sage al 18% cruzan los márgenes superior e inferior. Interrumpir 6px el hilo inferior alternando en cada cruce. En móvil encuadrar los arcos en esquinas opuestas. Mantener limpio el pie.
- A 390×844 usar márgenes de 16px, interior 16px, separaciones 8–12px y áreas seguras. Presupuesto de tarjeta ≤680px y pie 48px. Acceso y alta con Google completos sin desplazamiento en reposo. Permitir desplazamiento vertical con teclado, zoom, errores o servidor desplegado.

### Orden y estados

1. Emblema propio de 40px con dos hilos entrelazados sobre un dial abierto, decorativo junto a `h1` ChronoWeave (headline-medium). Debajo, «Tu tiempo, en claro.»
2. Con `googleEnabled`, «Continuar con Google» en ambos modos, `GoogleMark` oficial multicolor, botón de ancho completo, 52px, radio xl, superficie clara u oscura con texto correspondiente y borde `outline`. Mostrar «o» entre dos filetes solo si coexisten ambos métodos.
3. Con `emailEnabled`, etiquetas visibles «Nombre» solo en alta, «Correo electrónico» y «Contraseña». Campos de 48px sobre `surface-container-lowest`, autocompletado name/email/current-password o new-password, botón accesible mostrar/ocultar y errores asociados por campo.
4. «¿Olvidaste tu contraseña?» solo al entrar con Supabase. CTA `cw-button` de ancho completo en primary/on-primary, «Entrar» o «Crear cuenta». Bloquear envíos duplicados y anunciar progreso y errores en línea.
5. Una línea centrada bajo la acción, «¿Nuevo aquí? Crear cuenta» ↔ «¿Ya tienes cuenta? Iniciar sesión». Solo el verbo es botón. Quitar pestañas y avisos de métodos ausentes. Ocultar cambio sin correo o con registro cerrado. Si se cierra durante el alta, volver al acceso, conservar correo y explicar el cierre.
6. Fuera de la tarjeta, «Usar sin cuenta» · «chrono.ishiroart.com ▾». Enlazar `enterLocalMode()` y `hostOf(server)` real. Acortar visualmente hosts largos conservando su nombre accesible. Sin panel permanente ni indicador de conexión exitosa.
7. Botón del host con `aria-expanded` y `aria-controls`. Abrir debajo un formulario independiente con URL etiquetada, estado breve y «Conectar». Autoabrir solo ante fallo de conexión o respuesta inesperada. Conservar `check()`, persistencia, `probeSeq` y cierre al éxito. Sin métodos, indicar cómo cambiar de servidor o continuar localmente.

Conservar los manejadores y las condiciones de proveedores, incluidos Google heredado, PKCE web/Android, retorno externo, sesión pendiente y canje. Mantener `signInWithPassword`, fallback local existente, `signUpWithEmail`, verificación por correo y `api.login/register`.
Preservar `requestPasswordReset`, avisos del callback y vista exclusiva de recuperación con `updatePassword`, validación y cancelación. Distinguir `account_disabled` de `registration_closed`. Nunca ofrecer alta ante bloqueo.

## B · Selección y decisiones

### `components/CwSelect.tsx`

- Contrato controlado `CwSelect<T extends string | number>` con `id, label, value, options, onChange(value), disabled?, searchable?, placeholder?, name?, className?`. Opción `{value: T, label: string, leading?: ReactNode, subtitle?: string, disabled?: boolean}`. Admitir emoji, muestra o icono decorativo. Conservar valores vacíos, cero e identificadores especiales.
- Disparador `button type="button"` de 48px, etiqueta visible asociada y valor, chevrón, `aria-expanded`, `aria-controls` al abrir y `aria-haspopup` según listbox o dialog. Si hay name, enviar el valor mediante campo oculto deshabilitado junto al control.
- **<600px** reutilizar `Sheet` (`dialog.cw-sheet`, `showModal()`), título, cerrar, lista desplazable y margen seguro inferior. Filas de 48px mínimo, ampliables con subtítulo. Selección con check Mineral Sage y pareja secondary-container/on-secondary-container. Ejecutar `haptic.light()` una vez al cambiar.
- **≥600px** menú flotante anclado al disparador, `surface-container-high`, radio md (12px), separación 4px, ancho mínimo del botón limitado al espacio disponible. Invertir arriba si cabe mejor, reservar 8px a los bordes y recalcular al desplazar o redimensionar. Montar dentro del diálogo activo si existe.
- Lista etiquetada `role="listbox"`, hijos `role="option"` con ID estable, `aria-selected` y `aria-disabled`. Foco en lista con `aria-activedescendant`. Iniciar en selección o primera habilitada. Mantener visible la opción activa y distinguir foco de selección.
- Enter/Espacio abre. ArrowUp/ArrowDown, Home/End y escritura por prefijo (500ms, sin distinguir acentos) recorren habilitadas sin cambiar valor. Enter o clic confirma una vez. Escape, atrás o clic exterior cancelan. Devolver foco al disparador al confirmar o cancelar con teclado. Tab sale del menú de escritorio y permanece dentro de la hoja modal.
- Para zonas horarias y listas largas, buscador etiquetado antes de la lista. Filtrar por nombre y subtítulo, anunciar recuento o «Sin resultados». Flecha abajo transfiere foco a la lista. Limpiar filtro al cerrar. Consumir `cw-sheet-back` y teclas del menú antes del editor padre.

### Inventario de migración · 12 etiquetas select en `features/`

| Archivo y líneas originales | Comportamiento que conservar |
|---|---|
| `catalog/Catalog.tsx` 398, 518 | Cliente y proyecto de nueva tarea |
| `goals/Goals.tsx` 506, 523 y `calendar/CalendarGoalsAside.tsx` 243, 259 | Ámbito y entidad dependiente, reinicio al cambiar ámbito |
| `journal/Journal.tsx` 449, 467, 479 | Proyecto, etiqueta y tarea, deshabilitado sin tareas, evitar doble vibración |
| `reports/DetailedTable.tsx` 229 y `reports/Reports.tsx` 586 | Sin proyecto, archivado actual, bloqueo al guardar, teclas de edición y minutos numéricos |
| `settings/Settings.tsx` 90 | Migrar SelectRow y todos sus hijos a opciones tipadas, conservar zona actual aunque falte en la lista |

EntryEditor, AssignPicker y Account no contienen select nativo. Conservar los flujos personalizados. Sustituir las sugerencias datalist de `components/EntryEditor.tsx` 218 y `features/deck/Deck.tsx` 735 por combobox editable con la misma lista, manteniendo texto libre.
Conservar por ahora fecha/hora nativas para entrada exacta, validación y zona local en Goals, Reports, Calendar, CalendarPopover, EntryEditor y TimeRangeField. Un selector de opciones fijas perdería precisión.

### `components/ConfirmDialog.tsx`

- Cero llamadas nativas a confirm, alert o prompt en la fuente web. `confirm()` en EntryEditor 542 y ProfileTab 685 es local. Conservar esas acciones, `haptic.confirm()` y la protección de borradores de Sheet.
- API asíncrona compartida `confirmDialog(opts) → Promise<boolean>`, `alertDialog(opts) → Promise<void>`, `promptDialog(opts) → Promise<string | null>`. Encolar peticiones y resolver una vez. Cancelar devuelve false o null, distinto de texto vacío.
- Reutilizar Sheet modal etiquetada, radio xl, título, consecuencia breve, «Cancelar» y verbo específico. Aviso con «Entendido». Solicitud con campo etiquetado y error en línea. Foco inicial en cancelar si destructivo, campo si editable. Escape/atrás cancela, restaurar foco. Rojo solo para fallos o eliminación irreversible.

## Aceptación

- Usar roles `--cw-*` existentes y sus pares de texto. Copper Ember para acciones, Mineral Sage para selección, Warm Ochre para pausa o retraso. Cero violeta, púrpura, magenta, degradados, resplandores o animaciones infinitas. Movimiento reducido instantáneo.
- Objetivos ≥44×44px, foco 3px y separación 2px, contraste de texto 4.5:1 y límites 3:1. Probar teclado, lector, colores forzados, zoom 200%, nombres largos y anchos 320/390/599/600/768/820/960/1024/1440.
- Tras compilar, ejecutar desde raíz `node tests/e2e/visual_audit.mjs --require-browser` en ambos temas. Exigir cero fallos, errores de consola y desborde horizontal. Verificar aparte altura a 390×844, combinaciones de proveedores, recuperación, servidor caído, menús anidados y ausencia de select y diálogos globales.
