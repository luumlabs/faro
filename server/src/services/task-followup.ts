import { say } from '../i18n/index.ts'
import { id, sha256, UserError } from '../util.ts'
import type { App } from '../app.ts'
import type { Db } from '../db.ts'
import { safeTopicText, topicWords } from '../memory/branch-evidence.ts'
import { clipTitle, correctedTopic } from '../memory/branch-router.ts'
import { normalize } from '../memory/memory.ts'

export interface TaskReference { id: string; title: string; conversationId: string }

// A topic mentioned in a new request is not an instruction to alter a previous task.
const adjustment = /^(?:(?:por favor|please) )?(?:(?:anade|agrega|incluye|cambia|corrige|quita|sustituye|reemplaza|ajusta|actualiza|add|include|change|correct|remove|replace|update)\b|(?:para|sobre|respecto a|en|for|regarding|in) (?:la tarea|el encargo|the task|the assignment)\b)/
const authorization = /\b(?:aprueb\w*|aprob\w*|autor[izs]\w*|autoriz\w*|confirm\w*|permit\w*|permiso|approve\w*|allow\w*|consent\w*|adelante|hazlo|dale|ejecuta\w*|envia\w*|publica\w*|transfer\w*|firma\w*|submit\w*|proceed|send|publish|execute|verification|verificacion|codigo|code|clave|password|contrasena|token|paga\w*|pag[ou]|compr[ae]\w*|pay(?:ment)?|purchase|buy|bank|banco|tarjeta|card)\b/

interface ChoiceOption { id: string; title: string; createdAt: string; nextRunAt: string | null }
interface Candidate extends TaskReference, ChoiceOption { allowed: number; sameScope: number; originTainted: number }
interface StoredChoice { origin_id: string | null; origin_tainted: number; text_digest: string; offered_ids: string; created_at: string }
type Adjustment = { task: TaskReference; inferredFrom?: { id: string; tainted: number } } | { choice: { requestId: string; options: ChoiceOption[] } }
const choiceLifetime = 86_400_000
const maximumOptions = 8
export function unavailableTaskChoice(): never { throw new UserError(say('basics.taskChoiceUnavailable'), 409) }

/** Drop expired routing details. A late retry keeps only the same opaque tombstone used for an erased send. */
export function pruneTaskChoices(db: Db, now = Date.now()) {
  const cutoff = new Date(now - choiceLifetime).toISOString()
  db.tx(() => {
    db.run(`INSERT OR IGNORE INTO task_assignment_receipts(agent_id,key_digest)
      SELECT agent_id,request_digest FROM task_followup_choices WHERE created_at<?`, cutoff)
    db.run('DELETE FROM task_followup_choices WHERE created_at<?', cutoff)
  })
}

export function storedTaskChoice(app: App, agentId: string, requestId: string): StoredChoice | undefined {
  return requestId ? app.db.get<StoredChoice>('SELECT origin_id,origin_tainted,text_digest,offered_ids,created_at FROM task_followup_choices WHERE agent_id=? AND request_digest=?',
    agentId, sha256(requestId)) : undefined
}

// These amendments name only a format. A qualifier introducing a new subject (e.g. “a table for my
// budget”), a second operation, or an external action needs the ordinary conversation's context.
const presentationChange = /^(?:(?:por favor|please) )?(?:(?:(?:tambien )?(?:anade|agrega|incluye|incorpora)(?: tambien)? (?:un |una |el |la )?(?:tabla(?: comparativa)?|resumen(?: ejecutivo)?|grafico|lista de fuentes|lista de referencias|conclusion|cronograma)(?: tambien)?)|(?:(?:also )?(?:add|include)(?: also)? (?:a |an |the )?(?:table|comparison table|summary|executive summary|chart|source list|list of sources|references|conclusion|timeline)(?: too| as well)?))$/
// A correction may refer back to the selected job without repeating its entire title.
const reformulation = /^(?:(?:no|sorry|perdon) )?(?:me (?:refiero|referia) a(?:l| la| los| las)?|quise decir|queria decir|o sea|osea|en concreto|para aclarar|lo que (?:quise|queria) decir|i (?:mean|meant)|what i meant|to clarify|more specifically|specifically|(?:el|la) (?:de|del)|the one (?:about|for))\b/
const recentAssignmentMs = 10 * 60_000

/** The accepted instruction in its task room is the durable anchor. A newer visible conversation turn
 * ends this run of assignments, even when another device wrote it. A finished sibling is ambiguous. */
function recentAssignments(app: App, agentId: string, origin: string, includeEarlierChoices = false): Set<string> {
  const cutoff = new Date(Date.now() - recentAssignmentMs).toISOString()
  const rows = app.db.all<{ id: string; live: number; source: string }>(`
    SELECT t.id, (t.enabled=1 AND t.assignment_state='pending') AS live, m.source
    FROM conversations room JOIN messages m ON m.conversation_id=room.id
    LEFT JOIN tasks t ON t.conversation_id=room.id AND t.id=COALESCE(json_extract(m.meta,'$.taskAssignment'),json_extract(m.meta,'$.taskFollowup'))
    WHERE room.agent_id=? AND room.kind='task' AND m.role='user' AND m.hidden=0 AND m.created_at>=?
      AND m.source IN ('task-assignment','task-followup') AND (
        json_extract(m.meta,'$.taskTrunkOrigin')=? OR
        (m.source='task-assignment' AND json_type(m.meta,'$.taskTrunkOrigin') IS NULL AND t.origin_conversation_id=?)
      )
      AND (t.id IS NULL OR t.assignment_state IS NOT NULL)
      AND NOT EXISTS (
        SELECT 1 FROM messages newer JOIN conversations c ON c.id=newer.conversation_id
        LEFT JOIN branch_meta b ON b.conversation_id=c.id
        WHERE newer.seq>m.seq AND c.agent_id=room.agent_id AND c.kind='chat' AND c.incognito=0
          AND COALESCE(b.status,'active')!='archived' AND newer.hidden=0 AND newer.role IN ('user','assistant')
      )
    ORDER BY m.seq DESC`, agentId, cutoff, origin, origin)
  const anchors = new Set<string>()
  for (const row of rows) {
    if (!row.live) return new Set()
    anchors.add(row.id)
    // An accepted correction picked its own task. Earlier siblings were alternatives to that decision.
    if (row.source === 'task-followup' && !includeEarlierChoices) break
  }
  return anchors
}

function candidatesForAdjustment(app: App, agentId: string, source: string, text: string, implicit: boolean, pending?: StoredChoice, includeEarlierChoices = false): Candidate[] | undefined {
  if (text.length > 900) return []
  const words = normalize(text)
  if ((!implicit && !adjustment.test(words)) || authorization.test(words) || !safeTopicText(text)) return []
  if (/\b(?:tema nuevo|otra cosa|nuevo encargo|otra tarea|new topic|new task|separate task)\b/.test(words) || app.branchRouter.hasPendingInteraction(source)) return []
  const ids = [...new Set(text.match(/\btsk_[a-z0-9]+\b/gi) ?? [])]
  if (ids.length > 1) return []
  const anchors = implicit
    ? (pending ? new Set<string>(JSON.parse(pending.offered_ids)) : recentAssignments(app, agentId, source, includeEarlierChoices))
    : undefined
  if (anchors && !anchors.size) return []
  const q = new Set(topicWords(positiveReference(words)))
  const statement = app.db.raw.prepare(`
    SELECT t.id, t.title, c.id AS conversationId, t.created_at AS createdAt, t.next_run_at AS nextRunAt,
      origin.tainted AS originTainted, (origin.bank=0 AND c.bank=0 AND t.bank=0 AND c.incognito=0 AND t.incognito=0 AND origin.tainted<=c.tainted) AS allowed,
      (origin.tainted=c.tainted AND c.tainted=t.tainted) AS sameScope FROM tasks t JOIN conversations c ON c.id = t.conversation_id
    JOIN conversations origin ON origin.id=? AND origin.agent_id=t.agent_id AND origin.kind='chat' AND origin.incognito=0
    WHERE t.agent_id = ? AND c.agent_id = t.agent_id AND c.kind = 'task'
      AND t.enabled = 1 AND t.own = 0 AND t.mandate IS NULL
      AND t.created_by IN ('user','agent') AND t.origin_conversation_id IS NOT NULL
      AND (? IS NULL OR t.id = ?)`)
  const matches: Candidate[] = []
  for (const row of statement.iterate(source, agentId, ids[0] ?? null, ids[0] ?? null)) {
    const t = row as unknown as Candidate
    if (anchors && !anchors.has(t.id)) continue
    if (anchors && !t.sameScope) return undefined
    const title = topicWords(t.title)
    if (!anchors && !ids.length && (title.length < 2 || !title.every(word => q.has(word)))) continue
    if (!t.allowed || !visibleTaskTitle(app,t.title,t.createdAt) || app.branchRouter.hasPendingInteraction(t.conversationId)) return undefined
    if (matches.length && (!t.sameScope || !matches[0]!.sameScope)) return undefined
    // Limit retained rows, but a private match anywhere in the index must still suppress the public chooser.
    if (matches.length <= maximumOptions) matches.push(t)
  }
  return matches.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
}

// Words after “not the workshop” rule out a destination. They cannot identify the job to receive the note.
function positiveReference(words: string) {
  return words.split(/\b(?:no (?:al|a la|a los|a las|el|la|los|las|del|de la)|not (?:the|that|for))\b/)[0]!
}

/** These labels come from the original user message, never a model's task output. */
function originalSubject(app: App, task: Candidate) {
  const opening = app.db.get<{content: string}>(`SELECT content FROM messages WHERE conversation_id=? AND role='user'
      AND source='task-assignment' AND hidden=0 AND json_extract(meta,'$.taskAssignment')=? ORDER BY seq LIMIT 1`, task.conversationId, task.id)
  return opening && visibleTaskTitle(app, opening.content, task.createdAt) ? assignmentSubject(opening.content) : undefined
}

function distinguishTaskLabels(app: App, matches: Candidate[]) {
  const labels = matches.map(t => t.title)
  const colliding = matches.filter(t => labels.indexOf(t.title) !== labels.lastIndexOf(t.title))
  const subjects = new Map(colliding.map(task => [task.id, originalSubject(app, task)]))
  return matches.map(task => {
    const subject = subjects.get(task.id)
    if (!subject) return task
    const label = boundedTitle(subject)
    const others = colliding.filter(t => t.id !== task.id && t.title === task.title)
      .map(t => subjects.get(t.id)).filter((s): s is string => !!s)
    if (!others.some(s => boundedTitle(s) === label)) return { ...task, title: label }
    // A difference can be buried between a common prefix and suffix. Show the words around it.
    const shared = new Set(others.flatMap(s => topicWords(s)))
    const words = subject.split(' ')
    const at = words.findIndex(w => topicWords(w).some(term => !shared.has(term)))
    if (at < 0) return task
    const start = Math.max(0, at - 2)
    return { ...task, title: clipTitle((start ? '… ' : '') + words.slice(start).join(' '), 80) }
  })
}

export function confirmedTaskLabel(app: App, agentId: string, origin: string, taskId: string, currentTitle: string, requestText: string) {
  // A replay must not expose a stale label after a privacy change, erasure, or a user's rename.
  const peers = candidatesForAdjustment(app, agentId, origin, requestText, true, undefined, true)
  if (!peers || peers.length > maximumOptions) return currentTitle
  return distinguishTaskLabels(app, peers).find(t => t.id === taskId)?.title ?? currentTitle
}

function recentClarification(app: App, agentId: string, source: string, text: string, pending?: StoredChoice): Candidate[] | undefined {
  const words = normalize(text)
  const rephrased = reformulation.test(words)
  if ((!rephrased && !adjustment.test(words)) || /[?¿]/.test(text)) return []
  const candidates = candidatesForAdjustment(app, agentId, source, text, true, pending, true)
  if (!candidates?.length || candidates.length > maximumOptions) return candidates
  const matches = distinguishTaskLabels(app, candidates)
  const explicit = correctedTopic(text)
  if (explicit === null) return []
  const question = new Set(topicWords(positiveReference(explicit ?? words)))
  const topics = matches.map(task => {
    const words = new Set(topicWords(task.title + ' ' + (originalSubject(app, task) ?? '')))
    return { task, words, overlap: [...words].filter(w => question.has(w)) }
  })
  if (pending) return matches
  const identified = topics.filter(entry => entry.overlap.length >= 2 &&
    entry.overlap.some(w => w.length >= 4 && topics.every(other => other === entry || !other.words.has(w))))
  if (identified.length === 1) return [identified[0]!.task]
  const mentioned = topics.filter(entry => entry.overlap.some(w => w.length >= 4))
  if (mentioned.length > 1) return mentioned.map(entry => entry.task)
  if (!rephrased) return []
  if (mentioned.length === 1) return [mentioned[0]!.task]
  // A reformulation with no link to a job may be a new subject. A direct reference to
  // “that task” may inherit the last selection, but mere recency cannot move other words.
  if (!/\b(?:es[ea] (?:tarea|encargo|informe)|(?:la tarea|el encargo) anterior|(?:that|the previous) (?:task|assignment|report))\b/.test(words)) return []
  const latest = recentAssignments(app, agentId, source)
  return matches.filter(t => latest.has(t.id))
}

export function visibleTaskTitle(app: App, title: string, createdAt: string): boolean {
  if (!safeTopicText(title) || /[^\s@]+@[^\s@]+\.[^\s@]+|\+?\d[\d ().-]{6,}\d/.test(title)) return false
  return !app.memory.tombstoned(title, { saidAt: createdAt })
}

export function sameChoiceScope(app: App, agentId: string, origin: string | null, current: string, tainted: number): boolean {
  return !!app.db.get(`SELECT 1 FROM conversations a JOIN conversations b ON b.id=?
    WHERE a.id=? AND a.agent_id=? AND b.agent_id=a.agent_id AND a.kind='chat' AND b.kind='chat'
      AND a.incognito=0 AND b.incognito=0 AND a.bank=0 AND b.bank=0 AND a.tainted=? AND b.tainted=a.tainted`, current, origin, agentId, tainted)
}

/** Resolve against the scope and the membership that were displayed. Choose and append inside one transaction. */
export function resolveTaskAdjustment(app: App, agentId: string, source: string, text: string, requestId: string, chosen?: string, pending?: StoredChoice): Adjustment | undefined {
  if (chosen && !pending) return unavailableTaskChoice()
  if (pending && (sha256(text) !== pending.text_digest || Date.parse(pending.created_at) < Date.now() - choiceLifetime)) return unavailableTaskChoice()
  if (pending && (!sameChoiceScope(app, agentId, pending.origin_id, source, pending.origin_tainted) || app.branchRouter.hasPendingInteraction(source))) return unavailableTaskChoice()
  let implicit = presentationChange.test(normalize(text)) && !/[?¿]/.test(text)
  if (implicit && !requestId) return
  const origin = pending?.origin_id ?? source
  let matches = candidatesForAdjustment(app, agentId, origin, text, implicit, pending)
  // A protected matching task prevents the picker from revealing its public siblings.
  if (!matches) { if (pending) return unavailableTaskChoice(); return }
  if (requestId && !implicit && matches.length <= maximumOptions && (!matches.length || matches.length > 1)) {
    const scoped = recentClarification(app, agentId, origin, text, pending)
    if (!scoped) { if (pending) return unavailableTaskChoice(); return }
    if (scoped.length) {
      matches = scoped
      implicit = true
    }
  }
  if (matches.length > maximumOptions) throw new UserError(say('basics.ambiguousTaskDraft'), 409, 'task_choice_ambiguous')
  const pick = (t: Candidate) => ({ task: { id: t.id, title: t.title, conversationId: t.conversationId },
    ...(implicit && !pending ? { inferredFrom: { id: source, tainted: t.originTainted } } : {}) })
  if (!pending && matches.length === 1) return pick(matches[0]!)
  const publicSet = matches.length > 0 && matches.every(t => t.sameScope)
  if (!publicSet) { if (pending) return unavailableTaskChoice(); return }
  const offered: string[] = pending ? JSON.parse(pending.offered_ids) : matches.map(t => t.id)
  const eligible = distinguishTaskLabels(app, matches.filter(t => offered.includes(t.id)))
  if (chosen) {
    const selected = eligible.find(t => t.id === chosen)
    if (!selected) return unavailableTaskChoice()
    app.db.run('DELETE FROM task_followup_choices WHERE agent_id=? AND request_digest=?',agentId,sha256(requestId))
    return pick(selected)
  }
  // A lost response can reopen the chooser, but it must never silently accept its last remaining option.
  if (pending && !eligible.length) return unavailableTaskChoice()
  if (!pending && matches.length < 2) return
  const key = requestId || id('choice')
  if (!pending) {
    const now = new Date()
    app.db.insert('task_followup_choices', { agent_id: agentId, request_digest: sha256(key), text_digest: sha256(text),
      origin_id: source, origin_tainted: matches[0]!.originTainted, offered_ids: JSON.stringify(offered), created_at: now.toISOString() })
  }
  return { choice: { requestId: key, options: eligible.map(({ id, title, createdAt, nextRunAt }) => ({ id, title, createdAt, nextRunAt })) } }
}

// The person explicitly asks for a separate, immediate job. Standalone greetings, scheduling,
// approvals, and text that only describes what a background task is stay in ordinary chat.
const asTask = /^(?:(?:por favor|please)[, ]+)?(?:(?:crea|créame) una tarea (?:para |de )?|abre una tarea (?:para |de )?|crea un encargo (?:para |de )?|como (?:una )?tarea(?: aparte)?[, :]+|(?:create|start) (?:a |an )?(?:separate |background )?(?:task|assignment) (?:to |for )?|as a (?:separate |background )?task[, :]+)/iu
const background = /(?:\ben segundo plano\b|\bcomo (?:una )?tarea (?:aparte|independiente)\b|\b(?:in the background|as a (?:separate|background) task)\b)/iu
const workVerb = /^(?:(?:por favor|please) )?(?:investiga|investigate|research|prepara|prepare|escribe|write|revisa|review|analiza|analyse|analyze|compara|compare|organiza|organize|busca|search|haz|hazme|elabora|redacta|resume|summarize|encargate de|trabaja en|work on|draft|build|make|find)\b/
// Dates can also describe the subject. On ambiguity the regular chat/scheduler can interpret the
// date with the person, while starting the work immediately would be irreversible.
const dated = /\b(?:manana|tarde|noche|amanecer|anochecer|mediodia|medianoche|lunes|martes|miercoles|jueves|viernes|sabado|domingo|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|tomorrow|tonight|later|noon|midnight|morning|evening|afternoon|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|remind\w*|recuerdame|recorda\w*|recordatorio|programa\w*|schedule[ds]?|periodic\w*|recurrente|semanal\w*|monthly|weekly|daily|hourly)\b/
const delay = /\b(?:a las?|at) \d|\b(?:todos los|cada|every|dentro de|in (?:a|an|one|two|three|four|five|\d+)|en (?:un[ao]?|dos|tres|cuatro|cinco|\d+))\b.{0,24}\b(?:segundos?|seconds?|minutos?|minutes?|horas?|hours?|dias?|days?|semanas?|weeks?|mes(?:es)?|months?|anos?|years?)\b|\b(?:proxim[oa]|siguiente|next) (?:fin de semana|semana|mes|ano|weekend|week|month|year)\b|\b(?:cuando|when) (?!termines\b|hayas terminado\b|you (?:have )?finish(?:ed)?\b)|\b(?:mas tarde|luego de|despues de|no antes de|not before|after the|once the)\b/
const spokenTime = /\b(?:on (?:the )?\d{1,2}(?:st|nd|rd|th)|(?:el|para el) \d{1,2}\b|(?:at|a las|a la) (?:half|quarter|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce))\b/
const clockDate = /\b(?:\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}|\d{1,2}:\d{2}|\d{1,2}\s*(?:am|pm))\b/i

const dependent = /\b(?:lo (?:de antes|anterior|que (?:te dije|hablamos))|(?:que (?:te (?:pedi|dije|mande)|(?:acabamos de |ya )?(?:vimos|hablamos|discutimos)))|(?:anterior(?:es)?|de arriba|mencionad[oa]s?|adjunt[oa]s?|attachment|attached|above|earlier|previous(?:ly)?|we (?:just |already )?(?:discussed|mentioned|reviewed)|i (?:sent|mentioned|asked for))|(?:haz|revisa|investiga) (?:esto|eso|aquello)|(?:work on|research|review|do) (?:this|that|it)(?:\s|$))\b/

// Two operations with a named subject and a concrete deliverable, or a single explicit deliverable
// with a standalone subject. A request for an explanation or quick opinion is still an ordinary turn.
const study = /^(?:(?:por favor|please)[, ]+)?(?:investiga|analiza|estudia|compara|revisa|research|investigate|analy[sz]e|study|compare|review)\s+/iu
const deliver = /\s+(?:y|and|then)\s+(?:(?:despu[eé]s|luego|then)\s+)?(?:prepara|redacta|elabora|escribe|genera|crea|prepare|write|draft|produce|create|build)\s+/iu
const artifact = /\b(?:comparativa|comparacion|informe|inventario|itinerario|tabla|propuesta|presupuesto|cronograma|catalogo|guia|report|comparison|inventory|itinerary|table|proposal|schedule|catalogue|guide)\b/
const standaloneArtifact = /^(?:(?:por favor|please)[, ]+)?(?:prepara|redacta|elabora|escribe|prepare|write|draft|produce|create)\s+(?:(?:un|una|el|la|the|a|an)\s+)?(?:comparativa|comparaci[oó]n|informe|inventario|itinerario|tabla|propuesta|cronograma|cat[aá]logo|gu[ií]a|report|comparison|inventory|itinerary|table|proposal|schedule|catalogue|guide)\s+(?:comparando|sobre|de|del|para|of|for|on|about|comparing)\s+/iu
const relative = /\b(?:lo que|lo anterior|que hablamos|estos dos|estas dos|eso|esto|aquello|aquellos|aquellas|como dijiste|mi ultimo|these two|those two|aforementioned|from earlier|last time|as discussed|the above|them|those|that one|this one)\b/
const unspecific = new Set('these those named following the and two models modelos options opciones cameras camaras files archivos proyectos projects products productos listed mentioned anteriores mencionados sus opciones ambos ambas them this that uno una unos unas par dos ultimo anterior earlier last de el la las los sobre tus como puedes dijiste hablamos datos data nombres products documents documentos photos images fuentes sources pros cons ventajas desventajas detailed detallado detalles completa completo'.split(' '))

function separateSubject(text: string): string | undefined {
  const directive = text.trim()
  if (/^[¿?]|\?\s*$/.test(directive)) return
  const parts = directive.split(deliver)
  let subject: string
  if (parts.length === 2 && study.test(parts[0]!) && artifact.test(normalize(parts[1]!))) subject = parts[0]!.replace(study, '')
  else if (standaloneArtifact.test(directive)) subject = directive.replace(standaloneArtifact, '')
  else return
  const words = normalize(subject)
  if (relative.test(words)) {
    // “Compare these two cameras, Fuji X100 and Ricoh GR” names both. “Compare these two cameras” does not.
    if (!/[,:]/.test(subject) || !/^(?:these two|those two|estos dos|estas dos)\b/.test(words)) return
    subject = subject.slice(subject.search(/[,:]/) + 1)
  }
  if (topicWords(subject).filter(w => !unspecific.has(w)).length < 2 || relative.test(normalize(directive.slice(parts[0]!.length)))) return
  return subject
}

function assignmentSubject(text: string): string | undefined {
  if (text.length > 4000 || !safeTopicText(text)) return
  const words = normalize(text)
  if (authorization.test(words) || dated.test(words) || delay.test(words) || spokenTime.test(words) || clockDate.test(text) || dependent.test(words)) return
  const prefix = text.match(asTask)
  const marker = text.match(background)
  const implied = !prefix && !marker ? separateSubject(text) : undefined
  if (!prefix && !marker && !implied) return
  if ((prefix || marker) && relative.test(words) && !separateSubject(text.replace(background, ' '))) return
  const job = text.slice(prefix?.[0].length ?? 0).replace(background, ' ').replace(/^\s*[,;:–-]+|[,;:.!\s]+$/gu, '').trim()
  const instruction = normalize(job)
  if ((!prefix && !workVerb.test(instruction)) || /\b(?:do not|dont|no quiero|no hagas|sin crear (?:una )?tarea)\b/.test(words)) return
  if (topicWords(job).length < 2) return
  const title = (implied ?? job).replace(/^(?:(?:por favor|please)[, ]+)?(?:investiga|investigate|research|prepara|prepare|revisa|review|analiza|analyze|compare|compara|redacta|draft)\s+(?:(?:un|una|el|la|the|a|an)\s+)?/iu, '').trim()
  const subject = (title || job).replace(/^(?:los|las|el|la|the)\s+/iu, '').trim()
  return subject.charAt(0).toUpperCase() + subject.slice(1)
}

function boundedTitle(label: string) {
  if (label.length <= 80) return label
  // Keep the distinguishing end of a long brief within the branch label's 80-character budget.
  const end = label.slice(-42).replace(/^\S*\s+/, '')
  return clipTitle(label, 78 - end.length) + ' ' + end
}

export function assignmentTitle(text: string): string | undefined {
  const subject = assignmentSubject(text)
  return subject ? boundedTitle(subject) : undefined
}

export function acceptAssignment(app: App, agentId: string, source: string, text: string, requestId: string) {
  const title = assignmentTitle(text)
  if (!title || app.branchRouter.hasPendingInteraction(source)) return
  const origin = app.conversations.get(source)
  const agent = app.agents.get(agentId)
  if (origin.agentId !== agentId || origin.kind !== 'chat' || origin.incognito || !agent.tools.includes('tasks')) return
  if (!asTask.test(text) && !background.test(text)) {
    const subject = separateSubject(text)!
    // A follow-up about the visible topic might rely on earlier decisions and materials. Keep that context.
    if (app.branchRouter.supportsTopic(source, subject) || app.db.get(
      'SELECT 1 FROM tasks WHERE agent_id=? AND enabled=1 AND fold(title)=fold(?) LIMIT 1', agentId, title)) return
  }
  return app.db.tx(() => {
    const task = app.tasks.create({ agentId, title, instructions: text, assignment: true, cap: [...agent.tools],
      originConversationId: source, schedule: { type: 'once', at: new Date().toISOString() } })
    const conversationId = task.conversationId!
    const message = app.conversations.add(conversationId, { role: 'user', source: 'task-assignment', content: text,
      meta: { taskAssignment: task.id, taskTrunkOrigin: source, requestId } })
    app.db.insert('task_assignment_receipts', { agent_id: agentId, key_digest: sha256(requestId), message_id: message.id })
    return { task, reference: { id: task.id, title, conversationId }, messageId: message.id }
  })
}
