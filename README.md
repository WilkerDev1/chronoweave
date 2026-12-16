<div align="center">
  <img src="apps/desktop/src-tauri/icons/chronoweave-icon.svg" alt="ChronoWeave" width="96" height="96" />
  <h1>ChronoWeave</h1>
  <p><strong>Tu tiempo, en claro.</strong><br/>Seguimiento personal del tiempo multiplataforma con núcleo en Rust: Web, Linux, Android y Wear OS.</p>

  <p>
    <a href="https://chrono.ishiroart.com"><strong>Abrir app web</strong></a> ·
    <a href="https://chrono.ishiroart.com/#/docs"><strong>Documentación</strong></a> ·
    <a href="https://github.com/WilkerDev1/chronoweave/releases/latest"><strong>Descargar apps</strong></a>
  </p>
</div>

---

**ChronoWeave** es un instrumento personal de productividad y registro del tiempo diseñado bajo **Material Design 3 Expressive** y una estética horológica limpia (*Copper Ember*, *Mineral Sage*, *Warm Ochre*, claro y oscuro OLED). Combina temporizadores de un toque, Pomodoro a pantalla completa, agenda semanal, bitácora multimedia, metas y reportes accionables con sincronización en tiempo real y soporte offline-first en escritorio, móvil y reloj inteligente.

## Descargas

Obtén los últimos binarios en [**Releases**](https://github.com/WilkerDev1/chronoweave/releases/latest):

| Plataforma | Artefacto | Notas |
|---|---|---|
| **Web** | [chrono.ishiroart.com](https://chrono.ishiroart.com) | Acceso online instantáneo con Google o correo |
| **Android (ARM64)** | `chronoweave-android-arm64.apk` | Tauri 2 + notificación viva persistente + puente Bluetooth Wear OS |
| **Wear OS** | `chronoweave-wear.apk` | Jetpack Compose for Wear OS · optimizado 60 FPS para bisel físico |
| **Linux (Debian / Ubuntu)** | `ChronoWeave_0.1.0_amd64.deb` | App nativa con bandeja del sistema y motor SQLite local |
| **Linux (Binario)** | `chronoweave-desktop` | Ejecutable standalone x86_64 |

> Verifica la integridad de cualquier descarga con `sha256sum -c SHA256SUMS.txt` incluido en cada release.

---

## Características principales

- **Temporizadores flexibles y de un toque:** inicia tiempo libre sin filtros al instante, ejecuta uno o varios contadores simultáneos, pausa/reanuda con precisión de segmentos y organiza favoritos con emojis.
- **Pomodoro horológico:** dial M3 Expressive con bisel ondulado de 60 marcas, presets `25/5`, `50/10`, `45/15` o duraciones personalizadas, transiciones Copper → Sage y modo **pantalla completa**.
- **Agenda interactiva:** vista semanal de 7 días, Día, Split (planificado vs. registrado), Lista y Parte de horas; selector táctil de huecos con redimensionado y pulsación larga.
- **Bitácora («El Hilo del día») y Multimedia:** línea de tiempo de 24 h estilo onda horológica con soporte de cambios de hora (23/25 h), notas Markdown y adjuntos de fotos, audio y PDFs.
- **Metas y Reportes accionables:** objetivos diarios/semanales/mensuales con inicio directo a enfoque, KPIs en tiempo real, tabla **Detallado** editable en línea, **Matriz semanal 7×24**, clasificación rápida en 2 toques y exportación CSV.
- **Wear OS (Galaxy Watch):** auto-emparejamiento automático por Bluetooth al iniciar sesión en Android, vista dedicada de Pomodoro deslizando, **«Empecé hace…»** con bisel físico, **«Marca este momento»** hacia la Bitácora, Tile, complicaciones, burbuja persistente y cola offline resiliente.
- **Offline-first y autoalojable:** las apps nativas (Linux, Android y Wear OS) funcionan sin conexión sobre SQLite y sincronizan deltas al reconectar; el servidor (`tracker-server`) es ligero y fácil de desplegar por tu cuenta.
- **Personalización y accesibilidad:** 5 paletas curadas, acento personalizado accesible, densidad configurable, atajos de teclado (`Ctrl+K`) y cumplimiento WCAG AA.

---

## Arquitectura del repositorio

| Ruta | Contenido |
|---|---|
| `crates/tracker-core` | Dominio compartido en Rust: modelos, analítica, Pomodoro y protocolo de sync |
| `crates/tracker-storage` | Persistencia SQLite (v8) compartida entre el servidor y las apps locales |
| `crates/tracker-server` | Servidor HTTP/REST, SSE, auth (correo + Supabase/Google OAuth) y web estática (Axum) |
| `apps/web` | Interfaz web, portada interactiva, documentación (`#/docs`) y UI móvil/escritorio (React + Vite) |
| `apps/desktop` | Shell Tauri 2 para Linux (tray + SQLite local) y Android (notificación viva + OAuth nativo) |
| `apps/wear-os` | App nativa Wear OS en Kotlin + Jetpack Compose for Wear OS |
| `apps/android-wear-bridge` | Módulo Kotlin de puente Bluetooth (Wearable Data Layer) + cola persistente |
| `infra/pve01` | Scripts y configuración de despliegue del servidor |
| `packaging` | Empaquetado Debian/Arch/Flatpak y scripts de build nativo |
| `tools/importers` | Importadores desde Toggl, SimpleTimeTracker, Solidtime y Kimai |
| `tests/e2e` | Auditoría visual automatizada (`visual_audit.mjs`) y pruebas end-to-end |

---

## Desarrollo local

### Requisitos
- **Rust** (`rustup`, edición 2024 / 1.88+)
- **Node.js** 22+
- **JDK 21** + **Android SDK / NDK** (solo para compilar Android y Wear OS)

### Ejecutar servidor y web localmente

```bash
# 1. Compilar la interfaz web
npm --prefix apps/web ci
npm --prefix apps/web run build

# 2. Compilar y arrancar el servidor de sincronización
cargo build -p tracker-server
CHRONOWEAVE_BIND=127.0.0.1:4311 \
CHRONOWEAVE_DATA_DIR=./data \
CHRONOWEAVE_WEB_DIR=apps/web/dist \
  ./target/debug/tracker-server
```

Abre `http://127.0.0.1:4311` en tu navegador.

---

## Pruebas

```bash
# Backend y núcleo Rust
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# Web (tipos, pruebas unitarias y auditoría visual en claro/oscuro)
(cd apps/web && npx tsc --noEmit && node --test src/**/*.test.mjs)
node tests/e2e/visual_audit.mjs --require-browser

# Puente Bluetooth Android y Wear OS (requiere JDK 21)
(cd apps/android-wear-bridge && ./gradlew :wear-bridge:testDebugUnitTest)
(cd apps/wear-os && ./gradlew testDebugUnitTest)
```

---

## Documentación y guías

- **Guía de usuario interactiva:** [chrono.ishiroart.com/#/docs](https://chrono.ishiroart.com/#/docs)
- **Sistema de diseño:** [DESIGN.md](DESIGN.md) y [apps/wear-os/DESIGN_WEAR.md](apps/wear-os/DESIGN_WEAR.md)
- **Empaquetado y despliegue:** [packaging/README.md](packaging/README.md) · [apps/desktop/README.md](apps/desktop/README.md) · [infra/pve01/README.md](infra/pve01/README.md)

---

## Licencia

Distribuido bajo licencia **MIT**.
