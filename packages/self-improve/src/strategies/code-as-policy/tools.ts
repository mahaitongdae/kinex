import { z } from "zod"
import { define, type Def } from "@kinex/core"
import { ConfigPaths } from "@kinex/core/config/paths"
import { currentScope } from "@kinex/core/scope"
import { pythonDir, selfImproveDir } from "../../common/layout.ts"
import { COMMAND, LAUNCH, UNATTENDED, checked } from "../../common/plan.ts"
import { openRunAt } from "../../common/run.ts"
import { sandboxName } from "../../common/sandbox.ts"
import { current, schedule } from "../../common/schedule.ts"
import { KINEX_SIM, launchOptions, listTasks } from "../../common/sim.ts"
import { writeAgents } from "./agents.ts"
import { NEXT, PLAN, PROGRAM, STRATEGY } from "./names.ts"
import { createRun, newConfig, type Config, type Run } from "./run.ts"
import { describe, next } from "./scheduler.ts"

// The session that schedules a run has this strategy's tools only while it does:
// one to plan it, then one that says what to start next. Its workers and the
// children that run programs have none.
export const toolNames: readonly string[] = [PLAN, NEXT]

const output = (title: string, text: string) => ({ title, output: text })
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`

/**
 * What the user approves, in sections: the task and its seeds, what a round is, how kinex-sim is run, the
 * commands an episode is started, ended and judged with, how programs are ranked, and the sandbox the
 * sub-agents run in. The dialog shows it as one block of text.
 */
export function planText(config: Pick<Config, "task" | "robot" | "seeds" | "holdout" | "rounds" | "workers" | "parallel" | "command" | "launch" | "practiceTimeoutS" | "evaluateTimeoutS">, sandbox: string): string {
  const launch = launchOptions(config.launch)
  const also = launch.length ? ` ${launch.join(" ")}` : ""
  return [
    `${STRATEGY} plan: ${config.task} on robot ${config.robot}`,
    `  Every program is run on ${plural(config.seeds.length, "seed")}: ${config.seeds.join(", ")}`,
    ...(config.holdout?.length ? [`  The best program is run at the end on ${plural(config.holdout.length, "held-out seed")}: ${config.holdout.join(", ")}`] : []),
    "",
    `${plural(config.rounds, "round")}, ${plural(config.workers, "worker")} a round, ${plural(config.parallel, "job")} at a time`,
    `  A round is its workers, each improving the best program in an episode of its own,`,
    "  then every new program run by itself on every seed.",
    "",
    ...(config.command === KINEX_SIM ? ["kinex-sim, below, is the one on PATH"] : ["kinex-sim, below, is run as", `  ${config.command}`]),
    "",
    `Before the first round, one episode of seed ${config.seeds[0]} is started and stopped with nothing run in it,`,
    "  to read the task as a worker is told it and the devices it has.",
    "",
    "An episode, of a practice or of an evaluation, in a fresh workspace",
    `  start  kinex-sim launch ${config.task} --execution-mode stepped --early-stop --detach --seed <seed>${also}`,
    "         on a ROS domain of its own, then kinex-sim setup of the task and seed into the workspace",
    "  end    kinex-sim stop",
    "  judge  kinex-sim judge: the simulator's verdict and measures, never a worker's report",
    "",
    `A practice: one worker sub-agent with a candidate installed, for at most ${config.practiceTimeoutS} s;`,
    `  what it leaves in .kinex/programs/${PROGRAM}, with its code, is a new candidate.`,
    `An evaluation: /exec --timeout ${config.evaluateTimeoutS} .kinex/programs/${PROGRAM} by itself; no model is called.`,
    "",
    "Programs are ranked by the episodes they pass (the task done without a collision),",
    "  then successes, the simulator's reward, fewer collisions and less world time.",
    "",
    "Practices and evaluations run in the background with nobody to approve their steps,",
    `each in a ${sandbox} sandbox that shows it only its own folder.`,
  ].join("\n")
}

const seeds = (what: string) => z.array(z.number().int().nonnegative()).describe(what)

const planTool = define(PLAN, {
  description: "Propose the code-as-policy run: its one task, the seeds every program is run on, held-out seeds, rounds, workers a round and jobs at a time, and how kinex-sim is run. The user is shown the plan with the commands an episode is started, ended and judged with, and approves it; then the run exists and the result gives the call that starts its first sub-agents. Call it once you have told the user the plan.",
  parameters: z.strictObject({
    task: z.string().describe("one task id from `kinex-sim tasks list`"),
    seeds: seeds("the seeds every candidate's program is run on").min(1).default([0, 1, 2]),
    holdout: seeds("seeds no worker practises on and no candidate is chosen by: the best program is run on them at the end").optional(),
    rounds: z.number().int().positive().default(2).describe("how many times workers improve the best program and what they made is run"),
    workers: z.number().int().positive().default(2).describe("workers a round, each in an episode of its own"),
    parallel: z.number().int().positive().default(2).describe("jobs at a time, practices and evaluations together"),
    command: z.string().optional().describe(COMMAND),
    launch: z.array(z.string()).optional().describe(LAUNCH),
  }),
  execute: async (args, ctx) => {
    const planned = current()
    if (planned?.strategy !== STRATEGY) throw new Error(`No ${STRATEGY} run is being planned; the user starts one with /${STRATEGY}`)
    if (planned.root) throw new Error(`The ${STRATEGY} run ${planned.root} is already scheduled in this Kinex; /${STRATEGY} stop ends it`)
    const command = args.command ?? KINEX_SIM
    const launch = launchOptions(args.launch)
    const catalog = await listTasks(command)
    const [task = args.task] = checked([args.task], catalog)
    const robot = catalog.find(entry => entry.id === task)?.robot ?? ""
    const unique = (values: readonly number[]) => [...new Set(values)]
    const held = unique(args.holdout ?? []).filter(seed => !args.seeds.includes(seed))
    const config = newConfig(planned.request, { task, robot, seeds: unique(args.seeds), ...(held.length ? { holdout: held } : {}), rounds: args.rounds, workers: args.workers, parallel: args.parallel,
      command, ...(launch.length ? { launch } : {}),
      ...(currentScope().builtinLibRoots?.length ? { libRoots: [...currentScope().builtinLibRoots ?? []] } : {}) })
    // The run belongs to this workspace. A host where no sandbox can run has its plan refused here, before anything exists.
    const kinex = await ConfigPaths.projectDir(ctx.directory)
    const sandbox = await sandboxName({ python: pythonDir(selfImproveDir(kinex)) })
    await ctx.ask({ permission: UNATTENDED, description: planText(config, sandbox) })
    const run = await createRun(kinex, config)
    await writeAgents(run.root)
    schedule({ strategy: STRATEGY, request: planned.request, root: run.root, approved: true })
    return output("Plan approved", `The ${STRATEGY} run ${run.root} is scheduled.\n\n${await step(run)}`)
  },
})

// The run ends in the step that says so: the session then has none of the tools.
async function step(run: Run): Promise<string> {
  const decided = await next(run)
  if (decided.kind === "end") schedule(undefined)
  return describe(run, decided)
}

const nextTool = define(NEXT, {
  description: "What the scheduled code-as-policy run needs now, decided from what its practices and evaluations have left on disk: the sub-agents to start, with how every program did so far, that nothing is to be started yet, or how the run ended. Call it whenever a round's workers or a wave of evaluations has ended.",
  parameters: z.strictObject({}),
  execute: async (_args, ctx) => {
    const planned = current()
    if (planned?.strategy !== STRATEGY || !planned.root) throw new Error(`No ${STRATEGY} run is scheduled in this Kinex; /${STRATEGY} resume continues one`)
    // The run's settings as its folder keeps them now: they can be edited while no job runs.
    const run = await openRunAt<Config>(planned.root)
    // A resumed run was approved in another session; this one is asked once.
    if (!planned.approved) {
      await ctx.ask({ permission: UNATTENDED, description: `Continue the ${STRATEGY} run ${run.root} (${run.config.selection}). Its practices and evaluations run in the background with nobody to approve their steps.` })
      planned.approved = true
    }
    return output("Next step", await step(run))
  },
})

/** The tools of a session: none for a run's children; those of the user's session while it plans or schedules a run of this strategy. */
export function tools(role?: string): Def[] {
  if (role) return []
  const planned = current()
  if (planned?.strategy !== STRATEGY) return []
  return planned.root ? [nextTool] : [planTool]
}
