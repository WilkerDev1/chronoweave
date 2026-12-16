# ChronoWeave — Lluvia de ideas conjunta (Próxima ola creativa)

Síntesis de la sesión creativa independiente de **GPT 6.3 Astra (`medium`)** y **Claude Fable 5.2 (`medium`)** sobre las capturas en hardware real (**Samsung Galaxy S24 Ultra** + **Samsung Galaxy Watch 6 Classic**), respetando `DESIGN.md` y `DESIGN_WEAR.md` (cero violeta, cero facturación, cero gradientes, cero animaciones infinitas).

---

## 1. Convergencia inmediata (Quick Wins detectados en hardware real)

Ambos agentes identificaron de forma independiente los mismos 4 ajustes de alto impacto:

1. **Watch 6 Classic — La muñeca responde primero (`DeckScreen.kt`)**
   - Cuando hay relojes activos (`activeTimers.isNotEmpty()`), mostrar **primero el reloj en marcha** (nombre, tiempo y Pausa visibles al abrir sin girar el bisel) y desplazar *Inicio rápido* debajo.
   - Reducir el encabezado de recuento cuando ya se ve el reloj y dejar que el indicador del paginador solo aparezca al deslizar para no rozar el `EdgeButton`.
2. **S24 Ultra — Pomodoro a un toque sin scroll (`Pomodoro.tsx`)**
   - Mantener el CTA primario **«Iniciar enfoque (25 min)»** visible en la primera pantalla sin hacer scroll (ajustando tamaño del anillo en reposo y pista sutil con muesca cobre a las 12), dejando título/proyecto como campos opcionales ligeros y aclarando el estado exacto (`1 en marcha · 1 en pausa`).
3. **S24 Ultra / Web — Barra inferior unificada (`ExpressBar` / `LiveDock`)**
   - Conservar una única anatomía consistente al cambiar entre *Timers*, *Agenda* y *Reportes* (sin punto blanco redundante junto al emoji ni salto de controles).
4. **Agenda & Reportes — Micro-pulido visual**
   - En *Agenda*: llevar la etiqueta de la hora actual (`21:44`) al canal izquierdo sin invadir el bloque, y dar 4 px de aire al punto del día activo.
   - En *Reportes*: mostrar `<1 min` en lugar de `0:00:00`, colapsar «Sin plan» a una fila compacta de 56 px con enlace «Planificar», y cuando un único grupo supera el 85 % sustituir la dona gigante por una barra limpia + acción rápida «Clasificar».

---

## 2. Propuestas creativas estrella (identidad propia sin saturar)

| # | Propuesta | Origen | Plataformas | Por qué hace única a ChronoWeave |
|---|---|---|---|---|
| **1** | **El Hilo del día** | Fable 5.2 | Móvil · Web · Desktop | Cinta de 8 px (0–24 h) en Bitácora con tramos sólidos por proyecto; **dos relojes simultáneos se dibujan como dos hebras paralelas** (metáfora viva de *ChronoWeave*). Al detener un reloj, una micro-transición breve («la puntada») fija su tramo con háptica. |
| **2** | **«Marca este momento»** | Astra 6.3 | Watch → Bitácora | Pulsación prolongada sobre el contador del reloj durante una sesión/reunión para dejar una marca silenciosa con háptica (`Marca a las 10:42 · +37 min`) lista para documentar con notas o evidencias en móvil/escritorio. |
| **3** | **«Empecé hace…» con bisel** | Fable 5.2 | Watch 6 Classic | Durante 5 s tras un inicio rápido en el reloj, girar el bisel hacia atrás ajusta el inicio en pasos de `−1 min` («Desde 9:41»). Resuelve el olvido más común aprovechando el bisel físico sin añadir botones. |
| **4** | **Zurcir huecos y clasificar** | Astra + Fable | Móvil · Web · Desktop | Tocar un hueco vacío entre dos bloques en *Agenda* abre el editor prellenado con ese intervalo exacto (`10:20–10:45`). En *Reportes*, una línea contextual ofrece clasificar tiempo «Sin proyecto» con Deshacer. |
| **5** | **El anillo es el control** | Fable 5.2 | Móvil · Web | Arrastrar el aro de Pomodoro ajusta la duración en pasos de 5 min con ticks hápticos y muescas en 25/45/50 (en Watch, 3 muescas visibles en el aro para el bisel). |
| **6** | **Metas con sentido del momento** | Astra 6.3 | Watch · Móvil · Web | Si faltan pocos minutos para cerrar una meta diaria, ofrecer «Completar con 18 min de enfoque» en 1 toque y celebrarlo en la muñeca con una vibración distintiva (sin sondeo continuo). |
| **7** | **Nota rápida al detener + Cierre del día** | Fable + Astra | Watch → Móvil · Web | Al detener en el reloj, chip efímero «Dictar nota» junto a Deshacer (offline-first). Al final de hoy en *Bitácora*, el Hilo completo + «¿Qué quieres recordar de hoy?» sin pop-ups ni gamificación ruidosa. |
| **8** | **El testigo (Desktop compacto)** | Fable 5.2 | Linux Desktop | Modo tira compacta `320×64 px` con actividad, tiempo, Pausa y el Hilo; `Ctrl+K` acepta `25 Lectura @Proyecto` para lanzar un bloque de enfoque desde teclado. |
