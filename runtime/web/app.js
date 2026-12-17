import { collectAgents, createScore, isActive, scoreView } from './score.js'

const n = (count, one, many) => (count === 1 ? one : many)

const I18N = {
  es: {
    skip: 'Ir al contenido', sections: 'Secciones', settings: 'Ajustes', close: 'Cerrar',
    tabNow: 'Ahora', tabChat: 'Chat', tabBoard: 'Tablero e informes',
    running: 'Trabajando', queued: 'En cola', done: 'Listo', failed: 'Falló', stopped: 'Detenido', interrupted: 'Interrumpido',

    loading: 'Consultando tus agentes y cuotas. La primera vez tarda unos segundos.',
    working: c => `${c} ${n(c, 'agente trabajando', 'agentes trabajando')}`,
    inQueue: c => `${c} en cola`,
    idle: 'Nadie está trabajando.',
    oneFailed: cause => `1 falló: ${cause}.`,
    oneInterrupted: '1 se cerró antes de terminar.',
    manyFailed: c => `${c} agentes no terminaron.`,
    outOfQuota: who => `${who} se quedó sin cuota.`,
    seeFailure: 'Ver qué falló', dismiss: 'Ocultar aviso', useAccount: name => `Usar la cuenta ${name}`,
    slots: (used, max) => `${used} de ${max} puestos ocupados.`,
    lastEnded: time => `El último terminó hace ${time}.`,
    emptyTitle: 'Todavía no hay agentes en este proyecto.',
    emptyLine: 'Tu primer agente aparecerá en esta línea',
    emptyText: 'Orchestra reparte una tarea entre varias IA de programación. Aquí verás en una sola línea de tiempo qué hace cada una, si alguna falla y qué archivos tiene.',
    emptyReady: names => `Listas en este equipo: ${names}.`,
    emptyNone: 'No se encontró ninguna IA de terminal. Instala una, por ejemplo Codex o Claude Code, inicia sesión y actualiza la cuota.',
    firstTask: 'Enviar la primera tarea',

    scoreTitle: 'Agentes en el tiempo', nowMark: 'ahora', noGroup: 'Sin grupo',
    older: c => `Ver ${c} ${n(c, 'anterior', 'anteriores')} en informes`,
    detailOf: label => `Detalle de ${label}`,
    doStart: 'Empezando', doThink: 'Pensando', doWait: 'Espera un puesto libre', doNothing: 'Sin actividad nueva',
    doEdit: what => `Edita ${what || 'un archivo'}`, doRead: what => `Lee ${what || 'un archivo'}`,
    doRun: what => `Ejecuta ${what || 'un comando'}`, doSearch: what => `Busca ${what || 'en el proyecto'}`,
    didReport: 'Dejó su informe', didStop: 'Se detuvo a petición', didCut: 'Se cerró antes de terminar',
    task: 'Tarea', step: 'Paso actual', reason: 'Qué pasó', nextStep: 'Qué puedes hacer', agent: 'IA', started: 'Empezó', took: 'Duró',
    files: 'Archivos', used: 'Usó', tokens: c => `${c} mil tokens`, continued: 'Viene de', reportsTo: 'Informa a', itsNotes: 'Sus mensajes', feedback: 'Tu valoración',
    accepted: 'Aceptado', rejected: 'Rechazado',
    readReport: 'Leer informe', stop: 'Detener', stopSure: 'Sí, detener', stopAsk: 'Se pierde lo que no haya guardado.', keep: 'Seguir', stopping: 'Deteniendo el agente.',
    writeTo: 'Escribirle', stopElsewhere: 'Este agente lo dirige Claude Code. Detenlo desde allí.',

    causePermission: 'le faltó un permiso', fixPermission: 'Revisa qué comando o archivo tiene bloqueado ese CLI, o pídele la tarea sin ese paso.',
    causeSignIn: 'hay que iniciar sesión', fixSignIn: 'Abre el CLI en una terminal, inicia sesión y vuelve a enviar la tarea.',
    causeQuota: 'se acabó la cuota', fixQuota: 'Cambia a otra cuenta en Cuota o envía la tarea a otra IA.',
    causeModel: 'el modelo no está disponible en esta cuenta', fixModel: 'Vuelve a enviar la tarea con otro modelo.',
    causeTime: 'pasó el límite de tiempo', fixTime: 'Divide la tarea en partes más pequeñas.',
    causeReport: 'terminó sin dejar informe', fixReport: 'Revisa los archivos que tocó y vuelve a enviar la tarea.',
    causeOther: 'terminó con error', fixOther: 'Lee el informe y vuelve a enviar la tarea.',
    fixInterrupted: 'El programa que lo dirigía se cerró. Vuelve a enviar la tarea.',

    quotaTitle: 'Cuota', refresh: 'Actualizar cuota', refreshing: 'Midiendo la cuota de cada IA. Puede tardar medio minuto.', refreshed: 'Cuota actualizada.', measured: time => `Medida a las ${time}`,
    left: pct => `Te queda ${pct}`, resetsIn: time => `se renueva en ${time}`, resetsOn: time => `se renueva el ${time}`,
    winHours: '5 h', winWeek: 'Semana', winMonth: 'Mes', winDay: 'Día', winContext: 'Contexto',
    account: 'Cuenta', defaultAccount: 'principal', active: 'En uso', use: 'Usar esta cuenta', accountChanged: (who, name) => `${who} usa ahora la cuenta ${name}.`,
    quotaUnknown: 'No se sabe cuánta cuota queda.', quotaUnknownHow: 'Pulsa Actualizar cuota. Algunas IA no publican este dato.',
    quotaUnknownFor: names => `Sin dato de cuota: ${names}.`, premiumLeft: (left, all) => `Quedan ${left} de ${all} solicitudes premium.`, premiumUsed: n => `${n} solicitudes premium contadas este mes.`,
    signIn: 'Falta iniciar sesión.', signInHow: 'Abre este CLI en una terminal e inicia sesión. Después pulsa Actualizar cuota.',
    signInOther: 'Ejecuta esto en una terminal y después pulsa Actualizar cuota:',
    unavailable: 'No responde.', unavailableHow: detail => `El CLI contestó: ${detail}. Ábrelo en una terminal para ver el aviso completo.`,
    refused: 'No acepta tareas ahora.', refusedUntil: time => `Vuelve a intentarlo después de las ${time}.`,
    blockedModels: c => `${c} ${n(c, 'modelo no disponible', 'modelos no disponibles')}`, probe: 'Probar otra vez', probeOf: model => `Probar otra vez ${model}`,
    probing: model => `Probando ${model}.`, probeOk: model => `${model} ya responde.`, probeBad: (model, why) => `${model} sigue sin responder: ${why}`,
    noProviders: 'No se encontró ninguna IA de terminal. Instala una e inicia sesión para ver aquí su cuota.',
    relay: (count, saved) => `Mensajes resumidos: ${count}. Ahorro: ${saved} caracteres.`,
    addAccount: 'Añadir otra cuenta', addAccountHow: 'Ejecuta esto en una terminal con el CLI y el nombre que quieras. Te dirá cómo iniciar sesión, y la cuenta aparecerá aquí.',

    filesTitle: 'Archivos en uso', noFiles: 'Ningún agente tiene archivos ahora.', holds: who => `Lo tiene ${who}`,
    edits: who => `${who} lo editó`, reads: who => `${who} lo leyó`, audits: who => `${who} lo revisó`, touched: 'Vistos hace poco',
    notesTitle: 'Mensajes', noNotes: 'Aún no hay mensajes entre agentes.', toLabel: 'Para', noteLabel: 'Mensaje', sendNote: 'Enviar mensaje', noteSent: who => `Mensaje enviado a ${who}.`,
    noteTo: (from, to) => `${from} para ${to}`, handedTo: (from, to) => `${from} entregó su informe a ${to}`,
    team: 'todo el equipo', orchestrator: 'el orquestador', you: 'ti', activity: 'Actividad reciente',
    evSpawn: (from, to) => `${from} lanzó a ${to}`, evDone: from => `${from} terminó`,

    chatsTitle: 'Conversaciones', newChat: 'Nueva', newChatTitle: 'Conversación nueva', noChats: 'Aquí quedarán tus conversaciones.',
    chatEmpty: 'Escribe una tarea y elige quién la hace. Se ejecuta con el CLI oficial de tu equipo, con tu sesión y tus permisos.',
    chatInput: 'Qué necesitas', chatKeys: 'Enter envía. Mayús + Enter añade una línea.', provider: 'IA', model: 'Modelo', effort: 'Esfuerzo', mode: 'Permiso',
    auto: 'Automático', modeRead: 'Solo leer', modeWrite: 'Editar archivos', chatFiles: 'Archivos que puede editar, separados por comas',
    low: 'Bajo', medium: 'Medio', high: 'Alto', xhigh: 'Muy alto', max: 'Máximo',
    sendTask: 'Enviar tarea', previewRoute: 'Ver quién la haría', sendToSidecar: 'Enviar al chat de AGY', sentToSidecar: 'Enviado al chat de AGY.',
    route: (who, effort, why) => `La haría ${who}, con esfuerzo ${effort}. ${why}`, whyFree: 'No gasta cuota.', whyPreferred: 'Es de tus modelos preferidos.', whyQuota: left => `Le queda ${left} % de cuota.`, modelNeedsAi: 'Elige antes la IA', routeStay: 'Es pequeña: conviene hacerla donde ya estás.', routeNone: why => `Ninguna IA puede hacerla ahora: ${why}`, effortDefault: 'normal',
    me: 'Tú', replying: 'Respondiendo',

    reportsTitle: 'Informes', filter: 'Filtrar', noReports: 'Cuando un agente termine, su informe quedará aquí.', noMatch: query => `Nada coincide con «${query}».`, countReports: (shown, all) => (shown === all ? `${all}` : `${shown} de ${all}`),
    groupsTitle: 'Objetivo de cada grupo', noGroups: 'Di qué resuelve cada grupo. Sus agentes lo leen antes de empezar.', groupName: 'Grupo', groupGoal: 'Objetivo', saveGoal: 'Guardar objetivo', goalSaved: name => `Objetivo de ${name} guardado.`,
    boardTitle: 'Tablero', boardHint: 'El mismo texto que lee cada agente antes de empezar.', boardEmpty: 'El tablero está vacío.',
    loadingReport: 'Abriendo el informe.', noReport: 'Este agente no dejó informe.', accept: 'Aceptar trabajo', reject: 'Rechazar trabajo', reviewWith: who => `Pedir revisión a ${who}`, reviewAsked: who => `${who} va a revisarlo.`, verdictSaved: 'Valoración guardada.',

    lean: 'Respuestas breves', leanHint: 'Los agentes gastan menos cuota', profile: 'Reparto de tareas', profileBalanced: 'Equilibrado', profilePersonal: 'Con mis modelos preferidos',
    language: 'Idioma', theme: 'Tema', themeAuto: 'Como el sistema', themeLight: 'Claro', themeDark: 'Oscuro',
    openedFrom: (folder, host) => `${folder}, abierto desde ${host}`,

    lost: time => `Sin conexión con Orchestra. Ves lo último que llegó, de las ${time}. Se reintenta solo. Si no vuelve, ejecuta «orchestra ui» en la carpeta del proyecto.`,
    lostFirst: 'No se pudo conectar con Orchestra. Ejecuta «orchestra ui» en la carpeta del proyecto y vuelve a cargar esta página.',
    stateError: why => `Orchestra no pudo leer el proyecto: ${why}. Se reintenta solo.`,
    retry: 'Reintentar ahora', couldNot: why => `No se pudo completar: ${why}`, offline: 'no hay conexión con Orchestra',
  },
  en: {
    skip: 'Skip to content', sections: 'Sections', settings: 'Settings', close: 'Close',
    tabNow: 'Now', tabChat: 'Chat', tabBoard: 'Board and reports',
    running: 'Working', queued: 'Queued', done: 'Done', failed: 'Failed', stopped: 'Stopped', interrupted: 'Interrupted',

    loading: 'Checking your agents and quota. The first time takes a few seconds.',
    working: c => `${c} ${n(c, 'agent', 'agents')} working`,
    inQueue: c => `${c} queued`,
    idle: 'Nobody is working.',
    oneFailed: cause => `1 failed: ${cause}.`,
    oneInterrupted: '1 closed before it finished.',
    manyFailed: c => `${c} agents did not finish.`,
    outOfQuota: who => `${who} ran out of quota.`,
    seeFailure: 'See what failed', dismiss: 'Hide notice', useAccount: name => `Use the account ${name}`,
    slots: (used, max) => `${used} of ${max} slots in use.`,
    lastEnded: time => `The last one finished ${time} ago.`,
    emptyTitle: 'No agents in this project yet.',
    emptyLine: 'Your first agent will appear on this line',
    emptyText: 'Orchestra splits a task across several coding AIs. Here you see on one timeline what each one is doing, whether any failed and which files it holds.',
    emptyReady: names => `Ready on this computer: ${names}.`,
    emptyNone: 'No terminal AI was found. Install one, such as Codex or Claude Code, sign in and refresh the quota.',
    firstTask: 'Send the first task',

    scoreTitle: 'Agents over time', nowMark: 'now', noGroup: 'No group',
    older: c => `See ${c} earlier in reports`,
    detailOf: label => `Details of ${label}`,
    doStart: 'Starting', doThink: 'Thinking', doWait: 'Waiting for a free slot', doNothing: 'No new activity',
    doEdit: what => `Edits ${what || 'a file'}`, doRead: what => `Reads ${what || 'a file'}`,
    doRun: what => `Runs ${what || 'a command'}`, doSearch: what => `Searches ${what || 'the project'}`,
    didReport: 'Left its report', didStop: 'Stopped on request', didCut: 'Closed before it finished',
    task: 'Task', step: 'Current step', reason: 'What happened', nextStep: 'What you can do', agent: 'AI', started: 'Started', took: 'Took',
    files: 'Files', used: 'Used', tokens: c => `${c}k tokens`, continued: 'Continues from', reportsTo: 'Reports to', itsNotes: 'Its messages', feedback: 'Your verdict',
    accepted: 'Accepted', rejected: 'Rejected',
    readReport: 'Read report', stop: 'Stop', stopSure: 'Yes, stop it', stopAsk: 'Anything it has not saved is lost.', keep: 'Keep going', stopping: 'Stopping the agent.',
    writeTo: 'Write to it', stopElsewhere: 'Claude Code runs this agent. Stop it there.',

    causePermission: 'it lacked a permission', fixPermission: 'Check which command or file that CLI blocks, or ask for the task without that step.',
    causeSignIn: 'it needs you to sign in', fixSignIn: 'Open the CLI in a terminal, sign in and send the task again.',
    causeQuota: 'it ran out of quota', fixQuota: 'Switch to another account under Quota or send the task to another AI.',
    causeModel: 'the model is not available on this account', fixModel: 'Send the task again with another model.',
    causeTime: 'it passed the time limit', fixTime: 'Split the task into smaller parts.',
    causeReport: 'it ended without a report', fixReport: 'Check the files it touched and send the task again.',
    causeOther: 'it ended with an error', fixOther: 'Read the report and send the task again.',
    fixInterrupted: 'The program running it was closed. Send the task again.',

    quotaTitle: 'Quota', refresh: 'Refresh quota', refreshing: 'Measuring the quota of each AI. This can take half a minute.', refreshed: 'Quota refreshed.', measured: time => `Measured at ${time}`,
    left: pct => `${pct} left`, resetsIn: time => `resets in ${time}`, resetsOn: time => `resets ${time}`,
    winHours: '5 h', winWeek: 'Week', winMonth: 'Month', winDay: 'Day', winContext: 'Context',
    account: 'Account', defaultAccount: 'default', active: 'In use', use: 'Use this account', accountChanged: (who, name) => `${who} now uses the account ${name}.`,
    quotaUnknown: 'Quota left is unknown.', quotaUnknownHow: 'Press Refresh quota. Some AIs do not publish this.',
    quotaUnknownFor: names => `No quota reading: ${names}.`, premiumLeft: (left, all) => `${left} of ${all} premium requests left.`, premiumUsed: n => `${n} premium requests counted this month.`,
    signIn: 'Sign-in needed.', signInHow: 'Open this CLI in a terminal and sign in. Then press Refresh quota.',
    signInOther: 'Run this in a terminal, then press Refresh quota:',
    unavailable: 'Not responding.', unavailableHow: detail => `The CLI answered: ${detail}. Open it in a terminal to see the full message.`,
    refused: 'Not taking tasks now.', refusedUntil: time => `Try again after ${time}.`,
    blockedModels: c => `${c} ${n(c, 'model', 'models')} not available`, probe: 'Try again', probeOf: model => `Try ${model} again`,
    probing: model => `Trying ${model}.`, probeOk: model => `${model} works again.`, probeBad: (model, why) => `${model} still does not answer: ${why}`,
    noProviders: 'No terminal AI was found. Install one and sign in to see its quota here.',
    relay: (count, saved) => `Messages shortened: ${count}. Saved: ${saved} characters.`,
    addAccount: 'Add another account', addAccountHow: 'Run this in a terminal with the CLI and the name you want. It tells you how to sign in, and the account appears here.',

    filesTitle: 'Files in use', noFiles: 'No agent holds a file now.', holds: who => `Held by ${who}`,
    edits: who => `${who} edited it`, reads: who => `${who} read it`, audits: who => `${who} reviewed it`, touched: 'Seen recently',
    notesTitle: 'Messages', noNotes: 'No messages between agents yet.', toLabel: 'To', noteLabel: 'Message', sendNote: 'Send message', noteSent: who => `Message sent to ${who}.`,
    noteTo: (from, to) => `${from} to ${to}`, handedTo: (from, to) => `${from} handed its report to ${to}`,
    team: 'the whole team', orchestrator: 'the orchestrator', you: 'you', activity: 'Recent activity',
    evSpawn: (from, to) => `${from} started ${to}`, evDone: from => `${from} finished`,

    chatsTitle: 'Conversations', newChat: 'New', newChatTitle: 'New conversation', noChats: 'Your conversations will stay here.',
    chatEmpty: 'Write a task and choose who does it. It runs with the official CLI on your computer, with your sign-in and your permissions.',
    chatInput: 'What you need', chatKeys: 'Enter sends. Shift + Enter adds a line.', provider: 'AI', model: 'Model', effort: 'Effort', mode: 'Permission',
    auto: 'Automatic', modeRead: 'Read only', modeWrite: 'Edit files', chatFiles: 'Files it may edit, separated by commas',
    low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Very high', max: 'Maximum',
    sendTask: 'Send task', previewRoute: 'See who would do it', sendToSidecar: 'Send to the AGY chat', sentToSidecar: 'Sent to the AGY chat.',
    route: (who, effort, why) => `${who} would do it, with ${effort} effort. ${why}`, whyFree: 'It spends no quota.', whyPreferred: 'It is one of your preferred models.', whyQuota: left => `It has ${left}% of its quota left.`, modelNeedsAi: 'Choose the AI first', routeStay: 'It is small: better done where you already are.', routeNone: why => `No AI can do it now: ${why}`, effortDefault: 'normal',
    me: 'You', replying: 'Replying',

    reportsTitle: 'Reports', filter: 'Filter', noReports: 'When an agent finishes, its report stays here.', noMatch: query => `Nothing matches "${query}".`, countReports: (shown, all) => (shown === all ? `${all}` : `${shown} of ${all}`),
    groupsTitle: 'Goal of each group', noGroups: 'Say what each group solves. Its agents read it before they start.', groupName: 'Group', groupGoal: 'Goal', saveGoal: 'Save goal', goalSaved: name => `Goal of ${name} saved.`,
    boardTitle: 'Board', boardHint: 'The same text every agent reads before it starts.', boardEmpty: 'The board is empty.',
    loadingReport: 'Opening the report.', noReport: 'This agent left no report.', accept: 'Accept work', reject: 'Reject work', reviewWith: who => `Ask ${who} to review`, reviewAsked: who => `${who} will review it.`, verdictSaved: 'Verdict saved.',

    lean: 'Short answers', leanHint: 'Agents spend less quota', profile: 'How tasks are assigned', profileBalanced: 'Balanced', profilePersonal: 'With my preferred models',
    language: 'Language', theme: 'Theme', themeAuto: 'Same as system', themeLight: 'Light', themeDark: 'Dark',
    openedFrom: (folder, host) => `${folder}, opened from ${host}`,

    lost: time => `Not connected to Orchestra. This is the last it sent, at ${time}. It retries by itself. If it does not come back, run "orchestra ui" in the project folder.`,
    lostFirst: 'Could not connect to Orchestra. Run "orchestra ui" in the project folder and reload this page.',
    stateError: why => `Orchestra could not read the project: ${why}. It retries by itself.`,
    retry: 'Retry now', couldNot: why => `That did not work: ${why}`, offline: 'there is no connection to Orchestra',
  },
}

const saved = (key, fallback) => { try { return localStorage.getItem(key) ?? fallback } catch { return fallback } }
const keep = (key, value) => { try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value) } catch {} }

let lang = saved('orchestra-lang') === 'en' || (!saved('orchestra-lang') && !navigator.language?.startsWith('es')) ? 'en' : 'es'
const t = (key, ...args) => {
  const text = I18N[lang][key] ?? key
  return typeof text === 'function' ? text(...args) : text
}

// --- DOM: build the wanted nodes, then patch only what differs ---

const el = id => document.getElementById(id)
const SVG = 'http://www.w3.org/2000/svg'

const h = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue
    if (name === 'style') for (const [prop, v] of Object.entries(value)) node.style.setProperty(prop, v)
    else node.setAttribute(name, value === true ? '' : String(value))
  }
  node.append(...children.flat(Infinity).filter(child => child !== undefined && child !== null && child !== false && child !== ''))
  return node
}

const icon = name => {
  const svg = document.createElementNS(SVG, 'svg')
  const use = document.createElementNS(SVG, 'use')
  svg.setAttribute('class', 'icon')
  svg.setAttribute('aria-hidden', 'true')
  use.setAttribute('href', `#i-${name}`)
  svg.append(use)
  return svg
}

const keyOf = node => node.dataset?.key

function patchNode(old, next) {
  if (old.nodeType === Node.TEXT_NODE) {
    if (old.data !== next.data) old.data = next.data
    return
  }
  for (const { name } of [...old.attributes]) {
    // The person opens and closes a details; the stored style is synced below.
    if (!next.hasAttribute(name) && name !== 'style' && !(name === 'open' && old.localName === 'details')) old.removeAttribute(name)
  }
  for (const { name, value } of [...next.attributes]) {
    if (name !== 'style' && old.getAttribute(name) !== value) old.setAttribute(name, value)
  }
  if (old.style && old.style.cssText !== next.style.cssText) old.style.cssText = next.style.cssText
  patchChildren(old, [...next.childNodes])
}

function patchChildren(parent, wanted) {
  const keys = new Set(wanted.map(keyOf).filter(Boolean))
  const keyed = new Map()
  for (const child of [...parent.childNodes]) {
    const key = keyOf(child)
    if (key && !keys.has(key)) child.remove()
    else if (key) keyed.set(key, child)
  }
  let cursor = parent.firstChild
  for (const next of wanted) {
    const key = keyOf(next)
    const same = key ? keyed.get(key)
      : cursor && !keyOf(cursor) && cursor.nodeName === next.nodeName ? cursor : undefined
    if (!same || same.nodeName !== next.nodeName) {
      parent.insertBefore(next, cursor)
      continue
    }
    if (same === cursor) cursor = cursor.nextSibling
    else parent.insertBefore(same, cursor)
    patchNode(same, next)
  }
  while (cursor) {
    const rest = cursor.nextSibling
    cursor.remove()
    cursor = rest
  }
}

/** Patches a container and keeps the focus: on the same control, or near it when the control is gone. */
function show(container, ...children) {
  const focused = container.contains(document.activeElement) ? document.activeElement : undefined
  const trail = []
  for (let node = focused?.parentElement; node; node = node.parentElement) trail.push(node)
  patchChildren(container, [...h('div', {}, children).childNodes])
  if (!focused || document.activeElement === focused) return
  if (focused.isConnected) return focused.focus({ preventScroll: true })
  for (const node of trail) {
    const near = node.isConnected && node.querySelector('button, a[href], input, select, textarea, summary')
    if (near) return near.focus({ preventScroll: true })
  }
}

// --- Time and numbers ---

const clockFormat = {}
const clock = ms => {
  const isToday = new Date(ms).toDateString() === new Date().toDateString()
  const key = `${lang}${isToday}`
  clockFormat[key] ??= new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(isToday ? {} : { weekday: 'short', day: 'numeric', month: 'short' }) })
  return clockFormat[key].format(ms)
}
const percent = value => new Intl.NumberFormat(lang, { style: 'percent' }).format(value / 100)
const pad = value => String(value).padStart(2, '0')
const duration = ms => {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${pad(s % 60)}s`
  return `${Math.floor(s / 3600)}h ${pad(Math.floor(s / 60) % 60)}m`
}
const wait = ms => {
  const m = Math.max(1, Math.round(ms / 60_000))
  if (m < 60) return `${m} min`
  if (m >= 2880) return `${Math.round(m / 1440)} d`
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`
}

// --- State of the page ---

let state = null
let rawState = ''
let receivedAt = 0
let selectedId = null
let stopAskedId = null
let activeChatId = null
let shownChatId
let loadError = ''
let reportRun = null
const seen = new Map()
const liveText = new Map()
const dismissed = new Set(saved('orchestra-dismissed', '').split(',').filter(Boolean))

const api = (url, options = {}) => {
  if (window.sidecar?.fetch) return window.sidecar.fetch(url, options)
  return fetch(url, { ...options, headers: options.body ? { 'Content-Type': 'application/json' } : {} })
}

async function post(url, body) {
  let res
  try { res = await api(url, { method: 'POST', body: JSON.stringify(body) }) }
  catch { throw new Error(t('offline')) }
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

let noticeTimer
function notice(text, isError = false) {
  clearTimeout(noticeTimer)
  if (isError && el('report-dialog').open) return void (el('report-error').textContent = text)
  el('notice-ok').textContent = isError ? '' : text
  el('notice-error').textContent = isError ? text : ''
  el('notice').classList.toggle('on', Boolean(text))
  // An error stays until the person closes it.
  if (text && !isError) noticeTimer = setTimeout(notice, 6000, '')
}

// --- Words for what agents say in English ---

const shortPath = text => String(text ?? '').replaceAll(`${state?.cwd}/`, '').trim()
const providerName = id => state?.providers?.find(p => p.id === id)?.name ?? (id === 'claude' ? 'Claude' : id ?? '')
const accountName = name => (!name || name === 'default' ? t('defaultAccount') : name)
const agentProvider = agent => `${providerName(agent.provider)}${agent.account && agent.account !== 'default' ? ` (${agent.account})` : ''}`
/** A chat's agent is called "chat:title" on disk; its group already says Chat. */
const nameOf = agent => String(agent.label ?? agent.id).replace(/^chat:/, '')
const who = name => (['team', 'orchestrator', 'you'].includes(name) ? t(name) : name ?? t('team'))

const CAUSES = [
  ['Time', /time limit|timed out/i],
  ['SignIn', /not logged|log ?in required|sign.?in|unauthori[sz]ed|auth_error|\b401\b/i],
  ['Quota', /usage limit|rate.?limit|quota|credits|exhausted|too many requests|\b429\b|limit.*reset/i],
  ['Model', /model.*(unavailable|not available|not supported)|lite-only|unavailable/i],
  ['Permission', /permission|not allowed|denied|forbidden|\b403\b|last step: run_command/i],
  ['Report', /no final report|without a report|no response/i],
]
const causeOf = agent => CAUSES.find(([, pattern]) => pattern.test(agent.detail ?? ''))?.[0] ?? 'Other'

const STEPS = [
  ['doEdit', /^(?:editing|edit|multiedit|write|write_to_file|replace_file_content|apply_patch)\b[\s:]*(.*)/i],
  ['doRead', /^(?:reading|read|read_file|view|view_file|list_dir|ls)\b[\s:]*(.*)/i],
  ['doRun', /^(?:running|bash|run_command|shell|exec|command_execution)\b[\s:]*(.*)/i],
  ['doSearch', /^(?:searching|grep|grep_search|glob|search|find|web_search)\b[\s:]*(.*)/i],
]
function doing(agent) {
  if (agent.status === 'queued') return t('doWait')
  if (agent.status === 'done') return agent.report ? t('didReport') : t('done')
  if (agent.status === 'stopped') return t('didStop')
  if (agent.status === 'interrupted') return t('didCut')
  if (agent.status === 'failed') {
    const cause = t(`cause${causeOf(agent)}`)
    return cause[0].toUpperCase() + cause.slice(1)
  }
  const step = shortPath(agent.activity ?? agent.doing)
  if (!step) return t('doNothing')
  if (/^starting/i.test(step)) return t('doStart')
  if (/^(thinking|reasoning|working)/i.test(step)) return t('doThink')
  for (const [key, pattern] of STEPS) {
    const match = pattern.exec(step)
    if (match) return t(key, match[1])
  }
  return step
}

// --- Now ---

const stopControls = id => (stopAskedId === id
  ? [h('button', { type: 'button', class: 'btn danger', 'data-act': 'stop', 'data-id': id, 'data-key': 'stop-yes' }, t('stopSure')),
    h('button', { type: 'button', class: 'btn', 'data-act': 'keepGoing', 'data-key': 'stop-no' }, t('keep')),
    h('span', { class: 'quiet', role: 'status', 'data-key': 'stop-hint' }, t('stopAsk'))]
  : [h('button', { type: 'button', class: 'btn danger', 'data-act': 'askStop', 'data-id': id, 'data-key': 'stop' }, t('stop'))])

function agentDetail(agent) {
  const fact = (name, value, cls) => (value ? h('div', { 'data-key': name }, h('dt', {}, t(name)), h('dd', { class: cls }, value)) : null)
  const same = name => String(name ?? '').toLowerCase() === String(agent.label).toLowerCase()
  const notes = (state.notes ?? []).filter(note => same(note.from) || same(note.to)).slice(-4).reverse()
  const isBad = agent.status === 'failed' || agent.status === 'interrupted'
  const effort = agent.effort && agent.effort !== 'default' ? `, ${t('effort').toLowerCase()} ${(I18N[lang][agent.effort] ?? agent.effort).toLowerCase()}` : ''
  return [
    h('dl', { class: 'facts', 'data-key': 'facts' },
      isBad ? fact('reason', [agent.status === 'failed' ? doing(agent) : t('didCut'), agent.detail ? h('span', { class: 'raw' }, agent.detail) : null], 'wide') : null,
      isBad ? fact('nextStep', agent.status === 'failed' ? t(`fix${causeOf(agent)}`) : t('fixInterrupted'), 'wide') : null,
      fact('task', agent.task, 'wide'),
      isActive(agent) ? fact('step', doing(agent), 'wide') : null,
      fact('agent', `${agentProvider(agent)}, ${agent.model}${effort}`),
      fact('started', !agent.isStartUnknown && agent.startedAt ? clock(agent.startedAt) : ''),
      fact('took', !agent.isStartUnknown && agent.finishedAt && agent.startedAt ? duration(agent.finishedAt - agent.startedAt) : ''),
      fact('used', agent.tokens ? t('tokens', Math.round(agent.tokens / 1000)) : ''),
      fact('reportsTo', agent.reportTo ? who(agent.reportTo) : ''),
      fact('continued', agent.switchedFrom ?? agent.retriedFrom),
      fact('feedback', agent.feedback ? t(agent.feedback) : ''),
      fact('files', agent.files?.length ? h('ul', { class: 'plain mono' }, agent.files.map(file => h('li', {}, shortPath(file)))) : null, 'wide'),
      fact('itsNotes', notes.length ? h('ul', { class: 'plain' }, notes.map(note => h('li', {}, h('span', { class: 'quiet' }, `${t('noteTo', note.from, who(note.to))}, ${clock(note.at)}`), h('br'), note.text))) : null, 'wide'),
    ),
    h('div', { class: 'actions', 'data-key': 'actions' },
      agent.report || ['done', 'failed'].includes(agent.status) ? h('button', { type: 'button', class: 'btn', 'data-act': 'openReport', 'data-id': agent.id, 'data-key': 'report' }, t('readReport')) : null,
      isActive(agent) && !agent.isExternal ? stopControls(agent.id) : null,
      isActive(agent) ? h('button', { type: 'button', class: 'btn', 'data-act': 'writeTo', 'data-to': agent.label, 'data-key': 'write' }, t('writeTo')) : null,
      isActive(agent) && agent.isExternal ? h('span', { class: 'quiet', 'data-key': 'elsewhere' }, t('stopElsewhere')) : null,
    ),
  ]
}

const scoreRoot = el('score')
const score = createScore(scoreRoot, { h, icon, t, clock, duration, name: nameOf, doing, who, provider: agentProvider, detail: agentDetail })

/** One row per account with its windows, scarcest first. */
function quotaRows() {
  const now = Date.now()
  const claude = state.claude
  const list = [...(state.providers ?? [])]
  if (claude && !list.some(p => p.id === 'claude')) list.push({ id: 'claude', name: 'Claude', models: [], available: 1 })
  return list.map(p => {
    const isActiveAccount = p.isActive ?? true
    const isLive = p.id === 'claude' && !!claude && (p.account ?? 'default') === (claude.account ?? 'default')
    const reported = isLive && !p.quota?.windows?.length ? claude?.limits : undefined
    const windows = [
      ...(p.quota?.windows ?? reported ?? []),
      ...(p.quota?.groups ?? []).flatMap(group => group.windows.map(w => ({ ...w, models: group.name }))),
    ].map(w => {
      const isOver = w.resetsAt && Date.parse(w.resetsAt) <= now
      return { ...w, resetsAt: isOver ? undefined : w.resetsAt, left: isOver ? 100 : Math.max(0, Math.min(100, Math.round(100 - w.percentUsed))) }
    }).filter(w => Number.isFinite(w.left)).sort((a, b) => a.left - b.left)
    const blocked = (p.models ?? []).filter(m => m.blocked)
    const isRefused = p.status !== 'unavailable' && blocked.length > 0 && blocked.length === (p.models ?? []).length
    return {
      ...p, windows, blocked, isRefused, isLive, isActive: isActiveAccount,
      account: p.account ?? 'default', key: p.key ?? p.id,
      left: windows[0]?.left ?? (isRefused || p.status === 'unavailable' ? 101 : 102),
      isOut: windows.some(w => !w.models && w.left <= 0) || isRefused,
    }
  })
}

function attention(view, rows) {
  const recent = Date.now() - 6 * 3_600_000
  const failures = view.shown.filter(agent => ['failed', 'interrupted'].includes(agent.status) && !dismissed.has(agent.id) &&
    (agent.finishedAt ?? agent.startedAt ?? Infinity) > recent &&
    // A later run with the same name is the retry.
    !view.shown.some(other => other.label === agent.label && (other.startedAt ?? 0) > (agent.startedAt ?? 0)))
  const switches = rows.filter(row => row.isActive && row.isOut).map(row => ({
    row, other: rows.find(r => r.id === row.id && !r.isActive && !r.isOut && r.status !== 'unavailable'),
  })).filter(item => item.other)
  return { failures, switches }
}

function renderStatus(agents, view, rows) {
  const running = agents.filter(agent => agent.status === 'running').length
  const queued = agents.filter(agent => agent.status === 'queued').length
  const { failures, switches } = attention(view, rows)
  const active = [running ? t('working', running) : '', queued ? t('inQueue', queued) : ''].filter(Boolean).join(', ')
  const sentence = [
    !agents.length ? t('emptyTitle') : active ? `${active}.` : t('idle'),
    failures.length > 1 ? t('manyFailed', failures.length)
      : failures[0]?.status === 'failed' ? t('oneFailed', t(`cause${causeOf(failures[0])}`))
        : failures[0] ? t('oneInterrupted') : '',
    ...switches.map(({ row }) => t('outOfQuota', `${row.name} (${accountName(row.account)})`)),
  ].filter(Boolean).join(' ')
  if (el('status-line').textContent !== sentence) el('status-line').textContent = sentence

  const slots = state.concurrency
  const last = Math.max(0, ...agents.map(agent => agent.finishedAt ?? 0))
  el('status-more').textContent = !agents.length ? t('emptyText')
    : queued && slots ? t('slots', slots.activeTotal, slots.maxTotal)
      : !running && last ? t('lastEnded', wait(Date.now() - last)) : ''

  show(el('status-actions'),
    ...switches.map(({ other }) => h('button', { type: 'button', class: 'btn primary', 'data-act': 'useAccount', 'data-provider': other.id, 'data-name': other.account, 'data-key': `use-${other.key}` }, t('useAccount', accountName(other.account)))),
    failures.length ? h('button', { type: 'button', class: switches.length ? 'btn' : 'btn primary', 'data-act': 'showFailure', 'data-id': failures.at(-1).id, 'data-key': 'failure' }, t('seeFailure')) : null,
    failures.length ? h('button', { type: 'button', class: 'btn', 'data-act': 'dismiss', 'data-ids': failures.map(agent => agent.id).join(','), 'data-key': 'dismiss' }, t('dismiss')) : null,
    !agents.length ? h('button', { type: 'button', class: 'btn primary', 'data-act': 'newChat', 'data-key': 'first' }, t('firstTask')) : null,
  )
}

function renderScore(agents, view) {
  scoreRoot.classList.toggle('empty', !agents.length)
  if (!agents.length) {
    const ready = [...new Set((state.providers ?? []).filter(p => p.status !== 'unavailable').map(p => p.name))]
    show(scoreRoot, h('p', { class: 'empty-line', 'data-key': 'empty' }, h('span', {}, t('emptyLine'))),
      h('p', { class: 'quiet empty-text', 'data-key': 'ready' }, ready.length ? t('emptyReady', ready.join(', ')) : t('emptyNone')))
    show(el('score-more'))
    return
  }
  show(scoreRoot, score.render(state, view, selectedId))
  score.tick()
  score.layout()
  show(el('score-more'), view.hidden > 0 ? h('button', { type: 'button', class: 'btn link', 'data-act': 'openBoard' }, t('older', view.hidden)) : null)
}

const WINDOWS = { five_hour: 'winHours', seven_day: 'winWeek', month: 'winMonth', day: 'winDay' }

function windowLine(w) {
  const reset = w.resetsAt ? Date.parse(w.resetsAt) : NaN
  const ms = reset - Date.now()
  return h('div', { class: 'window', 'data-level': w.left <= 10 ? 'out' : w.left <= 25 ? 'low' : 'ok', 'data-key': `${w.models ?? ''}${w.kind}` },
    h('span', { class: 'window-name' }, WINDOWS[w.kind] ? t(WINDOWS[w.kind]) : w.kind, w.models ? h('span', { class: 'quiet' }, ` ${w.models}`) : null),
    h('span', { class: 'meter', 'aria-hidden': 'true' }, h('span', { style: { width: `${w.left}%` } })),
    h('span', { class: 'window-left' }, h('b', {}, t('left', percent(w.left))),
      Number.isFinite(ms) ? h('span', { class: 'quiet' }, ` ${ms < 86_400_000 ? t('resetsIn', wait(ms)) : t('resetsOn', clock(reset))}`) : null),
  )
}

const creditsText = text => {
  const left = /^(\d+)\/(\d+) premium requests left$/.exec(text)
  const used = /^(\d+) premium requests this month/.exec(text)
  return left ? t('premiumLeft', left[1], left[2]) : used ? t('premiumUsed', used[1]) : text
}

function accountBody(row) {
  const say = (title, how) => h('p', { class: 'say', 'data-key': 'say' }, h('b', {}, title), ' ', h('span', { class: 'quiet' }, how))
  if (row.status === 'unavailable') {
    return /sign.?in|log ?in/i.test(row.detail ?? '')
      ? row.login ? [say(t('signIn'), t('signInOther')), h('p', { class: 'mono', 'data-key': 'login' }, row.login)] : say(t('signIn'), t('signInHow'))
      : say(t('unavailable'), t('unavailableHow', row.detail ?? '?'))
  }
  const until = row.blocked[0]?.blockedUntil
  return [
    row.isRefused ? say(t('refused'), [row.blocked[0].blocked, until ? ` ${t('refusedUntil', clock(until))}` : '']) : null,
    ...row.windows.map(windowLine),
    !row.windows.length && !row.isRefused ? (row.quota?.credits || row.quota?.note ? null : say(t('quotaUnknown'), t('quotaUnknownHow'))) : null,
    row.quota?.credits || row.quota?.note ? h('p', { class: 'quiet', 'data-key': 'credits' }, creditsText(row.quota.credits || row.quota.note)) : null,
    row.isLive && state.claude.main?.window ? windowLine({ kind: 'context', models: t('winContext'), left: Math.max(0, Math.round(100 - state.claude.main.tokens / state.claude.main.window * 100)) }) : null,
    row.isLive && state.claude.relay?.isOn ? h('p', { class: 'quiet', 'data-key': 'relay' }, t('relay', state.claude.relay.count, state.claude.relay.saved)) : null,
    row.blocked.length ? h('details', { class: 'more', 'data-key': 'blocked' },
      h('summary', {}, t('blockedModels', row.blocked.length)),
      h('ul', { class: 'plain' }, row.blocked.map(m => h('li', { class: 'blocked', 'data-key': m.id },
        h('span', {}, h('span', { class: 'mono' }, m.id), h('span', { class: 'quiet' }, ` ${m.blocked}`)),
        h('button', { type: 'button', class: 'btn', 'data-act': 'probe', 'data-provider': row.id, 'data-account': row.account, 'data-model': m.id, 'aria-label': t('probeOf', m.id) }, t('probe')),
      )))) : null,
  ]
}

function renderQuota(rows) {
  const providers = new Map()
  for (const row of rows) providers.set(row.id, [...(providers.get(row.id) ?? []), row])
  // A provider is as scarce as the account it works with.
  const scarcity = list => (list.find(row => row.isActive) ?? list[0]).left
  const all = [...providers.values()].sort((a, b) => scarcity(a) - scarcity(b))
  // An AI that works but publishes nothing has nothing to show: all of them share one line.
  const isSilent = list => list.length === 1 && list[0].account === 'default' && list[0].status !== 'unavailable' &&
    !list[0].windows.length && !list[0].blocked.length && !list[0].quota?.credits && !list[0].quota?.note && !(list[0].isLive && state.claude.main?.window)
  const sorted = all.filter(list => !isSilent(list))
  const silent = all.filter(isSilent).map(list => list[0].name)
  show(el('quota'), sorted.length ? h('ul', { class: 'plain quota' }, sorted.map(list => h('li', { class: 'provider', 'data-key': list[0].id },
    h('h3', {}, list[0].name),
    list.length === 1 && list[0].plan ? h('p', { class: 'quiet', 'data-key': 'plan' }, list[0].plan) : null,
    h('div', { class: 'accounts' }, list.sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.left - b.left).map(row =>
      h('div', { class: 'account', 'data-key': row.key },
        list.length > 1 || row.account !== 'default' ? h('div', { class: 'account-head', 'data-key': 'head' },
          h('h4', {}, `${t('account')} ${accountName(row.account)}`, row.plan ? h('span', { class: 'quiet' }, ` ${row.plan}`) : null),
          row.isActive ? h('span', { class: 'in-use', 'data-key': 'in-use' }, icon('done'), t('active'))
            : h('button', { type: 'button', class: 'btn', 'data-key': 'use', 'data-act': 'useAccount', 'data-provider': row.id, 'data-name': row.account, 'aria-label': `${t('use')}: ${row.name}, ${accountName(row.account)}` }, t('use')),
        ) : null,
        accountBody(row),
      ))),
  ))) : silent.length ? null : h('p', { class: 'quiet' }, t('noProviders')),
  silent.length ? h('p', { class: 'quiet', 'data-key': 'silent' }, `${t('quotaUnknownFor', silent.join(', '))} ${t('quotaUnknownHow')}`) : null)
  const at = Math.max(0, ...rows.map(row => row.quota?.at ?? 0))
  el('quota-at').textContent = at ? t('measured', clock(at)) : ''
}

function renderFiles() {
  const row = (path, who) => h('li', { 'data-key': path }, h('span', { class: 'mono path' }, shortPath(path)), h('span', { class: 'quiet' }, who))
  const claims = (state.claims ?? []).filter(claim => claim.file)
  const touches = Object.entries(state.touches ?? {}).slice(-15).reverse()
  show(el('files'),
    claims.length ? h('ul', { class: 'plain lines', 'data-key': 'claims' }, claims.map(claim => row(claim.file, t('holds', claim.label ?? claim.id)))) : h('p', { class: 'quiet', 'data-key': 'none' }, t('noFiles')),
    touches.length ? h('details', { class: 'more', 'data-key': 'touched' }, h('summary', {}, t('touched')),
      h('ul', { class: 'plain lines' }, touches.map(([path, agents]) => row(path, Object.entries(agents).map(([id, info]) =>
        `${t(['edits', 'audits'].includes(info.role) ? info.role : 'reads', info.label ?? id)}${info.symbols?.length ? `: ${info.symbols.join(', ')}` : ''}`).join('. '))))) : null,
  )
}

function eventText(event) {
  if (event.kind === 'spawn') return t('evSpawn', who(event.from), event.to)
  if (event.kind === 'done') return t('evDone', event.from)
  return event.from ? t('noteTo', event.from, who(event.to)) : ''
}

function renderNotes() {
  const item = (title, at, text, key) => h('li', { 'data-key': key }, h('p', { class: 'note-meta' }, h('b', {}, title), at ? h('time', { class: 'quiet' }, clock(at)) : null), text ? h('p', {}, text) : null)
  const notes = [...(state.notes ?? [])].sort((a, b) => b.at - a.at).slice(0, 12)
  const events = (state.events ?? []).filter(event => event.kind !== 'note').slice(-12).reverse()
  show(el('notes'),
    notes.length ? h('ul', { class: 'plain lines', 'data-key': 'notes' }, notes.map(note => item(t('noteTo', note.from, who(note.to)), note.at, note.text, `${note.at}${note.from}${note.to}`)))
      : h('p', { class: 'quiet', 'data-key': 'none' }, t('noNotes')),
    events.length ? h('details', { class: 'more', 'data-key': 'events' }, h('summary', {}, t('activity')),
      h('ul', { class: 'plain lines' }, events.map(event => item(eventText(event), event.at, event.text?.replaceAll(' · ', ', '), `${event.at}${event.kind}${event.from}`)))) : null,
  )
}

const options = rows => rows.map(([value, label, isDisabled]) => h('option', { value, 'data-key': value || 'none', disabled: isDisabled }, label))
/** Fills a select and keeps what the person chose. */
function fill(select, rows) {
  const chosen = select.value
  show(select, options(rows))
  if (rows.some(([value]) => value === chosen)) select.value = chosen
  else select.selectedIndex = 0
}

function renderRecipients(agents) {
  const names = [...new Set(['team', 'orchestrator', ...agents.filter(isActive).map(a => a.label), ...Object.keys(state.groups ?? {}), ...agents.map(a => a.label)].filter(Boolean))]
  fill(el('board-to'), names.slice(0, 60).map(name => [name, who(name)]))
}

// --- Chat ---

const usable = () => {
  const rows = (state.providers ?? []).filter(p => p.status !== 'unavailable').sort((a, b) => Number(b.isActive ?? true) - Number(a.isActive ?? true))
  return rows.filter((p, index) => rows.findIndex(other => other.id === p.id) === index)
}

function renderChatOptions() {
  const providers = usable()
  fill(el('chat-provider'), [['auto', t('auto')], ...providers.map(p => [p.id, p.name])])
  const chosen = el('chat-provider').value
  // Several AIs offer a model with the same id, and all of them together are over 80: the AI comes first.
  const models = providers.filter(p => p.id === chosen).flatMap(p => (p.models ?? []).map(m => {
    // Codex publishes a description where the others publish a name.
    const label = p.id === 'codex' ? m.id : m.name ?? m.id
    return [m.id, m.blocked ? `${label} (${m.blocked})` : label, Boolean(m.blocked)]
  }))
  fill(el('chat-model'), [['', t(chosen === 'auto' ? 'modelNeedsAi' : 'auto')], ...models])
  el('chat-model').disabled = chosen === 'auto'
  fill(el('chat-effort'), [['', t('auto')], ...['low', 'medium', 'high', 'xhigh', 'max'].map(level => [level, t(level)])])
  fill(el('chat-mode'), [['read', t('modeRead')], ['write', t('modeWrite')]])
}

function renderChat() {
  const chats = [...(state.chats ?? [])].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const runOf = chat => (state.runs ?? []).find(run => run.id === chat?.activeRunId && isActive(run))
  show(el('chat-threads'), chats.length ? chats.map(chat => h('li', { 'data-key': chat.id },
    h('button', { type: 'button', class: 'thread', 'data-act': 'openChat', 'data-id': chat.id, 'aria-current': chat.id === activeChatId ? 'true' : undefined },
      h('b', {}, chat.title || chat.id),
      h('span', { class: 'quiet' }, [providerName(chat.provider) || t('auto'), runOf(chat) ? t(runOf(chat).status) : clock(chat.updatedAt ?? chat.createdAt)].join(', ')))))
    : h('li', { class: 'quiet' }, t('noChats')))

  const chat = chats.find(item => item.id === activeChatId)
  const run = runOf(chat)
  el('chat-title').textContent = chat?.title ?? t('newChatTitle')
  const box = el('chat-messages')
  const isAtEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 48 || shownChatId !== activeChatId
  shownChatId = activeChatId
  const message = (key, role, title, text, reportId) => h('article', { class: `message ${role}`, 'data-key': key },
    h('p', { class: 'note-meta' }, h('b', {}, title),
      reportId ? h('button', { type: 'button', class: 'btn link', 'data-act': 'openReport', 'data-id': reportId }, t('readReport')) : null),
    h('p', { class: 'message-text' }, role !== 'user' && text === 'stopped' ? t('stopped') : text))
  show(box,
    !chat ? h('p', { class: 'quiet', 'data-key': 'empty' }, t('chatEmpty')) : null,
    (chat?.messages ?? []).map((m, index) => message(m.id ?? String(index), m.role, m.role === 'user' ? t('me') : `${providerName(m.provider)} ${m.model ?? ''}`.trim() || t('failed'), m.text,
      m.report?.split('/').pop().replace(/\.md$/, ''))),
    run ? message('live', 'assistant', `${providerName(run.provider)} ${run.model}`, liveText.get(run.id) || (run.status === 'queued' ? t('doWait') : doing(run))) : null)
  if (isAtEnd) box.scrollTop = box.scrollHeight
  show(el('chat-stop'), run ? stopControls(run.id) : null)
}

// --- Board and reports ---

function renderBoard(agents) {
  const query = el('reports-filter').value.trim()
  const all = agents.filter(agent => !isActive(agent)).sort((a, b) => (b.finishedAt ?? b.startedAt ?? 0) - (a.finishedAt ?? a.startedAt ?? 0))
  const found = all.filter(agent => [agent.label, agentProvider(agent), agent.provider, agent.model, agent.status, t(agent.status), agent.group, agent.task, agent.detail]
    .join(' ').toLowerCase().includes(query.toLowerCase()))
  el('reports-count').textContent = all.length ? t('countReports', found.length, all.length) : ''
  show(el('reports'), found.length ? h('ul', { class: 'plain lines' }, found.map(agent => h('li', { class: 'report', 'data-key': agent.id, 'data-status': agent.status },
    h('span', { class: 'report-state' }, icon(agent.status), t(agent.status)),
    h('span', { class: 'report-who' }, h('b', {}, nameOf(agent)), ' ', h('span', { class: 'quiet' }, `${agentProvider(agent)}, ${agent.model}`), h('br'),
      h('span', { class: 'quiet' }, agent.feedback ? `${t(agent.feedback)}. ` : '', agent.task || doing(agent), agent.finishedAt ? `, ${clock(agent.finishedAt)}` : '')),
    h('button', { type: 'button', class: 'btn', 'data-act': 'openReport', 'data-id': agent.id, 'aria-label': `${t('readReport')}: ${nameOf(agent)}` }, t('readReport')),
  ))) : h('p', { class: 'quiet' }, all.length ? t('noMatch', query) : t('noReports')))

  const groups = Object.entries(state.groups ?? {})
  show(el('groups'), groups.length ? h('ul', { class: 'plain lines' }, groups.map(([name, goal]) => h('li', { 'data-key': name }, h('b', {}, name), h('p', {}, goal)))) : h('p', { class: 'quiet' }, t('noGroups')))
  show(el('group-names'), [...new Set([...groups.map(([name]) => name), ...agents.map(agent => agent.group)].filter(Boolean))].map(name => h('option', { value: name, 'data-key': name })))
  const board = state.board || t('boardEmpty')
  if (el('board-md').textContent !== board) el('board-md').textContent = board
}

async function openReport(id) {
  reportRun = collectAgents(state, seen).find(agent => agent.id === id) ?? { id, label: t('reportsTitle') }
  el('report-title').textContent = reportRun.provider ? `${nameOf(reportRun)}, ${agentProvider(reportRun)}` : reportRun.label
  el('report-body').textContent = t('loadingReport')
  el('report-error').textContent = ''
  const other = usable().find(p => p.id !== reportRun.provider)
  show(el('report-actions'), reportRun.status === 'done' && !reportRun.isExternal ? [
    h('button', { type: 'button', class: 'btn primary', 'data-act': 'verdict', 'data-verdict': 'accepted' }, t('accept')),
    h('button', { type: 'button', class: 'btn', 'data-act': 'verdict', 'data-verdict': 'rejected' }, t('reject')),
    other ? h('button', { type: 'button', class: 'btn', 'data-act': 'review', 'data-provider': other.id, 'data-who': other.name }, t('reviewWith', other.name)) : null,
  ] : null)
  el('report-dialog').showModal()
  const wanted = reportRun
  const res = await api(`/api/reports/${encodeURIComponent(id)}`).catch(() => undefined)
  const data = res?.ok ? await res.json() : undefined
  if (reportRun !== wanted) return
  el('report-body').textContent = data?.content ?? ([wanted.detail, t('noReport')].filter(Boolean).join('\n\n'))
}

// --- Page ---

function translatePage() {
  document.documentElement.lang = lang
  for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n)
  for (const node of document.querySelectorAll('[data-i18n-label]')) node.setAttribute('aria-label', t(node.dataset.i18nLabel))
}

function renderConnection() {
  const text = !loadError ? '' : loadError !== 'lost' ? t('stateError', loadError) : state ? t('lost', clock(receivedAt)) : t('lostFirst')
  document.body.classList.toggle('is-lost', Boolean(text))
  show(el('connection'), text ? [h('p', {}, text), h('button', { type: 'button', class: 'btn', 'data-act': 'retry' }, t('retry'))] : null)
}

function render() {
  renderConnection()
  const theme = saved('orchestra-theme', 'auto')
  for (const [name, value] of [['lang', lang], ['theme', theme], ['profile', state?.profile]]) {
    for (const input of document.getElementsByName(name)) input.checked = input.value === value
  }
  if (!state) {
    if (loadError) el('status-line').textContent = t('lostFirst')
    return
  }
  const folder = state.cwd?.split('/').filter(Boolean).pop() ?? ''
  el('folder').textContent = folder
  document.title = `${folder} – Orchestra`
  el('settings-folder').textContent = t('openedFrom', state.cwd, state.host)
  el('lean').checked = Boolean(state.lean)
  const agents = collectAgents(state, seen)
  const view = scoreView(agents)
  const rows = quotaRows()
  renderStatus(agents, view, rows)
  renderScore(agents, view)
  renderQuota(rows)
  renderFiles()
  renderNotes()
  renderRecipients(agents)
  renderChatOptions()
  renderChat()
  renderBoard(agents)
}

let loading
let isStale = false
/** Reads the state once at a time; a change that arrives meanwhile asks for one more read. */
function load() {
  isStale = Boolean(loading)
  loading ??= (async () => {
    try {
      const res = await api('/api/state')
      const text = await res.text()
      if (!res.ok) throw Object.assign(new Error(), { reason: (() => { try { return JSON.parse(text).error } catch { return `HTTP ${res.status}` } })() })
      const wasLost = loadError
      loadError = ''
      receivedAt = Date.now()
      if (text !== rawState || wasLost) {
        rawState = text
        state = JSON.parse(text)
        render()
      }
    } catch (error) {
      loadError = error.reason ?? 'lost'
      if (error instanceof SyntaxError || error instanceof TypeError && rawState) console.error(error)
      render()
    } finally {
      loading = undefined
      if (isStale) void load()
    }
  })()
  return loading
}

let pollTimer
/** Agents started by other programs do not send events here, so the page also asks now and then while it is visible. */
async function poll() {
  clearTimeout(pollTimer)
  if (document.hidden) return
  await load()
  clearTimeout(pollTimer)
  const isBusy = state && collectAgents(state, seen).some(isActive)
  pollTimer = setTimeout(poll, loadError || isBusy ? 4000 : 15_000)
}

let events
function listen() {
  if (window.sidecar?.fetch) return
  events?.close()
  events = new EventSource('/api/events')
  let reload
  const soon = () => { clearTimeout(reload); reload = setTimeout(load, 150) }
  for (const name of ['run', 'chat', 'note', 'board', 'quota', 'settings', 'event']) events.addEventListener(name, soon)
  let isPainting = false
  events.addEventListener('stream', event => {
    const data = JSON.parse(event.data)
    if (data.text) liveText.set(data.runId, (liveText.get(data.runId) ?? '') + data.text)
    const run = state?.runs?.find(item => item.id === data.runId)
    if (run && data.doing) run.activity = data.doing
    if (isPainting || !run) return
    isPainting = true
    requestAnimationFrame(() => { isPainting = false; renderChat() })
  })
  events.onerror = () => {
    soon()
    if (events.readyState === EventSource.CLOSED) setTimeout(listen, 5000)
  }
}

let clockTimer
function tick() {
  const now = Date.now()
  for (const node of document.querySelectorAll('[data-since]')) node.textContent = duration(now - node.dataset.since)
  if (state && score.tick(now)) render()
}
function followVisibility() {
  clearInterval(clockTimer)
  if (document.hidden) return clearTimeout(pollTimer)
  clockTimer = setInterval(tick, 1000)
  void poll()
}

const tabs = [...document.querySelectorAll('[role="tab"]')]
function openTab(name, hasFocus = false) {
  const tab = el(`tab-${name}`)
  if (!tab) return
  for (const other of tabs) {
    const isOn = other === tab
    other.setAttribute('aria-selected', String(isOn))
    other.tabIndex = isOn ? 0 : -1
    el(other.getAttribute('aria-controls')).hidden = !isOn
  }
  history.replaceState(null, '', `#${name}`)
  if (hasFocus) tab.focus()
}

function applyTheme(theme) {
  const root = document.documentElement
  root.classList.add('is-switching')
  document.querySelector('meta[name="color-scheme"]').content = theme === 'auto' ? 'light dark' : theme
  root.dataset.theme = theme
  void root.offsetWidth
  requestAnimationFrame(() => root.classList.remove('is-switching'))
}

function focusAgent(id) {
  selectedId = id
  render()
  const row = document.querySelector(`.agent-row[data-id="${CSS.escape(id)}"]`)
  row?.scrollIntoView({ block: 'center' })
  row?.focus({ preventScroll: true })
}

const actions = {
  toggleAgent: ({ id }) => {
    selectedId = selectedId === id ? null : id
    stopAskedId = null
    render()
  },
  showFailure: ({ id }) => focusAgent(id),
  dismiss: ({ ids }) => {
    for (const id of ids.split(',')) dismissed.add(id)
    keep('orchestra-dismissed', [...dismissed].slice(-100).join(','))
    render()
  },
  askStop: ({ id }) => {
    stopAskedId = id
    render()
    document.querySelector(`[data-act="stop"][data-id="${CSS.escape(id)}"]`)?.focus()
  },
  keepGoing: () => { stopAskedId = null; render() },
  stop: async ({ id }) => {
    stopAskedId = null
    await post('/api/stop', { id })
    notice(t('stopping'))
    await load()
    render()
  },
  writeTo: ({ to }) => {
    el('board-to').value = to
    el('board-text').focus()
  },
  useAccount: async ({ provider, name }) => {
    await post('/api/settings', { account: { provider, name } })
    notice(t('accountChanged', providerName(provider), accountName(name)))
    await load()
  },
  probe: async ({ provider, account, model }) => {
    notice(t('probing', model))
    const result = await post('/api/probe', { provider, model, ...(account === 'default' ? {} : { account }) })
    if (result.ok) notice(t('probeOk', model))
    else notice(t('probeBad', model, result.detail ?? ''), true)
    await load()
  },
  refresh: async () => {
    notice(t('refreshing'))
    await post('/api/refresh', {})
    await load()
    notice(t('refreshed'))
  },
  retry: async () => { await load(); if (!loadError) listen() },
  openReport: ({ id }) => openReport(id),
  closeReport: () => el('report-dialog').close(),
  verdict: async ({ verdict }) => {
    await post('/api/feedback', { id: reportRun.id, verdict })
    el('report-dialog').close()
    notice(t('verdictSaved'))
    await load()
  },
  review: async ({ provider, who: name }) => {
    const run = reportRun
    await post('/api/delegate', {
      provider, write: false, tier: 'medium', kind: 'review', label: `review-${run.label}`,
      task: `Review ${run.report} from "${run.label}" (${run.provider}:${run.model}). Check accuracy, code/domain quality, and tests.`,
    })
    el('report-dialog').close()
    notice(t('reviewAsked', name))
    await load()
  },
  openBoard: () => openTab('board', true),
  newChat: () => {
    activeChatId = null
    openTab('chat')
    renderChat()
    el('chat-input').focus()
  },
  openChat: ({ id }) => { activeChatId = id; stopAskedId = null; renderChat() },
  previewRoute: async () => {
    const result = await post('/api/route', { ...chatRequest(), tier: 'medium', kind: 'research' })
    const pick = result.selected
    el('route-hint').textContent = pick
      ? t('route', `${providerName(pick.model.provider)} (${pick.model.id})`, pick.effort ? (I18N[lang][pick.effort] ?? pick.effort).toLowerCase() : t('effortDefault'), [
        pick.billing === 'free' ? t('whyFree') : '', /profile preference/.test(pick.reason) ? t('whyPreferred') : '',
        Number.isFinite(pick.quotaUsed) ? t('whyQuota', Math.round(100 - pick.quotaUsed)) : ''].filter(Boolean).join(' '))
      : result.action === 'stay' ? t('routeStay') : t('routeNone', (result.excluded ?? []).slice(0, 3).join('; '))
  },
  sendSidecar: async () => {
    const message = el('chat-input').value.trim()
    if (!message) return el('chat-input').focus()
    await window.sidecar.agent.sendMessage(message)
    el('chat-input').value = ''
    notice(t('sentToSidecar'))
  },
  closeNotice: () => notice(''),
}

function chatRequest() {
  const [provider, model, effort] = ['chat-provider', 'chat-model', 'chat-effort'].map(id => el(id).value)
  return { ...(provider !== 'auto' ? { provider } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), write: el('chat-mode').value === 'write' }
}

const busy = new WeakSet()
/** Runs one action per control at a time and says what went wrong. */
async function run(control, action) {
  if (busy.has(control)) return
  busy.add(control)
  control.setAttribute('aria-busy', 'true')
  try { await action() }
  catch (error) { notice(t('couldNot', error.message), true) }
  finally {
    busy.delete(control)
    control.removeAttribute('aria-busy')
  }
}

const onSubmit = (id, action) => el(id).addEventListener('submit', event => {
  event.preventDefault()
  void run(event.currentTarget, action)
})

document.addEventListener('click', event => {
  const control = event.target.closest?.('[data-act]')
  if (control) void run(control, async () => actions[control.dataset.act](control.dataset))
})

document.querySelector('[role="tablist"]').addEventListener('keydown', event => {
  const index = tabs.indexOf(event.target)
  const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key]
  if (next === undefined) return
  event.preventDefault()
  openTab(tabs.at(next % tabs.length).id.slice(4), true)
})
for (const tab of tabs) tab.addEventListener('click', () => openTab(tab.id.slice(4)))

el('settings').addEventListener('beforetoggle', () => {
  el('settings').style.setProperty('--top', `${el('settings-btn').getBoundingClientRect().bottom + 8}px`)
})
el('settings').addEventListener('change', event => {
  const { name, value, checked, id } = event.target
  if (name === 'lang') {
    lang = value
    keep('orchestra-lang', lang)
    translatePage()
    render()
  } else if (name === 'theme') {
    keep('orchestra-theme', value === 'auto' ? null : value)
    applyTheme(value)
  } else void run(event.target, async () => {
    try { await post('/api/settings', id === 'lean' ? { lean: checked } : { profile: value }) }
    finally { await load(); render() }
  })
})

onSubmit('board-form', async () => {
  const text = el('board-text').value.trim()
  if (!text) return
  const to = el('board-to').value
  await post('/api/board', { action: 'post', to, text })
  el('board-text').value = ''
  notice(t('noteSent', who(to)))
  await load()
})
onSubmit('group-form', async () => {
  const group = el('group-name').value.trim()
  await post('/api/board', { action: 'group', group, text: el('group-goal').value.trim() })
  el('group-form').reset()
  notice(t('goalSaved', group))
  await load()
})
onSubmit('chat-form', async () => {
  const message = el('chat-input').value.trim()
  if (!message) return
  const request = chatRequest()
  const files = request.write ? el('chat-files').value.split(',').map(file => file.trim()).filter(Boolean) : []
  const { chat } = await post('/api/chat', { ...(activeChatId ? { chatId: activeChatId } : {}), message, ...request, files })
  activeChatId = chat.id
  el('chat-input').value = ''
  el('route-hint').textContent = ''
  await load()
  renderChat()
})
el('chat-input').addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  el('chat-form').requestSubmit()
})
el('chat-provider').addEventListener('change', renderChatOptions)
el('chat-mode').addEventListener('change', () => {
  const canWrite = el('chat-mode').value === 'write'
  el('chat-files-wrap').hidden = !canWrite
  el('chat-files').required = canWrite
})
el('reports-filter').addEventListener('input', () => state && renderBoard(collectAgents(state, seen)))
el('report-dialog').addEventListener('close', () => { reportRun = null })

addEventListener('storage', event => { if (event.key === 'orchestra-theme') { applyTheme(event.newValue ?? 'auto'); render() } })
addEventListener('hashchange', () => openTab(location.hash.slice(1)))
document.addEventListener('visibilitychange', followVisibility)
new ResizeObserver(() => score.layout()).observe(scoreRoot)

applyTheme(saved('orchestra-theme', 'auto'))
translatePage()
openTab(['now', 'chat', 'board'].find(name => name === location.hash.slice(1)) ?? 'now')
el('send-sidecar-btn').hidden = !window.sidecar?.agent
listen()
followVisibility()
