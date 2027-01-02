import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import { type Header, pack } from 'tar-stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateCatalogTree } from './catalog-tree.js';
import {
  acquireRemoteEcosystemSkill,
  checkEcosystemSkillUpdate,
} from './skill-ecosystem-source.js';
import { SkillSourceInputError } from './skill-source.js';

const header = Buffer.from(
  '\uFEFF---\r\nname: Plain Skill\r\ndescription: Keep original bytes.\r\n---\r\nRead references/data.bin.\r\n'
);
// Real Unix ZIP fixtures produced by Python's standard zipfile writer, without a test-time tool.
const zip = Buffer.from(
  'UEsDBBQAAAAIAAAAIQCnBx0TWwAAAF4AAAAaAAAAcmVwby9za2lsbHMvcGxhaW4vU0tJTEwubWQdy7ENgCAQBdCehB1uAbRnBRujE5zwNRfxNEDjbBaO5Aoa65f3XLdzzhrlDZ76xKI0rpKSNRElZDmq7OqpAw7asyyinGg6K0pjzV8HcKSMGRkaUNrIlZtJ9PMXUEsDBBQAAAAIAAAAIQAAAAAAAgAAAAAAAAAYAAAAcmVwby9za2lsbHMvcGxhaW4vZW1wdHkvAwBQSwMEFAAAAAgAAAAhADZ2OOkaAAAAGAAAABgAAAByZXBvL3NraWxscy9wbGFpbi9ydW4uc2hTVtRPyszTL87gSk3OyFdILC3JyC9KTeECAFBLAwQUAAAACAAAACEAiAyeTAcAAAAFAAAAJQAAAHJlcG8vc2tpbGxzL3BsYWluL3JlZmVyZW5jZXMvZGF0YS5iaW5j+M/IywUAUEsBAhQDFAAAAAgAAAAhAKcHHRNbAAAAXgAAABoAAAAAAAAAAAAAAKSBAAAAAHJlcG8vc2tpbGxzL3BsYWluL1NLSUxMLm1kUEsBAhQDFAAAAAgAAAAhAAAAAAACAAAAAAAAABgAAAAAAAAAAAAAAO1BkwAAAHJlcG8vc2tpbGxzL3BsYWluL2VtcHR5L1BLAQIUAxQAAAAIAAAAIQA2djjpGgAAABgAAAAYAAAAAAAAAAAAAADpgcsAAAByZXBvL3NraWxscy9wbGFpbi9ydW4uc2hQSwECFAMUAAAACAAAACEAiAyeTAcAAAAFAAAAJQAAAAAAAAAAAAAApIEbAQAAcmVwby9za2lsbHMvcGxhaW4vcmVmZXJlbmNlcy9kYXRhLmJpblBLBQYAAAAABAAEACcBAABlAQAAAAA=',
  'base64'
);
const unsafeZip = Buffer.from(
  'UEsDBBQAAAAIAGIeUV16SNOCPwAAAD8AAAAOAAAAc2tpbGwvU0tJTEwubWTT1dXlykvMTbVSCE5MS+VKSS1OLsosKMnMzwOKpOakJpcolGRkFisUJCZnJ6an6nHpAjU4lpZk5BelpuhxAQBQSwMEFAAAAAgAYh5RXYqo6mwyAAAAMQAAAA4AAAAuLi9vdXRzaWRlLnR4dAvNK05MS1VILErOyCxLVShILMlQyC8tKc5MSVUoyUhVKE7NSU0uSU0ByiRnJ6an6gEAUEsBAhQDFAAAAAgAYh5RXXpI04I/AAAAPwAAAA4AAAAAAAAAAAAAAIABAAAAAHNraWxsL1NLSUxMLm1kUEsBAhQDFAAAAAgAYh5RXYqo6mwyAAAAMQAAAA4AAAAAAAAAAAAAAIABawAAAC4uL291dHNpZGUudHh0UEsFBgAAAAACAAIAeAAAAMkAAAAAAA==',
  'base64'
);
// Invalid UTF-8 in both stored ZIP filename records; payload bytes and CRC remain valid.
const malformedNameZip = Buffer.from(
  'UEsDBBQAAAAIAIkgUV16SNOCPwAAAD8AAAAOAAAAc2tpbGwvU0tJTEwubWTT1dXlykvMTbVSCE5MS+VKSS1OLsosKMnMzwOKpOakJpcolGRkFisUJCZnJ6an6nHpAjU4lpZk5BelpuhxAQBQSwMEFAAACAgAiSBRXaEznCESAAAAEAAAAA4AAABvdXRzaWRlL/+pLnR4dPNOTS1QKEgsyVBIqixJLdYDAFBLAQIUAxQAAAAIAIkgUV16SNOCPwAAAD8AAAAOAAAAAAAAAAAAAACAAQAAAABza2lsbC9TS0lMTC5tZFBLAQIUAxQAAAgIAIkgUV2hM5whEgAAABAAAAAOAAAAAAAAAAAAAACAAWsAAABvdXRzaWRlL/+pLnR4dFBLBQYAAAAAAgACAHgAAACpAAAAAAA=',
  'base64'
);
const duplicateZip = Buffer.from(
  'UEsDBBQAAAAIAAAAIQCnBx0TWwAAAF4AAAAIAAAAU0tJTEwubWQdy7ENgCAQBdCehB1uAbRnBRujE5zwNRfxNEDjbBaO5Aoa65f3XLdzzhrlDZ76xKI0rpKSNRElZDmq7OqpAw7asyyinGg6K0pjzV8HcKSMGRkaUNrIlZtJ9PMXUEsDBBQAAAAIAAAAIQCnBx0TWwAAAF4AAAAIAAAAU0tJTEwubWQdy7ENgCAQBdCehB1uAbRnBRujE5zwNRfxNEDjbBaO5Aoa65f3XLdzzhrlDZ76xKI0rpKSNRElZDmq7OqpAw7asyyinGg6K0pjzV8HcKSMGRkaUNrIlZtJ9PMXUEsBAhQDFAAAAAgAAAAhAKcHHRNbAAAAXgAAAAgAAAAAAAAAAAAAAKSBAAAAAFNLSUxMLm1kUEsBAhQDFAAAAAgAAAAhAKcHHRNbAAAAXgAAAAgAAAAAAAAAAAAAAKSBgQAAAFNLSUxMLm1kUEsFBgAAAAACAAIAbAAAAAIBAAAAAA==',
  'base64'
);

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.closeAllConnections();
          server.close((error) => (error ? reject(error) : resolve()));
        })
    )
  );
});

interface RecordedRequest {
  authorization: string | undefined;
  cookie: string | undefined;
}

/** Exercises actual HTTP framing and fetch decoding rather than replacing acquisition transport. */
async function serve(body: Buffer, headers: Record<string, string> = {}) {
  const requests: RecordedRequest[] = [];
  const server = createServer((request, response) => {
    requests.push({ authorization: request.headers.authorization, cookie: request.headers.cookie });
    response.writeHead(200, headers);
    response.end(body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('HTTP fixture did not listen.');
  const url = `http://127.0.0.1:${address.port}/extensionless?token=fixture-only`;
  return { url, locator: url.slice(0, url.indexOf('?')), requests };
}

/** Uses the maintained TAR writer to preserve real headers, PAX Unicode names and entry types. */
async function tar(
  entries: readonly { header: Partial<Header> & Pick<Header, 'name'>; body?: Buffer }[]
) {
  const archive = pack();
  const chunks: Buffer[] = [];
  const collected = (async () => {
    for await (const chunk of archive) {
      if (!(chunk instanceof Uint8Array)) throw new Error('TAR fixture emitted non-byte content.');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  })();
  for (const entry of entries) archive.entry(entry.header, entry.body ?? Buffer.alloc(0));
  archive.finalize();
  return collected;
}

/** Asserts the operation's bounded public refusal and returns the error for content checks. */
async function refusal(promise: Promise<unknown>): Promise<SkillSourceInputError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SkillSourceInputError);
    expect(error instanceof Error ? error.message : '').toBe(
      'Skill source or metadata is invalid.'
    );
    return error as SkillSourceInputError;
  }
  throw new Error('Skill acquisition unexpectedly succeeded.');
}

describe('remote ecosystem Skill acquisition', () => {
  it('retains direct original SKILL.md bytes and sanitized download provenance', async () => {
    const fixture = await serve(header);
    const result = await acquireRemoteEcosystemSkill({ source: fixture.url });
    expect(result).toEqual({
      tree: [
        {
          path: 'SKILL.md',
          kind: 'file',
          executable: false,
          contentBase64: header.toString('base64'),
        },
      ],
      sourceCommit: null,
      sourceLocator: fixture.locator,
      sourceSubpath: null,
    });
    expect(result.sourceLocator).not.toContain('token');
    expect(fixture.requests).toEqual([{ authorization: undefined, cookie: undefined }]);
  });

  it('discovers an extensionless hosted ZIP wrapper with binary support, executable and empty directory', async () => {
    const fixture = await serve(zip);
    const result = await acquireRemoteEcosystemSkill({ source: fixture.url });
    expect(result).toEqual({
      tree: [
        {
          path: 'SKILL.md',
          kind: 'file',
          executable: false,
          contentBase64: header.toString('base64'),
        },
        { path: 'empty', kind: 'directory' },
        {
          path: 'run.sh',
          kind: 'file',
          executable: true,
          contentBase64: Buffer.from('#!/bin/sh\necho authored\n').toString('base64'),
        },
        {
          path: 'references/data.bin',
          kind: 'file',
          executable: false,
          contentBase64: Buffer.from([0, 255, 1, 13, 10]).toString('base64'),
        },
      ],
      sourceCommit: null,
      sourceLocator: fixture.locator,
      sourceSubpath: 'repo/skills/plain',
    });
  });

  it('refuses ambiguous TAR supply without an explicit subpath or matching name', async () => {
    const bytes = await tar([
      { header: { name: 'repo/skills/.curated/category/group/one/SKILL.md' }, body: header },
      { header: { name: 'repo/skills/two/SKILL.md' }, body: header },
    ]);
    const fixture = await serve(bytes);
    await refusal(acquireRemoteEcosystemSkill({ source: fixture.url }));
    await refusal(acquireRemoteEcosystemSkill({ source: fixture.url, sourceSubpath: 'absent' }));
    await refusal(
      acquireRemoteEcosystemSkill({ source: fixture.url, sourceSkillName: 'Plain Skill' })
    );
    await refusal(
      acquireRemoteEcosystemSkill({ source: fixture.url, sourceSkillName: 'Missing Skill' })
    );
  });

  it('selects one TAR package by subpath with Unicode paths from plain and gzip TAR', async () => {
    const bytes = await tar([
      { header: { name: 'repo/skills/.curated/category/group/one/SKILL.md' }, body: header },
      {
        header: { name: 'repo/skills/.curated/category/group/one/référence.txt' },
        body: Buffer.from('authored\r\n'),
      },
      { header: { name: 'repo/skills/.curated/category/group/one/empty/', type: 'directory' } },
      { header: { name: 'repo/skills/two/SKILL.md' }, body: header },
    ]);
    const plain = await serve(bytes);
    const selected = await acquireRemoteEcosystemSkill({
      source: plain.url,
      sourceSubpath: 'repo/skills/.curated/category/group/one',
    });
    expect(selected).toEqual({
      tree: [
        {
          path: 'SKILL.md',
          kind: 'file',
          executable: false,
          contentBase64: header.toString('base64'),
        },
        {
          path: 'référence.txt',
          kind: 'file',
          executable: false,
          contentBase64: Buffer.from('authored\r\n').toString('base64'),
        },
        { path: 'empty', kind: 'directory' },
      ],
      sourceCommit: null,
      sourceLocator: plain.locator,
      sourceSubpath: 'repo/skills/.curated/category/group/one',
    });
    const compressed = await serve(gzipSync(bytes));
    const selectedGzip = await acquireRemoteEcosystemSkill({
      source: compressed.url,
      sourceSubpath: 'repo/skills/.curated/category/group/one',
    });
    expect(selectedGzip).toEqual({ ...selected, sourceLocator: compressed.locator });
  });

  it('selects one TAR package by sourceSkillName and refuses an unmatched name', async () => {
    const one = Buffer.from('---\nname: One\ndescription: First package.\n---\nOne body.\n');
    const two = Buffer.from('---\nname: Two\ndescription: Second package.\n---\nTwo body.\n');
    const fixture = await serve(
      await tar([
        { header: { name: 'repo/skills/one/SKILL.md' }, body: one },
        { header: { name: 'repo/skills/one/notes.txt' }, body: Buffer.from('one\n') },
        { header: { name: 'repo/skills/two/SKILL.md' }, body: two },
        {
          header: { name: 'repo/skills/two/data.bin' },
          body: Buffer.from([0, 255, 1, 13, 10]),
        },
      ])
    );
    await refusal(acquireRemoteEcosystemSkill({ source: fixture.url }));
    await refusal(acquireRemoteEcosystemSkill({ source: fixture.url, sourceSkillName: 'Missing' }));
    const selected = await acquireRemoteEcosystemSkill({
      source: fixture.url,
      sourceSkillName: 'two',
    });
    expect(selected).toEqual({
      tree: [
        {
          path: 'SKILL.md',
          kind: 'file',
          executable: false,
          contentBase64: two.toString('base64'),
        },
        {
          path: 'data.bin',
          kind: 'file',
          executable: false,
          contentBase64: Buffer.from([0, 255, 1, 13, 10]).toString('base64'),
        },
      ],
      sourceCommit: null,
      sourceLocator: fixture.locator,
      sourceSubpath: 'repo/skills/two',
    });
  });

  it('refuses unsafe ZIP paths, malformed names and duplicate archive identities', async () => {
    const unsafe = await serve(unsafeZip);
    await refusal(acquireRemoteEcosystemSkill({ source: unsafe.url, sourceSubpath: 'skill' }));
    const malformedName = await serve(malformedNameZip);
    await refusal(
      acquireRemoteEcosystemSkill({ source: malformedName.url, sourceSubpath: 'skill' })
    );
    const duplicate = await serve(duplicateZip);
    await refusal(acquireRemoteEcosystemSkill({ source: duplicate.url }));
    const unsafeTar = await serve(
      await tar([
        { header: { name: 'skill/SKILL.md' }, body: header },
        { header: { name: '../outside' }, body: Buffer.from('Outside the selected package.') },
      ])
    );
    await refusal(acquireRemoteEcosystemSkill({ source: unsafeTar.url, sourceSubpath: 'skill' }));
  });

  it('refuses TAR link entries even outside the selected package', async () => {
    const fixture = await serve(
      await tar([
        { header: { name: 'skill/SKILL.md' }, body: header },
        { header: { name: 'outside', type: 'symlink', linkname: '/host/path' } },
      ])
    );
    await refusal(acquireRemoteEcosystemSkill({ source: fixture.url, sourceSubpath: 'skill' }));
  });

  it('refuses a TAR file entry that carries link metadata', async () => {
    const fixture = await serve(
      await tar([
        { header: { name: 'skill/SKILL.md' }, body: header },
        { header: { name: 'skill/linked', type: 'file', linkname: '/host/path' } },
      ])
    );
    await refusal(acquireRemoteEcosystemSkill({ source: fixture.url, sourceSubpath: 'skill' }));
  });

  it('refuses sparse TAR metadata rather than retaining packed extents as original bytes', async () => {
    const fixture = await serve(
      await tar([
        { header: { name: 'SKILL.md' }, body: header },
        {
          header: { name: 'sparse', pax: { 'GNU.sparse.realsize': '1024' } },
          body: Buffer.from('extent'),
        },
      ])
    );
    await refusal(acquireRemoteEcosystemSkill({ source: fixture.url }));
  });

  it('bounds actual streamed HTTP bytes despite a small compressed Content-Length', async () => {
    // This is a valid Skill below the selected-tree cap, so only the download cap refuses it.
    const encoded = gzipSync(
      Buffer.concat([header, Buffer.alloc(10 * 1024 * 1024 + 1 - header.length, 65)])
    );
    const fixture = await serve(encoded, {
      'content-encoding': 'gzip',
      'content-length': String(encoded.length),
    });
    await refusal(acquireRemoteEcosystemSkill({ source: fixture.url }));
  });

  it('refuses archive expansion beyond the bounded inflated size', async () => {
    // Keep aggregate regular-file sizes at exactly 25 MiB so only inflated TAR framing bytes exceed the 25 MiB stream cap.
    const fixture = await serve(
      gzipSync(
        await tar([
          { header: { name: 'skill/SKILL.md' }, body: header },
          { header: { name: 'outside' }, body: Buffer.alloc(25 * 1024 * 1024 - header.length) },
        ])
      )
    );
    await refusal(acquireRemoteEcosystemSkill({ source: fixture.url, sourceSubpath: 'skill' }));
  });

  it('refuses regular-file inventory beyond the bounded archive count', async () => {
    const fixture = await serve(
      gzipSync(
        await tar([
          { header: { name: 'SKILL.md' }, body: header },
          ...Array.from({ length: 1_000 }, (_, index) => ({ header: { name: `file-${index}` } })),
        ])
      )
    );
    await refusal(acquireRemoteEcosystemSkill({ source: fixture.url }));
  });

  it('refuses malformed content and corrupt ZIP declarations without exposing source content', async () => {
    const corrupted = Buffer.from(zip);
    const central = corrupted.indexOf(Buffer.from('504b0102', 'hex'));
    corrupted.writeUInt32LE(1, central + 24);
    const fixture = await serve(corrupted);
    await refusal(acquireRemoteEcosystemSkill({ source: fixture.url }));
    const checksum = Buffer.from(zip);
    checksum.writeUInt32LE(0, central + 16);
    const corruptChecksum = await serve(checksum);
    await refusal(acquireRemoteEcosystemSkill({ source: corruptChecksum.url }));
    const invalid = await serve(Buffer.from('---\nname: missing-description\n---\nPrivate body.'));
    const error = await refusal(acquireRemoteEcosystemSkill({ source: invalid.url }));
    expect(error.message).not.toContain('Private body.');
  });

  it('applies the selected catalog tree bound after bounded archive acquisition', async () => {
    const fixture = await serve(
      gzipSync(
        await tar([
          { header: { name: 'SKILL.md' }, body: header },
          { header: { name: 'support' }, body: Buffer.alloc(16 * 1024 * 1024) },
        ])
      )
    );
    await refusal(acquireRemoteEcosystemSkill({ source: fixture.url }));
  });

  it('A8: acquires and checks multi-chunk downloaded Skill archives with bounded base64 slices, zero full-result Array.join/Buffer.concat on Main, and no unused encoding on update checks', async () => {
    // 196,609 bytes spans 5 slices of 49,152 raw bytes (65,536 base64 chars) and >3 slices of 64 KiB.
    const largePayload = Buffer.alloc(196_609);
    for (let i = 0; i < largePayload.length; i += 1) largePayload[i] = (i * 29 + 11) & 0xff;
    const tarBytes = await tar([
      { header: { name: 'repo/skills/large/SKILL.md' }, body: header },
      { header: { name: 'repo/skills/large/references/blob.bin' }, body: largePayload },
    ]);
    const fixture = await serve(tarBytes);

    const largeConcats: number[] = [];
    const realConcat = Buffer.concat.bind(Buffer);
    const concatSpy = vi.spyOn(Buffer, 'concat').mockImplementation((list, totalLength) => {
      const result = totalLength === undefined ? realConcat(list) : realConcat(list, totalLength);
      if (result.byteLength >= 65_536) largeConcats.push(result.byteLength);
      return result;
    });

    const largeJoins: number[] = [];
    const realArrayJoin = Array.prototype.join;
    const joinSpy = vi.spyOn(Array.prototype, 'join').mockImplementation(function (
      this: unknown[],
      separator?: string
    ) {
      const result = realArrayJoin.call(this, separator);
      if (
        separator === '' &&
        typeof this[0] === 'string' &&
        this[0].length >= 65_536 &&
        result.length >= 262_144
      ) {
        largeJoins.push(result.length);
      }
      return result;
    });

    let turns = 0;
    let counting = true;
    const tick = () => {
      if (!counting) return;
      turns += 1;
      setImmediate(tick);
    };
    setImmediate(tick);

    const base64Slices: Array<{ byteLength: number; turn: number }> = [];
    let recordBase64 = true;
    const realBufferToString = Buffer.prototype.toString;
    const toStringSpy = vi.spyOn(Buffer.prototype, 'toString').mockImplementation(function (
      this: Buffer,
      ...args: unknown[]
    ) {
      const encoding = typeof args[0] === 'string' ? (args[0] as BufferEncoding) : undefined;
      const start = typeof args[1] === 'number' ? args[1] : undefined;
      const end = typeof args[2] === 'number' ? args[2] : undefined;
      if (recordBase64 && encoding === 'base64') {
        const sliceLen =
          start === undefined && end === undefined
            ? this.byteLength
            : this.subarray(start, end).byteLength;
        base64Slices.push({ byteLength: sliceLen, turn: turns });
      }
      return realBufferToString.call(this, encoding, start, end);
    });

    try {
      const result = await acquireRemoteEcosystemSkill({
        source: fixture.url,
        sourceSubpath: 'repo/skills/large',
      });
      recordBase64 = false;

      expect(largeConcats).toEqual([]);
      expect(largeJoins).toEqual([]);
      // Every base64 encoding slice on Main must be bounded <= 49,152 raw bytes and span distinct turns.
      const largeMemberSlices = base64Slices.filter((slice) => slice.byteLength >= 4_096);
      expect(largeMemberSlices.length).toBe(4);
      expect(Math.max(...base64Slices.map((slice) => slice.byteLength))).toBeLessThanOrEqual(
        49_152
      );
      expect(new Set(largeMemberSlices.map((slice) => slice.turn)).size).toBeGreaterThanOrEqual(4);

      const blobEntry = result.tree.find((entry) => entry.path === 'references/blob.bin');
      expect(blobEntry).toMatchObject({ kind: 'file', executable: false });
      expect(
        Buffer.from((blobEntry as { contentBase64: string }).contentBase64, 'base64').equals(
          largePayload
        )
      ).toBe(true);

      // Update check computes the exact same catalog digest from raw entries without encoding base64 or joining.
      const expectedDigest = validateCatalogTree(result.tree).digest;
      base64Slices.length = 0;
      recordBase64 = true;
      const update = await checkEcosystemSkillUpdate({
        schemaVersion: 1,
        skillId: 'sk_00000000-0000-7000-8000-000000000001',
        version: '1.0.0',
        digest: expectedDigest,
        name: 'Plain Skill',
        description: 'Keep original bytes.',
        createdAt: '2026-12-21T00:00:00.000Z',
        provenance: {
          sourceKind: 'download',
          sourceLocator: fixture.url,
          sourceCommit: null,
          sourceSubpath: 'repo/skills/large',
          importedAt: '2026-12-21T00:00:00.000Z',
          importedBy: { kind: 'user', id: 'usr_local' },
        },
        tree: [...result.tree],
      } as unknown as Parameters<typeof checkEcosystemSkillUpdate>[0]);
      recordBase64 = false;

      expect(largeConcats).toEqual([]);
      expect(largeJoins).toEqual([]);
      expect(base64Slices).toEqual([]);
      expect(update.status).toBe('unchanged');
      expect(update.observedDigest).toBe(expectedDigest);
    } finally {
      counting = false;
      toStringSpy.mockRestore();
      joinSpy.mockRestore();
      concatSpy.mockRestore();
    }
  });
});
