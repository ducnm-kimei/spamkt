import { S3Client } from '@aws-sdk/client-s3';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { MediaStorage } from '../../src/platform/storage/media-storage.js';

export function mediaStorageFixture() {
  const config = loadApiConfig(
    { ...process.env, NODE_ENV: 'test' },
    { scrubSecrets: false },
  ).storage;
  if (!config || config.bucket !== 'spamkt-test')
    throw new Error('media tests require tools storage bucket spamkt-test');
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: true,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey() },
  });
  return { storage: new MediaStorage(config, 'test'), client, bucket: config.bucket };
}
