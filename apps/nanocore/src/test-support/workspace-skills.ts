import { type Caller, type Core, ok, type seedTeam } from './core-process.js';

type Team = Pick<Awaited<ReturnType<typeof seedTeam>>, 'administrator' | 'setup'>;

/** The operator of the server, whose Token its owner made ready to bring in Skills. */
export async function skillOperator(core: Core, { administrator, setup }: Team): Promise<Caller> {
  const { items } = ok(await core.call('credential.list', {}, administrator.session));
  const { id: tokenId } = items.find(
    ({ record }: { record?: { scope: string } }) => record?.scope === 'server-admin'
  );
  ok(await core.call('token.set-delegation', { tokenId, enabled: true }, administrator.session));
  return { authorization: `Bearer ${setup.token}` };
}

/** Brings one Skill into a Workspace, with its document and other files, and gives the document. */
export async function importSkill(
  core: Core,
  operator: Caller,
  workspaceId: string,
  skill: {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly body: string;
    readonly files?: Readonly<Record<string, string>>;
  }
): Promise<string> {
  const { id, name, description, body, files = {} } = skill;
  const document = `---\nname: ${id}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;
  const tree = Object.entries({ 'SKILL.md': document, ...files }).map(([path, text]) => ({
    kind: 'file',
    path,
    contentBase64: Buffer.from(text).toString('base64'),
  }));
  const { readSet } = ok(await core.call('catalog.read', { workspaceId }, operator));
  ok(
    await core.call(
      'catalog.skill-import',
      { workspaceId, id, displayName: name, expectedReadSet: readSet, tree },
      operator
    )
  );
  return document;
}
