import { createPool } from './db/pool.js';
import {
  createProject,
  disableProject,
  rotateProjectApiKey,
} from './services/projects.js';

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function printUsage(): void {
  console.log(`Usage:
  cli create-project --name <name> --callback-url <https-url> --types <type1,type2>
  cli disable-project (--name <name> | --id <uuid>)
  cli rotate-key (--name <name> | --id <uuid>)`);
}

async function main(): Promise<void> {
  const [, , command, ...args] = process.argv;
  if (!command || command === '--help' || command === '-h') {
    printUsage();
    return;
  }

  const databaseUrl = process.env['DATABASE_URL'];
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required');
  }
  const pool = createPool(databaseUrl);

  try {
    if (command === 'create-project') {
      const name = getArg(args, '--name');
      const callbackUrl = getArg(args, '--callback-url');
      const typesRaw = getArg(args, '--types');
      const encryptionKey = process.env['WEBHOOK_SECRET_ENCRYPTION_KEY'];

      if (!name || !callbackUrl || !typesRaw) {
        throw new Error('Missing required flags: --name, --callback-url, --types');
      }
      if (!encryptionKey) {
        throw new Error('WEBHOOK_SECRET_ENCRYPTION_KEY environment variable is required');
      }

      const allowedTypes = typesRaw
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length > 0);

      const { project, apiKey, webhookSecret } = await createProject(pool, {
        name,
        callbackUrl,
        allowedTypes,
        encryptionKey,
      });

      console.log('Project created successfully.');
      console.log(`ID:             ${project.id}`);
      console.log(`Name:           ${project.name}`);
      console.log(`Callback URL:   ${project.callback_url}`);
      console.log(`Allowed Types:  ${project.allowed_types.join(', ')}`);
      console.log('');
      console.log('Save these credentials now. They will NOT be shown again:');
      console.log(`API Key:        ${apiKey}`);
      console.log(`Webhook Secret: ${webhookSecret}`);
    } else if (command === 'disable-project') {
      const id = getArg(args, '--id');
      const name = getArg(args, '--name');
      if (!id && !name) {
        throw new Error('Either --id or --name is required');
      }
      const project = await disableProject(pool, id ? { id } : { name: name! });
      console.log(`Project disabled: ${project.name} (${project.id})`);
    } else if (command === 'rotate-key') {
      const id = getArg(args, '--id');
      const name = getArg(args, '--name');
      if (!id && !name) {
        throw new Error('Either --id or --name is required');
      }
      const { project, apiKey } = await rotateProjectApiKey(
        pool,
        id ? { id } : { name: name! }
      );
      console.log(`API key rotated for project: ${project.name} (${project.id})`);
      console.log('Save this new API key now. It will NOT be shown again:');
      console.log(`API Key: ${apiKey}`);
    } else {
      printUsage();
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error('CLI error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
