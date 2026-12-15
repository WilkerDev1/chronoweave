# ChronoWeave · Mi cuenta

Contrato de diseño para `AccountManager` según [DESIGN.md](../DESIGN.md) y la [auditoría visual](VISUAL_AUDIT_AND_REDESIGN.md). Medidas en px CSS a raíz de 16 px. Son criterios de implementación y prueba.

## Entrada y estructura

- Avatar superior derecho → primer enlace «Mi cuenta» → `#/cuenta`. Cerrar menú, marcar enlace con `aria-current="page"`, llevar `main` al inicio y enfocar el título. Conservar los cinco destinos principales.
- `AccountManager.page.account` → `h1.page-title` «Mi cuenta» → `AccountTabs.cw-segments.account-tabs` → `section.account-panel` → una sola hoja contextual `Sheet` cuando proceda. La ruta ocupa toda la página.
- Orden de pestañas y paneles «Perfil y seguridad» → `ProfilePanel`, «Dispositivos y sesiones» → `SessionsPanel`, «Administración» → `AdminPanel`. Entrar en Perfil. Mantener selección al redimensionar.
- Solo montar la tercera pestaña, panel y consultas si `user.is_admin === true`. Al perder el permiso, cerrar acciones administrativas, retirar datos y volver a Perfil. El servidor autoriza cada operación.
- En «Solo este dispositivo», sustituir pestañas y panel por `LocalAccount.cw-card.account-empty` con `cloud_off`, título «Solo este dispositivo» y texto «Para gestionar tu cuenta y tus dispositivos, conecta un servidor de sincronización».
- Única acción «Conectar servidor» → abrir Ajustes en la conexión del servidor. Conservar trabajo local. Sin consultas de cuenta, cifras de ejemplo ni códigos de reloj.

## Geometría y lenguaje visual

- Acotar cada regla nueva a `.page.account` y sus descendientes `.account-*`. Usar primitivas `.cw-*` existentes sin redefinirlas globalmente. Una `.cw-card` por grupo, sin tarjetas anidadas ni FAB.
- 390×844 sin insets → cabecera 0–64 con «Mi cuenta» 22/28 y título de página visualmente oculto, un solo h1 accesible. Columna x=16–374, ancho 358. Pestañas y=80–136, primer grupo y=152.
- Barra y=764–844 más reserva de área segura cuando corresponda. Con temporizadores, reservar 80 adicionales para el resumen de 56 en y=696–752. Sin temporizadores recuperar los 80.
- Solo `.shell-main` desplaza la página en vertical. Pestañas en flujo, 24 de aire al final. Usar `min-width:0`, correos con `overflow-wrap:anywhere` y alturas mínimas que crecen al ampliar texto.
- Desde 600, rail de 88 y márgenes de 20, desde 840 márgenes de 24, desde 1200 de 32. Centrar la página en el espacio restante, ancho máximo 960, sin inspector.
- 1440×900 → x=284–1244, cabecera de 64, h1 28/36 en y=88, pestañas y=140–196 y panel desde y=220. Mantener una columna para sesiones y administración.
- Segmentos con fondo container, radio 28, padding 4, gap 4 y botones iguales de 48 mínimo. En compacto usar «Perfil», «Dispositivos», «Admin» con nombres accesibles completos. Si no caben, apilar y usar orientación vertical.
- Usar tokens `--cw-*` y sus pares `on-*`. Parchment / Obsidian en surface (#FFF8F2 / #171411), grupos surface-container-low, campos lowest, hojas high. Controles con outline, divisores con outline-variant.
- Copper Ember primary (#943B20 / #FFAF91) para acción principal, Mineral Sage secondary (#315F4B / #A5D3B7) para selección y estado activo, Warm Ochre tertiary (#765000 / #F7C464) para suspensión o demora.
- Reservar error (#A32623 / #FFB4AB) para fallos y eliminación irreversible. Sin violetas, púrpuras, degradados, brillo, neón, animaciones infinitas ni facturación.
- Grupos de radio 20 y padding 16 móvil / 20 escritorio. Separar controles 8, elementos hermanos 12 y secciones 24. Botón de 48 con radio 28, 8 al pulsar, sin variar su caja. Chips de radio 12.
- Source Sans 3 para filas 16/24, edición 16/24, detalle 14/20 y etiquetas 12/16. Texto hasta 68ch. IBM Plex Mono 600 tabular en `.cw-metric`. Material Symbols Rounded de 24, relleno al seleccionar.

## Perfil y seguridad · .account-profile

- Orden DOM `IdentityCard` → `PasswordCard` → `GoogleCard` → `PersonalDataCard`. A partir de 840 de ancho útil, identidad y datos ocupan ambas columnas. Contraseña y Google comparten dos columnas de 472 a ancho máximo, gap 16, alineadas arriba.
- `.account-identity` → monograma circular fijo de 56 en primary-container, columna flexible con nombre 22/28 y correo completo, botón `edit` de 48 «Editar nombre». Gap 12. Debajo, insignias y fecha a todo el ancho.
- «Administrador» con `shield` en secondary-container si es admin, «Cuenta personal» neutra en otro caso. Chips informativos «Correo» y/o «Google» solo para accesos configurados. «Miembro desde {fecha larga}».
- «Editar nombre» abre `.account-name-form` en la misma tarjeta y enfoca «Nombre visible» con autocomplete=name. Rechazar vacío tras quitar espacios, «Escribe tu nombre». Guardar con Enter, cancelar con Escape o «Cancelar».
- Mostrar «Guardando…» y después «Nombre actualizado» junto al campo. Actualizar nombre y monograma de cabecera tras confirmación. Ante fallo conservar el borrador y ofrecer «Reintentar».
- `.account-password` → «Cambiar contraseña», «Contraseña actual», «Nueva contraseña», reglas visibles del servidor y casilla «Cerrar sesión en otros dispositivos» inicialmente desmarcada. Acción «Cambiar contraseña».
- Para acceso exclusivo con Google usar «Crear contraseña local» como título y acción, omitir clave actual. Indicar qué regla falta mientras se escribe y «Cumple los requisitos» al cumplirlas. No inventar umbrales.
- Campos de 56 con etiqueta persistente, autocomplete=current-password / new-password y botón «Mostrar contraseña» / «Ocultar contraseña». Permitir pegar. Tras éxito vaciar claves, actualizar métodos y recargar sesiones si corresponde.
- `.account-google` solo con Google habilitado. Marca oficial, «Google», estado «Sin vincular» o correo vinculado y acción «Vincular Google» / «Desvincular Google». Volver del proveedor a Perfil y verificar el resultado.
- Sin contraseña local, bloquear «Desvincular Google» con ayuda visible «Crea una contraseña local para poder entrar sin Google». Si se desconoce la configuración, mostrar «No pudimos comprobar los métodos de acceso» y «Reintentar».
- `.account-data` → «Datos personales» y «Descargar copia completa (JSON)». Mostrar «Preparando copia…» hasta recibir el archivo. Excluir credenciales y tokens. Informar de fallos sin iniciar descargas vacías.
- Separador de 1 con 24 a cada lado → `.account-danger` → «Eliminar mi cuenta» en tinta error. Abrir `DeleteAccountSheet` con el correo visible y «Se eliminarán para siempre tu cuenta, actividades, notas, proyectos y adjuntos. No podrás recuperarlos».
- «Escribe tu correo para confirmar» y, si existe clave local, «Contraseña actual». Habilitar «Eliminar mi cuenta» solo con correo coincidente y clave requerida presente. Tras confirmación del servidor cerrar sesión y volver al acceso.

## Dispositivos y sesiones · .account-sessions

- `SessionSummary.account-summary` → «{n} sesiones activas» con singular correcto, «Vincular reloj Wear OS» con `watch` y «Cerrar en otros dispositivos» tonal. Una fila en escritorio, contador y botones de ancho completo apilados en móvil.
- Contar sesiones vigentes, incluida la actual. Si es la única, deshabilitar cierre colectivo y mostrar «Solo tienes abierta esta sesión». Confirmar el número de otras sesiones, conservar la actual.
- Reutilizar `WearPair`. Generar al abrir en remoto, mostrar seis cifras 3+3 con ceros iniciales, calcular caducidad desde `expires_at` incluso al volver a primer plano. «Regenerar» y «Cancelar». Actualizar lista al recibir acuse.
- `SessionList.account-session-list` → `li.account-session` por sesión, actual primero y resto por uso reciente. Fondo low, separador de 1, mínimo 80 móvil / 64 escritorio, padding 12 16, grid 40 minmax(0,1fr) 48, gap 12.
- Símbolo de 24 en círculo de 40 y plataforma textual. Web → `language`, Escritorio Linux → `computer`, Android → `smartphone`, Wear OS / Reloj → `watch`. Usar plataforma como nombre si falta el del dispositivo.
- Nombre 16/24 y «Este dispositivo» con check en secondary-container solo para el ID actual. Debajo «Último uso hace {intervalo} · Caduca el {fecha}». Proporcionar fecha y hora absolutas accesibles en `time`.
- `logout` de 48×48 con nombre «Cerrar sesión en {dispositivo}». Confirmar en hoja con nombre y plataforma, también para reloj. En la actual indicar «Volverás a la pantalla de acceso». Cierre reversible en tono neutro.
- Tras acuse, retirar fila, reconciliar contador y enfocar la acción siguiente o el resumen. Si era la actual, salir. Ante rechazo mantener la fila y explicar el fallo.

## Administración · .account-admin

- `PrivacyBanner.account-privacy` → `privacy_tip` y texto en secondary-container con padding 16. «Solo metadatos del servidor: los administradores nunca ven tus actividades, notas, proyectos ni adjuntos.»
- `AdminMetrics.account-kpis` → un `dl` de cuatro celdas iguales, gap 12, 2×2 en móvil y cuatro columnas desde 840 de ancho útil. Etiquetas 14/20, valores 22/28 tabulares con unidad explícita.
- «Total cuentas» · «Activas» · «Desactivadas» · «Espacio en adjuntos». Totales del servidor independientes del filtro. Usar «Sin datos» si falta una métrica.
- `ServerPolicy.account-policy` → «Registro abierto de nuevas cuentas» y estado debajo, switch de 52×32 en objetivo de 52×48 al final. «Abierto» / «Solo invitación / cerrado» según valor confirmado.
- Espacio o clic envía de inmediato `PATCH /api/v1/admin/config`. Durante «Guardando…» bloquear repetición. En fallo restaurar valor confirmado, anunciar «No se pudo cambiar el registro» y ofrecer reintento.
- `AccountsList.account-users` → h2 «Cuentas», campo «Buscar por nombre o correo» de 56 y chips «Todas · Activas · Desactivadas · Admin». Selección única con check y `aria-pressed`. Combinar búsqueda y filtro sin perder foco.
- `.account-user` móvil → tarjeta de 358, padding 16. Rejilla 40 minmax(0,1fr) 48, gap 8 para monograma, nombre con correo y `more_vert`. Debajo, rol y estado, luego metadatos en dos líneas flexibles.
- Desde 840 útiles, lista tonal continua de hasta 960, filas de 80 mínimo, padding 12 16, columnas 40 minmax(0,1fr) 156 minmax(0,1fr) 48, gap 12. Apilar rol y estado. Dividir filas con línea decorativa.
- «Administrador» / «Cuenta personal», «Activa» con check Sage / «Desactivada» con pausa Ochre. Cifras tabulares «{n} entradas · {n} adjuntos · {n} MB» y «Última actividad {fecha}». Sin enlaces al contenido.
- «Sin coincidencias» → «Limpiar filtros». Menú «Acciones de {correo}» con acciones en el orden siguiente. Mantener el ID objetivo al cambiar la lista y verificar permisos antes de confirmar.
- **Activar / Desactivar**. Confirmar con correo. Al desactivar avisar «Se cerrarán todas sus sesiones de inmediato». Revocar tokens al suspender. Al activar permitir nuevos accesos sin restaurar sesiones anteriores.
- **Restablecer contraseña**. `ResetPasswordSheet` identifica el correo y pide confirmar antes de generar. Tras éxito sustituir el formulario por «Contraseña temporal» y «Solo se mostrará una vez. Cópiala antes de cerrar».
- Mostrar clave completa seleccionable, botón «Copiar» de un toque, «Copiada» tras éxito o «Selecciona y copia la contraseña» si falla. «Listo» cierra y purga el secreto. Nunca registrarlo, persistirlo ni anunciarlo en vivo.
- **Hacer admin / Quitar admin**. Confirmar rol y correo. Bloquear cambios propios o retirada del último administrador activo. Mostrar «No puedes cambiar tu propio rol» o «Debe quedar un administrador activo» también al enfocar o tocar.
- **Eliminar cuenta**. Última acción separada en error. `DeleteAccountSheet` muestra «Se eliminarán para siempre la cuenta de {correo} y todos sus datos». Exigir «Escribe el correo de la cuenta» coincidente antes de habilitar «Eliminar cuenta».
- Proteger también al último administrador activo al desactivar o eliminar. Para la cuenta propia remitir a Perfil y aplicar la misma protección. Actualizar lista y métricas tras cada cambio confirmado.

## Interacción, accesibilidad y aceptación

- `tablist` «Secciones de Mi cuenta» con botones `tab` hijos directos, `aria-selected`, `aria-controls` y un solo tabindex=0. Flechas según orientación, Inicio/Fin para mover foco, Enter/Espacio para activar. Panel `tabpanel` con `aria-labelledby`.
- Menú con `aria-expanded`, flechas arriba/abajo, Inicio/Fin, Enter y Escape con retorno al disparador. Opciones bloqueadas con `aria-disabled`, eventos anulados y razón visible vinculada por `aria-describedby`.
- Reutilizar `Sheet(open, onClose, title, children, footer)` dentro de la página, `dialog.cw-sheet.showModal()`, fondo inerte, dock oculto. Móvil borde a borde, radio superior 28, asa 32×4 a 8 del borde, máximo 90dvh limitado por teclado. Escritorio centrado de 560.
- Solo desplazar el cuerpo de hoja con padding 16–24. Pie en flujo con 16 más inset, «Cancelar» y verbo explícito. Foco inicial en título o primer campo, nunca en eliminar. Tab contenido, Escape y cierre explícito restauran foco. Evitar envío destructivo implícito.
- Un `role=status` para resultados, errores junto al campo con `aria-invalid` y descripción asociada. Foco al primer error. Evitar dobles envíos. Descartar respuestas de otra cuenta o servidor. Nunca registrar códigos ni claves.
- En carga «Cargando cuenta…». Sin red conservar información conocida con «Sin conexión» y «Reintentar», bloquear operaciones remotas. Un fallo de red no activa modo local. No mostrar HTML, excepciones ni éxitos sin acuse.
- Objetivos 48×48, mínimo 44×44. Foco de 3 con separación de 2, contraste de texto 4,5:1 y controles 3:1. Tinta effect-fast 120 ms, presión spatial-fast 200, selección spatial 360, hoja spatial-slow 500. Movimiento reducido inmediato.
- Validar 320/390/768/820/1024/1440, ambos temas, zoom 200 %, insets 0/34, teclado virtual y físico, lector y colores forzados. Sin desplazamiento horizontal ni foco oculto. Probar correos largos, Google exclusivo, reloj, pérdida de permisos, último admin y rechazos concurrentes.
