// @vitest-environment node
// A plain .json Flow is served by host:read-file-at-path only when the user
// put THAT file in play (OS open, drop, dialog) and its content is a Flow —
// never because it sits under a library root or a granted folder.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { app } from './_electron-stub.js';
import {
  grantReadDir,
  grantReadPath,
  isFileGranted,
  isReadAllowed,
  resetReadScopeForTests,
  setLibraryRoots,
} from '../../apps/desktop/src/read-scope.js';
import { looksLikeFlowJson, readGrantedFlowJson } from '../../apps/desktop/src/flow-json.js';

const enc = (v: unknown) => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));
const deps = {
  isFileGranted,
  size: async (p: string) => (await fs.stat(p)).size,
  read: async (p: string) => new Uint8Array(await fs.readFile(p)),
};

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-flowjson-'));
  (app as { __userData: string }).__userData = dir;
  resetReadScopeForTests();
});
afterEach(async () => {
  resetReadScopeForTests();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('looksLikeFlowJson', () => {
  it('accepts Flowline rounds and CardMirror wrappers', () => {
    expect(looksLikeFlowJson(enc({ flows: [] }))).toBe(true);
    expect(looksLikeFlowJson(enc({ round: { flows: [{}] } }))).toBe(true);
    expect(looksLikeFlowJson(enc({ kind: 'cardmirror-flow', version: 1, round: {} }))).toBe(true);
  });
  it('refuses anything else', () => {
    expect(looksLikeFlowJson(enc({ name: 'package', dependencies: {} }))).toBe(false);
    expect(looksLikeFlowJson(enc({ kind: 'other', flows: [] }))).toBe(false);
    expect(looksLikeFlowJson(enc('[1,2]'))).toBe(false);
    expect(looksLikeFlowJson(enc('not json'))).toBe(false);
    expect(looksLikeFlowJson(new Uint8Array())).toBe(false);
  });
});

describe('readGrantedFlowJson', () => {
  it('serves a Flow .json the user opened (exact file grant)', async () => {
    const file = path.join(dir, 'round.json');
    await fs.writeFile(file, JSON.stringify({ flows: [] }));
    grantReadPath(file);
    expect(await readGrantedFlowJson(file, deps)).not.toBeNull();
  });

  it('denies a Flow .json that only sits under a library root or granted folder', async () => {
    const file = path.join(dir, 'round.json');
    await fs.writeFile(file, JSON.stringify({ flows: [] }));
    setLibraryRoots([dir]);
    grantReadDir(dir);
    expect(await isReadAllowed(file)).toBe(true);
    expect(await isFileGranted(file)).toBe(false);
    expect(await readGrantedFlowJson(file, deps)).toBeNull();
  });

  it('denies a granted .json that is not a Flow, and non-.json paths', async () => {
    const file = path.join(dir, 'settings.json');
    await fs.writeFile(file, JSON.stringify({ secret: 'x' }));
    grantReadPath(file);
    expect(await readGrantedFlowJson(file, deps)).toBeNull();
    const doc = path.join(dir, 'a.cmflow');
    await fs.writeFile(doc, JSON.stringify({ flows: [] }));
    grantReadPath(doc);
    expect(await readGrantedFlowJson(doc, deps)).toBeNull();
  });
});
