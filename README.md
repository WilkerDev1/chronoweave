# ChronoWeave

Seguimiento personal del tiempo: qué haces, en qué proyecto y cuánto avanzas hacia tus metas. Núcleo en Rust, con clientes para web, escritorio Linux, Android y Wear OS.

- **Temporizadores:** uno o varios a la vez, con pausa, reanudación y favoritos. Bloques de enfoque opcionales.
- **Registro a mano:** reloj circular arrastrable o formulario.
- **Agenda:** lo planificado frente a lo registrado.
- **Bitácora:** historial por proyecto con notas y archivos adjuntos.
- **Metas:** objetivos de tiempo con dial y ritmo diario.
- **Reportes:** por proyecto, tarea, actividad y etiqueta, con exportación CSV y JSON.
- **Sin conexión:** cada app guarda en local y se sincroniza después.

Estado y pendientes: [docs/CONTINUE.md](docs/CONTINUE.md). Qué está probado y qué no: [docs/VERIFICATION.md](docs/VERIFICATION.md).

## Estructura

| Ruta | Contenido |
|---|---|
| `crates/tracker-core` | Dominio: modelos, analítica, protocolo de sync |
| `crates/tracker-storage` | Persistencia SQLite, compartida por servidor y apps |
| `crates/tracker-server` | API REST, eventos SSE, sync y web estática (Axum) |
| `apps/web` | Interfaz React, Material 3 Expressive |
| `apps/desktop` | App Tauri 2: Linux y Android |
| `apps/wear-os` | App del reloj (Kotlin, Compose for Wear OS) |
| `apps/android-wear-bridge` | Puente Bluetooth entre el móvil y el reloj |
| `infra/pve01` | Contenedor y despliegue del sincronizador |
| `packaging` | Arch, Debian, Flatpak y reempaquetado de las apps |
| `tools/importers` | Importación desde Toggl, SimpleTimeTracker, Solidtime, Kimai y el prototipo |
| `tests/e2e` | Pruebas de API, visuales e interactivas |

El prototipo anterior (Node, Hono, PostgreSQL) sigue en la raíz (`src`, `server`, `shared`) y en la rama `legacy-node-prototype`, con su documentación original.

## Desarrollo

```sh
npm --prefix apps/web ci && npm --prefix apps/web run build
cargo build -p tracker-server
CHRONOWEAVE_BIND=127.0.0.1:4311 CHRONOWEAVE_DATA_DIR=./data \
  CHRONOWEAVE_WEB_DIR=apps/web/dist target/debug/tracker-server
```

El prototipo también usa el puerto 4311: detenlo antes con `npm run local:stop`.

## Pruebas

```sh
cargo test --workspace
(cd apps/web && npx tsc --noEmit && node --test src/components/dials/dialMath.test.mjs)
node tests/e2e/visual_audit.mjs
node tests/e2e/interactive/run_interactive_qa.mjs --web apps/web/dist
```

En un equipo lento, añade `--timeout-scale 1.5` a la última. Las pruebas del reloj necesitan JDK 21: `./gradlew :app:testDebugUnitTest` en `apps/wear-os`.

## Compilar y desplegar

```sh
packaging/scripts/rebundle-web.sh            # APK ARM64 + binario y .deb, en dist-native/
infra/pve01/deploy.sh                        # servidor y web al contenedor
```

Fuera de la red local, define `VERIFY_URL` con la dirección `/health` de Tailscale al desplegar. Más detalle en [apps/desktop](apps/desktop/README.md), [packaging](packaging/README.md) e [infra/pve01](infra/pve01/README.md).

Licencia MIT.
