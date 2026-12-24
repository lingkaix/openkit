import type { OperationOutput } from '@openkit/app-api-schemas';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import { OperationError } from '../operation-error.js';
import { decodeCursor, encodeCursor, takeBounded } from './bounded-text.js';
import type { AgentTool, AgentToolResult } from './internal-agent-loop.js';
import { failed } from './operation-tool.js';
import { redactInternalAgentText } from './redaction.js';

/** Most text of one page, in its JSON form. The whole result stays below what a Tool may show. */
const PAGE_BYTES = 32 * 1024;
/** Largest file that is read at all. A Skill is instructions, not data. */
const FILE_BYTES = 1024 * 1024;

type CatalogRead = <
  K extends 'catalog.read' | 'catalog.skill-version-read' | 'catalog.skill-content-read',
>(
  id: K,
  value: unknown,
  signal: AbortSignal
) => Promise<OperationOutput<K>>;

/** What binds each read. The model chooses none of it. */
export interface SkillToolScope {
  readonly workspaceId: string;
  /** The Skills that the Workspace selected for its Assistant, in their order. */
  readonly skillIds: readonly string[];
  /** Runs a catalog read with the current authority of the person. */
  readonly invoke: CatalogRead;
}

const input = z
  .object({
    skillId: z
      .string()
      .min(1)
      .optional()
      .describe('A selected Skill. Without it, the result lists the selected Skills.'),
    path: z
      .string()
      .min(1)
      .max(1024)
      .optional()
      .describe(
        'A relative text file of the Skill, such as SKILL.md. Without it, the result lists its files.'
      ),
    cursor: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe('The next value of the page before, to read on in the same file.'),
  })
  .strict();

/** One selected Skill, at the exact version that this run reads. */
interface SelectedSkill {
  readonly skillId: string;
  readonly name: string;
  readonly description: string | null;
  /** The pinned version, else the current one; null when none can be read. */
  readonly digest: string | null;
}

/** A relative path of plain segments, none of them hidden. */
function isSafeRelativePath(path: string): boolean {
  return (
    !path.includes('\\') &&
    !path.includes('\0') &&
    path.split('/').every((segment) => segment !== '' && !segment.startsWith('.'))
  );
}

/** The text of a file, or null when it is not text. */
function textOf(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const answer = (value: unknown): AgentToolResult => ({
  isError: false,
  content: [{ type: 'text', text: JSON.stringify(value) }],
});

/**
 * The Tool `skill.read`: the Skills that the Workspace selected for its Assistant.
 *
 * Each read goes through the catalog with the current authority of the person. The version of each
 * Skill is fixed at its first read in the run: the pinned one, else the current one. Only regular
 * text files under safe relative paths of that exact version are shown, in bounded pages.
 */
export function createSkillReadTool(scope: SkillToolScope): AgentTool {
  const { workspaceId, skillIds, invoke } = scope;
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(input, { io: 'input' });
  /** The version of each selected Skill, fixed at the first read of this run. */
  let versions: ReadonlyMap<string, string | null> | null = null;

  /**
   * The selected Skills as the catalog has them now. The catalog is asked on each call, so that a
   * person who lost access to it reads nothing more; the versions stay those of the first read.
   */
  const selected = async (signal: AbortSignal): Promise<readonly SelectedSkill[]> => {
    const { skills } = await invoke('catalog.read', { workspaceId }, signal);
    const chosen = skillIds.flatMap((skillId) => {
      const entry = skills.find(({ id }) => id === skillId);
      if (!entry) return [];
      const digest =
        entry.pinDigest ?? (entry.availability === 'available' ? entry.currentDigest : null);
      const retained = entry.versions.some(
        (version) => version.digest === digest && version.contentState === 'retained'
      );
      return [{ entry, digest: retained ? digest : null }];
    });
    versions ??= new Map(chosen.map(({ entry, digest }) => [entry.id, digest]));
    const fixed = versions;
    return chosen.map(({ entry }) => ({
      skillId: entry.id,
      name: entry.displayName,
      description: entry.description,
      digest: fixed.get(entry.id) ?? null,
    }));
  };

  async function read(
    skillId: string | undefined,
    path: string | undefined,
    offset: number,
    signal: AbortSignal
  ): Promise<AgentToolResult> {
    const skills = await selected(signal);
    if (skillId === undefined)
      return answer({
        skills: skills.map(({ digest, ...skill }) => ({ ...skill, available: digest !== null })),
      });
    const skill = skills.find((one) => one.skillId === skillId);
    if (!skill)
      return failed({
        code: 'skill_not_selected',
        message: 'The Workspace has not selected this Skill for its Assistant.',
      });
    const { digest } = skill;
    if (!digest)
      return failed({
        code: 'skill_unavailable',
        message: 'No version of this Skill can be read.',
      });
    const exact = { workspaceId, skillId, digest };
    const { version } = await invoke('catalog.skill-version-read', exact, signal);
    const files = version.inventory.filter(
      (entry) => entry.kind === 'file' && isSafeRelativePath(entry.path) && entry.size <= FILE_BYTES
    );
    if (path === undefined)
      return answer({
        skillId,
        digest,
        files: files.map(({ path: file, size }) => ({ path: file, size })),
      });
    if (!files.some((file) => file.path === path))
      return failed({
        code: 'skill_file_unavailable',
        message: 'This Skill version has no readable file at this path. Read its list of files.',
      });
    const { contentBase64 } = await invoke(
      'catalog.skill-content-read',
      { ...exact, path },
      signal
    );
    const text = textOf(Buffer.from(contentBase64, 'base64'));
    if (text === null)
      return failed({ code: 'skill_file_not_text', message: 'This file is not UTF-8 text.' });
    const { part, next } = takeBounded(redactInternalAgentText(text), offset, PAGE_BYTES);
    return answer({
      skillId,
      digest,
      path,
      text: part,
      next: next === null ? null : encodeCursor({ offset: next }),
    });
  }

  return {
    name: 'skill.read',
    description:
      'Read a Skill that this Workspace selected for the Assistant. Without skillId, list the selected Skills. With skillId and no path, list the files of its exact version. With path, read that text file; a result with next has more: call again with cursor set to next.',
    inputSchema,
    input,
    async execute(value, { signal }) {
      signal.throwIfAborted();
      const parsed = input.safeParse(value);
      if (!parsed.success || (parsed.data.skillId === undefined && parsed.data.path !== undefined))
        return failed({ code: 'invalid_tool_input' });
      const { skillId, path, cursor } = parsed.data;
      const from = cursor === undefined ? { offset: 0 } : decodeCursor(cursor, ['offset']);
      if (!from || (cursor !== undefined && path === undefined))
        return failed({
          code: 'invalid_tool_input',
          message: 'The cursor is not one of this file.',
        });
      try {
        return await read(skillId, path, from.offset, signal);
      } catch (error) {
        signal.throwIfAborted();
        logRedactedErrorCause('assistant_skill_not_read', error);
        return error instanceof OperationError
          ? failed({ code: error.code, message: error.message })
          : failed({ code: 'tool_unavailable', message: 'The catalog gave no result.' });
      }
    },
  };
}
