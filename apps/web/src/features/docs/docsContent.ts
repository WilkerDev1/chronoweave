export type Section = {
  id: string
  title: string
  text?: string
  steps?: string[]
  gallery?: { file: string; alt: string; title: string; caption: string }[]
  rows?: [string, string][]
  example?: string
  tip?: string
  note?: string
  link?: [string, string]
}

type Guide = {
  id: string
  group: string
  icon: string
  label: string
  title: string
  intro: string
  sections: Section[]
}

const repo = 'https://github.com/WilkerDev1/chronoweave'

export const guides: Guide[] = [
  {
    id: 'inicio', group: 'Primeros pasos', icon: 'explore', label: 'Introducción',
    title: 'Empieza con ChronoWeave',
    intro: 'Registra tu primera actividad, encuentra el bloque en la Bitácora y descubre cómo llevar ese tiempo a tus metas.',
    sections: [
      {
        id: 'registro', title: 'Tu primer registro',
        steps: [
          'Abre Timers y pulsa Iniciar. En el móvil, toca el botón de reproducción de la barra inferior. El tiempo empieza a contar desde ese toque.',
          'Dale un nombre a la actividad, por ejemplo «Lectura». Puedes asignarle un proyecto ahora o al revisar el día.',
          'Pulsa Detener. Abre Bitácora y busca el registro de hoy para añadir una nota o una foto.',
        ],
        tip: '¿Solo quieres probar el reloj? El Pomodoro de la portada arranca solo y no guarda nada en tu cuenta.',
      },
      {
        id: 'plataformas', title: 'Elige tu plataforma',
        text: 'En la web necesitas conexión y una cuenta. En Android y Linux puedes empezar con datos locales y sin iniciar sesión.',
        rows: [
          ['Web', 'Abre la app en un navegador actualizado. Usa Google o correo según las opciones de tu servidor.'],
          ['Android', 'Instala el APK arm64 en un teléfono de 64 bits con Android 7 o posterior. Permite las notificaciones para controlar el reloj.'],
          ['Wear OS', 'Instala el APK del reloj en un dispositivo Wear OS con API 30 o superior. Vincúlalo desde Android.'],
          ['Linux', 'Descarga el paquete de escritorio .deb para tu arquitectura y ábrelo con el instalador de paquetes de Debian o Ubuntu.'],
        ],
        link: ['Ver descargas en GitHub', repo + '/releases/latest'],
      },
      {
        id: 'siguiente', title: 'Organiza la semana',
        text: 'En Agenda, reserva un bloque para tu próxima sesión de lectura. En Metas, fija dos horas semanales para el proyecto. Cuando termines una sesión, compara el tiempo registrado con lo que habías previsto.',
        link: ['Aprender a crear una meta', '#/docs/metas'],
      },
    ],
  },
  {
    id: 'timers', group: 'Registro', icon: 'timer', label: 'Timers y Pomodoro',
    title: 'Temporizadores y Pomodoro',
    intro: 'Cuenta el tiempo que dedicas a una actividad o reserva un bloque de concentración con un descanso al final.',
    sections: [
      {
        id: 'libre', title: 'Inicio libre en un toque',
        text: 'En Timers, pulsa Iniciar sin completar la descripción. Puedes ponerle nombre después. Para repetir una actividad frecuente, guárdala en el catálogo de actividades rápidas e iníciala desde su tarjeta.',
        tip: 'Pausa si vas a volver a la misma tarea. Detén el reloj para cerrar el registro y empezar otro.',
      },
      {
        id: 'simultaneos', title: 'Varios relojes a la vez',
        text: 'Si tienes habilitados los temporizadores simultáneos, inicia otra actividad mientras la primera sigue en marcha. Por ejemplo, registra un viaje en tren y el tiempo que dedicas a leer durante el trayecto. Pausa o detén cada una desde su propio control.',
        note: 'Dos registros pueden cubrir los mismos minutos. Tenlo en cuenta al sumar duraciones por actividad.',
      },
      {
        id: 'pomodoro', title: 'Ajusta el dial de Pomodoro',
        text: 'Abre Timers → Pomodoro. Antes de empezar, toca la pastilla de duración del dial ondulado para cambiar el ritmo. La primera cifra indica minutos de enfoque y la segunda, minutos de descanso.',
        rows: [['25/5', 'Un bloque breve para empezar.'], ['50/10', 'Una sesión larga con una pausa corta.'], ['45/15', 'Un cuarto de hora libre entre sesiones.']],
        steps: ['Selecciona la actividad y pulsa Iniciar enfoque.', 'Usa Pantalla completa para dejar el dial a la vista. Al terminar, elige si quieres descansar o saltar la pausa.'],
      },
      {
        id: 'android', title: 'Notificación de Android',
        text: 'Con un temporizador activo, despliega las notificaciones. La tarjeta persistente permite pausar, reanudar o detener la actividad sin volver a abrir la app. Si falta, comprueba el permiso de notificaciones de ChronoWeave en Android.',
      },
    ],
  },
  {
    id: 'agenda', group: 'Registro', icon: 'calendar_month', label: 'Agenda y Bitácora',
    title: 'Agenda, Bitácora y multimedia',
    intro: 'Reserva tiempo antes de empezar y conserva una prueba de lo que hiciste junto a cada registro.',
    sections: [
      {
        id: 'semana', title: 'Semana y Split',
        text: 'Abre Agenda → Semana para ver los siete días. Cambia a Split para comparar dos carriles por día. Los bloques discontinuos son planes y los sólidos muestran el tiempo registrado.',
        tip: 'Si reservaste de 9 a 10 y empezaste a las 9:15, conserva el plan y registra la hora real en el otro carril.',
      },
      {
        id: 'huecos', title: 'Selecciona un hueco',
        steps: ['Busca un espacio libre en el día. Arrastra en la cuadrícula o mantén pulsado en una pantalla táctil para seleccionar el intervalo.', 'Ajusta el inicio y el final, elige si quieres planificar o registrar y guarda el bloque.'],
      },
      {
        id: 'hilo', title: 'El hilo del día',
        text: 'Recorre las 24 horas del día en la Bitácora. Localiza la franja de la sesión, abre su entrada y revisa el nombre, el proyecto y las notas. Las marcas del reloj te ayudan a recordar cuándo ocurrió algo importante.',
      },
      {
        id: 'notas', title: 'Notas en Markdown',
        text: 'Abre el registro, edita sus notas y guarda los cambios. Copia este ejemplo para separar una decisión del siguiente paso.',
        example: '**Informe semanal**\n\n- Elegí los datos del resumen.\n- Pendiente: revisar las cifras.',
      },
      {
        id: 'evidencias', title: 'Fotos, audios y PDF',
        text: 'En los adjuntos del registro, selecciona una foto, una grabación o un PDF. Para revisar varios archivos juntos, abre Reportes, acota el período y busca Evidencias.',
      },
    ],
  },
  {
    id: 'metas', group: 'Análisis', icon: 'insights', label: 'Metas y reportes',
    title: 'Metas y reportes',
    intro: 'Convierte una intención en horas concretas y comprueba cómo se distribuyen a lo largo de la semana.',
    sections: [
      {
        id: 'crear', title: 'Crea una meta',
        steps: ['En Metas, pulsa Crear meta y escribe un nombre.', 'Elige un proyecto para contar solo sus horas o una etiqueta para reunir actividades de varios proyectos. Por ejemplo, usa «Lectura» para sumar tus sesiones de lectura.', 'Selecciona un período diario, semanal o mensual e indica la duración. Guarda y consulta en el dial cuánto te falta.'],
      },
      {
        id: 'enfoque', title: 'Completa con enfoque',
        text: 'Si a una meta diaria o semanal activa le faltan entre 5 y 90 minutos, pulsa «Completar con … min de enfoque». Revisa el bloque sugerido en Pomodoro y pulsa Iniciar enfoque.',
        note: 'Si ya hay un Pomodoro en marcha o en pausa, termina esa sesión antes de preparar otra.',
      },
      {
        id: 'vistas', title: 'Tres vistas del mismo período',
        rows: [['Resumen', 'Consulta los indicadores de tiempo registrado. Filtra por proyecto para aislar una actividad.'], ['Detallado', 'Revisa las entradas una por una y edita los campos disponibles en la propia tabla.'], ['Matriz semanal', 'Cruza siete días con 24 horas. Busca las franjas de mayor actividad antes de reservar tu próximo bloque.']],
      },
      {
        id: 'clasificar', title: 'Clasifica en dos toques',
        text: 'Si aparece tiempo sin proyecto en Resumen, pulsa Clasificar y elige el proyecto sugerido para el grupo correspondiente. Revisa qué entradas comparten descripción antes de aplicar el cambio.',
      },
      {
        id: 'csv', title: 'Exporta un CSV',
        text: 'Comprueba las fechas y los filtros en Reportes. Usa la exportación CSV para abrir el resultado en una hoja de cálculo. Para trasladar el catálogo y los ajustes, usa la copia JSON.',
        link: ['Ver copias de seguridad', '#/docs/privacidad/copias'],
      },
    ],
  },
  {
    id: 'wear', group: 'Dispositivos', icon: 'watch', label: 'Wear OS',
    title: 'ChronoWeave en Wear OS',
    intro: 'Desliza el dedo a izquierda o derecha en tu reloj Wear OS para pasar del cronógrafo al Pomodoro y al hilo del día.',
    sections: [
      {
        id: 'esferas', title: 'Las tres páginas del reloj',
        text: 'En cada página, gira el bisel o la corona giratoria para recorrer las opciones. También puedes deslizar el dedo en vertical. Las capturas muestran la interfaz en inglés.',
        gallery: [
          {
            file: '01-p0-chrono.png', alt: 'Cronógrafo en 6:08:26 con ajuste, pausa y marca bajo la hora.',
            title: '0 · Cronógrafo vivo', caption: 'Toca la hora para abrir Detalle. Mantenla pulsada para marcar el momento sin interrumpir la actividad.',
          },
          {
            file: '02-p1-pomodoro.png', alt: 'Primer bloque de cuatro con 25 minutos de enfoque y 5 de descanso.',
            title: '1 · Pomodoro horológico', caption: 'Toca la actividad para alternar entre «Sin filtro» y tus favoritos. Pulsa Iniciar para comenzar el bloque.',
          },
          {
            file: '03-p2-hilo.png', alt: 'Arco de 24 horas con 6 h 8 min de trabajo y una marca.',
            title: '2 · El hilo del día', caption: 'Lee el total trabajado en el centro y localiza los tramos y las marcas en el arco de las 24 horas.',
          },
        ],
        link: ['Ir a la tabla de gestos y atajos', '#/docs/wear/atajos-reloj'],
      },
      {
        id: 'bisel', title: 'Cronógrafo y ajuste de inicio',
        text: 'Gira el bisel o la corona giratoria para recorrer Inicio rápido → temporizadores activos → + Nuevo → Más. Pasar por una parada nunca inicia ni detiene una actividad.',
        gallery: [
          {
            file: '01b-deck-next.png', alt: 'Inicio rápido con el botón de reproducción bajo Tiempo libre.',
            title: 'Inicio rápido', caption: 'Toca ▶ una vez para iniciar Tiempo libre. En el cronógrafo, pulsa el botón de las 6 para pausar o reanudar y el de las 4 para añadir una marca.',
          },
          {
            file: '04-detail.png', alt: 'Detalle con la duración y los controles de pausa, marca y detención.',
            title: 'Detalle del temporizador', caption: 'Toca la hora del cronógrafo. Desde aquí puedes pausar, elegir «Marca este momento» o detener el temporizador.',
          },
          {
            file: '04b-adjust.png', alt: 'Ajuste de inicio en cero minutos con paso de un minuto, botones menos y más y opción Cancelar.',
            title: 'Empecé hace…', caption: 'Toca ↺ a las 8 en el cronógrafo. Elige pasos de ±1 o ±5 min y usa − o +. Confirmar guarda un solo ajuste. Cancelar o Atrás descarta los cambios.',
          },
        ],
      },
      {
        id: 'enfoque', title: 'Pomodoro y descansos',
        gallery: [
          {
            file: '02b-pomodoro-preset.png', alt: 'Pomodoro listo para 45 minutos de enfoque y 15 de descanso.',
            title: 'Duración del bloque', caption: 'En reposo, toca la cuenta o gira el bisel o la corona giratoria para alternar entre 25, 45 y 50 min. Durante el ciclo puedes pausar, detener o saltar el descanso.',
          },
        ],
        tip: 'A partir del segundo bloque, toca el indicador «Ready · 2/4» y confirma si quieres volver al primer bloque del ciclo.',
      },
      {
        id: 'hilo', title: 'Recorre el hilo del día',
        text: 'Toca el centro para cambiar de modo. En ambos modos, pulsa Ahora para volver al presente.',
        gallery: [
          {
            file: '03b-hilo-evento.png', alt: 'Tramo de 17:19 a 17:20 con el botón Ahora en la parte inferior.',
            title: 'Modo eventos', caption: 'Gira el bisel o la corona giratoria para ir de un tramo o una marca al siguiente.',
          },
          {
            file: '03c-hilo-minuto.png', alt: 'Cursor a las 17:19 con el indicador ±1 min sobre la hora.',
            title: 'Minuto a minuto', caption: 'Avanza o retrocede un minuto por paso para consultar un instante concreto.',
          },
        ],
      },
      {
        id: 'clasificar', title: 'Clasifica desde la muñeca',
        text: 'En Detalle, toca el título o gira el bisel o la corona giratoria para entrar en Clasificar. Recorre Proyecto → Etiquetas → Título → Nota y pulsa Abrir en la opción que quieras editar.',
        gallery: [
          {
            file: '05-classify-project.png', alt: 'Selector de proyecto sin asignar con el botón Abrir.',
            title: 'Proyecto y etiquetas', caption: 'Elige el proyecto de la actividad. Pasa a Etiquetas para identificar el tipo de trabajo.',
          },
          {
            file: '05c-classify-title.png', alt: 'Opción Título con el nombre actual del temporizador.',
            title: 'Título y nota', caption: 'Cambia el nombre en Título o abre Nota para añadir una línea a la bitácora.',
          },
          {
            file: '06-text-entry.png', alt: 'Entrada de una nota con la opción Dictar y el inicio de la opción Escribir.',
            title: 'Dictado y teclado', caption: 'Elige Dictar para usar la voz o desplázate hasta Escribir para introducir el texto con el teclado del reloj.',
          },
        ],
      },
      {
        id: 'nuevo', title: '+ Nuevo y Favoritos',
        gallery: [
          {
            file: '09-new-picker.png', alt: 'Selector de actividad con Tiempo libre y Por proyecto al inicio de la lista.',
            title: 'Selector + Nuevo', caption: 'Elige Tiempo libre, Por proyecto, Por etiqueta o Favoritos según cómo quieras registrar la actividad.',
          },
          {
            file: '09e-favorites-dial.png', alt: 'Dial con el primero de cuatro favoritos seleccionado y bloque libre.',
            title: 'Dial de Favoritos', caption: 'Gira el bisel o la corona giratoria hasta ver el favorito en el centro. Deja Libre si prefieres empezar sin límite de tiempo.',
          },
          {
            file: '09g-favorites-block.png', alt: 'Favorito con un bloque de 15 minutos sobre el botón Iniciar.',
            title: 'Bloque de enfoque', caption: 'Toca «Block · Free» para recorrer Libre, 15, 25, 45, 60 y 90 min. Cuando veas la duración deseada, pulsa Iniciar.',
          },
        ],
      },
      {
        id: 'mas', title: 'Más, Metas y Ajustes',
        gallery: [
          {
            file: '08-more.png', alt: 'Menú Más con Metas y Ajustes y el estado Vinculado.',
            title: 'Más', caption: 'Abre Más al final del recorrido del cronógrafo. Bajo Ajustes puedes comprobar si el reloj está vinculado.',
          },
          {
            file: '07-goals.png', alt: 'Pantalla de Metas sin metas sincronizadas y con el botón Iniciar.',
            title: 'Metas', caption: 'Cuando sincronices tus metas, consulta el progreso en los anillos. El botón Iniciar permite arrancar rápidamente desde esta pantalla.',
          },
        ],
        tip: 'Activa el Modo privado en Ajustes para ocultar los nombres de las actividades.',
      },
      {
        id: 'vincular', title: 'Vincula el reloj Wear OS',
        steps: [
          'Conecta el reloj al teléfono por Bluetooth y abre ChronoWeave en ambos.',
          'Inicia sesión en Android. El emparejamiento automático envía la configuración al reloj cercano.',
          'Si sigue sin vincularse, abre Vincular reloj y completa el proceso en la muñeca. También puedes introducir en el reloj el código de seis dígitos que muestra la web. Si caduca, genera otro.',
        ],
      },
      {
        id: 'offline', title: 'Sincronización y uso sin conexión',
        text: 'El reloj puede sincronizarse directamente por Wi-Fi o LTE, o a través del teléfono por Bluetooth. Sin conexión, conserva las acciones pendientes. Cuando vuelvas a tener conexión, revisa la cola en Ajustes y pulsa Sincronizar si hace falta.',
      },
      {
        id: 'tarjeta', title: 'Accesos desde la esfera',
        text: 'Añade la tarjeta (Tile) de ChronoWeave a las tarjetas de Wear OS. Para consultar el estado desde una esfera compatible, edita una complicación y selecciona ChronoWeave.',
      },
      {
        id: 'atajos-reloj', title: 'Gestos y atajos',
        text: 'No existe doble toque. Deslizar en vertical equivale a girar el bisel o la corona giratoria, con aproximadamente 30 dp de desplazamiento por paso.',
        rows: [
          ['Deslizar en horizontal', 'Cambia entre Cronógrafo, Pomodoro e Hilo del día.'],
          ['Bisel o corona giratoria · Deslizar en vertical', 'Recorre paradas, opciones o instantes según la página.'],
          ['Tocar la hora', 'Abre Detalle del temporizador.'],
          ['Mantener pulsada la hora', 'Añade «Marca este momento».'],
          ['↺ · A las 8', 'Ajusta el inicio en pasos de ±1 o ±5 min.'],
          ['Pausa o ▶ · A las 6', 'Pausa o reanuda el temporizador.'],
          ['Marca · A las 4', 'Guarda una marca sin detener la actividad.'],
          ['Cuenta de Pomodoro', 'En reposo, toca o gira para elegir 25, 45 o 50 min.'],
          ['Actividad de Pomodoro', 'Alterna entre «Sin filtro» y tus favoritos.'],
          ['Ready · 2/4', 'Desde el segundo bloque, pide confirmación para reiniciar el ciclo.'],
          ['Centro del hilo', 'Alterna entre eventos y pasos de ±1 min.'],
          ['Ahora', 'Vuelve al presente en el hilo del día.'],
          ['Clasificar', 'En Detalle, toca el título o gira para acceder a Proyecto, Etiquetas, Título y Nota.'],
          ['Block · Free', 'En Favoritos, elige Libre o un bloque de 15, 25, 45, 60 o 90 min.'],
          ['Tarjeta (Tile)', 'Toca el centro para abrir Detalle o el control inferior para iniciar, pausar o reanudar. Sin actividad puedes elegir Tiempo libre o el primer favorito.'],
          ['Complicaciones', 'Según la complicación, toca para abrir Detalle, consultar Metas o iniciar Tiempo libre desde «Iniciar».'],
          ['Actividad en curso', 'Toca la notificación en curso para volver al cronógrafo.'],
        ],
      },
    ],
  },
  {
    id: 'atajos', group: 'Referencia', icon: 'keyboard', label: 'Atajos y comandos',
    title: 'Atajos de teclado y comandos',
    intro: 'Abre la paleta desde cualquier sección de la app. Si no responde, revisa los atajos de teclado en Ajustes y cierra cualquier diálogo abierto.',
    sections: [
      {
        id: 'paleta', title: 'Paleta de comandos',
        rows: [['Ctrl+K', 'Abre o cierra la paleta. En macOS usa ⌘ K. Aquí abre el buscador de guías.'], ['↑ / ↓', 'Recorre los resultados.'], ['Ctrl+Inicio / Ctrl+Fin', 'Salta al primer o al último resultado en la app.'], ['Enter', 'Ejecuta la acción seleccionada.'], ['Esc', 'Cierra la paleta.']],
      },
      {
        id: 'comandos', title: 'Navegación y Pomodoro',
        text: 'Pulsa Ctrl+K, escribe el nombre del comando y confirma con Enter.',
        rows: [['Agenda', 'Abre el calendario. También puedes buscar Bitácora, Metas o Reportes.'], ['Iniciar temporizador', 'Prepara una actividad en la barra de inicio.'], ['Pomodoro', 'Abre el dial para elegir la duración.'], ['Iniciar Pomodoro', 'Activa el control principal del dial si está disponible.'], ['Cambiar tema', 'Pasa al siguiente modo de apariencia.']],
      },
      {
        id: 'agenda', title: 'Dentro de Agenda',
        rows: [['← / →', 'Cambia de día o de vista cuando el selector tiene el foco.'], ['Inicio / Fin', 'Ve al primer o al último elemento del selector.'], ['Enter', 'Abre el bloque seleccionado.'], ['Esc', 'Cancela la edición en la cuadrícula.']],
      },
    ],
  },
  {
    id: 'privacidad', group: 'Referencia', icon: 'shield', label: 'Privacidad y sincronización',
    title: 'Privacidad y sincronización',
    intro: 'Elige dónde guardar tus registros, prepara una copia portátil o ejecuta tu propio servidor de sincronización.',
    sections: [
      {
        id: 'cuenta', title: 'Cuenta y modo local',
        text: 'Usa Google o correo en los dispositivos que quieras sincronizar con la misma cuenta. En Mi cuenta puedes revisar los dispositivos conectados. ChronoWeave funciona sin rastreo publicitario.',
        tip: 'En Android y Linux, el modo local guarda los datos en ese dispositivo. Si trabajas sin conexión con una cuenta, espera a que se envíen los cambios pendientes antes de cerrar sesión.',
      },
      {
        id: 'copias', title: 'Copias de seguridad JSON',
        text: 'Abre Ajustes → Copia de seguridad → Exportar. Guarda el JSON en un lugar privado. Para recuperarlo, elige Restaurar y selecciona el archivo. Haz una copia del estado actual antes de restaurar.',
        note: 'La copia portátil de Ajustes incluye catálogo, registros, metas y preferencias. Conserva los adjuntos por separado. Las credenciales quedan fuera del archivo.',
      },
      {
        id: 'servidor', title: 'Autoalojamiento local',
        text: 'Desde la raíz del repositorio, con Node.js, npm y Rust instalados, compila la web y ejecuta tracker-server. Abre http://127.0.0.1:4311 en el mismo equipo.',
        example: 'npm --prefix apps/web ci &&\nnpm --prefix apps/web run build\ncargo build -p tracker-server\nCHRONOWEAVE_BIND=127.0.0.1:4311 \\\nCHRONOWEAVE_DATA_DIR=./data \\\nCHRONOWEAVE_WEB_DIR=apps/web/dist target/debug/tracker-server',
        link: ['Código fuente en GitHub', repo],
      },
      {
        id: 'variables', title: 'Variables de entorno',
        rows: [['CHRONOWEAVE_BIND', 'Dirección y puerto de escucha.'], ['CHRONOWEAVE_DATA_DIR', 'Directorio persistente de la base SQLite.'], ['CHRONOWEAVE_WEB_DIR', 'Carpeta del cliente compilado.'], ['CHRONOWEAVE_PUBLIC_URL', 'Origen público del servicio.'], ['CHRONOWEAVE_JWT_SECRET', 'Clave de firma de al menos 32 caracteres. Si se omite, el servidor genera una clave local.']],
      },
      {
        id: 'api', title: 'API de tracker-server',
        text: 'Consulta los métodos principales bajo /api/v1. Para probar la disponibilidad local, el primer ejemplo consulta los proveedores de acceso sin enviar credenciales.',
        example: 'curl http://127.0.0.1:4311/api/v1/auth/providers',
        rows: [['GET /api/v1/auth/providers', 'Opciones de acceso disponibles.'], ['GET /api/v1/timers', 'Temporizadores de la cuenta.'], ['POST /api/v1/timers/start', 'Inicia un registro.'], ['GET /api/v1/entries', 'Lista los registros.'], ['GET /api/v1/goals/progress', 'Progreso de las metas.'], ['GET /api/v1/reports/export.csv', 'Exportación de reportes.'], ['POST /api/v1/sync/push', 'Envía cambios locales.'], ['POST /api/v1/sync/pull', 'Recupera cambios del servidor.']],
      },
    ],
  },
]
