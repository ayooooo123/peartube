// The Mac app's Pear OTA updater: a second Bare worklet beside worker.js, which
// desktop/src/update.rs starts in builds that carry an upgrade link. Its last
// argument is startUpdater's options as JSON (updater-core.js); it writes each event
// as one line of JSON to Bare.IPC. An uncaught error would abort the whole app, so
// every error is reported as an event instead. When the app ends Bare.IPC, the
// updater closes its swarm and store and ends Bare.IPC in turn, so the worklet exits.
import { codeOf, startUpdater } from './updater-core.js'

function send(event) {
  Bare.IPC.write(JSON.stringify(event) + '\n')
}

function fail(err) {
  send({
    event: 'error',
    code: codeOf(err),
    message: err instanceof Error ? err.message : String(err)
  })
}

Bare.on('uncaughtException', fail)
Bare.on('unhandledRejection', fail)

const updater = startUpdater(JSON.parse(Bare.argv.at(-1)), send)
updater.catch(fail)

Bare.IPC.on('end', () => {
  updater
    .then(
      (started) => started.close(),
      // A failed start already closed what it opened, and updater.catch(fail) reported it.
      () => {}
    )
    .catch(fail)
    .finally(() => Bare.IPC.end())
})
Bare.IPC.resume()
