# Continuación — pausa solicitada, 13 octubre 2026

## Intención vigente

Seguimiento personal del tiempo como Toggl, con proyectos/tareas/actividades y notas. El usuario añadió: informes más fieles a Toggl; bitácora cronológica por proyecto con adjuntos de imagen/archivo, preview desde el calendario y detalle expandido; toda la información compartida entre vistas; revisar también ajustes. Solicita pausar por créditos y dejar todo preparado.

## Entregado y activo

- Timer/Calendar, vistas Split/List/Timesheet, proyecto/tarea/etiquetas/facturable, notas persistentes, mover/resize, catálogo y archivado, soft delete/undo, filtros y sincronización SSE.
- Informes nuevos: Summary y Time logs, estadísticas, barras apiladas por proyecto con días vacíos, donut, desglose de dos niveles, ordenar, seleccionar filas, paginación y CSV con notas. Se observaron ambas vistas en navegador; captura en `.impeccable/review/reports-summary-v2.jpg` y `reports-time-logs-v2.jpg`.
- Ajustes actuales siguen siendo el diálogo original de zona/semana y exportación JSON. El nuevo diálogo está preparado pero NO integrado.
- PostgreSQL conserva datos; cronómetro no depende de una pestaña. No hay timer de prueba corriendo.
- Correcciones de esta ronda: draft inactivo no se borra al refrescar catálogo/período; serialización ISO; notas no redondean segundos; espera de autosave al parar; panning móvil permitido por lanes auto y salida inmediata para touch; header sincronizado; campos planned y sidebar acercados a referencia.

## Piezas nuevas preparadas, aún sin completar en UI

- `server/routes/attachments.ts`, `shared/attachments.ts`, migración `0002_abnormal_anita_blake.sql`: adjuntos transaccionales bytea, SHA-256, 25 MiB por archivo, MIME por firma, previews seguros raster/PDF/texto, download de otros, borrado/restauración reversible. Backend montado en `server/app.ts` y probado en DB aislada.
- `Entry.attachments` devuelve metadatos sin bytes; relaciones `columns:{data:false}`. Nuevos endpoints: `/api/entries/:id`, `/api/projects/:id/journal`, `/api/trash`, `/api/backup` (incluye binarios base64) y endpoints de adjuntos. Los tres primeros y backup añadido por root requieren tests específicos tras retomar.
- `src/features/journal/Attachments.tsx`, `EntryDetail.tsx`, `journal.css`: galería, file upload/queue y preview/expand; NO conectados al editor/calendario. El editor actual sigue funcionando.
- `src/features/settings/SettingsDialog.tsx` y `settings.css`: nuevas preferencias, calendario, backup, papelera y atajos; NO importados en App. La función local antigua sigue en App. Tipos/defaults/validación API ya admiten workspaceName, defaultPage, timeFormat, dateFormat, durationFormat, keyboardShortcuts, plannedProjectColor, longTimerHours. `DisplayContext` ya envuelve App para Reports; otras features aún no lo usan.

## Próximos pasos concretos

1. Completar `ProjectJournal`: historial cronológico con notas/archivos, filtros y pestaña Files que indique entrada y fecha de origen; abrirlo al pulsar el nombre de proyecto (mantener lápiz para editar).
2. Conectar `EntryDetail` como preview al tocar entradas y dejar Edit time & notes como acceso al editor existente. Expand details muestra notas completas y galería. Mantener Enter/gestos accesibles.
3. Añadir `AttachmentManager` en EntryEditor. Para nuevas entradas encolar archivos y subir después de recibir id de `saveEntry`; conservar id/revision y pendientes si subida parcial falla para evitar crear duplicados al reintentar. Devolver Entry desde saveEntry. Emitir/refrescar después de adjuntar; no sobrescribir notas en curso.
4. Integrar nuevo SettingsDialog y quitar la función local. Hacer efectivas todas las preferencias en todas las features: formatos, vista inicial, nombre, color planned, atajos; recordatorio de timer largo in-app. No mostrar controles sin comportamiento.
5. Tests integrados de backup completo/restauración desde papelera, journal fuera del período visible y persistencia de vínculos al cambiar el proyecto de un log. Verificar subida de archivos reales desde UI y previews, sincronización, export CSV real, detalle y proyecto.
6. Revisar mobile/desktop nuevas vistas y ajustes. CUA no ofrece síntesis de touch: comprobado source touch-action:auto y navegación horizontal teclado hasta scrollLeft311/header-311 sin modal. No afirmar prueba en dispositivo físico.
7. Retomar agente `/root/finish_review` con packet final fresco (todas las superficies). Último verdict previo `fix`: touch/ground/PRODUCT; fixes aplicados. No rerun detector: ya corrió una vez (solo Inter warning aceptado por referencia). Generar DESIGN.md/sidecar con impeccable-documenter SOLO al terminar UI y revisión. No hay DESIGN aún.
8. Actualizar PRODUCT/README/arquitectura para capacidades realmente terminadas y ampliar verificación. No marcar goal complete mientras queden pasos autorizados.

## Operación y preservación

- Producción: http://127.0.0.1:4311, `local-tracker.service` de usuario, activo, NO enabled para inicio automático.
- `npm run local:start` compila/reinicia/arranca DB/migra; `npm run local:stop` detiene API. Servicio en `deploy/local-tracker.service` y `~/.config/systemd/user/local-tracker.service`; path absoluto en este equipo.
- DB diaria Docker `tracker-db-1` loopback5447, volumen `tracker_tracker_pg`. NO borrar volumen ni tocar containers Electsun.
- DB aislada `tracker-implementation-tests` loopback5448 tmpfs; migrada hasta0002. Puede desaparecer al detenerla; recrear+migrar antes de integración. Nunca usar5447 en TEST_DATABASE_URL.
- Copia antes de migración attachments: `.runtime/pre-attachments-2026-10-13.dump`. PG dump incluye archivos; JSON `/export` es metadatos, `/backup` nuevo incluye binarios.
- Vite separado en5173, `.runtime/vite.pid` y `.runtime/vite.log`; ver estado antes de detener/reiniciar. El npm run dev antiguo terminó y no está activo.
- No Git inicializado ni commit realizado; no se solicitó repo remoto.
- Datos visibles [TEST] locales se dejan para retomar QA (Coding, Implement tracker, Focus, Build calendar, Focus block, Planning y Draft survives refresh). No son datos personales importados. No borrar entradas nuevas del usuario al limpiar tests.
- Hay una entrada [TEST] en la cuenta Toggl desde investigación anterior: no tocarla; detalles en FINDINGS.

## Verificaciones actuales

`npm run build` y los 11 tests pasan con `TEST_DATABASE_URL=postgresql://tracker:tracker_local@127.0.0.1:5448/tracker`. Tests de API/contratos/restricciones/adjuntos/duración/reportes con medianoche/DST/grupos homónimos/fórmulasCSV. No afirmar que piezas UI preparadas están verificadas o terminadas.

## Referencias e investigación

`research/FINDINGS.md`, `research/REPORTS-SETTINGS.md`, capturas en research/screenshots y screenshots entregadas por usuario. Sesión Brave autenticada controlada por extensión; no CDP loopback disponible. REA analizó bundle público (`ev_ea14346d915921b9fefa86b0e814e7765c3905b76afdf11c80d23b77d15f8ce6`, digest en rea-summary). Retained record no está en sesión MCP actual; completo portable `research/evidence/javascript.json` existe. No repetir análisis solo para traer salida grande. UI de reports/ajustes observada por CUA; no se capturaron payloads privados ni código servidor Toggl.
