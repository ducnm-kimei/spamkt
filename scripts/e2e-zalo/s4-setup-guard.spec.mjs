// DEV/TEST ONLY (S4-16f): temporary browser-suite guard until S4-16g adds the booking-flow spec.
// It consumes and validates the driver's one-time handoff, including every password-bearing staff
// record, without printing credentials or making a real service call.
import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from '@playwright/test';

const CONTROL_DIR = '/zalodata/scripted-zca';
const HANDOFF_DIR = `${CONTROL_DIR}/e2e/`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isPerson = (person) =>
  typeof person?.login === 'string' &&
  person.login.length > 0 &&
  typeof person.password === 'string' &&
  person.password.length > 0 &&
  typeof person.userId === 'string' &&
  UUID.test(person.userId) &&
  typeof person.name === 'string' &&
  person.name.length > 0;

function takeHandoff() {
  const file = process.env.E2E_S4_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error('E2E_S4_HANDOFF must be a file under the e2e handoff directory');
  let tenantId = '';
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof data?.tenantId === 'string' && UUID.test(data.tenantId)) tenantId = data.tenantId;
    const valid =
      UUID.test(tenantId) &&
      typeof data.host === 'string' &&
      /^[a-z0-9.-]+$/.test(data.host) &&
      typeof data.accountId === 'string' &&
      UUID.test(data.accountId) &&
      typeof data.owner?.login === 'string' &&
      data.owner.login.length > 0 &&
      typeof data.owner.password === 'string' &&
      data.owner.password.length > 0 &&
      isPerson(data.manager) &&
      isPerson(data.saleA) &&
      isPerson(data.ktv) &&
      typeof data.serviceName === 'string' &&
      data.serviceName.length > 0 &&
      typeof data.endpointHash === 'string' &&
      /^[0-9a-f]{16}$/.test(data.endpointHash);
    if (!valid) throw new Error('invalid');
    return data;
  } catch {
    throw new Error('e2e-zalo: the S4 handoff file is missing or invalid');
  } finally {
    rmSync(file, { force: true });
    if (tenantId) rmSync(`${CONTROL_DIR}/allow/${tenantId}`, { force: true });
  }
}

test('S4 setup handoff is valid and consumed', async () => {
  await test.step('s4-setup', async () => {
    try {
      takeHandoff();
    } catch {
      console.log('e2e-zalo: FAILED at s4-setup');
      throw new Error('e2e-zalo: S4 setup handoff failed validation');
    }
    console.log('e2e-zalo: ok s4-setup');
  });
  console.log('e2e-zalo: PASSED');
});
