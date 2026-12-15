# Toggl — informes y ajustes personales, 13 octubre 2026

Observación directa de la sesión autenticada de Brave por CUA; complementa la investigación REA del JavaScript público existente. No se cambiaron ajustes o registros durante esta exploración. No se afirma ejecución interna del servidor ni payloads autenticados.

## Informes

Summary presenta Logged time, Billable time, Amount y Average daily hours. En la cuenta observada el promedio divide entre días con actividad (3h en dos días =>1h30). Gráfica diaria con barras, valores y días vacíos, eje en duraciones, leyenda. Breakdown permite Client, Project, Task, Description, Tag, Member y segunda dimensión; tabla expandible con ordenación y paginación.

Time logs muestra Task, Description, Date, Start and stop time (incluye segundos), Logged time, Project, Member, Client, Billable, Tags. Tiene selección, ordenación, columnas redimensionables, Add time log y paginación. Filtros: Member, Client, Project, Task, Status, Tag, Priority, Billable status, Time log description.

Display preferences: timezone propia, filas tiempo cero y redondeo (algunas opciones pagadas). Export ofrece PDF y CSV/XLSX bloqueados en esta cuenta. No se ejecutó export ni se probaron capacidades de pago.

Decisión local: Summary/Time logs y gráficas/desgloses por las dimensiones personales disponibles. Estadística planned en lugar de amount porque no hay tarifas. Sin falsas pantallas multiusuario/utilización/profitability. CSV disponible, mantiene notas; las horas se calculan por intersección con intervalo/zona, no sumando duración entera de entradas que cruzan límites.

## Ajustes

Perfil > Settings separa Toggl account, Preferences, Availability, Connected calendars, Sign-in options. Preferences observadas: página inicial, timezone, auto-log planned done, project color planned, 12/24h, formato fecha/duración, comienzo semana, atajos, email timer>8h/dailybrief y notificaciones de asignaciones/proyectos. No se modificaron switches.

Admin settings tiene Organization/Billing/Workspace/Tracking/Connections; Alerts & reminders son emails/objetivos para miembros. Estas funciones multiusuario no son prioridad para la app personal.

Decisión local preparada: preferencias de presentación y calendario, nombre local, página inicial, atajos y aviso in-app timer largo; backup completo/papelera como funciones propias de persistencia. No exponer cuenta/API token/login en nube ni controles inertes de organización. Nuevo diálogo preparado; integración y comprobación pendientes en docs/CONTINUE.md.

## Bitácora solicitada

Notas extendidas y adjuntos son una extensión propia autorizada por el usuario, no una capacidad de Toggl observada. Modelo: archivos ligados a una entrada, proyecto derivado de esa entrada. Preview calendario, detalle expandido, timeline y files del proyecto deben reutilizar mismos ids/datos. Backend transaccional implementado; UI preparada sin integrar a fecha de pausa.
