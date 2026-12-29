// How this process started and the config that it reads, for the server and the commands of the CLI.

import fs from 'node:fs'
import path from 'node:path'
import {
  configPath,
  loginCommand,
  NPX_LAUNCH,
  parseConfig,
  type Config,
  type Env,
  type Launch,
  type ServerKey,
} from '../core/config.ts'
import { errorText } from '../core/protocol.ts'
import { askedVirtual, narrowConfig, unknownViewText } from '../core/virtual.ts'

// The package folder or its bin shim, inside node_modules: an npx cache or an npm install.
const FROM_NPM = /[\\/]node_modules[\\/](\.bin[\\/])?toolscript-mcp([\\/]|$)/i

/** `npx -y toolscript-mcp` when `script` is in an npm install, else `node <absolute path of script>`, as in a clone. */
export const detectLaunch = (script: string): Launch =>
  FROM_NPM.test(script) ? NPX_LAUNCH : { kind: 'node', main: path.resolve(script) }

/**
 * The config of a file and the text that it came from, or the lines that say why it cannot be read. `missing`: the
 * file does not exist.
 */
export type Loaded =
  | {
      readonly ok: true
      readonly config: Config
      readonly text: string
      /** The whole config, when `config` is a view of it. */
      readonly flat?: Config
    }
  | { readonly ok: false; readonly lines: readonly string[]; readonly missing: boolean }

/** The config in `file`, or the lines that say why it cannot be read. */
export const loadConfig = (file: string, env: Env, platform: string): Loaded => {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    return {
      ok: false,
      lines: [`cannot read the config ${file}: ${errorText(err)}`],
      missing: (err as NodeJS.ErrnoException).code === 'ENOENT',
    }
  }
  const parsed = parseConfig(text, env, process.execPath, platform)
  return parsed.ok
    ? { ...parsed, text }
    : { ok: false, lines: [`the config ${file} has errors:`, ...parsed.errors.map(e => `  ${e}`)], missing: false }
}

/**
 * `loadConfig`, then the view that the process asks for (`--virtual` as `flag`, else `TOOLSCRIPT_VIRTUAL`). The server and each
 * command that starts or calls a server read their config here, so none of them sees a server outside the view. A view that the
 * config does not have is an error: there is no way back to the whole config.
 */
export const loadViewConfig = (file: string, env: Env, platform: string, flags: readonly string[] = []): Loaded => {
  // Two names say two things, and the last one winning would be a silent choice.
  if (flags.length > 1)
    return { ok: false, lines: ['--virtual is given more than one time: give one name'], missing: false }
  const loaded = loadConfig(file, env, platform)
  const asked = askedVirtual(flags[0], env)
  if (!loaded.ok || asked === undefined) return loaded
  const config = narrowConfig(loaded.config, asked.name)
  if (config === undefined)
    return { ok: false, lines: [unknownViewText(asked, file, [...loaded.config.virtuals!.keys()])], missing: false }
  return { ...loaded, config, flat: loaded.config }
}

/** The config as a refusal names it: with its view, when one is in force. */
export const configOf = (config: Config, file: string): string =>
  config.virtual === undefined
    ? `the config ${file}`
    : `the virtual server ${config.virtual.name} of the config ${file}`

/**
 * The config `file` for a printed command, or undefined when it is the usual config. The person runs the command in a
 * terminal, without the flag or the TOOLSCRIPT_CONFIG of this process.
 */
export const otherConfig = (file: string, env: Env, platform: string, home: string): string | undefined => {
  const usual = configPath(undefined, { ...env, TOOLSCRIPT_CONFIG: undefined }, platform, home)
  return path.resolve(file) === path.resolve(usual) ? undefined : path.resolve(file)
}

/** The login command of a server of the config `file`. */
export const loginFor = (
  launch: Launch,
  file: string,
  env: Env,
  platform: string,
  home: string,
): ((key: ServerKey) => string) => {
  const other = otherConfig(file, env, platform, home)
  return key => loginCommand(launch, platform, key, other)
}
