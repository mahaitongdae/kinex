import path from "node:path"

// What a code-as-policy run keeps beside what every run does (common/layout.ts):
//   <run>/
//     practice.js, evaluate.js        the workflows that start a round's workers and a wave of evaluations as sub-agents
//     candidates/C<n>/{manifest.json, payload/{programs/policy.py,lib,skills,memos}}
//     rounds/r<nnn>.json
//     practices/p<nnn>/               a job folder: one worker improving a candidate's program in one episode
//     evaluations/e<nnn>/             a job folder: one candidate's program run by itself in one episode of one seed
//     task.md, cell/.kinex/devices/   the task as a worker is told it and the devices it has, from one episode opened when the run is planned
//     probe/                          that episode's record
export const practiceScript = (root: string) => path.join(root, "practice.js")
export const evaluateScript = (root: string) => path.join(root, "evaluate.js")
export const candidatesDir = (root: string) => path.join(root, "candidates")
export const candidateDir = (root: string, candidate: string) => path.join(candidatesDir(root), candidate)
export const roundsDir = (root: string) => path.join(root, "rounds")
export const practicesDir = (root: string) => path.join(root, "practices")
export const evaluationsDir = (root: string) => path.join(root, "evaluations")
export const taskFile = (root: string) => path.join(root, "task.md")
export const cellDir = (root: string) => path.join(root, "cell")
export const devicesDir = (root: string) => path.join(cellDir(root), ".kinex", "devices")
export const probeDir = (root: string) => path.join(root, "probe")
