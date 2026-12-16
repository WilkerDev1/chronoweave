export const contact = 'capellancoronadowilker@gmail.com'
export const updated = '16 de diciembre de 2026'

const googlePolicy = 'https://developers.google.com/terms/api-services-user-data-policy'
const googlePermissions = 'https://myaccount.google.com/permissions'

export const documents = {
  privacidad: {
    title: 'Política de Privacidad',
    intro: 'ChronoWeave es responsable del tratamiento de tus datos. Lo que guardamos depende de si usas la aplicación en modo local o con una cuenta.',
    sections: [
      {
        title: 'Datos que guardamos',
        paragraphs: [
          'Usamos tu correo electrónico para identificar tu cuenta.',
          'Guardamos los registros de tiempo, proyectos, tareas, etiquetas y metas que creas para organizar tu actividad y preparar tus reportes. La bitácora contiene las notas que escribes y los archivos que decides adjuntar, como fotos y audios.',
        ],
      },
      {
        title: 'Acceso y uso de los datos',
        paragraphs: [
          'No vendemos ni alquilamos tus datos personales. No los compartimos con anunciantes ni con otros terceros para que los usen con fines propios.',
          'El servidor de sincronización de ChronoWeave guarda los datos de tu cuenta para que puedas consultarlos y actualizarlos desde tus dispositivos.',
        ],
      },
      {
        title: 'Datos de usuario de Google y Uso Limitado',
        paragraphs: [
          'Si entras con Google, Supabase Auth solicita únicamente tres permisos básicos no sensibles de OAuth (openid, email y profile). Solo usamos estos datos para autenticar tu cuenta y mostrar tu correo electrónico, nombre y avatar en tu perfil.',
          {
            before: 'El uso y la transferencia por parte de ChronoWeave de la información recibida de las API de Google se ajustarán a la ',
            label: 'Google API Services User Data Policy',
            href: googlePolicy,
            after: ', incluidos los requisitos de Uso Limitado (Limited Use).',
          },
          'Nunca vendemos los datos de Google a terceros ni los usamos para publicidad, elaboración de perfiles o entrenamiento de modelos de inteligencia artificial.',
          {
            before: 'Para revocar el acceso, abre los ',
            label: 'permisos de tu cuenta de Google',
            href: googlePermissions,
            after: ', selecciona ChronoWeave y retira el acceso. Esto no elimina tu cuenta de ChronoWeave.',
          },
          'Para eliminar tu cuenta y todos sus datos, abre Cuenta y selecciona «Eliminar mi cuenta». También puedes solicitarlo por correo en la sección «Eliminación y contacto».',
        ],
      },
      {
        title: 'Permisos del dispositivo',
        paragraphs: [
          'Notificaciones (POST_NOTIFICATIONS). En Android y Wear OS mostramos el temporizador activo, los avisos de Pomodoro y los recordatorios que configures. El servicio en primer plano (FOREGROUND_SERVICE y FOREGROUND_SERVICE_SPECIAL_USE) mantiene visible el temporizador mientras está en marcha.',
          'Cámara, archivos y micrófono. En la Bitácora solo accedemos a la cámara (CAMERA en Android) cuando eliges tomar una foto, al archivo que seleccionas al adjuntarlo y al micrófono en la web cuando decides grabar una nota de voz. No solicitamos acceso general a tus archivos, ubicación ni contactos.',
          'Red y Wear OS. Usamos la conexión y su estado (INTERNET y ACCESS_NETWORK_STATE) para sincronizar temporizadores, catálogo y metas entre dispositivos. El reloj y el teléfono también se comunican mediante Wearable Data Layer.',
          'Vibración (VIBRATE). Puedes activar la respuesta háptica para confirmar acciones con una vibración breve.',
          'Puedes retirar en cualquier momento los permisos que gestiona tu sistema o navegador desde sus ajustes. Solo se verán afectadas las funciones correspondientes. Conservarás el acceso a tu cuenta.',
        ],
      },
      {
        title: 'Modo local y dispositivos',
        paragraphs: [
          'En escritorio y Android puedes trabajar en modo local sin crear una cuenta. En ese modo, los registros se guardan en el dispositivo. Si borras los datos de la aplicación, puedes perderlos. Guarda una copia antes de cambiar de equipo.',
          'Si usas una cuenta y trabajas sin conexión, los cambios quedan pendientes en el dispositivo. Al recuperar la conexión, la aplicación intercambia con el servidor los cambios desde la última sincronización. Así evita descargar todo el historial cada vez.',
          'Si vinculas un reloj Wear OS, el reloj y el teléfono Android intercambian información sobre tus actividades y las acciones del temporizador. Así puedes iniciar una actividad en el reloj y continuar en el teléfono.',
        ],
      },
      {
        title: 'Conservación y copias',
        paragraphs: [
          'Conservamos los datos de tu cuenta mientras la mantengas activa y no solicites su eliminación. En Cuenta puedes descargar una copia completa en JSON. Para abrir un informe en una hoja de cálculo, elige las fechas y los filtros en Reportes y expórtalo en CSV.',
          'Las copias que descargues quedan bajo tu control. Guárdalas en un lugar seguro y conserva también los originales de tus fotos y audios.',
        ],
      },
      {
        title: 'Eliminación y contacto',
        paragraphs: [
          'Para borrar tu cuenta y todos sus datos del servidor, abre Cuenta y selecciona «Eliminar mi cuenta». Esta acción es irreversible e incluye tus registros, notas y adjuntos. Las copias que hayas descargado y los datos independientes del modo local se eliminan desde cada dispositivo.',
        ],
        contactPrompt: 'También puedes solicitar la eliminación de tu cuenta y sus datos, pedir una copia o consultar cualquier duda sobre privacidad escribiendo a',
      },
    ],
  },
  terminos: {
    title: 'Términos de Uso',
    intro: 'Estas condiciones del servicio regulan el uso de ChronoWeave, una aplicación de registro personal del tiempo para web, escritorio, Android y Wear OS.',
    sections: [
      {
        title: 'El servicio',
        paragraphs: [
          'Puedes medir el tiempo que dedicas a tus actividades, organizar proyectos, añadir notas y revisar tus avances. En escritorio y Android puedes trabajar en modo local. Para sincronizar tus registros entre equipos necesitas una cuenta.',
        ],
      },
      {
        title: 'Tu cuenta y el uso aceptable',
        paragraphs: [
          'Si entras con Google, los términos de Google se aplican a la autenticación. Tú decides qué permisos concedes y puedes retirarlos cuando quieras desde tu cuenta de Google, el sistema o el navegador.',
          'Protege tus credenciales y los dispositivos donde dejes la sesión abierta. Si detectas un acceso que no reconoces, cierra las sesiones afectadas y avísanos cuanto antes.',
          'Eres responsable del contenido que subes. Adjunta solo archivos propios o que tengas permiso para usar. Respeta la privacidad de quienes aparezcan en fotos o grabaciones. No intentes acceder a cuentas ajenas, introducir archivos dañinos ni interrumpir el servicio.',
        ],
      },
      {
        title: 'Propiedad y exportación',
        paragraphs: [
          'Tus registros, notas y adjuntos siguen siendo tuyos. Nos autorizas a almacenarlos, procesarlos y sincronizarlos únicamente para prestarte el servicio.',
          'Puedes exportar tus datos libremente. En Cuenta puedes descargar una copia completa en JSON y en Reportes puedes obtener un CSV de la selección que elijas. También puedes eliminar tu cuenta y todos sus datos desde Cuenta en cualquier momento.',
        ],
      },
      {
        title: 'Disponibilidad',
        paragraphs: [
          'Ofrecemos el software «tal cual». Las actualizaciones, las tareas de mantenimiento o los problemas de conexión pueden interrumpir el acceso o retrasar la sincronización. No garantizamos un funcionamiento continuo ni libre de errores.',
          'Antes de desinstalar la aplicación o cambiar de dispositivo, comprueba que los cambios se hayan sincronizado y guarda una copia de los datos que quieras conservar.',
        ],
      },
      {
        title: 'Cambios y contacto',
        paragraphs: [
          'Podemos actualizar estas condiciones cuando cambien las funciones del servicio o las obligaciones aplicables. Publicaremos aquí la versión vigente con su fecha de actualización.',
        ],
        contactPrompt: 'Para solicitar soporte o hacer una consulta legal, escribe a',
      },
    ],
  },
}

export type LegalRoute = keyof typeof documents

export const englishDocuments: typeof documents = {
  privacidad: {
    title: 'Privacy Policy',
    intro: 'ChronoWeave is responsible for processing your data. What we store depends on whether you use local mode or sign in with an account.',
    sections: [
      {
        title: 'Data we store',
        paragraphs: [
          'We use your email address to identify your account.',
          'We store the time entries, projects, tasks, tags and goals you create to organize your activities and generate reports. Your journal contains the notes you write and files you choose to attach, such as photos and audio recordings.',
        ],
      },
      {
        title: 'Access to and use of data',
        paragraphs: [
          'We do not sell or rent your personal data. We do not share it with advertisers or other third parties for their own purposes.',
          'The ChronoWeave sync server stores your account data so you can view and update it across your devices.',
        ],
      },
      {
        title: 'Google user data and Limited Use',
        paragraphs: [
          'When you sign in with Google, Supabase Auth requests only three basic, non-sensitive OAuth scopes (openid, email and profile). We use this data only to authenticate your account and display your email address, name and avatar in your profile.',
          {
            before: "ChronoWeave's use and transfer of information received from Google APIs will adhere to the ",
            label: 'Google API Services User Data Policy',
            href: googlePolicy,
            after: ', including the Limited Use requirements.',
          },
          'We never sell Google data to third parties or use it for advertising, profiling or training AI models.',
          {
            before: 'To revoke access, open your ',
            label: 'Google Account permissions',
            href: googlePermissions,
            after: ', select ChronoWeave and remove access. This does not delete your ChronoWeave account.',
          },
          'To delete your account and all its data, open Account and select “Delete my account”. You can also email us at the address under “Deletion and contact”.',
        ],
      },
      {
        title: 'Device permissions',
        paragraphs: [
          'Notifications (POST_NOTIFICATIONS). On Android and Wear OS, notifications show the active timer, Pomodoro alerts and reminders you set. The foreground service (FOREGROUND_SERVICE and FOREGROUND_SERVICE_SPECIAL_USE) keeps the timer visible while it runs.',
          'Camera, files and microphone. In the Journal, we access the camera (CAMERA on Android) only when you choose to take a photo, a file only when you select it to attach, and the microphone on the web only when you choose to record a voice note. We do not request general file access, location or contacts.',
          'Network and Wear OS. We use network access and connection status (INTERNET and ACCESS_NETWORK_STATE) to sync timers, your catalog and goals across devices. Your watch and phone also communicate through the Wearable Data Layer.',
          'Vibration (VIBRATE). You can turn on optional haptic feedback to confirm actions with a short vibration.',
          'You can revoke permissions managed by your system or browser at any time in its settings. Only the features that need those permissions will be affected. You will keep access to your account.',
        ],
      },
      {
        title: 'Local mode and devices',
        paragraphs: [
          'On desktop and Android, you can use local mode without creating an account. Entries stay on that device. Clearing app data may erase them. Make a backup before switching devices.',
          'If you work offline with an account, changes stay pending on your device. When you reconnect, the app and server exchange changes made since the last sync to avoid downloading your entire history each time.',
          'When you pair a Wear OS watch, the watch and Android phone exchange activity information and timer actions so you can start an activity on your watch and continue on your phone.',
        ],
      },
      {
        title: 'Retention and backups',
        paragraphs: [
          'We keep your account data while your account remains active unless you request deletion. You can download a full JSON backup from Account. To open a report in a spreadsheet, select dates and filters in Reports and export a CSV.',
          'You control the copies you download. Store them securely and keep the originals of your photos and recordings.',
        ],
      },
      {
        title: 'Deletion and contact',
        paragraphs: [
          'To delete your account and all its data from the server, open Account and select “Delete my account”. This action is irreversible and includes your entries, notes and attachments. Delete downloaded copies and independent local data separately on each device.',
        ],
        contactPrompt: 'To request deletion of your account and data, ask for a copy or send a privacy question, email',
      },
    ],
  },
  terminos: {
    title: 'Terms of Service',
    intro: 'These terms govern your use of ChronoWeave, a personal time tracking app for the web, desktop, Android and Wear OS.',
    sections: [
      {
        title: 'The service',
        paragraphs: [
          'You can track time spent on activities, organize projects, add notes and review progress. Local mode is available on desktop and Android. Syncing entries across devices requires an account.',
        ],
      },
      {
        title: 'Your account and acceptable use',
        paragraphs: [
          'If you sign in with Google, Google’s terms apply to authentication. You decide which permissions to grant and can revoke them at any time in your Google Account, system or browser settings.',
          'Protect your credentials and any devices where you stay signed in. If you notice unfamiliar access, end the affected sessions and let us know as soon as possible.',
          'You are responsible for the content you upload. Attach only files you own or have permission to use. Respect the privacy of people in photos or recordings. Do not attempt to access other accounts, upload harmful files or disrupt the service.',
        ],
      },
      {
        title: 'Ownership and export',
        paragraphs: [
          'Your entries, notes and attachments remain yours. You authorize us to store, process and sync them solely to provide the service.',
          'You can export your data freely. Download a full JSON backup from Account or export a CSV of your selection from Reports. You can also delete your account and all its data from Account at any time.',
        ],
      },
      {
        title: 'Availability',
        paragraphs: [
          'We provide the software “as is”. Updates, maintenance or connection problems may interrupt access or delay sync. We cannot guarantee uninterrupted or error-free operation.',
          'Before uninstalling the app or switching devices, check that your changes have synced and back up any data you want to keep.',
        ],
      },
      {
        title: 'Changes and contact',
        paragraphs: [
          'We may update these terms when service features or applicable obligations change. We will publish the current version here with its revision date.',
        ],
        contactPrompt: 'For support or legal questions, email',
      },
    ],
  },
}
