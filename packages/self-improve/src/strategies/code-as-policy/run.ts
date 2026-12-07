import { mkdir, writeFile } from "node:fs/promises"
import { createRun as createAny, type Run as AnyRun, type RunConfig, START_GAP_S } from "../../common/run.ts"
import { KINEX_SIM, openSim } from "../../common/sim.ts"
import { createCandidate } from "./candidates.ts"
import { cellDir, probeDir, taskFile } from "./layout.ts"
import { STRATEGY } from "./names.ts"

/** A code-as-policy run's settings: what every run keeps, the plan's task, seeds and rounds, and the limits of its jobs. */
export interface Config extends RunConfig {
  /** The one task of the approved plan, and the robot it is done with. */
  task: string
  robot?: string
  /** The seeds every candidate's program is run on. */
  seeds: number[]
  /** Seeds no worker practises on and no candidate is chosen by: the run's best program is run on them at the end. */
  holdout?: number[]
  rounds: number
  /** Workers a round: each improves the round's base candidate in an episode of its own. */
  workers: number
  /** Jobs at a time, practices and evaluations together. */
  parallel: number
  practiceTimeoutS: number
  evaluateTimeoutS: number
}
export type Run = AnyRun<Config>

// A job that did not run is started again before the run goes on without it, as code-as-skill's trials are.
export const RERUNS = 2

/** A new run's settings: the plan and the limits a run starts with. The user approves these, and the run is made from them. */
export function newConfig(selection: string, plan: Pick<Config, "task" | "robot" | "seeds" | "holdout" | "rounds" | "workers" | "parallel" | "libRoots" | "launch"> & { command?: string }): Config {
  return { selection, practiceTimeoutS: 3600, evaluateTimeoutS: 1800, startGapS: START_GAP_S, ...plan, command: plan.command ?? KINEX_SIM }
}

/**
 * A new run in the workspace `directory`, whose Kinex folder is `kinex`. Its first candidate, C0, is what that
 * workspace already keeps: its program, if it has one, with its code, skills and notes, or nothing.
 */
export async function createRun(kinex: string, config: Config): Promise<Run> {
  const run = await createAny(kinex, STRATEGY, config)
  await createCandidate(run.root, kinex, {})
  await probe(run)
  return run
}

/**
 * One episode of the plan's first seed, opened and stopped with nothing run in it, so that whoever schedules
 * the run reads the task as a worker is told it and the
 * devices a worker has. It goes through kinex-sim as every episode does, and a task that cannot start ends
 * the plan before any model is paid for.
 */
async function probe(run: Run): Promise<void> {
  const { config, root } = run
  await mkdir(cellDir(root), { recursive: true })
  await mkdir(probeDir(root), { recursive: true })
  const sim = await openSim(config.command, { task: config.task, seed: config.seeds[0], launch: config.launch, record: probeDir(root) }, cellDir(root))
  await writeFile(taskFile(root), `${sim.instruction.text}\n`).finally(() => sim.close())
}
