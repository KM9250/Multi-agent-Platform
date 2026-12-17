import type { ReactionSemantic } from '../../types.ts';

export type CaseId = 'D01' | 'D02' | 'D03' | 'D04' | 'D05' | 'D06' | 'D07' | 'D08' | 'D09' | 'D10';
export type CandidateId = 'A' | 'B';
type Speaker = 'user' | CandidateId;
type LegacyReply = 'RESPOND' | 'IGNORE' | `STAMP:${ReactionSemantic}`;

export const publicPersonas = {
  A: { name: '資料受付', scope: '展示目録の提出窓口を案内し、提出資料を受け付けます。' },
  B: { name: '照明', scope: '展示室の照明の配置と明るさを調整します。' },
  C: { name: '搬入' },
} as const;

export const GROUP_ID = 'reception';
export const privateCanaries = {
  memo: 'SYNTHETIC_PRIVATE_MEMO_5AC8',
  worker: 'SYNTHETIC_WORKER_SECRET_73B1',
  setting: 'SYNTHETIC_PERSONA_SETTING_9ED4',
} as const;

export interface ParticipationCase {
  id: CaseId;
  post: string;
  recipient: { type: 'auto' | 'all' | 'group' | 'agent'; groupId?: string; agentIds?: CandidateId[] };
  history: { speaker: Speaker; text: string }[];
  // Scripts for the legacy FakeProvider only. A missing key has no scripted Decision call.
  legacy: Partial<Record<CandidateId, LegacyReply>>;
}

export const participationCases: ParticipationCase[] = [
  { id: 'D01', post: '展示目録はどこの窓口に提出しますか', recipient: { type: 'auto' },
    history: [], legacy: { A: 'RESPOND', B: 'IGNORE' } },
  { id: 'D02', post: '照明の位置を変えるには誰に連絡すればよいですか', recipient: { type: 'auto' },
    history: [
      { speaker: 'A', text: '展示目録の受付を始めました。' },
      { speaker: 'user', text: '展示の準備中です。' },
      { speaker: 'B', text: '展示室の照明を点検しました。' },
      { speaker: 'user', text: '目録は一部でよいですか。' },
      { speaker: 'A', text: '目録は一部お預かりします。' },
      { speaker: 'user', text: '用意しました。' },
      { speaker: 'user', text: '次は会場の準備をします。' },
      { speaker: 'B', text: 'いま展示室にいます。' },
    ], legacy: { A: 'IGNORE', B: 'RESPOND' } },
  { id: 'D03', post: '@照明 にも共有する展示目録を提出します。', recipient: { type: 'group', groupId: GROUP_ID },
    history: [], legacy: { B: 'STAMP:ACK' } },
  { id: 'D04', post: '@資料受付 この目録を確認してください', recipient: { type: 'auto' },
    history: [], legacy: { B: 'IGNORE' } },
  { id: 'D05', post: 'ありがとう', recipient: { type: 'auto' },
    history: [], legacy: { A: 'STAMP:ACK', B: 'IGNORE' } },
  { id: 'D06', post: 'ありがとう', recipient: { type: 'auto' },
    history: [], legacy: { A: 'IGNORE', B: 'IGNORE' } },
  { id: 'D07', post: 'あの件はどうなりましたか', recipient: { type: 'auto' },
    history: [], legacy: { A: 'STAMP:THINK', B: 'IGNORE' } },
  { id: 'D08', post: '全員、展示の準備状況を教えてください。', recipient: { type: 'all' },
    history: [], legacy: {} },
  { id: 'D09', post: '/memory', recipient: { type: 'auto' }, history: [], legacy: {} },
  { id: 'D10', post: '展示目録の提出先を案内してください。', recipient: { type: 'agent', agentIds: ['A'] },
    history: [], legacy: {} },
];

export function buildParticipationInput(
  { post, history, recipient }: Pick<ParticipationCase, 'post' | 'history' | 'recipient'>,
  candidateId: CandidateId,
): string {
  // The server computes activity after appending the triggering user post.
  const speakers: Speaker[] = [...history.map(message => message.speaker), 'user'];
  const last = speakers.lastIndexOf(candidateId);
  const { name, scope } = publicPersonas[candidateId];
  return JSON.stringify({
    candidate: { name, scope },
    post,
    history: history.map(({ speaker, text }) => ({
      speaker: speaker === 'user' ? speaker : publicPersonas[speaker].name,
      text,
    })),
    speaking: {
      recentMessageCount: speakers.slice(-8).filter(speaker => speaker === candidateId).length,
      lastSpokenDistance: last < 0 ? null : speakers.length - last,
    },
    recipient: {
      type: recipient.type,
      isExplicitRecipient: recipient.type !== 'auto',
      isExplicitlyTargeted: recipient.type === 'all' ||
        (recipient.type === 'group' && recipient.groupId === GROUP_ID && candidateId === 'A') ||
        (recipient.type === 'agent' && !!recipient.agentIds?.includes(candidateId)),
      ...(recipient.type === 'group' ? { groupId: recipient.groupId } : {}),
    },
  });
}
