# orchestra

**[English](#english) · [Español](#español)**

## English

**A team of AI agents that works like a senior engineer who wastes nothing.**

orchestra hands each part of a task to the cheapest model that does that part well, and makes the agents work together without stepping on each other. It works with every coding AI you have installed: Claude Code, Codex, Antigravity (Gemini), GitHub Copilot, OpenCode, Kimi, Junie, Gemini CLI, Qwen Code, and any other agent that speaks MCP or reads skills.

You can use it in three ways, and all three share the same routing, the same board and the same file guard:

| Way | For | What you get |
|---|---|---|
| **Claude Code mod** | Claude Code | Everything: the live pane, Claude subagents, external agents in the background, the board, the file guard, the Haiku relay and lean mode. |
| **MCP server** | Codex, Antigravity, Copilot, Gemini CLI, Qwen Code, Junie, OpenCode, Kimi, Cursor and any MCP client | The same router, board, file claims, quotas and external agents, as MCP tools, plus a terminal panel and a local web panel. |
| **Skill** | Any agent that loads `SKILL.md` | The efficiency rules: short answers, minimal complete code, judgment on which model to use, lean briefs. |

If two hosts work in the same folder (for example Claude Code and Codex), they see the same board, reports and claims in `.orchestra/`.

**Out of quota halfway?** Open another agent in the same folder and say "continue what I had in Codex". The `handoff` tool gives it your requests, the last answers, the changed files and the git state, in 6 KB at most and without spending model quota.

**More than one account?** Add each one with `node orchestra.mjs account add codex work`, sign in once with the CLI itself, and pick which one each project uses. Every account keeps its own models and quota. Check your provider's terms first: some forbid using several accounts to get around limits. [Details in PORTABLE.md](PORTABLE.md#varias-cuentas-por-proveedor)

---

### What's inside

| File | What it is |
|---|---|
| `hooks/register.tsx` | The Claude Code mod: routing, the `delegate` tool, the board, the file guard, the Haiku relay, lean mode and the pane. |
| `orchestra.mjs` | The portable CLI and MCP server for every other host. |
| `runtime/` | The code the mod and the MCP server share: how each CLI is launched and read (`providers.ts`), the router (`router.ts`), refusal parsing and lean rules (`text.ts`), claims, runs and the board (`workspace.mjs`), the accounts (`accounts.mjs`), the handoff (`handoff.mjs`), the terminal and MCP panel (`panel-text.mjs`), what the mod shares on disk (`bridge.mjs`), and the web panel (`web/`). |
| `skills/skill/SKILL.md` | The skill: efficiency and orchestration rules. |
| `install-orchestra.sh` | Registers the MCP server in a host (`codex`, `agy`, `copilot`, `gemini`, `qwen`, `claude`, `opencode`, `junie`, `kimi`). |
| `install-skill.sh` | Copies the skill into the skill folders of the agents installed on your machine. |
| `MASTER-PROMPT.md` · `PROMPT-MAESTRO.md` | The master prompt, in English and in Spanish. It detects your agents, asks about your plans, and builds or upgrades orchestra. |
| `PORTABLE.md` | Setup and routing guide for the MCP server (in Spanish). |
| `QUOTAS.md` | Where each CLI's usage and limits are read from (in Spanish). |
| `CHANGELOG.md` | What changed in each version. |
| `hooks/register.test.ts`, `runtime/*.test.mjs` | The tests. |

### How it works

1. **Routing by judgment, not by a fixed recipe.** Every session, orchestra reads the models each CLI offers your account *right now*, with their context windows, effort levels, quotas and recent refusals. For each part of a task it weighs:
   - the kind of work (implementation, review, research, documentation, design)
   - how hard it is
   - how much context it needs
   - whether it needs the chat's own tools
   - the quota each plan has left: an idle Codex or Gemini goes first, a plan that is running low gets less, and free models take over when the plans fall below half. Quota you don't use before its reset is lost, so the idea is to use all your plans evenly

   If you name a model or an effort, that one is used, as long as the CLI offers it. The `route` action recommends a model without launching anything, and a small task stays in the host you are using, unless its own plan is almost used up.
2. **External agents in the background.** `delegate` runs Codex, AGY, OpenCode, Copilot, Kimi, Junie, Gemini CLI or Qwen Code on a self-contained task. It claims the files the agent will edit and follows its activity live. When the agent finishes, its report goes to `.orchestra/reports/`. A *different* model can review the work.
3. **Coordination.** The agents share:
   - a board (the `board` tool, and `.orchestra/BOARD.md` for agents that read files), where they write to each other or to a whole group
   - a guard that stops two agents from editing the same file at once
   - a record of who edits, reads or audits each file, and which functions they touch
4. **Refusals and quotas.** When an account refuses a model (plan, credits, usage limit), orchestra marks it and stops offering it until the reset the CLI named. If you allowed it, or orchestra picked the model itself, the task retries once on another model of the same CLI.
5. **Haiku relay** (Claude Code mod). Haiku condenses long notes and reports before they reach other agents or the main chat. If Haiku would drop a path, an identifier or a number, the original goes through instead.
6. **Lean mode, on by default.** The chat and every agent get efficiency rules: answer first with no filler, make the smallest complete change, read only what is needed, keep reports to a few lines. `/orchestra lean off` turns it off in Claude Code.
7. **The pane.** In Claude Code, `/orchestra` opens a pane with usage and limits, agents by group and provider, files, who works with whom, each agent's card and a box to message the team. In other hosts, `node orchestra.mjs panel --watch` shows the same data in the terminal, and the `ui` tool opens it in the browser.

### Which agent for what

| CLI | Good for | Notes |
|---|---|---|
| `claude` | Hard work, architecture, final integration | Spends your Claude limits, so it goes last on cost. |
| `codex` | Implementation from a clear spec | Lists the newest model of each line. `fast` is Codex only. |
| `agy` (Antigravity) | Reading, long logs, quick answers, Claude and Gemini on the Antigravity quota | 1M context on Gemini models. |
| `opencode` | Drafts, plans, simple to medium tasks, first reviews | Models marked free cost nothing. |
| `copilot` | Short tasks that need good logic | Always on auto: never give it a model or effort. |
| `kimi` | Light tasks, K3 for long context | Some plans do not include Kimi Code. |
| `junie` | Light, fast edits and focused fixes | No read-only mode, so never for reviews. A Lite-only account runs only `junie-lite`. |
| `gemini`, `qwen` | Their configured default model | Declare how your install bills (`profile.billing`) before orchestra picks them by itself. |

### Requirements

- **Claude Code mod:** a recent Claude Code with mod support (plugin hooks modules). Tested on 2.1.318.
- **MCP server and CLI:** Node 22.18+ or Node 24. Python 3 is optional, for reading usage screens.
- **Optional:** any of `codex`, `agy`, `opencode`, `copilot`, `kimi`, `junie`, `gemini`, `qwen`, signed in by you. orchestra ignores the ones you don't have, and it works with Claude alone.

Check what this machine has:

```bash
node orchestra.mjs doctor
```

### Install in Claude Code

In a terminal:

```bash
claude plugin marketplace add TheAlejo160/orchestra
```

```bash
claude plugin install orchestra@orchestra
```

Or at the Claude Code prompt:

```
/plugin install orchestra --marketplace TheAlejo160/orchestra
```

Restart Claude Code. The pane opens by itself with each session. In a terminal narrower than 144 columns, Claude Code holds back panes that plugins open on their own, so the pane appears with your first message instead. If you close it by hand, it stays closed until `/orchestra`. After that:

- `/orchestra` reopens the pane.
- `/orchestra lean on|off` turns lean mode on or off.
- The skill `orchestra:skill` ships inside the plugin, and Claude loads it when needed.

To update:

```bash
claude plugin marketplace update orchestra
```

```bash
claude plugin update orchestra@orchestra
```

### Install in other agents (MCP)

Clone the repository, then register the server in each host you use:

```bash
git clone https://github.com/TheAlejo160/orchestra
sh orchestra/install-orchestra.sh codex
sh orchestra/install-orchestra.sh agy /path/to/project
```

| Host | What the installer does |
|---|---|
| `codex` | Runs `codex mcp add` and adds a `SessionStart` hook. Open `/hooks` in Codex once to trust it. New sessions then show **Orchestra activo · Codex** and start with the routing rules. Without a project, it follows each session's folder. |
| `agy`, `copilot` | Runs the CLI's own `mcp add`, in your user config. |
| `gemini`, `qwen` | Runs `mcp add --scope project`. |
| `claude` | Registers the MCP server locally, if you want it instead of the mod. |
| `opencode`, `junie`, `kimi` | Prints the config entry to paste: `opencode.json` for OpenCode, `.junie/mcp/mcp.json` for Junie. |

Restart the host after registering. For Cursor or any other MCP client, register the command `node` with the arguments `/absolute/path/orchestra.mjs mcp --cwd /path/to/project`. If the `node` on your PATH is too old, set `ORCHESTRA_NODE=/path/to/node` when you run the installer.

The server offers these tools: `doctor`, `route`, `panel`, `ui`, `board`, `delegate`, `chat`, `stop`, `report` and `feedback`. Writes need `write: true` and the list of files, which orchestra claims for the run. After you check a report, send `feedback` with `accepted` or `rejected`, so the router learns which models work for you. The [portable guide](PORTABLE.md) covers profiles, prices and the terminal commands.

### Skill only

If an agent loads skills but you don't want the MCP server, install just the rules:

```bash
git clone https://github.com/TheAlejo160/orchestra && sh orchestra/install-skill.sh
```

The script only copies `skills/skill/SKILL.md`, into the folders of the CLIs it finds:

| Agent | Personal skills folder |
|---|---|
| Claude Code (the skill only, without the mod) | `~/.claude/skills/` |
| OpenAI Codex | `~/.codex/skills/` |
| GitHub Copilot CLI | `~/.copilot/skills/` |
| Gemini CLI / Antigravity | `~/.gemini/skills/` |
| OpenCode | `~/.config/opencode/skills/` |
| Kimi Code | `~/.kimi-code/skills/` |
| Junie | `~/.junie/skills/` |
| Qwen Code | `~/.qwen/skills/` |
| Agents that read the shared folder | `~/.agents/skills/` (always written) |
| Cursor and others | Copy it by hand into the skills or rules folder your agent uses. |

These folders can change between CLI versions. If the script doesn't find yours, check that CLI's docs.

### The master prompt

[`MASTER-PROMPT.md`](MASTER-PROMPT.md) (English) and [`PROMPT-MAESTRO.md`](PROMPT-MAESTRO.md) (Spanish) are the same prompt, written for Claude Code. Without orchestra, it builds it from scratch. With orchestra, it compares it with the spec and proposes upgrades. Either way, it first detects the agents you have, works out from each CLI's own `--help` and a test run how to run it without prompts (without inventing flags), and asks about your plan for each agent and the order to spend quotas in. Paste it as the first message of a new session.

### Security

- **orchestra never asks for, copies or stores credentials.** Each CLI uses the session you signed in yourself. To list Kimi's models it reads Kimi's `config.toml` and keeps only the model names.
- **`handoff` gives one provider text from another provider's session.** It only runs when you or your agent call it, and it removes the secrets it recognizes.
- **External agents in write mode can edit your project.** Use `write: false` for reviews and surveys. Each CLI keeps its own sandbox, and Antigravity's keeps commands inside the project. Junie cannot enforce read-only, so orchestra refuses read-only tasks for it. Kimi's read-only rests on its prompt, and the MCP server leaves it out of read-only work.
- **The Claude Code file guard covers edits by Claude subagents, and refuses any edit in Claude Code to a file another host holds.** External CLIs edit outside it, so orchestra claims the files you give them, and the ones it sees them touch, to warn the other agents off. Claims reject paths outside the project.
- **`.orchestra/`** holds the reports, the board and the claims. It has its own `.gitignore` and stays out of your commits.
- **The Haiku relay sends long notes to Haiku,** on your Claude account, to condense them. You can turn it off in the pane.
- **The web panel listens on localhost only.**
- **This repository contains no one's personal data:** no paths, no accounts, no usage reports.

### Development

```bash
claude plugin validate .
claude plugin test .
node --test runtime/*.test.mjs
```

To add a provider, add to `runtime/providers.ts` and `runtime/discovery.mjs`:

- how it lists its models
- the `argv` that launches it, read-only and with writes
- a reader for its JSON output, checked against a real run
- its account-refusal patterns, if they differ from the shared ones in `runtime/text.ts`

Then add a test with a simulated process (never one that needs the real CLI), and open a PR.

### License

MIT. See [LICENSE](LICENSE).

---

## Español

**Un equipo de agentes de IA que trabaja como un ingeniero senior que no desperdicia nada.**

orchestra reparte cada parte de una tarea al modelo que mejor la hace, empezando por el más barato, y hace que los agentes trabajen juntos sin pisarse. Funciona con todas las IA de código que tengas instaladas: Claude Code, Codex, Antigravity (Gemini), GitHub Copilot, OpenCode, Kimi, Junie, Gemini CLI, Qwen Code y cualquier otro agente que hable MCP o lea skills.

Lo puedes usar de tres formas, y las tres comparten el mismo reparto, el mismo tablero y el mismo control de archivos:

| Forma | Para | Qué obtienes |
|---|---|---|
| **Mod de Claude Code** | Claude Code | Todo: el panel en vivo, subagentes de Claude, agentes externos en segundo plano, el tablero, el guard de archivos, el relay con Haiku y el modo lean. |
| **Servidor MCP** | Codex, Antigravity, Copilot, Gemini CLI, Qwen Code, Junie, OpenCode, Kimi, Cursor y cualquier cliente MCP | El mismo reparto, tablero, reserva de archivos, cuotas y agentes externos, como herramientas MCP, más un panel en la terminal y otro web local. |
| **Skill** | Cualquier agente que cargue `SKILL.md` | Las reglas de eficiencia: respuestas cortas, código mínimo y completo, criterio para elegir modelo, encargos cortos. |

Si dos hosts trabajan en la misma carpeta (por ejemplo Claude Code y Codex), ven el mismo tablero, los mismos informes y las mismas reservas en `.orchestra/`.

**¿Te quedaste sin cuota a la mitad?** Abre otro agente en la misma carpeta y pídele «sigue lo que tenía en Codex». La herramienta `handoff` le da tus pedidos, las últimas respuestas, los archivos cambiados y el estado de git, en 6 KB como máximo y sin gastar cuota de modelos.

**¿Tienes más de una cuenta?** Agrega cada una con `node orchestra.mjs account add codex trabajo`, inicia sesión una vez con el propio CLI y elige cuál usa cada proyecto. Cada cuenta conserva sus modelos y su cuota. Revisa antes las condiciones de tu proveedor: algunos prohíben usar varias cuentas para evitar límites. [Detalles en PORTABLE.md](PORTABLE.md#varias-cuentas-por-proveedor)

---

### Qué incluye

| Archivo | Qué es |
|---|---|
| `hooks/register.tsx` | El mod de Claude Code: reparto, herramienta `delegate`, tablero, guard de archivos, relay con Haiku, modo lean y panel. |
| `orchestra.mjs` | La CLI portátil y el servidor MCP para los demás hosts. |
| `runtime/` | El código que comparten el mod y el servidor MCP: cómo se lanza y se lee cada CLI (`providers.ts`), el router (`router.ts`), la lectura de rechazos y las reglas lean (`text.ts`), las reservas, los runs y el tablero (`workspace.mjs`), las cuentas (`accounts.mjs`), el traspaso (`handoff.mjs`), el panel de terminal y MCP (`panel-text.mjs`), lo que el mod comparte en disco (`bridge.mjs`), y el panel web (`web/`). |
| `skills/skill/SKILL.md` | La skill: reglas de eficiencia y de orquestación. |
| `install-orchestra.sh` | Registra el servidor MCP en un host (`codex`, `agy`, `copilot`, `gemini`, `qwen`, `claude`, `opencode`, `junie`, `kimi`). |
| `install-skill.sh` | Copia la skill en las carpetas de los agentes que tengas instalados. |
| `PROMPT-MAESTRO.md` · `MASTER-PROMPT.md` | El prompt maestro, en español y en inglés. Detecta tus agentes, te pregunta por tus planes y construye o mejora orchestra. |
| `PORTABLE.md` | Guía de instalación y enrutado del servidor MCP. |
| `QUOTAS.md` | De dónde se lee el uso y los límites de cada CLI. |
| `CHANGELOG.md` | Qué cambió en cada versión. |
| `hooks/register.test.ts`, `runtime/*.test.mjs` | Los tests. |

### Cómo funciona

1. **Reparto con criterio, sin recetas fijas.** En cada sesión, orchestra lee los modelos que cada CLI ofrece *ahora* en tu cuenta, con su ventana de contexto, sus niveles de esfuerzo, su cuota y sus rechazos recientes. Para cada parte de la tarea mira:
   - el tipo de trabajo (implementación, revisión, investigación, documentación, diseño)
   - la dificultad
   - el contexto que necesita
   - si hacen falta las herramientas del chat
   - la cuota que le queda a cada plan: un Codex o Gemini libre va primero, un plan que se está acabando recibe menos, y los modelos gratis entran cuando los planes bajan de la mitad. La cuota que no usas antes de su reinicio se pierde, así que la idea es gastar todos tus planes de forma pareja

   Si tú nombras un modelo o un esfuerzo, se usa ese, siempre que la CLI lo ofrezca. La acción `route` recomienda un modelo sin lanzar nada, y una tarea pequeña se queda en el host que estás usando, salvo que a su plan casi no le quede cuota.
2. **Agentes externos en segundo plano.** `delegate` lanza Codex, AGY, OpenCode, Copilot, Kimi, Junie, Gemini CLI o Qwen Code con una tarea autocontenida, reserva los archivos que va a editar y sigue su actividad en vivo. Al terminar, el agente deja un informe en `.orchestra/reports/`. Un modelo *distinto* puede revisar su trabajo.
3. **Coordinación.** Los agentes comparten:
   - un tablero (la herramienta `board`, y `.orchestra/BOARD.md` para los agentes que leen archivos), donde se escriben entre sí o a un grupo
   - un guard que impide que dos agentes editen el mismo archivo a la vez
   - un registro de quién edita, lee o audita cada archivo, y qué funciones toca
4. **Rechazos y cuotas.** Cuando una cuenta rechaza un modelo (plan, créditos, límite de uso), orchestra lo marca y deja de ofrecerlo hasta la hora de reinicio que dijo la CLI. Si lo permitiste, o si orchestra eligió el modelo, la tarea se reintenta una vez con otro modelo de la misma CLI.
5. **Relay con Haiku** (mod de Claude Code). Haiku condensa las notas largas y los informes antes de que lleguen a otros agentes o al chat principal. Si Haiku pierde una ruta, un identificador o un número, pasa el original.
6. **Modo lean, activo por defecto.** El chat y todos los agentes reciben reglas de eficiencia: respuesta primero y sin relleno, el cambio más pequeño que funcione completo, leer solo lo necesario, informes de pocas líneas. En Claude Code se apaga con `/orchestra lean off`.
7. **El panel.** En Claude Code, `/orchestra` abre un panel con el uso y los límites, los agentes por grupo y proveedor, los archivos, quién trabaja con quién, la ficha de cada agente y un campo para escribirle al equipo. En los demás hosts, `node orchestra.mjs panel --watch` muestra lo mismo en la terminal, y la herramienta `ui` lo abre en el navegador.

### Qué agente para qué

| CLI | Sirve para | Notas |
|---|---|---|
| `claude` | Trabajo difícil, arquitectura, integración final | Gasta tus límites de Claude, así que va al final por coste. |
| `codex` | Implementación con una especificación clara | Lista el modelo más nuevo de cada línea. `fast` solo existe en Codex. |
| `agy` (Antigravity) | Lectura, logs largos, respuestas rápidas, Claude y Gemini con la cuota de Antigravity | 1M de contexto en los modelos Gemini. |
| `opencode` | Borradores, planes, tareas simples o medianas, primeras revisiones | Los modelos marcados como gratis no cuestan nada. |
| `copilot` | Tareas cortas que necesitan buena lógica | Siempre en automático: nunca le pases modelo ni esfuerzo. |
| `kimi` | Tareas ligeras, K3 para contexto largo | Algunos planes no incluyen Kimi Code. |
| `junie` | Ediciones ligeras y rápidas, arreglos puntuales | No tiene modo solo lectura, así que nunca para revisiones. Una cuenta Lite-only solo corre `junie-lite`. |
| `gemini`, `qwen` | Su modelo configurado por defecto | Declara cómo factura tu instalación (`profile.billing`) para que orchestra los elija por su cuenta. |

### Requisitos

- **Mod de Claude Code:** Claude Code reciente con soporte de mods (módulos de hooks de plugins). Probado en 2.1.318.
- **Servidor MCP y CLI:** Node 22.18 o superior, o Node 24. Python 3 es opcional, para leer las pantallas de uso.
- **Opcional:** cualquiera de `codex`, `agy`, `opencode`, `copilot`, `kimi`, `junie`, `gemini`, `qwen`, con la sesión iniciada por ti. Las que no tengas se ignoran, y orchestra funciona solo con Claude.

Para ver qué hay en tu equipo:

```bash
node orchestra.mjs doctor
```

### Instalación en Claude Code

En una terminal:

```bash
claude plugin marketplace add TheAlejo160/orchestra
```

```bash
claude plugin install orchestra@orchestra
```

O desde el prompt de Claude Code:

```
/plugin install orchestra --marketplace TheAlejo160/orchestra
```

Reinicia Claude Code. El panel se abre solo en cada sesión. En una terminal de menos de 144 columnas, Claude Code retiene los paneles que un plugin abre por su cuenta, así que el panel aparece con tu primer mensaje. Si lo cierras a mano, no vuelve a abrirse hasta que escribas `/orchestra`. Después:

- `/orchestra` vuelve a abrir el panel.
- `/orchestra lean on|off` enciende o apaga el modo lean.
- La skill `orchestra:skill` viene dentro del plugin y Claude la carga cuando hace falta.

Para actualizar:

```bash
claude plugin marketplace update orchestra
```

```bash
claude plugin update orchestra@orchestra
```

### Instalación en otros agentes (MCP)

Clona el repositorio y registra el servidor en cada host que uses:

```bash
git clone https://github.com/TheAlejo160/orchestra
sh orchestra/install-orchestra.sh codex
sh orchestra/install-orchestra.sh agy /ruta/al/proyecto
```

| Host | Qué hace el instalador |
|---|---|
| `codex` | Ejecuta `codex mcp add` y añade un hook `SessionStart`. Abre `/hooks` en Codex una vez para aprobarlo. Luego cada sesión nueva muestra **Orchestra activo · Codex** y arranca con las reglas de reparto. Sin proyecto, sigue la carpeta de cada sesión. |
| `agy`, `copilot` | Ejecuta el `mcp add` de la propia CLI, en tu configuración de usuario. |
| `gemini`, `qwen` | Ejecuta `mcp add --scope project`. |
| `claude` | Registra el servidor MCP en local, si lo prefieres al mod. |
| `opencode`, `junie`, `kimi` | Imprime la entrada de configuración para que la pegues: `opencode.json` en OpenCode, `.junie/mcp/mcp.json` en Junie. |

Reinicia el host después de registrarlo. Para Cursor o cualquier otro cliente MCP, registra el comando `node` con los argumentos `/ruta/absoluta/orchestra.mjs mcp --cwd /ruta/al/proyecto`. Si el `node` de tu PATH es antiguo, indica otro con `ORCHESTRA_NODE=/ruta/a/node` al correr el instalador.

El servidor ofrece estas herramientas: `doctor`, `route`, `panel`, `ui`, `board`, `delegate`, `chat`, `stop`, `report` y `feedback`. Para escribir hace falta `write: true` y la lista de archivos, que orchestra reserva para ese run. Cuando revises un informe, manda `feedback` con `accepted` o `rejected`, así el router aprende qué modelos te funcionan. La [guía portátil](PORTABLE.md) explica los perfiles, los precios y los comandos de terminal.

### Solo la skill

Si un agente carga skills pero no quieres el servidor MCP, instala solo las reglas:

```bash
git clone https://github.com/TheAlejo160/orchestra && sh orchestra/install-skill.sh
```

El script solo copia `skills/skill/SKILL.md` en las carpetas de las CLIs que encuentre:

| Agente | Carpeta de skills personal |
|---|---|
| Claude Code (solo la skill, sin el mod) | `~/.claude/skills/` |
| OpenAI Codex | `~/.codex/skills/` |
| GitHub Copilot CLI | `~/.copilot/skills/` |
| Gemini CLI / Antigravity | `~/.gemini/skills/` |
| OpenCode | `~/.config/opencode/skills/` |
| Kimi Code | `~/.kimi-code/skills/` |
| Junie | `~/.junie/skills/` |
| Qwen Code | `~/.qwen/skills/` |
| Agentes que leen la carpeta compartida | `~/.agents/skills/` (se escribe siempre) |
| Cursor y otros | Cópiala a mano en la carpeta de skills o reglas que use ese agente. |

Las rutas pueden cambiar entre versiones de cada CLI. Si el script no detecta la tuya, revisa su documentación.

### El prompt maestro

[`PROMPT-MAESTRO.md`](PROMPT-MAESTRO.md) (español) y [`MASTER-PROMPT.md`](MASTER-PROMPT.md) (inglés) son el mismo prompt, pensado para Claude Code. Si no tienes orchestra, lo construye desde cero. Si ya lo tienes, lo compara con la especificación y te propone qué mejorar. En los dos casos, primero detecta qué agentes tienes, averigua con el `--help` de cada CLI y una prueba cómo correrlo sin preguntas (sin inventar flags), y te pregunta qué plan tienes en cada uno y en qué orden gastar las cuotas. Pégalo como primer mensaje de una sesión nueva.

### Seguridad

- **orchestra nunca pide, copia ni guarda credenciales.** Cada CLI usa la sesión que ya iniciaste tú. Para listar los modelos de Kimi lee su `config.toml` y se queda solo con los nombres.
- **`handoff` le da a un proveedor texto de tu sesión con otro.** Solo corre cuando tú o tu agente lo llaman, y quita los secretos que reconoce.
- **Los agentes externos en modo escritura pueden editar tu proyecto.** Usa `write: false` para revisiones y estudios. Cada CLI conserva su propio sandbox, y el de Antigravity limita los comandos al proyecto. Junie no puede garantizar solo lectura, así que orchestra le rechaza esas tareas. En Kimi, la solo lectura depende de su prompt, y el servidor MCP no le manda ese tipo de trabajo.
- **El guard de archivos de Claude Code controla las ediciones de los subagentes de Claude, y rechaza cualquier edición en Claude Code de un archivo que tenga otro host.** Las CLIs externas editan fuera de él, así que orchestra reserva los archivos que les das, y los que va viendo que tocan, para avisar a los demás. Las reservas rechazan rutas fuera del proyecto.
- **`.orchestra/`** guarda los informes, el tablero y las reservas. Lleva su propio `.gitignore` y no entra en tus commits.
- **El relay con Haiku envía las notas largas a Haiku**, con tu cuenta de Claude, para condensarlas. Se apaga desde el panel.
- **El panel web solo escucha en localhost.**
- **El repositorio no contiene datos de nadie:** ni rutas, ni cuentas, ni informes de uso.

### Desarrollo

```bash
claude plugin validate .
claude plugin test .
node --test runtime/*.test.mjs
```

Para añadir un proveedor, agrega en `runtime/providers.ts` y `runtime/discovery.mjs`:

- cómo lista sus modelos
- el `argv` que lo lanza, en solo lectura y con escritura
- un lector de su salida JSON, comprobado con una ejecución real
- sus patrones de rechazo de cuenta, si no coinciden con los compartidos de `runtime/text.ts`

Luego añade un test con un proceso simulado (nunca uno que necesite la CLI real) y abre un PR.

### Licencia

MIT. Ver [LICENSE](LICENSE).
