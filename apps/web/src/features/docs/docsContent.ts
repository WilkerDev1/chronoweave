export type Section = {
  id: string
  title: string
  text?: string
  steps?: string[]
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
          'Dale un nombre a la actividad, por ejemplo «Bocetos de portada». Puedes asignarle un proyecto ahora o al revisar el día.',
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
          ['Wear OS', 'Instala el APK del reloj en un dispositivo Wear OS con API 30 o superior, como el Galaxy Watch6 Classic. Vincúlalo desde Android.'],
          ['Linux', 'Descarga el paquete de escritorio .deb para tu arquitectura y ábrelo con el instalador de paquetes de Debian o Ubuntu.'],
        ],
        link: ['Ver descargas en GitHub', repo + '/releases'],
      },
      {
        id: 'siguiente', title: 'Organiza la semana',
        text: 'En Agenda, reserva un bloque para tu próximo boceto. En Metas, fija dos horas semanales para el proyecto. Cuando termines una sesión, compara el tiempo registrado con lo que habías previsto.',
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
        text: 'Si tienes habilitados los temporizadores simultáneos, inicia otra actividad mientras la primera sigue en marcha. Por ejemplo, mide una impresión y el tiempo que dedicas a dibujar mientras esperas. Pausa o detén cada una desde su propio control.',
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
        example: '**Portada**\n\n- Elegí el boceto de la izquierda.\n- Pendiente: probar la tinta en papel de algodón.',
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
        steps: ['En Metas, pulsa Crear meta. Escribe un nombre y elige el ámbito, por ejemplo un proyecto de ilustración.', 'Selecciona un período diario, semanal o mensual e indica la duración. Guarda y consulta en el dial cuánto te falta.'],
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
    title: 'Wear OS y Galaxy Watch',
    intro: 'Inicia una actividad desde la muñeca y recupera los minutos que pasaron antes de acordarte de pulsar el botón.',
    sections: [
      {
        id: 'vincular', title: 'Vincula Wear OS por Bluetooth',
        steps: ['Conecta el Galaxy Watch al teléfono y abre ChronoWeave en ambos dispositivos.', 'Inicia sesión en Android. El emparejamiento automático envía la configuración al reloj cercano sin que tengas que escribir un código.', 'Si sigue sin vincularse, abre Vincular reloj y termina el proceso en la muñeca. También puedes introducir el código de seis dígitos que muestra la web.'],
        note: 'Si el código caduca, genera otro. Usa siempre el más reciente.',
      },
      {
        id: 'bisel', title: 'Empecé hace…',
        text: 'Inicia Tiempo libre o toca un favorito. Durante los primeros cinco segundos, gira el bisel físico del Watch6 Classic hacia la izquierda. Cada muesca resta un minuto a la hora de inicio. Gira a la derecha para corregir.',
        tip: 'Para señalar una decisión sin parar el reloj, abre el detalle y toca «Marca este momento» mientras la actividad esté en marcha.',
      },
      {
        id: 'tarjeta', title: 'Tile y complicaciones',
        text: 'Añade la tarjeta de ChronoWeave a las tarjetas de Wear OS. En una esfera compatible, edita una complicación y elige ChronoWeave para consultar el estado. Activa Modo privado si prefieres ocultar los nombres.',
      },
      {
        id: 'offline', title: 'Trabaja sin conexión',
        text: 'El reloj conserva las acciones pendientes. Intenta sincronizarlas a través del teléfono por Bluetooth y puede usar Wi-Fi o LTE directamente. Al recuperar la conexión, revisa la cola en Ajustes y pulsa Sincronizar si hace falta.',
      },
      {
        id: 'esferas', title: 'Las tres esferas previstas',
        text: 'El diseño en desarrollo reúne tres vistas dentro de la app. Cronógrafo vivo muestra la actividad actual, Pomodoro mide el enfoque y El hilo del día recorre 24 horas de registros y marcas.',
        note: 'El cambio entre las tres esferas, el dictado de notas y la reasignación desde la muñeca forman parte de la propuesta. Si tu versión muestra una lista, edita el registro desde el teléfono.',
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
        rows: [['Ctrl+K', 'Abre o cierra la paleta. En Mac usa ⌘ K. Aquí abre el buscador de guías.'], ['↑ / ↓', 'Recorre los resultados.'], ['Ctrl+Inicio / Ctrl+Fin', 'Salta al primer o al último resultado en la app.'], ['Enter', 'Ejecuta la acción seleccionada.'], ['Esc', 'Cierra la paleta.']],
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
        example: 'npm --prefix apps/web ci && npm --prefix apps/web run build\ncargo build -p tracker-server\nCHRONOWEAVE_BIND=127.0.0.1:4311 \\\nCHRONOWEAVE_DATA_DIR=./data \\\nCHRONOWEAVE_WEB_DIR=apps/web/dist target/debug/tracker-server',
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
