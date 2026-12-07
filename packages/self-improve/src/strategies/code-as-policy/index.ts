import { openRun, openRunAt } from "../../common/run.ts"
import type { Strategy } from "../../common/strategy.ts"
import { writeAgents } from "./agents.ts"
import { candidates, install, manifestOf } from "./candidates.ts"
import { jobs } from "./jobs.ts"
import { candidateDir } from "./layout.ts"
import { NEXT, PROGRAM, STRATEGY } from "./names.ts"
import { best, renderStatus, runnable, scan } from "./records.ts"
import type { Config } from "./run.ts"
import { jobFolders, live } from "./scheduler.ts"
import { toolNames, tools } from "./tools.ts"
import PLAN from "./plan.txt"

// code-as-policy: practise one task over the episodes of a few seeds,
// until one program does it by itself, and return that program. A round is a few
// workers, each improving the best candidate's program in an episode of its own,
// then every new candidate's program run by itself on every seed of the plan. The
// simulator judges each episode, and its measures rank the programs: the task
// done, nothing pressed on that must not be, then world time. The session that
// schedules the run reads how the programs did and tells each worker what to try.
export const codeAsPolicy: Strategy = {
  name: STRATEGY,
  description: "Practise one simulated task over seeds until one program does it by itself",
  arguments: "<task to practise> | status [run] | install [candidate] [run] | resume [run] | stop",
  next: NEXT,
  toolNames,
  tools,
  plan: request => PLAN.trim().replaceAll("$REQUEST", () => request),
  async resume(root) {
    const run = await openRunAt<Config>(root)
    await writeAgents(root)
    return `The ${STRATEGY} run ${root} (${run.config.selection}) is scheduled in this Kinex again. Call ${NEXT} and do what it says: it gives the calls of the subagent tool that start the next sub-agents. Do not attempt the task yourself.`
  },
  async status(root) {
    const run = await openRunAt<Config>(root)
    const running = await live(root)
    return renderStatus(root, await scan(root), run.config, id => running.has(id))
  },
  jobFolders,
  jobs,
  subcommands: {
    // The run's best program, or the candidate named; a run is one of this workspace's by name, or any run by its folder.
    async install(words, { directory, kinex }) {
      const [first, ...rest] = words
      const named = first && /^C\d+$/.test(first) ? first : undefined
      const [name, ...more] = named ? rest : words
      if (more.length) throw new Error(`Usage: /${STRATEGY} install [candidate] [run]`)
      const run = await openRun<Config>(kinex, STRATEGY, name)
      const candidate = named ?? best(await scan(run.root), run.config)?.candidate
      if (!candidate) throw new Error(`No program of ${run.root} has been run yet; name a candidate of ${(await candidates(run.root)).join(", ")}`)
      const manifest = await manifestOf(run.root, candidate)
      if (!manifest) throw new Error(`No candidate ${candidate} in ${run.root}; it has ${(await candidates(run.root)).join(", ")}`)
      if (!runnable(manifest)) throw new Error(`${candidate} has no program to install: ${manifest.problems?.join("; ")}`)
      const installed = await install(candidateDir(run.root, candidate), directory)
      return `Installed ${candidate} of ${run.root}: .kinex/programs/${PROGRAM} and ${installed.length - 1} more ${installed.length === 2 ? "file" : "files"}. Run it with /exec .kinex/programs/${PROGRAM}.`
    },
  },
  choices: async root => root ? ["install", ...(await candidates(root)).map(candidate => `install ${candidate}`)] : [],
}
