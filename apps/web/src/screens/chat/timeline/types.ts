/** U1 voice category. Claim and derived are never the fact voice. */
export type VoiceCategory =
  | 'human'
  | 'claim'
  | 'fact'
  | 'decision'
  | 'output'
  | 'process'
  | 'derived';
