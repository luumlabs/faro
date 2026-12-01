import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { killShellGroups, processTable, runInGroup } from '../src/tools/mac.ts'
import { waitFor } from './support/wait.ts'

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Waits until the script has started its `sleep secs` (instead of a fixed time that a slow Mac outlasts). */
const started = (...secs: number[]) => waitFor(() => secs.every((s) => sleeper(s) !== undefined), { ms: 8000, step: 20, what: `sleep ${secs.join(', ')} to start` })
/** Waits until no `sleep secs` is alive: the cut has reached it (a regression leaves it running and the wait fails by name). */
const gone = (...secs: number[]) => waitFor(() => secs.every((s) => { const p = sleeper(s); return p === undefined || !alive(p) }), { ms: 8000, step: 20, what: `sleep ${secs.join(', ')} to end` })
const run = (script: string, o: { timeoutMs: number; maxBuffer?: number; signal?: AbortSignal; graceMs?: number; shell?: string }) =>
  new Promise<{ error: any; out: string; err: string }>((done) =>
    runInGroup({ command: o.shell ?? '/bin/sh', args: ['-c', script] }, { cwd: '/', maxBuffer: 4 * 1024 * 1024, graceMs: 200, ...o }, (error, out, err) => done({ error, out, err })),
  )
/** shell_run's own shell: zsh starts what goes to the background with `&` nicer than the shell (BG_NICE). */
const zsh = '/bin/zsh'

/**
 * A duration nothing else on this Mac sleeps: a command's `sleep` is found by it, and the suites of several worktrees
 * (or several runs of this one) share the process table. A block of fifty per process; `count` reserves that many in a row.
 */
let nextSecs = 3000 + (process.pid % 400) * 50
const unique = (count = 1) => ((nextSecs += count) - count)

/** The pid of the `sleep` a script started, found by its unique duration. */
const sleeper = (secs: number): number | undefined => {
  try {
    // Another test's argument flood makes this table long: a buffer that is not the default 1 MB.
    const out = execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    const line = out.split('\n').find((l) => new RegExp(`sleep ${secs}$`).test(l.trim()))
    return line ? Number(line.trim().split(/\s+/)[0]) : undefined
  } catch {
    return undefined
  }
}

test('a command cut at its time limit ends with everything it started, not only the shell', async () => {
  const secs = unique()
  const p = run(`sleep ${secs} | cat; echo nunca`, { timeoutMs: 2000 })
  // Running before the cut: a cut that came first would leave nothing to end, and the test would prove nothing.
  await started(secs)
  const r = await p
  assert.equal(r.error.killed, true)
  assert.ok(r.error.signal, 'cut by a signal')
  await gone(secs)
  const pid = sleeper(secs)
  assert.ok(pid === undefined || !alive(pid), `el sleep ${pid} sigue vivo`)
})

test('stopping it (Detener) ends the whole group too, and a shell that ignores SIGTERM goes with SIGKILL', async () => {
  const secs = unique()
  const ac = new AbortController()
  const p = run(`trap '' TERM; sleep ${secs} | cat`, { timeoutMs: 60_000, signal: ac.signal })
  await started(secs)
  ac.abort()
  const r = await p
  assert.equal(r.error.killed, true)
  await gone(secs)
  const pid = sleeper(secs)
  assert.ok(pid === undefined || !alive(pid), `el sleep ${pid} sigue vivo`)
})

test('output over the buffer cuts the command; a normal command keeps exit code, stdout and stderr', async () => {
  const big = await run('yes | head -c 100000000', { timeoutMs: 20_000, maxBuffer: 1024 * 1024 })
  assert.equal(big.error.killed, true)
  assert.ok(big.out.length <= 1024 * 1024)
  const ok = await run('echo hola; echo mal >&2', { timeoutMs: 5000 })
  assert.equal(ok.error, null)
  assert.equal(ok.out.trim(), 'hola')
  assert.equal(ok.err.trim(), 'mal')
  const bad = await run('exit 3', { timeoutMs: 5000 })
  assert.equal(bad.error.code, 3)
  assert.ok(!bad.error.killed)
})

test('what the command leaves running in the background on purpose keeps running, and the call answers once the shell ends', async () => {
  const secs = unique(2)
  const t0 = Date.now()
  // `server &` without redirecting its output: it holds the pipe, as a development server does.
  const r = await run(`sleep ${secs} & echo started`, { timeoutMs: 1500 })
  assert.equal(r.error, null)
  assert.equal(r.out.trim(), 'started')
  const pid = sleeper(secs)
  try {
    assert.ok(pid !== undefined && alive(pid), 'el proceso de fondo sigue vivo')
    // Past the time limit too: nothing cuts it later.
    await sleep(Math.max(0, 1700 - (Date.now() - t0)))
    assert.ok(alive(pid!), 'el proceso de fondo sigue vivo tras el corte')
  } finally {
    if (pid) process.kill(pid, 'SIGKILL')
  }
  // A shell that ends with an error says so, background or not.
  const bad = await run(`sleep ${secs + 1} & exit 4`, { timeoutMs: 1500 })
  assert.equal(bad.error.code, 4)
  assert.ok(!bad.error.killed)
  const other = sleeper(secs + 1)
  if (other) process.kill(other, 'SIGKILL')
})

test('a command cut at its time limit ends its foreground and leaves what it started with & running', async () => {
  const [bg, fg, stubborn, other] = [unique(), unique(), unique(), unique()]
  const t0 = Date.now()
  // The background sleep holds the output open; the foreground one ignores SIGTERM, so it needs the SIGKILL.
  const first = run(`sleep ${bg} & sleep ${fg} | cat; sh -c "trap '' TERM; sleep ${stubborn}"; echo nunca`, { timeoutMs: 2000, shell: zsh })
  // Both running before the time limit: a slow start cannot make the cut come first and the test prove nothing.
  await started(bg, fg)
  const r = await first
  const bgPid = sleeper(bg)
  try {
    assert.equal(r.error.killed, true)
    assert.ok(!r.out.includes('nunca'))
    assert.ok(Date.now() - t0 < 5000, `esperó ${Date.now() - t0} ms al proceso de fondo`)
    await gone(fg)
    const f = sleeper(fg)
    assert.ok(f === undefined || !alive(f), `el sleep de delante ${f} sigue vivo`)
    assert.ok(bgPid !== undefined && alive(bgPid), 'el proceso de fondo sigue vivo tras el corte')
    // The stubborn one in the foreground went with SIGKILL a moment later.
    const thirdRun = run(`sleep ${other} & sh -c "trap '' TERM; sleep ${stubborn}"`, { timeoutMs: 2000, shell: zsh })
    await started(other, stubborn)
    const third = await thirdRun
    assert.equal(third.error.killed, true)
    await gone(stubborn)
    const s = sleeper(stubborn)
    assert.ok(s === undefined || !alive(s), `el sleep que ignora SIGTERM ${s} sigue vivo`)
    const b2 = sleeper(other)
    assert.ok(b2 !== undefined && alive(b2), 'el segundo proceso de fondo sigue vivo')
    process.kill(b2!, 'SIGKILL')
  } finally {
    if (bgPid) process.kill(bgPid, 'SIGKILL')
  }
})

test('a job the agent put in the background with & and nice of its own is left running by the cut, like any other & job', async () => {
  const [niced, plain, fg] = [unique(), unique(), unique()]
  // zsh adds its background step (BG_NICE) on top of the agent's own nice: these run 15 and 10 steps nicer than the shell.
  const p = run(`nice -n 10 sleep ${niced} & nice sleep ${plain} & sleep ${fg}; echo nunca`, { timeoutMs: 2000, shell: zsh })
  await started(niced, plain, fg)
  const r = await p
  const kept = [sleeper(niced), sleeper(plain)]
  try {
    assert.equal(r.error.killed, true)
    assert.ok(!r.out.includes('nunca'))
    await gone(fg)
    for (const pid of kept) assert.ok(pid !== undefined && alive(pid), `el proceso de fondo con nice ${pid} ya no sigue vivo tras el corte`)
  } finally {
    for (const pid of kept) if (pid) process.kill(pid, 'SIGKILL')
  }
})

test('her Stop ends what the command started with & too', async () => {
  const bg = unique(2)
  const ac = new AbortController()
  const p = run(`sleep ${bg} & sleep ${bg + 1}`, { timeoutMs: 60_000, signal: ac.signal, shell: zsh })
  await started(bg)
  assert.ok(sleeper(bg) !== undefined, 'empezó')
  ac.abort()
  const r = await p
  assert.equal(r.error.killed, true)
  await gone(bg, bg + 1)
  for (const secs of [bg, bg + 1]) {
    const pid = sleeper(secs)
    assert.ok(pid === undefined || !alive(pid), `el sleep ${pid} sigue vivo`)
  }
})

/** The same, for a script that is not zsh: a bash job has no BG_NICE, only an orphaned parent. */
const bash = '/bin/bash'

test('a command cut at its time limit leaves running what a bash script put in the background (its parent ended)', async () => {
  const [bg, fg] = [unique(), unique()]
  // The inner bash ends at once and leaves `sleep` orphaned in the group; the foreground one is what gets cut.
  const p = run(`${bash} -c 'sleep ${bg} >/dev/null 2>&1 &'; sleep ${fg}`, { timeoutMs: 2000, shell: zsh })
  await started(bg, fg)
  const r = await p
  const bgPid = sleeper(bg)
  try {
    assert.equal(r.error.killed, true)
    await gone(fg)
    const f = sleeper(fg)
    assert.ok(f === undefined || !alive(f), `el sleep de delante ${f} sigue vivo`)
    assert.ok(bgPid !== undefined && alive(bgPid), 'el proceso de fondo del script de bash sigue vivo tras el corte')
  } finally {
    if (bgPid) process.kill(bgPid, 'SIGKILL')
  }
})

test('her Stop still ends what a bash script put in the background', async () => {
  const bg = unique(2)
  const ac = new AbortController()
  const p = run(`${bash} -c 'sleep ${bg} >/dev/null 2>&1 &'; sleep ${bg + 1}`, { timeoutMs: 60_000, signal: ac.signal, shell: zsh })
  await started(bg, bg + 1)
  assert.ok(sleeper(bg) !== undefined, 'empezó')
  ac.abort()
  const r = await p
  assert.equal(r.error.killed, true)
  await gone(bg, bg + 1)
  for (const secs of [bg, bg + 1]) {
    const pid = sleeper(secs)
    assert.ok(pid === undefined || !alive(pid), `el sleep ${pid} sigue vivo`)
  }
})

test('Faro closing (stopAll) leaves a background job alive and ends the foreground; the same for her screen locking', async () => {
  for (const by of ['closing', 'lock']) {
    const bg = unique(3)
    const ac = new AbortController()
    // A zsh `&` job (BG_NICE) and a bash one (orphaned), both in a command that is still running.
    const p = run(`sleep ${bg} & ${bash} -c 'sleep ${bg + 1} >/dev/null 2>&1 &'; sleep ${bg + 2}`, { timeoutMs: 60_000, signal: ac.signal, shell: zsh })
    await started(bg, bg + 1, bg + 2)
    assert.ok(sleeper(bg + 2) !== undefined, 'empezó')
    ac.abort(Object.assign(new Error('Faro se está cerrando'), { by }))
    // What app.stop() does next: it must not undo the cut with a SIGKILL of the whole group.
    await killShellGroups()
    const r = await p
    assert.equal(r.error.killed, true)
    await gone(bg + 2)
    const jobs = [sleeper(bg), sleeper(bg + 1)]
    try {
      assert.ok(jobs[0] !== undefined && alive(jobs[0]), `${by}: el proceso de fondo de zsh sigue vivo`)
      assert.ok(jobs[1] !== undefined && alive(jobs[1]), `${by}: el proceso de fondo de bash sigue vivo`)
      const f = sleeper(bg + 2)
      assert.ok(f === undefined || !alive(f), `el sleep de delante ${f} sigue vivo`)
    } finally {
      for (const j of jobs) if (j) process.kill(j, 'SIGKILL')
    }
  }
})

test('killShellGroups at quit ends the foreground of a command still running and spares its background jobs', async () => {
  const bg = unique(2)
  // Nobody aborts it: the quit itself (killShellGroups) is what ends it.
  const p = run(`sleep ${bg} & sleep ${bg + 1}`, { timeoutMs: 60_000, shell: zsh })
  await started(bg, bg + 1)
  await killShellGroups()
  const r = await p
  assert.ok(r.error, 'el comando no terminó con éxito')
  await gone(bg + 1)
  const job = sleeper(bg)
  try {
    assert.ok(job !== undefined && alive(job), 'el proceso de fondo sigue vivo')
    const f = sleeper(bg + 1)
    assert.ok(f === undefined || !alive(f), `el sleep de delante ${f} sigue vivo`)
  } finally {
    if (job) process.kill(job, 'SIGKILL')
  }
})

test('a foreground process that ignores SIGTERM still goes with the SIGKILL once its shell died and launchd took it in', async () => {
  const secs = unique()
  // The subshell execs `sleep`, which ignores SIGTERM: when the shell dies, launchd (pid 1) becomes its parent.
  const p = run(`(trap '' TERM; exec sleep ${secs}); echo nunca`, { timeoutMs: 2000, shell: zsh })
  await started(secs)
  const r = await p
  assert.equal(r.error.killed, true)
  await gone(secs)
  const pid = sleeper(secs)
  try {
    assert.ok(pid === undefined || !alive(pid), `el sleep ${pid} que ignora SIGTERM sigue vivo`)
  } finally {
    if (pid) process.kill(pid, 'SIGKILL')
  }
})

test('Faro closing ends a foreground process that ignores SIGTERM, even once its shell died, and spares the background jobs', async () => {
  const [bg, fg] = [unique(), unique()]
  const ac = new AbortController()
  const p = run(`sleep ${bg} & (trap '' TERM; exec sleep ${fg}); echo nunca`, { timeoutMs: 60_000, signal: ac.signal, shell: zsh, graceMs: 60_000 })
  await started(bg, fg)
  assert.ok(sleeper(fg) !== undefined, 'empezó')
  ac.abort(Object.assign(new Error('Faro se está cerrando'), { by: 'closing' }))
  // The shell dies of the SIGTERM before app.stop() goes on (the cut's own SIGKILL is a minute away here).
  await sleep(300)
  await killShellGroups()
  await p
  await gone(fg)
  const job = sleeper(bg)
  const f = sleeper(fg)
  try {
    assert.ok(f === undefined || !alive(f), `el sleep de delante ${f} sigue vivo`)
    assert.ok(job !== undefined && alive(job), 'el proceso de fondo sigue vivo')
  } finally {
    if (job) process.kill(job, 'SIGKILL')
    if (f) process.kill(f, 'SIGKILL')
  }
})

// ── The kill paths, whatever the command's own text says and whatever `ps` can say ──

/** What is in a group (its leader's pid is its id), seen by `ps` itself, never by what the code under test believes. */
const inGroup = (pgid: number): number[] => {
  try {
    return execFileSync('/bin/ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' })
      .split('\n')
      .map((l) => l.trim().split(/\s+/).map(Number))
      .filter((r) => r[1] === pgid && r[0] !== process.pid)
      .map((r) => r[0]!)
  } catch {
    return []
  }
}

/**
 * A command whose own line names what Faro runs next to it. A shell's argv carries the command it was given, so any
 * check that reads names there decides about the command by what it says: «Faro.app/» in a path, `pgrep -f macctl` in a loop.
 */
const NAMING = ['macctl x', 'launchd x', 'Faro.app/Contents x', 'faro-desktop x', 'faro-tsnet x', 'faro-supervisor.sh x']
const loopNaming = (name: string) => `while true; do : ${name}; sleep 1; done`

/** Starts each looping command in its own group and waits until each is really looping (the shell and its `sleep`). */
async function startLoops(o: { timeoutMs: number; signal?: AbortSignal; graceMs?: number }) {
  const runs = NAMING.map((name) => {
    const r = { name, pgid: 0, finished: false }
    runInGroup({ command: zsh, args: ['-c', loopNaming(name)] }, { cwd: '/', maxBuffer: 1 << 20, graceMs: 300, ...o, onSpawn: (pid) => (r.pgid = pid) }, () => (r.finished = true))
    return r
  })
  await waitFor(() => runs.every((r) => r.pgid > 1 && inGroup(r.pgid).length >= 2), { ms: 8000, step: 20, what: 'every loop to be running' })
  return runs
}

/** Every group ends, whatever it names; the failure says which commands were left running. */
async function allGone(runs: { name: string; pgid: number }[]) {
  const left = () => runs.filter((r) => inGroup(r.pgid).length).map((r) => r.name)
  await waitFor(() => left().length === 0, { ms: 8000, step: 20, what: 'every group to end' }).catch(() => {
    throw new Error(`still running 8 s later: ${left().join(' | ')}`)
  })
}

const killAll = (runs: { pgid: number }[]) => {
  for (const r of runs) if (r.pgid > 1) try { process.kill(-r.pgid, 'SIGKILL') } catch {}
}

test('her Stop ends a command whose own text names macctl, launchd, Faro.app, faro-desktop, faro-tsnet or faro-supervisor', async () => {
  const ac = new AbortController()
  const runs = await startLoops({ timeoutMs: 120_000, signal: ac.signal })
  try {
    ac.abort()
    await allGone(runs)
    await waitFor(() => runs.every((r) => r.finished), { ms: 8000, step: 20, what: 'every call to answer' })
  } finally {
    killAll(runs)
  }
})

test('the time limit ends a command whose own text names Faro’s helpers, not only one that does not', async () => {
  const runs = await startLoops({ timeoutMs: 3000 })
  try {
    await allGone(runs)
    await waitFor(() => runs.every((r) => r.finished), { ms: 8000, step: 20, what: 'every call to answer' })
  } finally {
    killAll(runs)
  }
})

test('Faro quitting ends the foreground of a command whose own text names Faro’s helpers', async () => {
  const runs = await startLoops({ timeoutMs: 120_000 })
  try {
    await killShellGroups()
    await allGone(runs)
  } finally {
    killAll(runs)
  }
})

/**
 * Twelve processes with ~800 KB of arguments each: `ps -A` prints every one of them (~10 MB, past the 8 MB the table was
 * once read with), and the command made it. No bigger than that: the table is the whole Mac's while it lasts.
 */
const FLOOD = `BIG=$(head -c 800000 /dev/zero | tr '\\0' x); for i in {1..12}; do (exec -a "$BIG" /bin/sleep 300) & done; sleep 1; exec /bin/sleep 300`

test('her Stop ends the whole group even when the command flooded the process table with arguments', async () => {
  const ac = new AbortController()
  let pgid = 0
  let finished = false
  runInGroup({ command: zsh, args: ['-c', FLOOD] }, { cwd: '/', timeoutMs: 120_000, maxBuffer: 1 << 20, signal: ac.signal, graceMs: 300, onSpawn: (pid) => (pgid = pid) }, () => (finished = true))
  try {
    await waitFor(() => inGroup(pgid).length >= 13, { ms: 10_000, step: 50, what: 'the leader and its 12 sleepers' })
    ac.abort()
    await allGone([{ name: 'flood', pgid }])
    await waitFor(() => finished, { ms: 8000, step: 20, what: 'the call to answer' })
  } finally {
    killAll([{ pgid }])
  }
})

/** The process table as `ps` cannot give it: no `ps` to fork, a buffer that overflowed, a table that never came. */
async function withoutTable<T>(body: () => Promise<T>): Promise<T> {
  const real = processTable.read
  processTable.read = async () => undefined
  try {
    return await body()
  } finally {
    processTable.read = real
  }
}

test('her Stop ends the whole group when the process table cannot be read: it is signalled by number', async () => {
  const bg = unique(2)
  await withoutTable(async () => {
    const ac = new AbortController()
    const p = run(`sleep ${bg} & sleep ${bg + 1}`, { timeoutMs: 60_000, signal: ac.signal, shell: zsh })
    await started(bg, bg + 1)
    ac.abort()
    const r = await p
    assert.equal(r.error.killed, true)
    await gone(bg, bg + 1)
  })
})

test('the time limit with no process table cannot tell the foreground from the rest: the whole group goes', async () => {
  const bg = unique(2)
  await withoutTable(async () => {
    const p = run(`sleep ${bg} & sleep ${bg + 1}`, { timeoutMs: 2000, shell: zsh })
    await started(bg, bg + 1)
    const r = await p
    assert.equal(r.error.killed, true)
    await gone(bg, bg + 1)
  })
})

test('the process table is read while a command floods it with arguments, and it names Faro’s own lineage', async () => {
  let pgid = 0
  runInGroup({ command: zsh, args: ['-c', FLOOD] }, { cwd: '/', timeoutMs: 120_000, maxBuffer: 1 << 20, graceMs: 300, onSpawn: (pid) => (pgid = pid) }, () => undefined)
  try {
    await waitFor(() => inGroup(pgid).length >= 13, { ms: 10_000, step: 50, what: 'the leader and its 12 sleepers' })
    const table = await processTable.read()
    assert.ok(table, 'ps answered, with ~10 MB of arguments around')
    assert.ok(table.members.filter((m) => m.pgid === pgid).length >= 13, 'and shows the flood')
    assert.ok(table.lineage?.has(process.pid) && table.lineage.has(process.ppid), 'this server and its parent are Faro’s own')
    assert.ok(!table.lineage?.has(pgid), 'the command is not')
    const own = Number(execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim())
    assert.equal(table.ownPgid, own)
  } finally {
    killAll([{ pgid }])
  }
})
