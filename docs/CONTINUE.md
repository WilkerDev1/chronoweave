# Estado y pendientes

Última actualización: 15 de diciembre de 2026. Rama de trabajo: `feat/rust-multiplatform`.

## Terminado

- Núcleo, almacenamiento y servidor en Rust, desplegados en el CT 160 de `pve01` y accesibles por Tailscale.
- Web Material 3 Expressive con diales circulares y las correcciones de las revisiones del Hito 2.
- APK ARM64, binario Linux y `.deb` compilados.

## Pendiente

1. Bitácora: mostrar también los bloques planificados, diferenciados de lo registrado.
1. Reloj: revisar los textos en español y que el servidor envíe el período de cada meta.
2. Android: probar el APK en emulador y luego en el S24 Ultra.
3. Móvil y reloj reales: Bluetooth, presencia continua y batería.
4. Google: crear las credenciales OAuth y definir `GOOGLE_*` en el servidor.
5. Compilar y probar los paquetes de Arch y Flatpak.
6. Revisión final de código y diseño, y paso a `main`.
7. Mover el sincronizador de `pve01` a naski.

## Cuidado con

- El APK del móvil y el del reloj deben firmarse con el mismo certificado.
- `apps/desktop/src-tauri/gen/android` está personalizado: no repitas `android init`.
- Gradle necesita JDK 17 a 21.
- El volumen PostgreSQL `tracker_tracker_pg` tiene los datos del prototipo. No lo borres sin importarlos antes.
