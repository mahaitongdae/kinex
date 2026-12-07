import { writeFile } from "node:fs/promises"
import { writeAgents as writeAgentFiles } from "../../common/agents.ts"
import { evaluateScript, practiceScript } from "./layout.ts"
import { EVALUATE, EVALUATE_AGENT, NEXT, PRACTICE, PRACTICE_AGENT, STRATEGY } from "./names.ts"

// A round's workers start together as one workflow of pi-subagents, and so do the
// evaluations of what they made; each runs as many at a time as the call allows
// and tells the session once, when all have ended. pi-subagents admits at most 64
// children to one call unless the call says how many it starts (maxSubagentSpawnsPerRun),
// and a wave of evaluations is every new program on every seed, so each call says so. A worker's slot, base and
// direction are the session's to give, and reach its job as words on its standard
// input: a direction is a JSON string, as the run's folder is where it holds a
// space or a quote. An evaluation is told only the run: the scheduler gives each
// the next program and seed.
const WORD = "const word = value => /^[^\\s\"'`\\\\]+$/.test(value) ? value : JSON.stringify(value);"
const PRACTICES = `${WORD}
await runs.all(args.workers.map(worker => ({
  key: "worker-" + worker.slot, agent: "${PRACTICE_AGENT}",
  task: "run=" + word(args.run) + " slot=" + worker.slot + (worker.base ? " base=" + worker.base : "") + (worker.direction ? " direction=" + JSON.stringify(String(worker.direction)) : ""),
})));
return "The round's workers have ended; each says above what it made. Call ${NEXT}.";
`
const EVALUATIONS = `${WORD}
await runs.all(Array.from({ length: args.count }, (_, index) => ({
  key: "evaluation-" + (index + 1), agent: "${EVALUATE_AGENT}", task: "run=" + word(args.run),
})));
return "The evaluations have ended; each says above how its program did. Call ${NEXT}.";
`

/** The agents a run's practices and evaluations run as, and the workflows that start them, in the run's folder. */
export async function writeAgents(root: string): Promise<void> {
  await writeAgentFiles(root, STRATEGY, {
    [PRACTICE]: `Runs one practice of a ${STRATEGY} run: a worker that improves a program. Start it only with the call ${NEXT} gives.`,
    [EVALUATE]: `Runs one evaluation of a ${STRATEGY} run: a program by itself in a fresh episode. Start it only with the call ${NEXT} gives.`,
  })
  await writeFile(practiceScript(root), PRACTICES)
  await writeFile(evaluateScript(root), EVALUATIONS)
}
