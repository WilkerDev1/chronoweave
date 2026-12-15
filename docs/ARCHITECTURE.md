# Arquitectura

```text
Navegador ───────────────── HTTPS ──┐
Escritorio Linux (Tauri) ─ SQLite ──┤
Android (Tauri) ────────── SQLite ──┼──► tracker-server (Axum + SQLite)
   ▲ Bluetooth (Data Layer)         │
Reloj Wear OS ──── HTTPS directo ───┘
```

## Decisiones

- **Un solo núcleo.** `tracker-core` no hace E/S; `tracker-storage` es la misma capa SQLite en el servidor y en las apps. Las reglas no se duplican.
- **Local primero.** Escritorio y Android trabajan contra su propia base y sincronizan en segundo plano.
- **SQLite, sin base externa.** Un archivo en modo WAL. Las escrituras pasan por una única conexión.
- **Sync por revisiones.** Cada cambio añade una fila a `sync_log` en la misma transacción. Los clientes envían con `/sync/push`, reciben con `/sync/pull` y se enteran de novedades por SSE.
- **Segmentos.** Un temporizador guarda sus tramos, así que pausar no falsea la duración.
- **Reloj.** Habla con el móvil por Wearable Data Layer y tiene HTTPS directo como respaldo. Ambos APK deben compartir `applicationId` y certificado de firma.

## API

Todo cuelga de `/api/v1`; `/health` queda fuera. La lista de rutas está en `crates/tracker-server/src/lib.rs`.

| Grupo | Rutas |
|---|---|
| Sesión | `/auth/*`, incluido el emparejado del reloj con código de un uso |
| Catálogo | `/clients`, `/projects`, `/tasks`, `/tags`, `/quick-activities` |
| Tiempo | `/timers/*`, `/entries/*`, `/attachments/*`, `/projects/{id}/journal` |
| Seguimiento | `/goals/*`, `/reports/*`, `/settings` |
| Datos | `/backup`, `/backup/restore`, `/sync/*`, `/events` |
| Reloj | `/wear/snapshot`, `/wear/action` |

## Seguridad

- Tokens de acceso cortos y de renovación, enviados como `Bearer`.
- Con `CHRONOWEAVE_PUBLIC_URL` definida, CORS solo admite ese origen y los de las apps nativas (`tauri://localhost`, `http(s)://tauri.localhost`).
- El servidor personal solo es accesible desde la red local y Tailscale.
- Google es opcional: sin credenciales, el servidor lo anuncia desactivado y queda el acceso por correo.
