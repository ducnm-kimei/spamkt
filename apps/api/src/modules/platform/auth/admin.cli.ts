// `make platform-admin ARGS="<command> --email <email> [--name <full name>]"` (S1-15h): the only
// way to create a Super Admin (no registration API) or reset one, run inside the api container
// with the api's own settings (spa_platform, platform keys; never migrator credentials):
//   create --email E --name N   prompts for the password twice, shows the enrolment URI once,
//                               asks for a code of it, then creates the admin;
//   reset-password --email E    prompts for the new password twice (or reads one line from a
//                               piped stdin), revokes every session;
//   reset-totp --email E        shows a new enrolment URI once, asks for a code, revokes every
//                               session.
// Passwords never come from arguments or the environment: hidden terminal input, or protected
// stdin (a pipe) for reset-password only. Enrolment needs a terminal: the URI goes to the
// operator's screen only, never to a log. Output is fixed text and codes, never a password, code
// or secret. Exit codes: 0 done, 1 refused or failed, 2 usage or configuration.
import { parseArgs } from 'node:util';
import { PasswordService } from '../../auth/password.service.js';
import { loadApiConfig, withPlatformDatabase } from '../../../platform/config/config.module.js';
import { closeDatabase, openDatabase } from '../../../platform/db/index.js';
import { PlatformAuditWriter } from '../audit/platform-audit-writer.js';
import { AdminCommandError, AdminCommandService } from './admin-command.service.js';
import { ConfigPlatformKeyProvider } from './platform-key-provider.js';
import { TotpService } from './totp.service.js';

const USAGE =
  'usage: platform-admin create --email E --name N | reset-password --email E | reset-totp --email E';

/** The one writer of operator text: the terminal (not a log), fixed messages and the URI only. */
function say(text: string): void {
  // eslint-disable-next-line output/no-process-write -- interactive operator CLI, not a log line
  process.stdout.write(`${text}\n`);
}

/** One line of hidden terminal input (no echo); Ctrl-C aborts. */
function hidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  say(prompt);
  return new Promise((resolve, reject) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (error?: Error) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\u0003') return done(new Error('aborted'));
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u007f' || ch === '\b') value = [...value].slice(0, -1).join('');
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/** The first line of a piped stdin (protected input for automation). */
async function pipedLine(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) text += String(chunk);
  return text.split(/\r?\n/, 1)[0] ?? '';
}

async function newPassword(): Promise<string> {
  if (!process.stdin.isTTY) return pipedLine();
  const first = await hidden('Mật khẩu mới (không hiện):');
  if ((await hidden('Nhập lại mật khẩu:')) !== first) throw new Error('mismatch');
  return first;
}

/** Shows the enrolment URI once, then asks for a code of it. */
const confirm = async ({ uri, attempt }: { uri: string; attempt: number }) => {
  if (attempt === 1) {
    say('Quét URI này bằng ứng dụng xác thực (chỉ hiện một lần, không lưu):');
    say(uri);
  }
  return hidden(`Mã 6 số từ ứng dụng (lần ${attempt}):`);
};

async function run(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: { email: { type: 'string' }, name: { type: 'string' } },
    });
  } catch {
    say(USAGE);
    return 2;
  }
  const [command, ...extra] = parsed.positionals;
  const { email, name } = parsed.values;
  const interactive = command === 'create' || command === 'reset-totp';
  if (
    extra.length > 0 ||
    email === undefined ||
    !['create', 'reset-password', 'reset-totp'].includes(command ?? '') ||
    (command === 'create') !== (name !== undefined)
  ) {
    say(USAGE);
    return 2;
  }
  if (interactive && !process.stdin.isTTY) {
    say('Lệnh này cần terminal (docker compose run cấp TTY): mã TOTP được nhập tay.');
    return 2;
  }
  let config;
  try {
    config = withPlatformDatabase(loadApiConfig());
  } catch (error) {
    say(`Cấu hình không hợp lệ: ${error instanceof Error ? error.message : 'unknown'}`);
    return 2;
  }
  if (config.platformAuth === undefined) {
    say('Chưa cấu hình PLATFORM_* (khóa nền tảng): không thể quản lý Super Admin.');
    return 2;
  }
  openDatabase(undefined, config.database, config.platformDatabase);
  const service = new AdminCommandService(
    new PasswordService(),
    new TotpService(new ConfigPlatformKeyProvider(config)),
    new PlatformAuditWriter(),
  );
  try {
    if (command === 'create') {
      const password = await newPassword();
      const id = await service.create({ email, fullName: name!, password }, confirm);
      say(`Đã tạo Super Admin ${id}.`);
    } else {
      const result =
        command === 'reset-password'
          ? await service.resetPassword({ email, password: await newPassword() })
          : await service.resetTotp({ email }, confirm);
      say(`Đã cập nhật; thu hồi ${result.revokedSessions} phiên.`);
    }
    return 0;
  } catch (error) {
    // Fixed codes only: a driver or crypto error text could carry input.
    if (error instanceof AdminCommandError) {
      say(`Từ chối: ${[error.code, ...error.issues].join(' ')}`);
    } else if (error instanceof Error && ['mismatch', 'aborted'].includes(error.message)) {
      say(error.message === 'mismatch' ? 'Từ chối: hai lần nhập mật khẩu khác nhau' : 'Đã hủy.');
    } else say('Thất bại: lỗi nội bộ');
    return 1;
  } finally {
    await closeDatabase();
  }
}

process.exitCode = await run();
