# Orchestra en Codex, Antigravity y otros CLI

El plugin de Claude Code conserva su panel nativo. Los demás hosts usan el mismo panel portátil mediante la herramienta MCP `panel` o desde una terminal. Las dos superficies pueden leer los informes Markdown y el tablero de Claude Code en el proyecto. Las ejecuciones portátiles comparten estado entre hosts cuando apuntan a la misma carpeta. Usa un coordinador por conjunto de archivos cuando combines el plugin nativo y el servidor portátil.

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

Para AGY y otros hosts, registra MCP con el directorio que quieres usar:

```sh
sh install-orchestra.sh agy /ruta/al/proyecto
```

AGY y Copilot registran el servidor en la configuración de usuario. Gemini y Qwen usan configuración de proyecto. Claude usa configuración local al proyecto si eliges este modo en vez del plugin nativo. Reinicia el host después del registro.

`sh install-orchestra.sh opencode|junie|kimi /ruta/al/proyecto` imprime la entrada de configuración que puedes incorporar al archivo MCP del host. Para Junie, usa `.junie/mcp/mcp.json` en el proyecto. Para OpenCode, integra la entrada en `opencode.json`. En otros clientes MCP registra como comando un Node compatible y como argumentos `/ruta/absoluta/orchestra.mjs mcp --cwd /ruta/al/proyecto`. Añade `--host HOST` solo si el host es uno de los proveedores conocidos (`codex`, `agy`, `copilot`, `gemini`, `qwen`, `claude`, `opencode`, `junie`, `kimi`). Con otro valor el servidor no arranca. Si el Node de PATH falla, indica otro ejecutable con `ORCHESTRA_NODE=/ruta/a/node` al registrar. Los permisos y la sesión de cada CLI siguen aplicando.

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

Usa `route` con `--kind implementation|review|research|documentation|design` y, cuando aplique, `--context-tokens` y `--max-output-tokens`. El panel muestra fuentes y antigüedad de cuotas. El router omite catálogos vencidos y cuotas agotadas verificadas. Si falta una cuota, la marca desconocida. Para lanzar Gemini CLI o Qwen Code declara cómo factura tu instalación. El panel los detecta aunque todavía falte ese dato. Los datos de fallos y verificaciones se leen de los últimos 200 registros portátiles del proyecto. Usa `feedback RUN_ID accepted|rejected` tras comprobar el informe. Los reportes terminados no cuentan como aciertos de calidad hasta tener veredicto.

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
node --test runtime/portable.test.mjs
claude plugin test .
claude plugin validate .
```
