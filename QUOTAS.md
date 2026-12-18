# De dónde salen las cuotas del panel de orchestra

El mod abre la pantalla interactiva de cada CLI en una terminal oculta (pty de Python, desde `~`), escribe su comando de uso, pulsa Enter, lee la pantalla y la cierra. Si la pantalla muestra otro aviso (actualizar, confiar en la carpeta, iniciar sesión), no pulsa nada y deja la lectura anterior.

| CLI | Comando | Qué se muestra | Respaldo |
| --- | --- | --- | --- |
| claude | — (no se lanza: pediría confiar en `~` cada vez y cargaría todos los plugins) | ventanas de 5 h y semanal, % y reinicio | `$.session.usage()`: las cabeceras que Claude Code ya lee, en vivo |
| codex | `codex -c check_for_update_on_startup=false` → `/status` | 5 h y semanal (% libre → % usado), hora de reinicio, plan | última línea `"rate_limits"` de `~/.codex/sessions/*/*/*/rollout-*.jsonl` |
| agy | `agy` → `/usage` | cada grupo (Gemini, Claude y GPT, Argon) con sus modelos, límite semanal y de 5 h restante, "Refreshes in", y el estado de los créditos de IA | último rechazo |
| kimi | `kimi` → `/usage` | el recuadro "Plan usage" tal cual (hoy: "No usage data available.") | último rechazo |
| copilot | — (pide confiar en la carpeta) | solicitudes premium restantes / del mes, reinicio, plan | `gh api /copilot_internal/user` (endpoint sin documentar que usan los editores de GitHub); si falla, la cuenta propia del mod |
| opencode | — (`/usage` solo da estadísticas locales) | cuota desconocida; la facturación depende del modelo | — |

Cuándo se lee: al empezar la sesión, cada 15 min, al terminar cada agente externo y tras `delegate` action `probe`. Las lecturas no se solapan.

## Qué bloquea el enrutado

- Codex o Copilot con una ventana al 100 %: toda la CLI hasta ese reinicio.
- agy: cada modelo de un grupo con una ventana al 100 % hasta su "Refreshes in" (hoy Argon, ~163 h). Si el grupo vuelve a tener margen, se quitan los bloqueos de límite o créditos de sus modelos.
- Un error de un agente: "limited" hasta la hora que diga ("try again at 4:06 AM", "resets 2:40am", "in 3h 20m", ISO), 2 h si no dice ninguna; créditos o plan 72 h, o hasta que un probe vea responder al modelo. El "usage limit" de Codex bloquea todos sus modelos.

El prompt de enrutado lista "Usage now" por CLI y grupo, y los modelos bloqueados con su reinicio si falta menos de 24 h.

## Cómo reparte según la cuota

Junto con el tipo de tarea, la dificultad y tu perfil, el router puntúa cada modelo según el margen que le queda a su plan, mirando su ventana más justa (5 h, semanal o mensual), y le da un poco más de margen si esa ventana está cerca de reiniciarse. Usa tres niveles: holgado (`plenty`, 60 % o más), medio (`some`, de 25 % a 59 %) y ajustado (`tight`, menos de 25 %).

Solo cuentan las lecturas de hasta 6 horas atrás. Un plan con margen por encima del 50 % suma puntos y uno por debajo los pierde, así un Codex o Gemini con poco uso pasa delante de un modelo gratis y de Claude, mientras los modelos gratis ganan cuando los planes van justos. Como la cuota que sobra al reinicio se pierde, la meta es usar cada plan de forma pareja.

Cada agente que ya está corriendo en un proveedor le resta puntos, para que las partes en paralelo se repartan. En el mod de Claude Code también cuentan los límites propios de 5 h y semanal de Claude, y las tareas pequeñas se quedan en el chat salvo cuando su propio plan está ajustado. Llamar a `delegate` con `start` y sin `provider` deja elegir a orchestra según encaje, dificultad y cuota restante, aunque si pides un proveedor siempre manda tu elección (para pedir un modelo, indica también su proveedor).

## Panel portátil

`orchestra.mjs panel --usage` consulta `account/rateLimits/read` del Codex App Server y usa `/status` como respaldo. AGY y Kimi conservan sus pantallas de uso. Copilot conserva su consulta con `gh`. El panel muestra el origen y la hora de la lectura. Junie, Gemini CLI, Qwen y los proveedores de OpenCode aparecen con cuota desconocida si no ofrecen una fuente compatible. [Codex App Server](https://learn.chatgpt.com/docs/app-server)
