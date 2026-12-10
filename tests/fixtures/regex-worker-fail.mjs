// A test worker of the regex scanner: on a job it ends by itself, as the first word of the job text says, or never answers.
import { parentPort } from 'node:worker_threads'

parentPort.on('message', job => {
  if (job.text.startsWith('throw')) throw new Error('boom')
  if (job.text.startsWith('exit')) process.exit(0)
})
