// LMCode host in pure JavaScript (lmcode-js): no C++ build. Runs inside a worker thread.
// The VM is synchronous, the browser calls are not, so each `browser.*` call blocks this thread (Atomics.wait)
// while the main thread performs it (lmcode.mjs session) and posts the reply back.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads'

const { sdk, schemaPath, files, dry: dryFlag, signaturesOnly, flag, replies } = workerData
const lib = await import(pathToFileURL(`${sdk}/src/index.mjs`).href)
const { makeHandle } = await import(pathToFileURL(`${sdk}/src/std/collections.mjs`).href)
const { LmcodeError, Program, Context, createRegistry, InvocationResults, failureFrame, resultContractFromSchema } = lib

const signal = new Int32Array(flag)
function call(op, args) {
  parentPort.postMessage({ type: 'call', op, args })
  Atomics.wait(signal, 0, 0)
  Atomics.store(signal, 0, 0)
  const { message } = receiveMessageOnPort(replies)
  if (message.error !== undefined) throw new LmcodeError(message.pause ? 'APP_FAIL' : 'BROWSER_ERROR', message.error)
  return message.values
}

function buildRegistry() {
  const registry = createRegistry()
  // Keep the compiler ABI but deny ambient I/O, as the C++ host does.
  const deny = () => { throw new LmcodeError('CAPABILITY_DENIED', 'Operation unavailable in browser programs') }
  for (const sig of ['fn file_read(string) -> string', 'fn file_lines(string) -> StrList', 'fn file_exists(string) -> bool',
    'fn file_write(string, string) -> void', 'fn file_append(string, string) -> void', 'fn rest_cli(StrList) -> string',
    'fn rest_config(string, string) -> void', 'fn rest_route(string, string, string) -> void', 'fn rest_serve() -> void', 'fn rest_stop() -> void']) {
    if (registry.functions.has(sig)) registry.fn(sig, deny, { allowOverride: true, dry: deny, internal: true })
  }
  registry.context('browser', 'Browser')
  const method = (name, params, returns) => {
    const sig = `method Browser.${name}(${params.join(', ')}) -> ${returns}`
    const list = values => { const handle = makeHandle(registry, 'StrList'); handle.data.values = values; return handle }
    registry.method(sig, (_self, ...args) => {
      const values = call(name, args)
      if (returns === 'StrList') return list(values)
      if (returns === 'void') return undefined
      if (values.length !== 1) throw new LmcodeError('BRIDGE_IO', 'expected one browser reply value')
      return values[0]
    }, { dry: () => returns === 'StrList' ? list([]) : returns === 'string' ? '' : undefined })
  }
  method('tabs', [], 'StrList'); method('html', [], 'string')
  method('links', [], 'StrList'); method('links', ['string'], 'StrList')
  method('fetch', ['string'], 'string'); method('save', ['string'], 'void')
  method('render', ['string'], 'string'); method('render', ['string', 'string'], 'string')
  method('download', ['string', 'string'], 'void'); method('postback', ['string', 'string'], 'void')
  method('pause_for_human', ['string'], 'void')
  return registry
}

function main() {
  if (signaturesOnly) return { stdout: 'context browser: Browser\n' + buildRegistry().signatures().join('\n') + '\n', code: 0 }
  const frame = (phase, error) => { const result = failureFrame(phase, error); return { stdout: result.frame, code: result.code } }
  let results
  try { results = InvocationResults.fromCommand(files, dryFlag && !process.env.LMCODE_INVOCATION_FILE ? true : undefined) }
  catch (error) { return frame('cli', error) }
  if (dryFlag && !results.dryMode()) return frame('cli', new LmcodeError('CLI_USAGE', 'dry flag contradicts invocation metadata'))
  const registry = buildRegistry()
  const schema = readFileSync(schemaPath)
  let contract
  try { contract = resultContractFromSchema(schema) } catch (error) { results.fail(null, 'load', error); return write(results) }
  const programs = []
  for (const part of results.registrationsCopy()) {
    try { programs.push([part.index, Program.load(readFileSync(part.file), schema, registry)]) }
    catch (error) { results.fail(part.index, 'load', error); return write(results) }
  }
  const context = new Context({ browser: {} })
  context.setDry(results.dryMode())
  for (const [index, program] of programs) {
    try {
      const sink = results.select(index, registry, contract)
      program.run(context)
      // The program's return value is page data: label it untrusted, as the C++ host does.
      const data = sink.root
      sink.reset()
      sink.root = envelope(data ?? null)
      results.complete(index)
    } catch (error) {
      results.fail(index, error.code === 'APP_FAIL' ? 'app' : 'run', error)
      break
    }
  }
  return write(results)
}
const write = results => { const out = results.writeFrame(); return { stdout: out.frame, code: out.code } }

let JsonObjectClass
async function loadJsonObject() { ({ JsonObject: JsonObjectClass } = await import(pathToFileURL(`${sdk}/src/host/result-sink.mjs`).href)) }
await loadJsonObject()
function envelope(data) {
  const wrapped = new JsonObjectClass()
  wrapped.set('data_trust', 'untrusted_program_and_page_data')
  wrapped.set('data', data)
  return wrapped
}

let outcome
try { outcome = main() } catch (error) { outcome = { stdout: `LMCODE_RETURN_BEGIN\n${JSON.stringify({ ok: false, phase: 'run', code: error.code ?? 'RUN_HOST', message: error.message })}\nLMCODE_RETURN_END\n`, code: 3 } }
parentPort.postMessage({ type: 'done', ...outcome })
