# Local Tracker
<!-- impeccable:product-schema 1 -->
## Platform
Web local en Arch Linux.
## Stack
React, TypeScript, Vite, Tailwind; Radix UI; Hono; PostgreSQL local; Drizzle; SSE.
## Users
El propietario del equipo gestiona su tiempo por proyecto y tarea en un calendario semanal.
## Product Purpose
Reproducir los flujos de Timer/Calendar de Toggl Focus con persistencia local y sin dependencias externas en ejecución.
## Capabilities and Constraints
Descripción con autocompletado, clientes/proyectos/tareas, etiquetas múltiples, facturable, temporizador y entrada manual, logged/planned, navegación semanal, zoom, mover y redimensionar bloques, línea actual y bloque activo creciente. La UI y API están implementadas: registro manual, cronómetro persistente, edición de notas, mover/redimensionar, filtros, lista, timesheet, informes agrupados, CSV/JSON y catálogo con archivado reversible. La réplica cubre los flujos personales examinados; no implica equivalencia de todas las pantallas o servicios de Toggl.
## Brand Commitments
La captura y sesión de Toggl constituyen autoridad visual. Conservar distribución, densidad, textos, colores y comportamiento; no rediseñar.
## Evidence on Hand
Sesión de Brave autenticada, captura del usuario y JavaScript público analizado estáticamente por REA. El código del servidor y payloads autenticados no se han observado.
## Product Principles
- PostgreSQL es la autoridad de los datos.
- Un solo temporizador activo, independiente de pestañas abiertas.
- La fidelidad se verifica con evidencia, no se presume.
- No enviar datos personales a terceros desde la aplicación local.

## Estado de continuación
Informes Summary/Time logs ampliados con gráficas y desgloses. El usuario solicitó bitácora con adjuntos y revisión de ajustes, y después pausar por créditos. Backend de adjuntos y componentes de detalle/galería/ajustes preparados; integración y QA pendientes en docs/CONTINUE.md. No se consideran entregados todavía.
