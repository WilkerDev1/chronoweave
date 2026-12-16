export const contact = 'capellancoronadowilker@gmail.com'
export const updated = '16 de diciembre de 2026'

export const documents = {
  privacidad: {
    title: 'Política de Privacidad',
    intro: 'ChronoWeave es responsable del tratamiento de tus datos. Lo que guardamos depende de si usas la aplicación en modo local o con una cuenta.',
    sections: [
      {
        title: 'Datos que guardamos',
        paragraphs: [
          'Usamos tu correo electrónico para identificar tu cuenta. Si inicias sesión con Google, recibimos también tu nombre visible y tu avatar, cuando están disponibles, para mostrarlos en tu perfil.',
          'Guardamos los registros de tiempo, proyectos, tareas, etiquetas y metas que creas para organizar tu actividad y preparar tus reportes. La bitácora contiene las notas que escribes y los archivos que decides adjuntar, como fotos y audios.',
        ],
      },
      {
        title: 'Acceso y uso de los datos',
        paragraphs: [
          'No vendemos ni alquilamos tus datos personales. No los compartimos con anunciantes ni con otros terceros para que los usen con fines propios.',
          'Si eliges entrar con Google, Supabase Auth gestiona la autenticación mediante OAuth con Google. Usamos los datos de tu perfil de Google solo para identificarte y mostrar tu perfil. El servidor de sincronización de ChronoWeave guarda los datos de tu cuenta para que puedas consultarlos y actualizarlos desde tus dispositivos.',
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
          'Protege tus credenciales y los dispositivos donde dejes la sesión abierta. Si detectas un acceso que no reconoces, cierra las sesiones afectadas y avísanos cuanto antes.',
          'Eres responsable del contenido que subes. Adjunta solo archivos propios o que tengas permiso para usar. Respeta la privacidad de quienes aparezcan en fotos o grabaciones. No intentes acceder a cuentas ajenas, introducir archivos dañinos ni interrumpir el servicio.',
        ],
      },
      {
        title: 'Propiedad y exportación',
        paragraphs: [
          'Tus registros, notas y adjuntos siguen siendo tuyos. Nos autorizas a almacenarlos, procesarlos y sincronizarlos únicamente para prestarte el servicio.',
          'Puedes exportar tus datos libremente. En Cuenta puedes descargar una copia completa en JSON y en Reportes puedes obtener un CSV de la selección que elijas.',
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
          'We use your email address to identify your account. If you sign in with Google, we also receive your display name and avatar, when available, to show in your profile.',
          'We store the time entries, projects, tasks, tags and goals you create to organize your activities and generate reports. Your journal contains the notes you write and files you choose to attach, such as photos and audio recordings.',
        ],
      },
      {
        title: 'Access to and use of data',
        paragraphs: [
          'We do not sell or rent your personal data. We do not share it with advertisers or other third parties for their own purposes.',
          'If you sign in with Google, Supabase Auth handles authentication through Google OAuth. We use Google profile data only to identify you and display your profile. The ChronoWeave sync server stores your account data so you can view and update it across your devices.',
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
          'Protect your credentials and any devices where you stay signed in. If you notice unfamiliar access, end the affected sessions and let us know as soon as possible.',
          'You are responsible for the content you upload. Attach only files you own or have permission to use. Respect the privacy of people in photos or recordings. Do not attempt to access other accounts, upload harmful files or disrupt the service.',
        ],
      },
      {
        title: 'Ownership and export',
        paragraphs: [
          'Your entries, notes and attachments remain yours. You authorize us to store, process and sync them solely to provide the service.',
          'You can export your data freely. Download a full JSON backup from Account or export a CSV of your selection from Reports.',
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
