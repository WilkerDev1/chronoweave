# Verificación

Última actualización: 15 de diciembre de 2026.

| Suite | Resultado | Cubre |
|---|---|---|
| `tracker-server` | 32 superadas | API, endurecimiento, CORS, configuración |
| `chronoweave-desktop` | 23 superadas | Motor local y sync HTTP |
| `dialMath.test.mjs` | 17 superadas | Diales, medianoche, cambio de hora |
| `visual_audit.mjs` | 92 superadas | Paleta, desbordes, 3 tamaños, claro y oscuro |
| `apps/wear-os` (JUnit) | 34 superadas | Protocolo, cola sin conexión, bisel |
| `run_interactive_qa.mjs` | 255 superadas, 2 avisos | Uso real en Chromium contra un servidor local |

Los 2 avisos: los bloques planificados aún no aparecen en la Bitácora (decidido añadirlos), y los bloques muy cortos del calendario móvil se pulsan desde su fila de agenda.

## Sin probar todavía

- La app Android en un dispositivo o emulador.
- La sincronización Bluetooth entre móvil y reloj reales, y el consumo de batería.
- El acceso con Google, porque faltan las credenciales.
- La instalación del `.deb`, y la compilación de los paquetes de Arch y Flatpak.
- Lectores de pantalla y arrastre táctil físico en los diales.

La app del reloj se probó en el emulador Wear OS 5 contra el servidor real: emparejado, temporizadores, bisel, uso sin conexión y segundo plano. El informe está en `tests/e2e/wear-shots/WEAR_EMULATOR_REPORT.md`.
