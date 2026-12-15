# Local Tracker

> Estado: pausa solicitada por el usuario. Los informes fueron ampliados; la bitácora con adjuntos y los nuevos ajustes están preparados pero pendientes de integración. Ver [continuación](docs/CONTINUE.md).

Aplicación personal local inspirada en el Timer/Calendar de Toggl Focus, implementada a partir de la investigación con REA. Guarda los datos en PostgreSQL y no necesita una cuenta Toggl.

## Uso

Abre **http://127.0.0.1:4311**. Crea proyectos y tareas en la barra lateral; selecciona una actividad y pulsa Play. Puedes añadir notas, etiquetas y marcar tiempo facturable al editar cualquier entrada. El cronómetro continúa aunque cierres la pestaña o reinicies la API.

- Calendario de 5/7 días: registrado y planificado, vista Split, zoom, mover y redimensionar, edición por clic, Escape para cancelar un gesto. Con un bloque enfocado, flechas desplazan y Shift+flecha cambia el fin.
- En móvil, desliza el fondo para navegar y usa **Add time** para crear; arrastra un bloque para moverlo.
- Registro manual por duración (`1:30:00`, `90m`) o fechas, lista y timesheet.
- Clientes, proyectos con color/favoritos, tareas completadas y etiquetas; archivar conserva la historia.
- Informes por actividad, proyecto, tarea, cliente o etiqueta, filtros y exportación CSV con notas. Exportación JSON del espacio desde Settings.
- Un solo cronómetro activo y sincronización entre pestañas; las ediciones concurrentes muestran un conflicto y requieren refrescar antes de volver a guardar.

La versión personal cubre estos flujos. No incluye administración multiusuario, facturación monetaria, integraciones de calendario, importación automática de Toggl o equivalencia de todas sus pantallas. Interfaz en inglés siguiendo la referencia.

## Arrancar y detener

Requisitos: Node.js 22+, npm, Docker Compose y systemd de usuario. En este equipo las dependencias, la base de datos y el servicio ya están preparados.

```sh
npm ci
npm run local:start
npm run local:stop
```

`local:start` compila, instala/actualiza el servicio de usuario, arranca PostgreSQL, aplica migraciones y reinicia la API. No activa el arranque automático al iniciar sesión. El archivo de servicio contiene la ruta de este proyecto; actualízala si lo mueves. Para ver errores:

```sh
systemctl --user status local-tracker.service
journalctl --user -u local-tracker.service -n 50
```

El servicio escucha solo en `127.0.0.1:4311`; PostgreSQL en `127.0.0.1:5447`. Los datos están en el volumen de Compose. `docker compose down` conserva el volumen. **No uses `down -v` para detener:** borra los datos. Cerrar la pestaña no detiene un cronómetro; pulsa Stop.

## Copia y restauración

Además del JSON/CSV desde la UI, una copia PostgreSQL permite restaurar el espacio completo:

```sh
mkdir -p backups
docker compose exec -T db pg_dump -U tracker -d tracker -Fc > backups/tracker.dump
```

Para recuperar una copia, detén la API, guarda primero otra copia del estado actual y restaura en una BD vacía o aislada. No restaures sobre la BD de uso diario sin revisar el contenido.

```sh
pg_restore --no-owner --no-privileges --dbname="$RESTORE_DATABASE_URL" backups/tracker.dump
```

## Desarrollo y verificación

```sh
npm run local:stop
docker compose up -d --wait db
npm run db:migrate
npm run dev
```

Vite sirve `http://127.0.0.1:5173` y proxifica `/api`. No ejecutes otra API en 4311 mientras el servicio esté activo.

```sh
npm run check
npm run build
npm test
TEST_DATABASE_URL=postgresql://tracker:tracker_local@127.0.0.1:5448/tracker npm test
```

Las pruebas de integración necesitan una PostgreSQL **aislada y migrada** en TEST_DATABASE_URL: crean datos [TEST] y prueban concurrencia/recuperación. No uses la BD personal. Los tests de restricciones SQL revierten su transacción. Ver [pruebas](docs/VERIFICATION.md) y [arquitectura](docs/ARCHITECTURE.md).

La evidencia de referencia y los hallazgos están en [research/FINDINGS.md](research/FINDINGS.md). Las descargas originales grandes y capturas se excluyen de Git; el resumen conserva digest e identificador REA.
