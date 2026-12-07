import { finishJob, type Result } from "../../common/job.ts"
import { inputFile, readJson, recordDir } from "../../common/layout.ts"
import { openRunAt } from "../../common/run.ts"
import { Refused } from "../../common/schedule.ts"
import type { JobCall, JobKind } from "../../common/strategy.ts"
import { runEvaluation } from "./evaluate.ts"
import { EVALUATE, NEXT, PRACTICE } from "./names.ts"
import { runPractice } from "./practice.ts"
import { describeEvaluation, describePractice, type EvaluationInput, type PracticeInput } from "./records.ts"
import type { Config } from "./run.ts"
import { admit } from "./scheduler.ts"

const message = (error: unknown) => error instanceof Error ? error.message : String(error)

// A job ends itself at its run's limit for it, counted from when the scheduler admitted it.
// One that fails still leaves a result, so it counts as finished: it did not run, and is started again.
async function practice({ root, words, signal, within }: JobCall): Promise<string> {
  const slot = Number(words.slot)
  if (!Number.isInteger(slot) || slot < 1) throw new Refused("The call names no worker: slot=<number>")
  if (words.base && !/^C\d+$/.test(words.base)) throw new Refused(`${words.base} is not a candidate, such as C1`)
  const run = await openRunAt<Config>(root)
  const job = await admit(run, { slot, ...(words.base ? { base: words.base } : {}), ...(words.direction ? { direction: words.direction } : {}) }, signal)
  within(run.config.practiceTimeoutS)
  const input = await readJson<PracticeInput>(inputFile(job.directory))
  const result: Result = await runPractice(run, job, input!, signal).catch((error: unknown) => finishJob(job, { status: "error", error: message(error) }))
  return `${describePractice({ id: job.id, ...input!, ...result }, false)}\nIts record: ${recordDir(job.directory)} (summary.md first).`
}

async function evaluate({ root, signal, within }: JobCall): Promise<string> {
  const run = await openRunAt<Config>(root)
  const job = await admit(run, "evaluate", signal)
  within(run.config.evaluateTimeoutS)
  const input = await readJson<EvaluationInput>(inputFile(job.directory))
  const result: Result = await runEvaluation(run, job, input!, signal).catch((error: unknown) => finishJob(job, { status: "error", error: message(error) }))
  return `${describeEvaluation({ id: job.id, ...input!, ...result }, false)}\nIts record: ${recordDir(job.directory)}.\nCall ${NEXT} when every evaluation of the wave has ended.`
}

//   run=<run folder> slot=<n> [base=<candidate>] [direction=<JSON string>] for a practice, run=<run folder> for an evaluation
export const jobs: Record<string, JobKind> = {
  [PRACTICE]: { what: "practice", words: ["slot", "base", "direction"], run: practice },
  [EVALUATE]: { what: "evaluation", run: evaluate },
}
