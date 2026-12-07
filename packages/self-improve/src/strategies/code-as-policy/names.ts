// What the strategy and its parts are called by.

/** Its command, its folder under a workspace's .kinex/self-improve/, and the prefix of its job agents. */
export const STRATEGY = "code-as-policy"

// The tools of the session that plans and schedules a run.
export const PLAN = "policy_plan"
export const NEXT = "policy_next"

// The pi-subagents agents its jobs run as (common/agents.ts).
export const PRACTICE = "practice"
export const EVALUATE = "evaluate"
export const PRACTICE_AGENT = `${STRATEGY}-${PRACTICE}`
export const EVALUATE_AGENT = `${STRATEGY}-${EVALUATE}`

/** The program a run makes, in a workspace's .kinex/programs/: exec runs it by file, with no arguments. */
export const PROGRAM = "policy.py"
