import type { Pool } from 'pg';
import {
  encryptSecret,
  generateApiKey,
  generateWebhookSecret,
  hashApiKey,
} from '../security/crypto.js';
import { validateCallbackUrl } from '../security/url.js';

export interface ProjectRow {
  id: string;
  name: string;
  callback_url: string;
  allowed_types: string[];
  api_key_hash: string;
  webhook_secret_encrypted: string;
  enabled: boolean;
  created_at: Date;
}

export interface CreateProjectInput {
  name: string;
  callbackUrl: string;
  allowedTypes: string[];
  encryptionKey: string;
  allowPrivateCallbacks?: boolean;
}

export interface CreateProjectResult {
  project: ProjectRow;
  apiKey: string;
  webhookSecret: string;
}

export async function createProject(
  pool: Pool,
  input: CreateProjectInput
): Promise<CreateProjectResult> {
  const name = input.name.trim();
  if (!name) {
    throw new Error('Project name must not be empty');
  }
  if (input.allowedTypes.length === 0) {
    throw new Error('At least one allowed job type is required');
  }

  validateCallbackUrl(input.callbackUrl, input.allowPrivateCallbacks ?? false);

  const apiKey = generateApiKey();
  const webhookSecret = generateWebhookSecret();
  const apiKeyHash = hashApiKey(apiKey);
  const webhookSecretEncrypted = encryptSecret(webhookSecret, input.encryptionKey);

  const res = await pool.query<ProjectRow>(
    `INSERT INTO projects (name, callback_url, allowed_types, api_key_hash, webhook_secret_encrypted)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [name, input.callbackUrl, input.allowedTypes, apiKeyHash, webhookSecretEncrypted]
  );

  const project = res.rows[0];
  if (!project) {
    throw new Error('Failed to create project');
  }

  return { project, apiKey, webhookSecret };
}

export async function disableProject(
  pool: Pool,
  identifier: { id?: string; name?: string }
): Promise<ProjectRow> {
  const res = identifier.id
    ? await pool.query<ProjectRow>(
        'UPDATE projects SET enabled = FALSE WHERE id = $1 RETURNING *',
        [identifier.id]
      )
    : await pool.query<ProjectRow>(
        'UPDATE projects SET enabled = FALSE WHERE name = $1 RETURNING *',
        [identifier.name]
      );

  const project = res.rows[0];
  if (!project) {
    throw new Error('Project not found');
  }
  return project;
}

export async function rotateProjectApiKey(
  pool: Pool,
  identifier: { id?: string; name?: string }
): Promise<{ project: ProjectRow; apiKey: string }> {
  const apiKey = generateApiKey();
  const apiKeyHash = hashApiKey(apiKey);

  const res = identifier.id
    ? await pool.query<ProjectRow>(
        'UPDATE projects SET api_key_hash = $1 WHERE id = $2 RETURNING *',
        [apiKeyHash, identifier.id]
      )
    : await pool.query<ProjectRow>(
        'UPDATE projects SET api_key_hash = $1 WHERE name = $2 RETURNING *',
        [apiKeyHash, identifier.name]
      );

  const project = res.rows[0];
  if (!project) {
    throw new Error('Project not found');
  }
  return { project, apiKey };
}
