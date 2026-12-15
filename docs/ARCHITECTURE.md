# Arquitectura implementada

Aplicación React y API Hono completas para seguimiento personal. PostgreSQL es la autoridad de catálogo, notas, períodos, ajustes y cronómetro. La UI calcula métricas sobre las entradas que entrega la API.

## Límites de ejecución

Navegador → Vite/React (`127.0.0.1:5173`) → API Hono (`127.0.0.1:4311`) → PostgreSQL (`127.0.0.1:5447`). Vite hace proxy de `/api`; producción sirve los recursos compilados y la API desde el mismo origen. Sin fuentes remotas, analítica, autenticación en nube o conexión a Toggl. npm y las descargas de investigación se usan durante desarrollo, no desde el producto.

Docker Compose crea una instancia PostgreSQL independiente con volumen propio. No reutiliza ni modifica Electsun Monitor. API y PostgreSQL se enlazan a loopback. La contraseña de ejemplo corresponde exclusivamente a desarrollo local.

## Organización

```text
src/
  components/ui/      # Primitivas Radix: Popover, Dialog y controles
  features/
    timer/            # Descripción, selección, tags, facturable, start/stop/manual
    calendar/         # Semana, escala, geometría, bloques, arrastre, resize
    projects/         # Clientes, color, favoritos, proyectos
    tasks/            # Tareas por proyecto y estado completado
    tags/             # Multiselección y creación en línea
  lib/                # API same-origin y cliente SSE
server/
  app.ts              # API de dominio transaccional y recursos de producción
  index.ts            # Binding local y LISTEN/NOTIFY
  db/client.ts        # Pool PostgreSQL y Drizzle
  db/schema.ts        # Esquema tipado y relaciones
  db/migrations/      # SQL generado, snapshot y journal
  migrate.ts          # Aplicación transaccional de migraciones Drizzle
  routes/             # Documentación de distribución futura
  services/           # Documentación; transacciones en app.ts
shared/contracts.ts   # Validación Zod y tipos de eventos
research/             # Hallazgos y evidencia de REA
 tests/               # Contratos y restricciones reales PostgreSQL
```

## API implementada

| Ruta | Responsabilidad |
|---|---|
| GET /api/catalog | Clientes, proyectos, tareas, etiquetas y favoritos |
| POST/PATCH /api/clients, /projects, /tasks, /tags | Crear/editar/archivar catálogo |
| GET /api/entries?from=&to= | Entradas que solapan el período, incluido timer activo |
| POST /api/entries | Registro manual o planificado con etiquetas |
| PATCH /api/entries/:id | Actualizar tiempos/metadatos, con revisión esperada |
| DELETE /api/entries/:id | Borrado reversible mediante deleted_at |
| POST /api/timer/start | Iniciar o cambiar tarea de forma atómica |
| POST /api/timer/stop | Cerrar el timer activo de forma idempotente |
| GET /api/timer | Fuente de verdad para el timer activo y hora del servidor |
| GET /api/descriptions?q= | Historial para autocompletado |
| GET/PUT /api/settings | Zona, semana, escala y vista |
| POST /api/entries/:id/restore | Restauración con revisión |
| GET /api/export | Copia JSON del catálogo, entradas y ajustes |
| GET /api/events | SSE de cambios confirmados |

## Estado y concurrencia

Persistencia: `start_time`/`end_time` son `timestamptz`; `end_time = NULL` representa un timer logged activo. No almacenar una duración que diverja de esas marcas. Un índice parcial único impide dos activos aun cuando dos pestañas inicien a la vez. Start/stop utilizan una transacción y un advisory lock fijo; al cambiar timer se cierra el anterior y se crea el nuevo en la misma transacción.

Cada actualización compara `revision` y devuelve 409 si otra pestaña ya modificó el registro. El reloj de la API determina start/stop; el navegador calcula los segundos visibles a partir de esa marca y refresca al recuperar foco. Reiniciar navegador/API no reinicia ni pierde el timer.

SSE: cada transacción emite un identificador de cambio después del commit (PostgreSQL NOTIFY para múltiples procesos de API). Las pestañas invalidan/refetch de entradas y catálogo. El cliente realiza snapshot al conectar/reconectar: NOTIFY no es una cola duradera. Un heartbeat mantiene la conexión; no guardar ticks por segundo en SQL. La actualización visible del reloj corre localmente en cada pestaña.

## Calendario

Los eventos se proyectan sobre la zona `America/Santo_Domingo` por defecto, con semana de lunes y selector 5/7 días. Guardar instantes UTC; segmentar entradas que cruzan medianoche por día local y sumar solo la intersección con el rango pedido. La altura deriva de minutos visibles y escala; los desplazamientos horizontales cambian día y los verticales minutos. Conservar duración al mover, cambiar un extremo al redimensionar. El tamaño mínimo y snap dependen de la escala observada, no de una constante supuesta.

Logged y planned comparten TimeEntry, separados por `kind`; esto permite una vista Split con dos carriles por día. Los solapamientos se permiten: planificación y registros pueden coincidir. La geometría visual distribuye colisiones, sin convertirlas en una restricción de BD. El timer abierto se dibuja hasta la hora actual y crece sin escribir cada segundo. Cancelar con Escape revierte el preview; persistir una sola actualización al terminar el gesto. Teclado y editor de horas dan una alternativa accesible al arrastre.

## Esquema y decisiones

- Client 1:N Project; cliente nulo significa “No client”.
- Project 1:N Task; Project/Task 1:N TimeEntry.
- TimeEntry N:M Tag mediante TimeEntryTag.
- Proyecto nulo significa “No project”; una tarea siempre exige su propio proyecto, validado por FK compuesta.
- Color HEX pertenece a Project; las tonalidades del bloque se derivan en UI.
- `planned` requiere fin; todo fin es estrictamente posterior al inicio.
- Archivado preserva historia de catálogo. Las FKs restrictivas evitan borrar referencias; `deleted_at` permite recuperar entradas.
- Índices de inicio, fin y proyecto+inicio; índice adicional por task y unión inversa por tag. Revisar EXPLAIN con datos reales antes de añadir índices de rango.
- `updated_at` y `revision` se actualizan explícitamente en las transacciones, no existe trigger oculto.
- No hay usuario/workspace en esta versión personal local. Si se añade multiusuario habrá que migrar el índice de timer activo a un índice por usuario.

## Verificación

Ver docs/VERIFICATION.md. Tests de contratos, segmentos/duración, restricciones PostgreSQL e integración de API. Integración usa solo TEST_DATABASE_URL y crea datos aislados. Se probaron desde la UI notas, etiquetas, selección de tareas, temporizador entre pestañas, recarga y reinicio, creación manual/planificada, movimiento horizontal/vertical y resize de ambos bordes.

El servicio systemd de usuario sirve dist/ y API en 4311, inicia Compose y migra antes del arranque. No está habilitado automáticamente para el inicio de sesión. Los recursos son locales. No se observaron código del servidor o payloads privados de Toggl; el comportamiento se reconstruye desde UI y JavaScript público con REA.
