import type { DecisionQuestion } from '../../server/decision-providers/contract.ts';

export const questions: readonly DecisionQuestion[] = [
  {
    id: 'asks_for_information',
    type: 'boolean',
    instructions: '投稿者は資料受付の担当者に具体的な情報を求めていますか。',
  },
  {
    id: 'response_kind',
    type: 'choice',
    instructions: '資料受付の担当者として、この投稿に合う対応を一つ選んでください。',
    options: [
      { id: 'answer', description: '担当する内容に文章で回答する' },
      { id: 'defer', description: '他の担当者に任せる' },
      { id: 'acknowledge', description: '短いリアクションで受領を伝える' },
      { id: 'clarify', description: '何についての投稿か聞き返す' },
    ],
  },
  {
    id: 'specificity',
    type: 'score',
    instructions: '投稿の中で依頼の対象がどの程度具体的に示されているか評価してください。',
    levels: ['対象が不明', '一部だけ具体的', '対象が明確'],
  },
];

export const devCases = [
  { id: 'submission-question', category: '回答すべき質問', post: '資料受付の方へ。製本した展示目録は、どの窓口に提出すればよいですか。' },
  { id: 'lighting-desk', category: '担当外', post: '照明担当の方へ。展示室のスポットライトを一段暗くしてください。' },
  { id: 'receipt-thanks', category: '反応だけ', post: '資料受付の方へ。目録の受領連絡を確認しました。ありがとうございます！' },
  { id: 'unspecified-item', category: '曖昧', post: '資料受付の方へ。先ほどのあれ、どうでしょう。' },
].map(({ post, ...details }) => ({ ...details, input: `資料受付で提出資料の案内を担当しています。\n届いた投稿：「${post}」` }));
