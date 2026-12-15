# Servicios

Las transacciones de timer y entradas viven en server/app.ts; server/index.ts mantiene LISTEN/NOTIFY y el proceso HTTP. Las métricas se derivan con shared/time.ts de los instantes guardados. No se almacena ni actualiza una duración por tick.
