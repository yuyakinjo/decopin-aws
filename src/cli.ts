#!/usr/bin/env bun
/** `aws` の入口 */
import { ArgumentParser, type Action, type Parsed } from './argparse.ts';
import { selectProtocol } from './client.ts';
import { commandNames, commandsOf } from './commands.ts';
import { readIni, Settings, type Environment } from './config.ts';
import { dataName, loadService, UPSTREAM_VERSION } from './data.ts';
import { CliError, EXIT, Unsupported } from './errors.ts';
import { autoPrompt, GLOBAL_ACTIONS, resolveGlobals, VersionRequested, type Globals } from './globals.ts';
import { formatOptions, runOperation, UnknownOptions, USER_AGENT, type Session } from './operation.ts';
import { reportError } from './output/error.ts';
import { fileSink, type Io } from './output/stream.ts';

const UNSAFE = 'DECOPIN_AWS_UNSAFE';

export async function main(args: string[], io: Io): Promise<number> {
  let settings = new Settings(io.env);
  let globals: Globals | null = null;
  try {
    void settings.config; // 設定ファイルが壊れていれば、何より先に止まる
    if (autoPrompt(args, settings) !== 'off') throw new Unsupported('対話で引数を尋ねる機能 (--cli-auto-prompt)');

    const { values, rest } = parseCommand('command', commandNames(), GLOBAL_ACTIONS, args);
    globals = resolveGlobals(values);
    settings = new Settings(io.env, globals.profile);
    if (values.get('debug')) io.stderr.write('decopin-aws: --debug の記録はまだ出しません\n');
    const command = values.get('command') as string | null;
    if (values.get('help') || command === null || command === 'help') throw new Unsupported('help');
    await runCommand(command, rest, { globals, settings, io });
    await io.stderr.flush();
    return EXIT.ok;
  } catch (error) {
    if (error instanceof VersionRequested) {
      io.stdout.write(`${USER_AGENT} (aws-cli ${UPSTREAM_VERSION} の置き換え。未検証)\n`);
      await io.stdout.flush();
      return EXIT.ok;
    }
    if (!(error instanceof Error)) throw error;
    if (error instanceof UnknownOptions) io.stderr.write(error.usage);
    return reportError(error, io.stderr, {
      explicitFormat: globals?.errorFormat ?? null,
      settings,
      format: formatOptions(globals?.color ?? 'auto', io, false),
    });
  }
}

/** 名前を 1 つ読む。名前が無くても、`--help` があれば説明を求めている */
function parseCommand(dest: string, names: string[], actions: Action[], args: string[]): Parsed {
  const parser = (nargs: null | '?') =>
    new ArgumentParser([
      ...actions,
      { flag: null, dest, nargs, required: nargs === null, choices: [...names, 'help'] },
    ]);
  try {
    return parser(null).parse(args);
  } catch (error) {
    if (!(error instanceof CliError) || !args.includes('--help')) throw error;
    const parsed = parser('?').parse(args);
    if (!parsed.values.get('help')) throw error;
    return parsed;
  }
}

async function runCommand(command: string, args: string[], session: Session): Promise<void> {
  const { env } = session.settings;
  rejectAliases(command, args[0], env);
  const commands = commandsOf(command);
  if (!commands.some((entry) => entry.kind.startsWith('model'))) throw new Unsupported(`aws ${command}`);
  const names = [...new Set(commands.map((entry) => entry.id.split('/')[1]!))];
  const { values, rest } = parseCommand('operation', names, [], args);
  const name = values.get('operation') as string;
  if (name === 'help') throw new Unsupported('help');

  const entry = commands.find((candidate) => candidate.id === `${command}/${name}`);
  const service = entry?.kind === 'model' ? loadService(dataName(command)) : null;
  if (!entry || !service || !selectProtocol(service.model)) throw new Unsupported(`aws ${command} ${name}`);
  if (env[UNSAFE] !== '1') {
    throw new CliError(
      `aws ${command} ${name} は、本物の aws と同じ動きをするかをまだ確かめていません。承知の上で使うなら ${UNSAFE}=1 を設定してください`,
    );
  }
  await runOperation(command, entry.operation!, rest, session);
}

/** 利用者が付けた別名。同じ名前のコマンドを黙って動かさない */
function rejectAliases(command: string, operation: string | undefined, env: Environment): void {
  const aliases = readIni('~/.aws/cli/alias', env);
  if (aliases?.get('toplevel')?.has(command) || (operation && aliases?.get(`command ${command}`)?.has(operation))) {
    throw new Unsupported('別名 (~/.aws/cli/alias)');
  }
}

if (import.meta.main) {
  process.on('SIGINT', () => {
    process.stdout.write('\n');
    process.exit(EXIT.interrupted);
  });
  process.exitCode = await main(process.argv.slice(2), {
    env: process.env,
    stdout: fileSink(() => Bun.stdout.writer()),
    stderr: fileSink(() => Bun.stderr.writer()),
    tty: process.stdout.isTTY === true,
    columns: process.stdout.columns || 80,
  });
}
