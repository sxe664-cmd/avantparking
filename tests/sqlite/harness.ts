import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, closeDatabase, transactionAcrossProperties, type Tx } from '../../lib/sqlite';

export function startDatabase() {
  const directory = mkdtempSync(join(tmpdir(), 'avant-sqlite-'));
  const file = join(directory, 'parking.db');
  openDatabase(file);
  transactionAcrossProperties(tx => {
    tx.query(`INSERT INTO main.properties(id,slug,name,timezone,created_at)
      VALUES (1,'sense28','Sense28','America/New_York',$1)`, [tx.now]);
    tx.query(`INSERT INTO main.settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,timezone)
      VALUES (1,1,20,300,2000,'America/New_York')`);
    seedOtherProperties(tx);
  });
  return { file, stop() { closeDatabase(); rmSync(directory, { recursive: true, force: true }); } };
}

export function seedOtherProperties(tx: Tx) {
  for (const id of [101, 102, 103]) {
    tx.query('INSERT INTO main.properties(id,slug,name,timezone,created_at) VALUES ($1,$2,$3,$4,$5)',
      [id, `other-${id}`, `Other ${id}`, 'America/Los_Angeles', tx.now]);
    tx.query(`INSERT INTO main.settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,timezone) VALUES ($1,$1,1,300,2000,'America/Los_Angeles')`,
      [id]);
    const end = new Date(Date.parse(tx.now) + 20 * 60_000).toISOString();
    tx.query(`INSERT INTO main.permits(id,code,plate,make,email,mode,status,source,starts_at,ends_at,created_at,property_id)
      VALUES ($1,$1,'ABC123','Test','guest@example.com','hourly','active','manual',$2,$3,$2,$4)`, [`permit-${id}`, tx.now, end, id]);
    tx.query(`INSERT INTO main.orders(id,permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,paid_at,created_at,property_id)
      VALUES ($1,$2,'initial','offline',1,'hourly',300,300,$3,'paid',$4,$4,$5)`, [`order-${id}`, `permit-${id}`, end, tx.now, id]);
    tx.query(`INSERT INTO main.notifications(id,permit_id,kind,dedupe_key,next_attempt_at,created_at,property_id)
      VALUES ($1,$2,'expiring',$3,$4,$4,$5)`, [`notification-${id}`, `permit-${id}`, `other-property:permit-${id}`, tx.now, id]);
  }
}
