import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const compose = readFileSync('compose.yaml', 'utf8');

describe('compose.yaml', () => {
  it('counts the database healthy only once it accepts TCP connections, not just its socket', () => {
    // On a new volume the image first runs a socket-only server; a socket check passes too early.
    expect(compose).toMatch(/pg_isready -h 127\.0\.0\.1 -U myexpenses -d myexpenses/);
  });

  it('publishes the database and pgAdmin on loopback only', () => {
    expect(compose).toContain('"127.0.0.1:5432:5432"');
    expect(compose).toContain('"127.0.0.1:5050:80"');
  });
});
