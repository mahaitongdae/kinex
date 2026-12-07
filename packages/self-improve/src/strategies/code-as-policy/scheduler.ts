import { readFile } from "node:fs/promises"
import path from "node:path"
import { openJob, type Job } from "../../common/job.ts"
import { entries, readJson, writeJson } from "../../common/layout.ts"
import { Refused, alone, live as liveIn, stopJobs } from "../../common/schedule.ts"
import { candidates as candidateIDs } from "./candidates.ts"
import { devicesDir, evaluateScript, evaluationsDir, practiceScript, practicesDir, roundsDir, taskFile } from "./layout.ts"
import { NEXT, PROGRAM, STRATEGY } from "./names.ts"
import { best, judged, renderStatus, runnable, scan, scoreText, scoreboard, unjudged, type EvaluationInput, type PracticeInput, type Status } from "./records.ts"
import { RERUNS, type Run } from "./run.ts"

// The scheduler of a code-as-policy run (common/schedule.ts): the session that
// planned the run asks it through policy_next and starts a round's workers and the
// evaluations of what they made as background sub-agents; each sub-agent asks to
// be admitted before it does anything, so which candidates are practised on and
// run, on which seeds, how often and how many at a time holds whatever the session
// started. When the sub-agents have ended the session is told, and asks again.

/** The folders of a run's jobs. */
export const jobFolders = (root: string) => [practicesDir(root), evaluationsDir(root)]

/** The jobs of the run that are being done. */
export const live = (root: string) => liveIn(jobFolders(root))

/** A round as it was opened: the candidate its workers start from and the seed each practises on stay what they were. */
export interface Round { round: number; base: string; slots: { slot: number; seed: number }[] }
const roundFile = (root: string, round: number) => path.join(roundsDir(root), `r${String(round).padStart(3, "0")}.json`)
async function rounds(root: string): Promise<Round[]> {
  const found = await Promise.all((await entries(roundsDir(root))).filter(name => name.endsWith(".json")).map(name => readJson<Round>(path.join(roundsDir(root), name))))
  return found.filter(round => round !== undefined).sort((a, b) => a.round - b.round)
}

/**
 * Where a round's practices stand. A worker is to be started when its slot has no
 * practice yet, or when its last one did not run: one that ended with status
 * error, or was abandoned, is the setup's failure and not the worker's, so the
 * slot is started again, up to RERUNS times.
 */
export function roundState(round: Round, status: Status, live: ReadonlySet<string>) {
  const own = status.practices.filter(practice => practice.round === round.round)
  const pending = round.slots.filter(({ slot }) => {
    const tried = own.filter(practice => practice.slot === slot)
    const last = tried.at(-1)
    if (!last) return true
    return !live.has(last.id) && !judged(last) && tried.length <= RERUNS
  })
  return { pending, running: own.filter(practice => live.has(practice.id)).map(practice => practice.id), ran: own.some(judged), failed: own.filter(practice => practice.status === "error") }
}

export type Step =
  /** Workers of the round to start now, each from the round's base unless the session gives another, and the round's practices still running. */
  | { kind: "practice"; round: number; base: string; slots: { slot: number; seed: number }[]; running: string[] }
  /** Programs to run by themselves now, and the evaluations still running. */
  | { kind: "evaluate"; pairs: { candidate: string; seed: number }[]; holdout: boolean; running: string[] }
  /** Nothing to start until one of these ends. */
  | { kind: "wait"; running: string[] }
  | { kind: "end"; reason: string; failed?: boolean }

/** The seed a round's worker practises on: the run's seeds in turn, so that workers and rounds meet different cells. */
export const practiceSeed = (seeds: readonly number[], round: number, slot: number) => seeds[(round - 1 + slot - 1) % seeds.length]!

/**
 * The next step, decided from the run's folder alone, so a run that was stopped
 * continues where it is. Every candidate that can be run is run on every seed
 * before anything else: a round's workers start from the best program there is and
 * are told how it did. A round is its practices, then the evaluations of what they
 * made. After the last round the best program is run on the held-out seeds, which
 * chose nothing.
 */
async function decide(run: Run): Promise<{ step: Step; status: Status }> {
  const { config } = run
  for (;;) {
    const status = await scan(run.root)
    const step = (decided: Step) => ({ step: decided, status })
    const jobs = await live(run.root)
    const running = (views: { id: string }[]) => views.filter(view => jobs.has(view.id)).map(view => view.id)
    const round = (await rounds(run.root)).at(-1)
    if (round) {
      const state = roundState(round, status, jobs)
      if (state.pending.length) return step({ kind: "practice", round: round.round, base: round.base, slots: state.pending, running: state.running })
      if (state.running.length) return step({ kind: "wait", running: state.running })
      // A round none of whose practices ran is the setup's failure, and ends the run.
      if (!state.ran) return step({ kind: "end", failed: true, reason: `no practice of round ${round.round} ran: ${state.failed.map(practice => `${practice.id}: ${practice.error}`).join("; ") || "its practices were abandoned"}` })
    }
    const ids = status.candidates.filter(runnable).map(manifest => manifest.candidate)
    const evaluating = running(status.evaluations)
    const pairs = unjudged(status, ids, config.seeds, false, jobs)
    if (pairs.length) return step({ kind: "evaluate", pairs, holdout: false, running: evaluating })
    if (evaluating.length) return step({ kind: "wait", running: evaluating })
    const first = best(status, config)
    if ((round?.round ?? 0) >= config.rounds) {
      const held = first && config.holdout?.length ? unjudged(status, [first.candidate], config.holdout, true, jobs) : []
      if (held.length) return step({ kind: "evaluate", pairs: held, holdout: true, running: [] })
      return step({ kind: "end", reason: first ? `its rounds are done; its best program is ${first.candidate}` : "its rounds are done, and no program was run" })
    }
    // Workers start from the best program, or from the newest candidate while none has been run.
    const base = first?.candidate ?? (await candidateIDs(run.root)).at(-1)
    if (!base) return step({ kind: "end", failed: true, reason: "the run has no candidate" })
    const number = (round?.round ?? 0) + 1
    const opening: Round = { round: number, base, slots: Array.from({ length: config.workers }, (_, index) => ({ slot: index + 1, seed: practiceSeed(config.seeds, number, index + 1) })) }
    await writeJson(roundFile(run.root, number), opening)
  }
}

/** The next step of the run. It starts nothing and opens no job: the session starts the sub-agents, and each is admitted when it asks. */
export const next = (run: Run): Promise<Step> => alone(run.root, async () => (await decide(run)).step)

/** What a call may say of the practice it starts: the worker's slot, the candidate it starts from and what it is asked to try. */
export interface PracticeRequest { slot: number; base?: string; direction?: string }

const standing = (step: Step) => step.kind === "practice" ? `round ${step.round} has ${step.slots.length === 1 ? "worker" : "workers"} ${step.slots.map(({ slot }) => slot).join(", ")} to start`
  : step.kind === "evaluate" ? `${step.pairs.length} ${step.pairs.length === 1 ? "program is" : "programs are"} to be run`
  : step.kind === "wait" ? `${step.running.join(", ")} ${step.running.length === 1 ? "is" : "are"} still running`
  : `the run has ended: ${step.reason}`

/**
 * Opens the job a sub-agent asks for, when the scheduler has it to do. Which
 * workers start and which programs are run on which seeds is decided here,
 * whatever the session started; what a call may choose, a worker's base candidate
 * and direction, is checked here too. A job waits while as many run as the plan
 * allows.
 */
export async function admit(run: Run, request: PracticeRequest | "evaluate", signal?: AbortSignal): Promise<Job> {
  for (;;) {
    const job = await alone(run.root, async () => {
      const { step, status } = await decide(run)
      if ((await live(run.root)).size >= run.config.parallel) {
        // A job that is not to be done is told so at once, not after a wait.
        if (step.kind === "end") throw new Refused(`Nothing is to be started: ${standing(step)}`)
        return undefined
      }
      if (request === "evaluate") {
        const pair = step.kind === "evaluate" ? step.pairs[0] : undefined
        if (step.kind !== "evaluate" || !pair) throw new Refused(`No program is to be run: ${standing(step)}`)
        const input: EvaluationInput = { ...pair, ...(step.holdout ? { holdout: true } : {}), timeoutS: run.config.evaluateTimeoutS }
        return openJob(evaluationsDir(run.root), "e", input)
      }
      const slot = step.kind === "practice" ? step.slots.find(({ slot }) => slot === request.slot) : undefined
      if (step.kind !== "practice" || !slot) throw new Refused(`Worker ${request.slot} is not to be started now: ${standing(step)}`)
      const base = request.base ?? step.base
      if (!status.candidates.some(manifest => manifest.candidate === base)) throw new Refused(`No candidate ${base}; the run has ${status.candidates.map(manifest => manifest.candidate).join(", ")}`)
      const input: PracticeInput = { round: step.round, slot: slot.slot, base, seed: slot.seed, ...(request.direction?.trim() ? { direction: request.direction.trim() } : {}), timeoutS: run.config.practiceTimeoutS }
      return openJob(practicesDir(run.root), "p", input)
    }, signal)
    if (job) return job
    await new Promise(resolve => setTimeout(resolve, 1000))
    signal?.throwIfAborted()
  }
}

const literal = (value: unknown) => JSON.stringify(value)

/**
 * What the session is told before a round, to choose what its workers try: the task as every worker is told
 * it, the devices they have, and how the programs did.
 */
export async function standingText(run: Run, status: Status): Promise<string> {
  const first = best(status, run.config)
  const task = await readFile(taskFile(run.root), "utf8").catch(() => undefined)
  return [
    ...(task ? [`The task as every worker is told it, from an episode of seed ${run.config.seeds[0]}:`, task.trim(), "",
      `The devices every worker has, each described in its profile.yaml: ${devicesDir(run.root)}`, ""] : []),
    `Programs so far, best first. A program passes an episode it succeeds in without a collision; programs are ranked by passes, then successes, reward, fewer collisions and less world time. Best: ${first ? `${first.candidate} (${scoreText(first)})` : "none run yet"}.`,
    ...scoreboard(run.root, status, run.config),
    `An evaluation's record is ${evaluationsDir(run.root)}/<id>/record (result.json has the simulator's measures, such as every collision with its time and the pair of bodies; output.log what the program printed). A practice's is ${practicesDir(run.root)}/<id>/record (summary.md first).`,
  ].join("\n")
}

/** A step as the session reads it: the calls that start it, and what to do when it has ended. */
export async function describe(run: Run, step: Step): Promise<string> {
  const after = `When you are told that it has ended, call ${NEXT} again; where no such notice comes, call bg_wait first. Do not attempt the task yourself, and start nothing ${NEXT} did not give.`
  const status = await scan(run.root)
  if (step.kind === "practice") {
    const workers = step.slots.map(({ slot }) => ({ slot, direction: "" }))
    return [
      `Round ${step.round} of ${run.config.rounds}: ${step.slots.length} ${step.slots.length === 1 ? "worker" : "workers"} to start, each a background sub-agent that improves the program of ${step.base} in an episode of its own (${step.slots.map(({ slot, seed }) => `worker ${slot} on seed ${seed}`).join(", ")}).`,
      "",
      await standingText(run, status),
      "",
      "Before you start them, read the best program and the records of its episodes, and write each worker its direction: what to change or try, and why, in a few sentences. Give the workers different directions where more than one thing is worth trying; a worker with an empty direction decides for itself. A worker may start from another candidate than the round's: add base to its entry. Then start them with this call, unless you did a moment ago:",
      `subagent({ workflow: ${literal(practiceScript(run.root))}, args: { run: ${literal(run.root)}, workers: ${literal(workers)} }, globalConcurrencyLimit: ${run.config.parallel}, maxSubagentSpawnsPerRun: ${workers.length}, async: true })`,
      `${step.running.length ? `Still running: ${step.running.join(", ")}. ` : ""}direction and base are yours to give; nothing else in the call is yours to change. ${after}`,
    ].join("\n")
  }
  if (step.kind === "evaluate") return [
    `${step.pairs.length} ${step.pairs.length === 1 ? "episode" : "episodes"} to run${step.holdout ? " on the held-out seeds" : ""}: ${step.pairs.map(pair => `${pair.candidate} on seed ${pair.seed}`).join(", ")}. Each is a background sub-agent that runs the candidate's .kinex/programs/${PROGRAM} by itself in a fresh episode; no model is called. Start them with this call, unless you did a moment ago:`,
    `subagent({ workflow: ${literal(evaluateScript(run.root))}, args: { run: ${literal(run.root)}, count: ${step.pairs.length} }, globalConcurrencyLimit: ${run.config.parallel}, maxSubagentSpawnsPerRun: ${step.pairs.length}, async: true })`,
    `${step.running.length ? `Still running: ${step.running.join(", ")}. ` : ""}Nothing in the call is yours to change. ${after}`,
  ].join("\n")
  if (step.kind === "wait") return `Nothing to start: ${step.running.join(", ")} ${step.running.length === 1 ? "is" : "are"} still running. ${after}`
  const how = step.failed ? `stopped on an error: ${step.reason}` : `has ended: ${step.reason}`
  const then = step.failed ? `/${STRATEGY} resume continues it.` : `Install its best program into the workspace with /${STRATEGY} install.`
  return `The ${STRATEGY} run ${run.root} ${how}.\n\n${renderStatus(run.root, status, run.config, () => false)}\n\n${then}\nTell the user how the run ended.`
}

/** Ends the run's work at once: its jobs' processes are told to stop, and what finished stays on disk. Returns the jobs stopped. */
export const stop = (root: string) => stopJobs(jobFolders(root))
