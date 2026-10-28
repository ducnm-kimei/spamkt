// `make platform-admin ARGS="create --email E --name N" | "reset-password --email E" |
// "reset-totp --email E"` (S1-15h): the only way to create or reset a Super Admin, in the
// `platform-admin` compose service (api image and settings, no migrator credentials, logging driver
// `none`: the one-time enrolment URI holds the TOTP secret and must never reach dockerd's logs).
// Passwords never come from arguments or the environment: hidden terminal input (controls and
// escape sequences dropped, end of input refuses) or, for reset-password only, one line of piped
// stdin. Enrolment needs a terminal. Output is fixed text and codes (a configuration error names
// variables only). Exit codes: 0 done, 1 refused or failed, 2 usage or configuration.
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

/** The one writer of operator text (the terminal, not a log). */
function say(text: string): void {
  // eslint-disable-next-line output/no-process-write -- interactive operator CLI, not a log line
  process.stdout.write(`${text}\n`);
}

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
/** An escape sequence (arrow keys, paste brackets, ...): CSI ... final byte, or ESC + one char. */
// eslint-disable-next-line no-control-regex -- matching terminal escape sequences is the point
const ESCAPE = /\u001b(\[[0-?]*[ -/]*[@-~]|[@-Z\\-_]|.)?/gu;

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
    return undefined; // an unknown option (--password too) or a missing value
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
