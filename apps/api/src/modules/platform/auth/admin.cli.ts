// `make platform-admin ARGS="<command> --email <email> [--name <full name>]"` (S1-15h): the only
// way to create a Super Admin (no registration API) or reset one. Runs in the `platform-admin`
// compose service: the api's image and settings (spa_platform, PLATFORM_* keys; never migrator
// credentials) and logging driver `none`, so dockerd keeps none of what it prints (the one-time
// enrolment URI holds the TOTP secret) while the operator's terminal still shows it.
//   create --email E --name N   checks the email, name and that no such admin exists, prompts for
//                               the password twice, shows the enrolment URI once, asks for a code
//                               of it, then creates the admin;
//   reset-password --email E    checks the admin exists, prompts for the new password twice (or
//                               reads one line from a piped stdin), revokes every session;
//   reset-totp --email E        shows a new enrolment URI once, asks for a code, revokes every
//                               session.
// Passwords never come from arguments or the environment: hidden terminal input (control and
// escape sequences dropped, backspace edits, end of input refuses), or protected stdin (a pipe)
// for reset-password only. Enrolment needs a terminal. Output is fixed text and codes (a
// configuration error names variables only), never a password, code or secret.
// Exit codes: 0 done, 1 refused or failed, 2 usage or configuration.
import { parseArgs } from 'node:util';
import { PasswordService } from '../../auth/password.service.js';
import {
  ConfigError,
  loadApiConfig,
  withPlatformDatabase,
} from '../../../platform/config/config.module.js';
import { closeDatabase, openDatabase } from '../../../platform/db/index.js';
import { PlatformAuditWriter } from '../audit/platform-audit-writer.js';
import { AdminCommandError, AdminCommandService } from './admin-command.service.js';
import { ConfigPlatformKeyProvider } from './platform-key-provider.js';
import { TotpService } from './totp.service.js';

const USAGE =
  'usage: platform-admin create --email E --name N | reset-password --email E | reset-totp --email E';

/** Why the operator's input ended without an answer; each maps to fixed output. */
class InputError extends Error {
  override readonly name = 'InputError';
  constructor(readonly code: 'ABORTED' | 'MISMATCH' | 'INPUT_CLOSED') {
    super(code);
  }
}
const INPUT_MESSAGES: Record<InputError['code'], string> = {
  ABORTED: 'Đã hủy.',
  MISMATCH: 'Từ chối: hai lần nhập mật khẩu khác nhau',
  INPUT_CLOSED: 'Từ chối: đầu vào đã đóng trước khi nhập xong',
};

/** The one writer of operator text: the terminal (not a log), fixed messages and the URI only. */
function say(text: string): void {
  // eslint-disable-next-line output/no-process-write -- interactive operator CLI, not a log line
  process.stdout.write(`${text}\n`);
}

/** C0 controls, DEL and C1 controls: never part of a password or a code. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
/** An escape sequence (arrow keys, paste brackets, ...): CSI ... final byte, or ESC + one char. */
// eslint-disable-next-line no-control-regex -- matching terminal escape sequences is the point
const ESCAPE = /\u001b(\[[0-?]*[ -/]*[@-~]|[@-Z\\-_]|.)?/gu;

/** One line of hidden terminal input (no echo). Ctrl-C aborts; end of input refuses. */
function hidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  say(prompt);
  return new Promise((resolve, reject) => {
    let value: string[] = [];
    const done = (error?: InputError) => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.setRawMode(false);
      stdin.pause();
      if (error) reject(error);
      else resolve(value.join(''));
    };
    const onEnd = () => done(new InputError('INPUT_CLOSED'));
    const onData = (chunk: string) => {
      for (const ch of chunk.replace(ESCAPE, '')) {
        if (ch === '\u0003') return done(new InputError('ABORTED'));
        if (ch === '\u0004') return done(new InputError('INPUT_CLOSED')); // Ctrl-D
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u007f' || ch === '\b')
          value = value.slice(0, -1); // one code point
        else if (!CONTROL.test(ch)) value.push(ch);
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.resume();
  });
}

/** The first line of a piped stdin (protected input for automation); none: refused. */
async function pipedLine(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) text += String(chunk);
  const line = text.split(/\r?\n/, 1)[0];
  if (line === undefined || line === '') throw new InputError('INPUT_CLOSED');
  return line;
}

async function newPassword(): Promise<string> {
  if (!process.stdin.isTTY) return pipedLine();
  const first = await hidden('Mật khẩu mới (không hiện):');
  if ((await hidden('Nhập lại mật khẩu:')) !== first) throw new InputError('MISMATCH');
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

type Command =
  | { name: 'create'; email: string; fullName: string }
  | {
      name: 'reset-password' | 'reset-totp';
      email: string;
    };

/** The command, or undefined for bad usage (a password option is unknown, hence refused). */
function commandOf(): Command | undefined {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { email: { type: 'string' }, name: { type: 'string' } },
    });
    const [name, ...extra] = positionals;
    const { email, name: fullName } = values;
    if (extra.length > 0 || email === undefined) return undefined;
    if (name === 'create') return fullName === undefined ? undefined : { name, email, fullName };
    if ((name === 'reset-password' || name === 'reset-totp') && fullName === undefined) {
      return { name, email };
    }
  } catch {
    // unknown option or a missing value: bad usage
  }
  return undefined;
}

async function run(): Promise<number> {
  const command = commandOf();
  if (command === undefined) {
    say(USAGE);
    return 2;
  }
  if (command.name !== 'reset-password' && !process.stdin.isTTY) {
    say('Lệnh này cần terminal: mã TOTP được nhập tay.');
    return 2;
  }
  let service: AdminCommandService;
  try {
    const config = withPlatformDatabase(loadApiConfig());
    if (config.platformAuth === undefined) {
      say('Chưa cấu hình PLATFORM_* (khóa nền tảng): không thể quản lý Super Admin.');
      return 2;
    }
    const totp = new TotpService(new ConfigPlatformKeyProvider(config));
    openDatabase(undefined, config.database, config.platformDatabase);
    service = new AdminCommandService(new PasswordService(), totp, new PlatformAuditWriter());
  } catch (error) {
    // A ConfigError names variables only, never a value; anything else gets fixed text.
    say(`Cấu hình không hợp lệ${error instanceof ConfigError ? `: ${error.message}` : '.'}`);
    return 2;
  }
  try {
    if (command.name === 'create') {
      const id = await service.create(command, { password: newPassword, confirm });
      say(`Đã tạo Super Admin ${id}.`);
    } else {
      const result =
        command.name === 'reset-password'
          ? await service.resetPassword(command, newPassword)
          : await service.resetTotp(command, confirm);
      say(`Đã cập nhật; thu hồi ${result.revokedSessions} phiên.`);
    }
    return 0;
  } catch (error) {
    // Fixed codes only: a driver or crypto error text could carry input.
    if (error instanceof AdminCommandError)
      say(`Từ chối: ${[error.code, ...error.issues].join(' ')}`);
    else if (error instanceof InputError) say(INPUT_MESSAGES[error.code]);
    else say('Thất bại: lỗi nội bộ');
    return 1;
  } finally {
    await closeDatabase();
  }
}

process.exitCode = await run();
