import readline from 'node:readline';

const isTTY = Boolean(process.stdout.isTTY);
const useColor = isTTY && !process.env.NO_COLOR;

const wrap = (code) => (text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : String(text));

export const c = {
  bold: wrap('1'),
  dim: wrap('2'),
  green: wrap('32'),
  yellow: wrap('33'),
  red: wrap('31'),
  cyan: wrap('36'),
  blue: wrap('34'),
};

export function header(title) {
  console.log('');
  console.log(c.bold(c.cyan(`── ${title} ──`)));
}

export function ok(msg) {
  console.log(`  ${c.green('✓')} ${msg}`);
}

export function warn(msg) {
  console.log(`  ${c.yellow('!')} ${msg}`);
}

export function fail(msg) {
  console.log(`  ${c.red('✗')} ${msg}`);
}

export function info(msg) {
  console.log(`  ${c.dim('·')} ${msg}`);
}

/**
 * Simple prompt line helper that works in both interactive TTY and piped stdin.
 */
function readPlainLine(promptText) {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: process.stdin.isTTY,
    });

    let settled = false;
    rl.once('SIGINT', () => {
      if (settled) return;
      settled = true;
      rl.close();
      process.stdout.write('\n');
      reject(new Error('Setup cancelled by user.'));
    });

    rl.question(promptText, (answer) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(answer);
    });
  });
}

export async function askText(label, { defaultValue, validate, allowEmpty = false } = {}) {
  const hint = defaultValue !== undefined && defaultValue !== '' ? ` ${c.dim(`(${defaultValue})`)}` : '';
  while (true) {
    const raw = await readPlainLine(`  ${label}${hint}: `);
    const value = raw.trim() || (defaultValue ?? '');
    if (!value && !allowEmpty) {
      warn('Please enter a value.');
      continue;
    }
    if (validate) {
      const error = validate(value);
      if (error) {
        warn(error);
        continue;
      }
    }
    return value;
  }
}

export async function askConfirm(label, defaultYes = true) {
  const hint = defaultYes ? 'Y/n' : 'y/N';
  while (true) {
    const raw = (await readPlainLine(`  ${label} ${c.dim(`[${hint}]`)}: `)).trim().toLowerCase();
    if (!raw) return defaultYes;
    if (raw === 'y' || raw === 'yes') return true;
    if (raw === 'n' || raw === 'no') return false;
    warn('Please answer y or n.');
  }
}

export async function askSelect(label, options, defaultIndex = 0) {
  console.log(`  ${c.bold(label)}`);
  options.forEach((opt, idx) => {
    const marker = idx === defaultIndex ? c.cyan('>') : ' ';
    const defTag = idx === defaultIndex ? c.dim(' [default]') : '';
    console.log(`  ${marker} ${c.bold(`${idx + 1})`)} ${opt.title}${defTag}`);
    if (opt.description) {
      console.log(`       ${c.dim(opt.description)}`);
    }
  });

  while (true) {
    const raw = (await readPlainLine(`  Choose ${c.dim(`[1-${options.length}, Enter=${defaultIndex + 1}]`)}: `)).trim();
    if (!raw) return options[defaultIndex].value;
    const num = Number.parseInt(raw, 10);
    if (Number.isInteger(num) && num >= 1 && num <= options.length) {
      return options[num - 1].value;
    }
    warn(`Enter a number between 1 and ${options.length}.`);
  }
}

/**
 * Masked secret input that prints `*` per character in TTY raw mode
 * (supports backspace, Ctrl+U, paste, and Ctrl+C). Falls back to plain line
 * if stdin is not a TTY.
 */
export async function askSecret(label, { allowEmpty = false, existingHint } = {}) {
  const hint = existingHint ? ` ${c.dim(`(Enter to keep existing ${existingHint})`)}` : '';
  const promptText = `  ${label}${hint}: `;

  if (!process.stdin.isTTY) {
    const raw = await readPlainLine(promptText);
    const val = raw.trim();
    if (!val && !allowEmpty && !existingHint) {
      throw new Error(`Missing required secret: ${label}`);
    }
    return val;
  }

  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    const prevRaw = stdin.isRaw;

    let value = '';
    stdout.write(promptText);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(Boolean(prevRaw));
      stdin.pause();
    };

    const onData = (chunk) => {
      // Handle bracketed paste markers if terminal wraps pasted secrets.
      const cleaned = chunk.replace(/\x1b\[200~|\x1b\[201~/g, '');

      for (const ch of cleaned) {
        if (ch === '\r' || ch === '\n') {
          stdout.write('\n');
          const trimmed = value.trim();
          if (!trimmed && !allowEmpty && !existingHint) {
            value = '';
            stdout.write(`  ${c.yellow('!')} Value cannot be empty.\n`);
            stdout.write(promptText);
            return;
          }
          cleanup();
          resolve(trimmed);
          return;
        }
        if (ch === '\x03') {
          // Ctrl+C
          stdout.write('\n');
          cleanup();
          reject(new Error('Setup cancelled by user.'));
          return;
        }
        if (ch === '\x7f' || ch === '\b') {
          // Backspace
          if (value.length > 0) {
            value = value.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        if (ch === '\x15') {
          // Ctrl+U clears current line
          while (value.length > 0) {
            value = value.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        // Ignore control chars & escape sequences
        if (ch.charCodeAt(0) < 32) {
          continue;
        }
        value += ch;
        stdout.write('*');
      }
    };

    stdin.on('data', onData);
  });
}

export async function waitForEnter(message = 'Press Enter when ready to continue') {
  if (!process.stdin.isTTY) return;
  await readPlainLine(`  ${c.cyan(message)}... `);
}
