import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolate, fakeProvider, sandboxOrStandIn, workspace } from './helpers.mjs'

const exec = promisify(execFile)
const entry = fileURLToPath(new URL('../bin/kinex.mjs', import.meta.url))
const isolation = await isolate()
after(isolation.cleanup)
// Background sub-agents keep their run folders in a place of their own.
process.env.PI_SUBAGENTS_TEMP_ROOT = path.join(isolation.root, 'subagents')
// Workers and distillers run in a sandbox: a real one where one can run here, else the stand-in.
await sandboxOrStandIn()
// A run belongs to the workspace it was planned in.
const runsOf = cwd => path.join(cwd, '.kinex/self-improve/code-as-skill/runs')

// A stand-in for kinex-sim: two tasks on one robot, and an episode that succeeds once the workspace has the `press` skill.
const kinexSim = fileURLToPath(new URL('./fixtures/kinex-sim.mjs', import.meta.url))

const SKILL = '---\nname: press\ndescription: How to press and open things\n---\nPush until it clicks.\n'
const call = (name, args = {}) => ({ tool: name, args })
const said = request => JSON.stringify(request.messages)
const last = request => { const message = request.messages.at(-1); return typeof message.content === 'string' ? message.content : JSON.stringify(message.content) }
// The tools a request offers: those it lists, and those a model that takes tools mid-conversation was given since.
const offered = request => [...request.tools ?? [], ...request.messages.flatMap(message => message.tools ?? [])].map(tool => tool.function.name)
const offers = (request, name) => offered(request).includes(name)
const PLANNING = 'The user asks for a code-as-skill run'
const RESUMED = 'is scheduled in this Kinex again'

// The session that schedules a run, scripted: it plans, has the plan approved, and from then on
// does what skill_next says, starting the sub-agents it names and asking again when one has ended.
// How kinex-sim is run is the plan's: the session names the command in it.
function scheduler({ command = kinexSim, ...plan }) {
  return request => {
    const text = last(request)
    const has = name => offers(request, name)
    if (request.messages.at(-1).role !== 'tool') {
      if (text.includes('pi_subagents_notice')) return has('skill_next') ? call('skill_next') : { text: 'RUN_OVER' }
      return has('skill_plan') ? call('skill_plan', { ...plan, command }) : has('skill_next') ? call('skill_next') : { text: 'NO_TOOLS' }
    }
    // The calls skill_next gives are made as they are written: a wave's workflow, or the distillation.
    const waves = [...text.matchAll(/subagent\(\{ workflow: ("[^"]+"), args: \{ run: ("[^"]+"), library: ("[^"]+"), tasks: (\[[^\]]*\]) \}, globalConcurrencyLimit: (\d+), async: true \}\)/g)]
      .map(([, workflow, run, library, tasks, limit]) => ({ workflow: JSON.parse(workflow), args: { run: JSON.parse(run), library: JSON.parse(library), tasks: JSON.parse(tasks) }, globalConcurrencyLimit: Number(limit), async: true }))
    const starts = [...waves, ...[...text.matchAll(/subagent\(\{ agent: "([^"]+)", task: "([^"]+)" \}\)/g)].map(([, agent, task]) => ({ agent, task }))]
    if (starts.length) return has('subagent') ? { tools: starts.map(args => ({ name: 'subagent', args })) } : { text: 'NO_SUBAGENT_TOOL' }
    if (/has ended|stopped on an error/.test(text)) return { text: 'RUN_OVER' }
    if (/Not started: /.test(text)) return call('skill_next')
    return { text: 'WAITING' }
  }
}

test('tasks open in batches in the distiller\'s order, a trial that did not run is started again, and a library that fails the check is repaired', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const tasks = ['sim/open-door', 'sim/press-button']
  // The order tasks open in is fixed by a hash of their ids.
  const [first, second] = [...tasks].sort((a, b) => createHash('sha1').update(a).digest('hex').localeCompare(createHash('sha1').update(b).digest('hex')))
  fake.respond = request => {
    const text = JSON.stringify(request.messages)
    const step = request.messages.filter(message => message.role === 'tool').length
    // The repair turn continues the distiller's session: four tool results are already behind it.
    if (text.includes('did not pass skill_check')) return [
      call('write', { path: 'library/payload/brief.md', content: 'BRIEF_MARKER load the press skill first.\n' }),
      call('bash', { command: 'rm library/payload/lib/calibration.py' }),
      call('skill_check'),
      { text: 'Repaired.' },
    ][step - 4]
    if (text.includes('You turn the records of earlier trials')) return [
      call('write', { path: 'library/payload/skills/press/SKILL.md', content: SKILL }),
      call('write', { path: 'library/payload/brief.md', content: 'x'.repeat(2001) }),
      // Setup's calibration library is a kinex.lib module of this Kinex, which a library must not replace.
      call('write', { path: 'library/payload/lib/calibration.py', content: '"""Shadows the calibration library."""\n' }),
      call('write', { path: 'schedule.json', content: JSON.stringify({ next: [second] }) }),
      { text: 'The library is ready.' },
    ][step]
    if (text.includes('Work only in this directory')) return { text: 'I am done.' }
    // How kinex-sim is run comes from the plan: its command with the environment it needs, more launch options and a seed.
    if (text.includes(PLANNING)) return scheduler({ tasks, rounds: 2, batches: [1], command: `FAKE_KINEX_SIM_STATE=${state} ${kinexSim}`, launch: ['--split', 'target', '--config', 'kitchen', '--record', '{record}/video'], seed: 7 })(request)
    return { text: 'UNEXPECTED_SESSION' }
  }
  const state = path.join(isolation.root, 'kinex-sim-batches')
  await mkdir(state)
  await writeFile(path.join(state, 'fail-launch'), '')
  await writeFile(path.join(state, 'limit'), '')
  // Nothing of kinex-sim is in this Kinex's environment.
  const { FAKE_KINEX_SIM_STATE: _state, ...env } = process.env
  const invoke = (cwd, ...args) => {
    const pending = exec(process.execPath, [entry, 'run', '--auto', ...args], { cwd, env, timeout: 280000 })
    pending.child.stdin.end()
    return pending
  }
  const cwd = await workspace(t)
  assert.match((await invoke(cwd, '/code-as-skill every sim task, two rounds, the first batch of one')).stdout, /RUN_OVER/)
  const stdout = (await invoke(cwd, '/code-as-skill status')).stdout
  assert.match(stdout, /Tasks: 2\/2 solved/)
  const runs = runsOf(cwd)
  const root = path.join(runs, (await readdir(runs)).filter(entry => !entry.startsWith('.')).at(-1))
  const json = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'))
  const read = file => readFile(path.join(root, file), 'utf8')
  const config = await json('config.json')
  assert.deepEqual([config.batches, config.command, config.launch, config.seed], [[1], `FAKE_KINEX_SIM_STATE=${state} ${kinexSim}`, ['--split', 'target', '--config', 'kitchen', '--record', '{record}/video'], 7])
  // Every trial is launched as the method says and as the plan added, and its workspace is set up for the same seed and configuration.
  const made = (await readFile(path.join(state, 'calls.log'), 'utf8')).split('\n')
  // What trials must not share is given each trial's own record folder.
  for (const id of ['t001', 't002']) assert.ok(made.includes(`launch ${first} --execution-mode stepped --early-stop --detach --seed 7 --split target --config kitchen --record ${path.join(root, 'trials', id, 'record/video')} --json`))
  assert.ok(made.some(line => line.startsWith(`setup ${first} --seed 7 --config kitchen --directory ${path.join(root, 'trials/t002/workspace')} --domain-id `)))
  assert.deepEqual([await json('waves/w001.json'), await json('waves/w002.json')], [{ wave: 1, library: 'L0', tasks: [first] }, { wave: 2, library: 'L1', tasks: [first, second] }])

  await t.test('the first wave opens one task, and its trial that did not run is started again', async () => {
    assert.deepEqual([await json('trials/t001/input.json'), await json('trials/t002/input.json')].map(input => input.task), [first, first])
    assert.deepEqual({ status: (await json('trials/t001/record/result.json')).status, error: (await json('trials/t001/record/result.json')).error },
      { status: 'error', error: 'kinex-sim launch: no simulator could start' })
    const ran = await json('trials/t002/record/result.json')
    assert.deepEqual({ status: ran.status, success: ran.success, reason: ran.reason, steps: ran.steps, worldS: ran.worldS }, { status: 'done', success: false, reason: 'timeout', steps: 40, worldS: 2 })
    assert.match(stdout, new RegExp(`- t001, ${first}, L0, error, [^\\n]*kinex-sim launch: no simulator could start\\n- t002, ${first}, L0, failure, timeout, 40 steps`))
  })

  await t.test('the distiller is asked to order the tasks not opened yet, and its failing library is repaired in the same session', async () => {
    const prompt = await read('distillations/d001/record/prompt.md')
    assert.match(prompt, new RegExp(`- ${second}: \\(not opened yet\\)`))
    assert.match(prompt, /\n\nOrder of new tasks: write schedule\.json at this folder's root as \{"next": \[task ids\]\}[^\n]*\n\nRules: evidence only from the trials/)
    assert.match(await read('distillations/d001/workspace/records/TASKS.md'), new RegExp(`2 tasks: 0 solved, 2 unsolved[^]*## ${second} \\[UNSOLVED\\]\\ngoal: \\(not run yet\\)\\nnot opened yet\\n`))
    assert.match(await read('distillations/d001/workspace/records/PROTOCOL.md'), /- Tasks open in batches of 1, then the rest, one batch a wave/)
    const result = await json('distillations/d001/record/result.json')
    assert.deepEqual({ status: result.status, version: result.version, problems: result.problems, repairs: result.repairs }, { status: 'done', version: 'L1', problems: [], repairs: 1 })
    const transcript = await read('distillations/d001/record/session.jsonl')
    assert.match(transcript, /did not pass skill_check[^]*payload\/lib\/calibration\.py: replaces the builtin kinex\.lib module[^]*payload\/brief\.md: 1 lines and 2001 characters/)
    assert.match(transcript, /The library is ready[^]*Repaired\./, 'one session, the repair after the distillation')
    assert.match(await read('libraries/L1/payload/brief.md'), /BRIEF_MARKER/)
    assert.match(stdout, /- d001, base L0, 2 trials \(2 new\), published L1 after 1 repair turn/)
  })

  await t.test('the next wave retries the open task and opens the next, each told what is known of its limit', async () => {
    const inputs = [await json('trials/t003/input.json'), await json('trials/t004/input.json')]
    assert.deepEqual(inputs.map(input => [input.wave, input.task, input.library, input.limit]), [[2, first, 'L1', { steps: 40, worldS: 2 }], [2, second, 'L1', undefined]])
    assert.match(await read('trials/t003/record/prompt.md'), /nothing can be done after\. An earlier trial of this task was ended at that limit after 40 steps \(2\.0 s of world time\)\.\n\nSaved resources/)
    assert.match(await read('trials/t004/record/prompt.md'), /nothing can be done after\.\n\nSaved resources/)
    assert.deepEqual([(await json('trials/t003/record/result.json')).success, (await json('trials/t004/record/result.json')).success], [true, true])
  })
})

test('a run outlives the Kinex that scheduled it, /code-as-skill stop ends its jobs, and resume continues from what is on disk', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const working = Promise.withResolvers()
  let hold = true
  fake.respond = request => {
    const text = said(request)
    const step = request.messages.filter(message => message.role === 'tool').length
    if (text.includes('Work only in this directory')) {
      if (hold) { working.resolve(); return { wait: new Promise(() => {}) } }
      return { text: 'I could not press it.' }
    }
    if (text.includes('You turn the records of earlier trials')) return [call('skill_check'), { text: 'Nothing to add.' }][Math.min(step, 1)]
    if (text.includes(PLANNING) || text.includes(RESUMED)) return scheduler({ tasks: ['sim/press-button'] })(request)
    return { text: 'UNEXPECTED_SESSION' }
  }
  const state = path.join(isolation.root, 'kinex-sim-quit')
  await mkdir(state)
  const env = { ...process.env, FAKE_KINEX_SIM_STATE: state }
  const cwd = await workspace(t)
  const invoke = (...args) => {
    const pending = exec(process.execPath, [entry, 'run', '--auto', ...args], { cwd, env, timeout: 200000 })
    pending.child.stdin.end()
    return pending
  }
  const kinex = spawn(process.execPath, [entry, 'run', '--auto', '/code-as-skill the press task'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  await working.promise
  const runs = runsOf(cwd)
  const name = (await readdir(runs)).filter(entry => !entry.startsWith('.')).at(-1)
  const { pid: trial } = JSON.parse(await readFile(path.join(runs, name, 'trials/t001/claim.json'), 'utf8'))
  const worker = (await exec('pgrep', ['-f', path.join(runs, name, 'trials/t001/record/session.jsonl')])).stdout.trim().split('\n').map(Number)
  const alive = pids => pids.some(pid => { try { process.kill(pid, 0); return true } catch { return false } })
  // The trial is a background sub-agent: it goes on when the Kinex that started it is gone. A headless
  // Kinex that is interrupted waits for its sub-agents, so this one is killed.
  kinex.kill('SIGKILL')
  await once(kinex, 'exit')
  assert.ok(alive([trial]) && alive(worker), 'the trial goes on')
  assert.match((await invoke('/code-as-skill status')).stdout, /- t001, sim\/press-button, L0, running/)

  const before = fake.requests.length
  assert.match((await invoke('/code-as-skill stop')).stdout, new RegExp(`^Stopped the code-as-skill run ${path.join(runs, name)}: t001 ended and count as abandoned\\. /code-as-skill resume continues it`))
  const calls = async () => (await readFile(path.join(state, 'calls.log'), 'utf8')).split('\n')
  const stopped = async () => (await calls()).some(line => line.startsWith('stop run1'))
  for (let attempt = 0; attempt < 150 && (!(await stopped()) || alive([trial, ...worker])); attempt++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(await stopped(), 'the simulator the trial opened is stopped')
  assert.equal(alive([trial, ...worker]), false, 'the trial and its worker ended')
  await assert.rejects(readFile(path.join(runs, name, 'trials/t001/record/result.json')), { code: 'ENOENT' })
  assert.match((await invoke('/code-as-skill status')).stdout, /- t001, sim\/press-button, L0, abandoned/)
  assert.equal(fake.requests.length, before, 'status and stop need no model')

  hold = false
  assert.match((await invoke('/code-as-skill resume')).stdout, /RUN_OVER/)
  const status = (await invoke('/code-as-skill status')).stdout
  assert.match(status, /t001, sim\/press-button, L0, abandoned/)
  assert.match(status, /t002, sim\/press-button, L0, failure/)
  assert.match(status, /d001, base L0, 1 trials \(1 new\), published L1/)
  const resumed = fake.requests.slice(before).filter(request => said(request).includes(RESUMED))
  assert.ok(resumed.length && resumed.every(request => !said(request).includes(PLANNING)), 'the run was not planned again')
  assert.match(said(resumed.at(-1)), /has ended: its rounds are done/)
  // The abandoned trial's task was started again in the same wave.
  assert.equal(JSON.parse(await readFile(path.join(runs, name, 'trials/t002/input.json'), 'utf8')).wave, 1)
})

test('without a user, a run starts only in a session that already works without approvals', { timeout: 120000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  fake.respond = scheduler({ tasks: ['sim/press-button'] })
  const state = path.join(isolation.root, 'kinex-sim-ask')
  await mkdir(state)
  const cwd = await workspace(t)
  const runs = runsOf(cwd)
  const before = (await readdir(runs).catch(() => [])).length
  // Headless in ask mode there is nobody to approve the plan, so the run is not made.
  const refused = exec(process.execPath, [entry, 'run', '/code-as-skill the press task'], { cwd, env: { ...process.env, FAKE_KINEX_SIM_STATE: state }, timeout: 60000 })
  refused.child.stdin.end()
  await refused.catch(() => {})
  assert.ok(fake.requests.some(request => request.tools.some(tool => tool.function.name === 'skill_plan')), 'the session planned')
  assert.equal((await readdir(runs).catch(() => [])).length, before, 'and no run was made')
  assert.ok(!(await readFile(path.join(state, 'calls.log'), 'utf8')).includes('launch'), 'nor a simulator launched')
})

test('an ordinary session has the command and none of the tools', { timeout: 60000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const pending = exec(process.execPath, [entry, 'run', 'hello'], { cwd: await workspace(t), env: process.env, timeout: 30000 })
  pending.child.stdin.end()
  await pending
  assert.deepEqual(fake.requests[0].tools.map(tool => tool.function.name).filter(name => name.startsWith('skill_')), [])
})
