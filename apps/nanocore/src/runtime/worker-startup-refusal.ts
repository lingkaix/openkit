import {
  type GitFailureExplanation,
  type HarnessNativeConfigurationRefusal,
  HarnessNativeConfigurationRefusalSchema,
  type HarnessSkillSupplyRefusal,
  HarnessSkillSupplyRefusalSchema,
  type WorkerStartupFailure,
  WorkerStartupFailureSchema,
} from '@openkit/worker-protocol';
import { OperationError } from '../operation-error.js';

/** What a person can do about work that could not be prepared for a Worker. */
function adviceOf({ stage, reason, explanation }: WorkerStartupFailure): string {
  if (stage !== 'workspace_materialization') return '';
  switch (reason) {
    case 'retained_baseline_conflict':
      return ' The files that are kept for this work are from another commit than the one asked for. Start a new Task for this commit, or set the source back to the commit of the kept files.';
    case 'git_fetch_commit_unavailable':
      return ' The Git remote does not have the commit that was asked for. Publish it, or choose one that the remote has, and start a new Task.';
    case 'git_fetch_http_refused':
      return ` Git got HTTP ${explanation?.httpStatus}. Who refused is not known: it can be the network rules of the Sandbox or the Git remote. Ask an operator to look at both, and start a new Task.`;
    case 'git_fetch_tls_failed':
      return ' The Worker did not trust the certificate that Git got. Ask an operator to check the certificates of the Sandbox, and start a new Task.';
    case 'git_fetch_transport_failed':
      return ' Git got no complete answer. This does not mean that the commit is missing at the remote. Try again with a new Task.';
    default:
      return '';
  }
}

const CONFIGURATION_PROBLEMS: Record<HarnessNativeConfigurationRefusal['problem'], string> = {
  command_and_url: 'has both a command and a url',
  no_command_or_url: 'has no command and no url',
  wrong_field_type: 'has a field with a value of the wrong type',
  unsupported_field: 'has a field that Codex does not support for this kind of entry',
  required_not_connected: 'is required, but it did not connect',
  invalid: 'is not valid',
};

/** Says what to correct. The members of a Workspace share its Worker environment, so the text does not say "your". A new Task fails in the same way. */
function configurationSentence({ entry, problem }: HarnessNativeConfigurationRefusal): string {
  const [subject, object] = entry
    ? [
        `the MCP entry "${entry}" in the Codex configuration of this Worker environment`,
        'this entry',
      ]
    : problem === 'required_not_connected'
      ? ['an MCP entry in the Codex configuration of this Worker environment', 'this entry']
      : ['the Codex configuration of this Worker environment', 'the configuration'];
  return `The Worker could not start, because ${subject} ${CONFIGURATION_PROBLEMS[problem]}. Correct ${object}, and then send the request again.`;
}

const SKILL_SUPPLY_PROBLEMS: Record<
  Exclude<HarnessSkillSupplyRefusal['problem'], 'invalid_supply_list'>,
  (named: string) => string
> = {
  unsupported_entry: (named) => `${named} cannot be placed by this Worker`,
  missing_skill_file: (named) => `${named} is missing its SKILL.md file`,
  digest_mismatch: (named) => `${named} did not match its verified digest`,
  runtime_load_failed: (named) => `the Worker runtime could not load ${named}`,
};

/** Says which supplied Skill could not be placed or loaded and what to do next, without exposing paths or runtime text. */
function skillSupplySentence({ entry, problem }: HarnessSkillSupplyRefusal): string {
  if (problem === 'invalid_supply_list') {
    return 'The Worker could not start, because its Skill supply list is not valid. Remove or correct the Skills on the Agent, and then send the request again.';
  }
  const [named, target] = entry
    ? [`the Skill "${entry}"`, 'this Skill']
    : ['a supplied Skill', 'the Skill'];
  return `The Worker could not start, because ${SKILL_SUPPLY_PROBLEMS[problem](named)}. Remove ${target} from the Agent or correct it, and then send the request again.`;
}

/** A Harness refused before its Worker ran. It keeps what the Worker saw when its fetch failed. */
export class WorkerStartRefusedError extends OperationError {
  readonly explanation: GitFailureExplanation | undefined;

  /**
   * @param refused What did not happen, as one sentence.
   * @param body The refusal. It can name the step and the reason, the entry of the person's configuration that is wrong, or the supplied Skill that could not be placed.
   */
  constructor(code: string, refused: string, body: Readonly<Record<string, unknown>>) {
    const { data } = WorkerStartupFailureSchema.safeParse(body.startupFailure);
    const configuration = HarnessNativeConfigurationRefusalSchema.safeParse(
      body.nativeConfiguration
    ).data;
    const skillSupply = HarnessSkillSupplyRefusalSchema.safeParse(body.skillSupply).data;
    super(
      code,
      configuration
        ? configurationSentence(configuration)
        : skillSupply
          ? skillSupplySentence(skillSupply)
          : data
            ? `${refused} (${data.stage}: ${data.reason})${adviceOf(data)}`
            : refused,
      409
    );
    this.explanation = data?.explanation;
  }
}
