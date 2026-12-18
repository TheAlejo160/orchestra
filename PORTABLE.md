# Orchestra en Codex, Antigravity y otros CLI

El plugin de Claude Code conserva su panel nativo. Los demás hosts usan el mismo panel portátil mediante la herramienta MCP `panel` o desde una terminal. Todos los hosts que abren la misma carpeta comparten reservas de archivos, notas, informes y tablero en `.orchestra/`, incluido el plugin de Claude Code.

## Inicio

Requiere Node 22.18 o 24. Python 3 es opcional para consultar pantallas interactivas de cuotas.

```sh
node orchestra.mjs doctor
node orchestra.mjs route --host codex --tier small --profile personal
node orchestra.mjs route --host agy --tier small --profile personal
node orchestra.mjs panel --host codex --usage --watch
```

`doctor` consulta catálogos y detecta errores de inicio sin enviar tareas. `catalog` indica que el CLI devolvió modelos o anuncia un modo automático compatible. La cuenta puede rechazar un modelo al usarlo. En particular, `junie list-models` puede mostrar modelos fuera del plan.

Para activar Orchestra cada vez que abres Codex CLI:

```sh
sh install-orchestra.sh codex
```

El instalador registra MCP y un hook `SessionStart`. Abre Codex y revisa el hook de Orchestra una vez desde `/hooks`. Después de aprobarlo, abre una sesión nueva. Verás **Orchestra activo · Codex** y la sesión recibe las reglas de enrutado desde el inicio. El hook se ejecuta al abrir, reanudar o bifurcar una sesión sin enviar prompts ni arrancar agentes. [Hooks de Codex](https://learn.chatgpt.com/docs/hooks)

Omite el segundo argumento para usar el directorio de cada sesión de Codex. Si indicas un directorio, el inicio automático y el servidor MCP quedan asociados a ese proyecto. El panel completo está disponible con `node orchestra.mjs panel --host codex --usage --watch`.

Para AGY, Copilot y otros hosts, registra MCP una vez. Sin directorio trabaja en la carpeta de cada sesión; con uno queda fijo en ese proyecto:

```sh
sh install-orchestra.sh agy
sh install-orchestra.sh agy /ruta/al/proyecto
```

AGY y Copilot registran el servidor en la configuración de usuario. Gemini y Qwen usan configuración de proyecto. Claude usa configuración local al proyecto si eliges este modo en vez del plugin nativo. Reinicia el host después del registro.

`sh install-orchestra.sh opencode|junie|kimi /ruta/al/proyecto` imprime la entrada de configuración que puedes incorporar al archivo MCP del host. Para Junie, usa `.junie/mcp/mcp.json` en el proyecto. Para OpenCode, integra la entrada en `opencode.json` o usa `opencode mcp add --global orchestra -- node /ruta/absoluta/orchestra.mjs mcp --host opencode`. En otros clientes MCP registra como comando un Node compatible y como argumentos `/ruta/absoluta/orchestra.mjs mcp --cwd /ruta/al/proyecto`. Añade `--host HOST` solo si el host es uno de los proveedores conocidos (`codex`, `agy`, `copilot`, `gemini`, `qwen`, `claude`, `opencode`, `junie`, `kimi`). Con otro valor el servidor no arranca. Si el Node de PATH falla, indica otro ejecutable con `ORCHESTRA_NODE=/ruta/a/node` al registrar. Los permisos y la sesión de cada CLI siguen aplicando.

## Seguir en otro agente

Si a Codex se le acaba la cuota, abre Antigravity o Claude Code en la misma carpeta y pide: «sigue lo que tenía en Codex». El agente llama a la herramienta MCP `handoff` y recibe tu primer pedido, los últimos pedidos y respuestas, los archivos cambiados y el estado de git. Son 6 KB como máximo y no gasta cuota de modelos.

```sh
node orchestra.mjs handoff --from codex
```

Lee las sesiones que Codex, Antigravity y Claude Code ya guardan en tu equipo, solo las de esa carpeta. El texto pasa al proveedor del agente que lo pide, así que úsalo cuando quieras continuar ese trabajo ahí. Orchestra tacha las claves con formato conocido, pero no puede reconocer todos los secretos.

## Varias cuentas por proveedor

Puedes tener varias cuentas de Codex, Claude, Copilot, Kimi y Antigravity. Cada una vive en su propia carpeta, con su sesión, sus modelos y su cuota.

```sh
node orchestra.mjs account add codex trabajo --plan Plus
```

El comando crea la carpeta e imprime cómo iniciar sesión. Lo haces tú una vez, con el propio CLI. Orchestra no copia ni guarda credenciales.

```sh
node orchestra.mjs account use codex trabajo
node orchestra.mjs account list
```

`account use` elige la cuenta activa en ese proyecto. También puedes elegirla en el panel web o nombrarla en una tarea con `--account trabajo`. `default` es la sesión normal del CLI. `account remove` olvida la cuenta y conserva su carpeta.

Cuando una cuenta llega a su límite, Orchestra te dice qué otras tienes y espera tu decisión. No salta de una a otra por su cuenta: algunos proveedores prohíben usar varias cuentas para evitar límites, así que revisa sus condiciones.

## Selección y ejecución

Activa el perfil personal en Claude con `/orchestra profile personal`. En el runtime portátil guarda este archivo en `~/.config/orchestra/config.json` o pásalo por `--config`:

```json
{
  "version": 1,
  "profile": {
    "name": "personal",
    "billing": { "qwen": "subscription" },
    "disabled": []
  }
}
```

Ajusta `billing` a tu cuenta real. El ejemplo supone una suscripción para Qwen. Puedes omitir esa entrada. `executables` acepta rutas absolutas si necesita un launcher propio. `profile.prefer` admite IDs exactos o `proveedor:modelo` por nivel `small`, `medium`, `complex` o `critical`. Solo se consideran IDs anunciados. Una tarea pequeña en el mismo host devuelve `stay` y recomienda el modelo y esfuerzo sin abrir otro agente. El host aplica manualmente el cambio de modelo que ofrezca su interfaz.

Usa `route` con `--kind implementation|review|research|documentation|design` y, cuando aplique, `--context-tokens` y `--max-output-tokens`. El panel muestra fuentes y antigüedad de cuotas. El router omite catálogos vencidos y cuotas agotadas verificadas. Si falta una cuota, la marca desconocida. Con lecturas de hasta 6 horas, el router suma puntos a planes con buen margen (`plenty` desde 60 %, `some` de 25 % a 59 % y `tight` debajo de 25 %, mirando la ventana más justa y un poco más si está por reiniciarse) y resta puntos por agentes activos en ese proveedor o si queda menos de 50 %, así los planes con poco uso van antes que un modelo gratis y una tarea pequeña sale del chat si la cuota del host está ajustada. Si usas `delegate` con `start` y sin `provider`, orchestra elige por encaje, dificultad y cuota restante, aunque si indicas proveedor o modelo siempre manda tu elección. Para lanzar Gemini CLI o Qwen Code declara cómo factura tu instalación. El panel los detecta aunque todavía falte ese dato. `timeoutMinutes` en la configuración fija cuánto puede durar una tarea, de 1 a 240 minutos; por defecto son 30. Los datos de fallos y verificaciones se leen de los últimos 200 registros portátiles del proyecto. Usa `feedback RUN_ID accepted|rejected` tras comprobar el informe. Los reportes terminados no cuentan como aciertos de calidad hasta tener veredicto.

```sh
node orchestra.mjs delegate --cwd /ruta/al/proyecto --host codex \
  --provider codex --tier small --task 'Resume el README en tres puntos'
node orchestra.mjs board --to equipo --text 'Revisar el informe del README'
```

En MCP, `delegate` devuelve el ID al iniciar. Consulta `panel` o `report`. En terminal, `delegate` espera el resultado. Las escrituras portátiles requieren `--write` y `--file` por archivo. Las reservas coordinan Orchestra y los adaptadores usan sus permisos nativos. Junie y Kimi quedan fuera de la selección portátil de solo lectura por las limitaciones de sus modos sin interacción. Los informes, las notas de equipo y el historial portable viven en `.orchestra/`.

OpenCode puede usar proveedores remotos o locales que ya tengas configurados. Orchestra reconoce los IDs gratuitos marcados por el catálogo de OpenCode. Para una ruta API declara `profile.billing["proveedor:modelo"] = "metered"`, una tarifa `profile.pricing["proveedor:modelo"]` con `inputPerMillion`, `outputPerMillion` y `source`, y `maxEstimatedUsd`. Indica los dos volúmenes de tokens al consultar la ruta. La cotización del CLI es por tarea. El runtime portátil no ejecuta rutas marcadas como facturadas por API porque el CLI puede hacer varias llamadas por tarea.

## Laya y actualizaciones

Para observar las decisiones de Laya, agrega `"laya": {"mode":"shadow","url":"http://127.0.0.1:8000"}` a la configuración. Usa `route --summary 'resumen breve'` con Laya ejecutándose localmente. El router compara alternativas ya elegibles y conserva su decisión original. El resultado informa coincidencia, abstención o error de conexión. Puedes dar la clave del servidor mediante `ORCHESTRA_LAYA_KEY`. [API HTTP de Laya](https://github.com/NandhaKishorM/laya/blob/main/docs/http-api.md)

`node orchestra.mjs update-check --cwd /ruta/a/orchestra` compara el commit local con la rama `main` oficial. Cualquier diferencia requiere decidir qué versión instalar. La consulta no descarga ni instala código.

## Validación local

```sh
node --test runtime/*.test.mjs
claude plugin test .
claude plugin validate .
```
