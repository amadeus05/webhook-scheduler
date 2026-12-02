import { execFile } from 'node:child_process';
import { access, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const assetDir = new URL('../src/api/assets/', import.meta.url);
const fonts = ['Gilroy-Light.otf', 'Gilroy-ExtraBold.otf'];
const run = promisify(execFile);
const installed = await Promise.all(fonts.map(name => access(new URL(name, assetDir)).then(() => true, () => false)));

if (installed.every(Boolean)) process.exit(0);

const tempDir = await mkdtemp(join(tmpdir(), 'schedule-gilroy-'));
const archive = join(tempDir, 'Gilroy-FREE.zip');
try {
  const response = await fetch('https://www.tinkov.info/downloads/Gilroy-FREE.zip', { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  await writeFile(archive, Buffer.from(await response.arrayBuffer()));

  for (const name of fonts) {
    const member = `Gilroy-FREE/${name}`;
    const command = process.platform === 'win32' ? 'tar' : 'unzip';
    const args = process.platform === 'win32' ? ['-xOf', archive, member] : ['-p', archive, member];
    const { stdout } = await run(command, args, { encoding: 'buffer' });
    if (stdout.subarray(0, 4).toString() !== 'OTTO') throw new Error(`Invalid font file: ${name}`);
    await writeFile(new URL(name, assetDir), stdout);
  }
  console.log('Installed Gilroy Light and ExtraBold from the designer’s website.');
} catch (error) {
  console.warn(`Gilroy installation failed. The admin panel will use fallback fonts. ${error.message}`);
} finally {
  await rm(archive, { force: true });
  await rmdir(tempDir);
}
